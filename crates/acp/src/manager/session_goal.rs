//! Session-only Goals never acquire a task binding. Reservation and invalidation
//! share the live turn lock so an old check cannot overtake a newer user prompt.
use super::*;
use crate::{SessionGoal, TaskExecutionPolicy};

impl QueuedTurn {
    /// Resolve implicit criteria at dequeue time, including any queued edits.
    /// Explicit policies from task dispatch and API clients stay unchanged.
    pub(super) fn prompt_policy(&self) -> Option<TaskExecutionPolicy> {
        let mut policy = self.execution_policy.clone()?;
        if policy.mode != crate::TaskExecutionMode::Goal
            || !policy.done_when.trim().is_empty()
            || !policy.objective.trim().is_empty()
        {
            return Some(policy);
        }
        let prompt = self.text.trim();
        policy.done_when = prompt.to_owned();
        if self.skip_task {
            policy.objective = prompt
                .lines()
                .next()
                .unwrap_or_default()
                .chars()
                .take(200)
                .collect();
        }
        Some(policy)
    }
}

impl AcpManager {
    pub(super) async fn prepare_session_goal(
        &self,
        live: &LiveSession,
        entry: &QueuedTurn,
        policy: &TaskExecutionPolicy,
    ) -> Result<String> {
        let provider = self
            .work_provider
            .get()
            .and_then(std::sync::Weak::upgrade)
            .ok_or_else(|| AcpError::Conflict("goal controller unavailable".into()))?;
        let goal = SessionGoal {
            persistent: policy.persistent,
            id: uuid::Uuid::parse_str(&entry.turn_id)
                .map_err(|_| AcpError::Conflict("invalid turn ID".into()))?,
            objective: entry
                .execution_policy
                .as_ref()
                .map(|p| p.objective.trim())
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            last_check: None,
            turns: 1,
            max_turns: policy.limits.max_turns,
            deadline: now_ms() + i64::from(policy.limits.window_minutes) * 60_000,
            reason: None,
        };
        let (tx, rx) = oneshot::channel();
        provider
            .start_session_goal(&live.session_id, goal.clone(), policy.clone(), rx)
            .await?;
        let mut state = live.state.lock().await;
        let active = state
            .active_turn
            .as_mut()
            .filter(|t| t.turn_id == entry.turn_id && t.outcome_tx.is_none())
            .ok_or_else(|| AcpError::Conflict("session turn changed".into()))?;
        active.outcome_tx = Some(tx);
        state.session_goal = Some(goal);
        drop(state);
        self.emit_session_summary(&live.session_id).await;
        Ok(format!(
            "Derive verifiable completion criteria from the user's request. Work toward them within the existing permissions. Track each requirement, report deliverables, evidence and remaining gaps. For multi-step work, keep your native progress checklist up to date if available. Ask if a decision is needed. The gateway controls continuation. Do not start another loop.\n{}",
            json!(policy)
        ))
    }

    pub async fn session_goal_active(&self, session: &str, id: uuid::Uuid) -> bool {
        self.session_goal_persistent(session, id).await.is_some()
    }

    pub async fn session_goal_persistent(&self, session: &str, id: uuid::Uuid) -> Option<bool> {
        let live = self.live.read().await.get(session).cloned()?;
        let state = live.state.lock().await;
        state
            .session_goal
            .as_ref()
            .filter(|g| g.id == id && g.reason.is_none() && state.queued_turns.is_empty())
            .map(|g| g.persistent)
    }

    pub async fn enable_session_goal_persistent(
        &self,
        session: &str,
        id: uuid::Uuid,
    ) -> Result<()> {
        self.update_session_goal(session, id, |goal| goal.persistent = true)
            .await
    }

    /// Do not launch, reconnect or queue if the session has changed during a check.
    pub async fn continue_session_goal(
        self: &Arc<Self>,
        session: &str,
        id: uuid::Uuid,
        text: String,
    ) -> Result<oneshot::Receiver<TurnOutcome>> {
        let live = self
            .live
            .read()
            .await
            .get(session)
            .cloned()
            .ok_or_else(|| AcpError::NotFound(session.into()))?;
        let entry = QueuedTurn {
            turn_id: uuid::Uuid::new_v4().to_string(),
            skip_task: true,
            created_at: now_ms(),
            text,
            ..Default::default()
        };
        let (tx, rx) = oneshot::channel();
        let reservation = {
            let mut st = live.state.lock().await;
            let mut goal = st
                .session_goal
                .clone()
                .filter(|g| {
                    g.id == id
                        && g.reason.is_none()
                        && g.deadline > now_ms()
                        && g.turns < g.max_turns
                })
                .ok_or_else(|| AcpError::Conflict("standalone goal expired or replaced".into()))?;
            if st.status != SessionStatus::Idle
                || st.active_turn.is_some()
                || !st.queued_turns.is_empty()
                || !st.pending_permissions.is_empty()
            {
                return Err(AcpError::Busy("session is no longer idle".into()));
            }
            let reservation = self.reserve_prompt(&live, &mut st, &entry, false, None, Some(tx));
            goal.turns += 1;
            st.session_goal = Some(goal);
            reservation
        };
        self.start_reserved_prompt(live, entry, reservation).await?;
        Ok(rx)
    }

    pub async fn finish_session_goal(
        &self,
        session: &str,
        id: uuid::Uuid,
        reason: String,
    ) -> Result<()> {
        self.update_session_goal(session, id, |goal| goal.reason = Some(reason))
            .await
    }

    pub async fn record_session_goal_check(
        &self,
        session: &str,
        id: uuid::Uuid,
        check: crate::SessionGoalCheck,
    ) -> Result<()> {
        self.update_session_goal(session, id, |goal| goal.last_check = Some(Box::new(check)))
            .await
    }

    async fn update_session_goal(
        &self,
        session: &str,
        id: uuid::Uuid,
        update: impl FnOnce(&mut SessionGoal),
    ) -> Result<()> {
        let live = self
            .live
            .read()
            .await
            .get(session)
            .cloned()
            .ok_or_else(|| AcpError::NotFound(session.into()))?;
        let mut state = live.state.lock().await;
        let goal = state
            .session_goal
            .as_mut()
            .filter(|g| g.id == id && g.reason.is_none())
            .ok_or_else(|| AcpError::Conflict("standalone goal replaced".into()))?;
        update(goal);
        drop(state);
        self.emit_session_summary(session).await;
        Ok(())
    }
}
