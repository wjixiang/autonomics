use super::*;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Default, Serialize, Deserialize, utoipa::ToSchema, schemars::JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct Checkpoint {
    completed: Vec<String>,
    pending: Vec<String>,
    decisions: Vec<String>,
    verification: Vec<String>,
    artifacts: Vec<String>,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SaveCheckpoint {
    pub(super) version: u64,
    pub(super) checkpoint: Checkpoint,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum Decision {
    Accept,
    Return,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReviewInput {
    source_turn_ids: Option<Vec<Uuid>>,
    through_turn_id: Option<Uuid>,
    version: u64,
    /// Queue another attempt in this run’s original ACP session on return.
    #[serde(default)]
    redispatch: bool,
    // Older clients send this field. The HTTP handler always replaces it
    // with the authenticated actor before applying the operation.
    #[serde(default)]
    #[schema(ignore)]
    pub(super) reviewer: String,
    pub(super) decision: Decision,
    /// Optional for both approval and return.
    note: Option<String>,
    pub(super) evidence: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub(super) struct TaskReview {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    source_turn_ids: Vec<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    through_turn_id: Option<Uuid>,
    at: i64,
    reviewer: String,
    pub(super) decision: Decision,
    note: String,
    pub(super) evidence: Option<String>,
    evidence_sha256: Option<String>,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ContinueInput {
    version: u64,
    harness_id: String,
    confirmed_workspace_id: String,
    confirm_share: bool,
}

fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

impl ControlPlane {
    pub(super) async fn review_task(
        &self,
        id: Uuid,
        run: Uuid,
        mut input: ReviewInput,
    ) -> Result<Task> {
        let _gate = self.work_gate.lock().await;
        let task = self.store.get(id).await?;
        task.check_version(input.version)?;
        let current = &task.current;
        if current.id != run || current.status != Status::Succeeded || current.review.is_some() {
            return Err(Error::Conflict("attempt is not awaiting review"));
        }
        if let Some(binding) = &current.binding
            && self
                .acp
                .task_has_pending_prompt(&binding.session_id, id)
                .await
        {
            return Err(Error::Conflict(
                "finish or remove pending task messages before review",
            ));
        }
        if input.through_turn_id.is_some() && input.through_turn_id != current.last_turn_id() {
            return Err(Error::Conflict("turns changed since opening the review"));
        }
        input.through_turn_id = current.last_turn_id();
        // Omission supports single-turn clients. An explicit empty or invalid
        // selection must never silently approve a different deliverable.
        let sources = if let Some(requested) = input.source_turn_ids.take() {
            let ids: std::collections::HashSet<_> = requested.iter().copied().collect();
            let selected: Vec<_> = current
                .turns
                .iter()
                .filter(|turn| turn.status == Status::Succeeded && ids.contains(&turn.turn_id))
                .map(|turn| turn.turn_id)
                .collect();
            if selected.is_empty() || selected.len() != requested.len() {
                return Err(Error::Invalid(
                    "select distinct successful turns from this attempt",
                ));
            }
            if matches!(input.decision, Decision::Accept) && input.evidence.is_none() {
                let mut replies = Vec::new();
                for &turn in &selected {
                    let detail = self.store.turn_detail(id, run, turn).await?;
                    replies.push(detail.result.ok_or(Error::Missing)?.assistant_text);
                }
                input.evidence = Some(replies.join("\n\n"));
            }
            selected
        } else {
            current
                .candidate_turn_id
                .or(current.last_turn_id())
                .into_iter()
                .collect()
        };
        input.source_turn_ids = Some(sources);
        if !input.redispatch {
            let task = self
                .store
                .change(id, run, |task| task.review(input))
                .await?;
            self.schedule_changed.notify_one();
            return Ok(task);
        }
        if !matches!(input.decision, Decision::Return) {
            return Err(Error::Invalid(
                "only returned results can be dispatched again",
            ));
        }
        let binding = task
            .current
            .binding
            .as_ref()
            .ok_or(Error::Conflict("missing original session"))?;
        let session = self.available_session(&binding.session_id, false).await?;
        if session.workspace_id.as_ref() != Some(&task.input.workspace_id)
            || task
                .current
                .harness_id
                .as_ref()
                .is_some_and(|h| h != &session.harness_id)
            || !session.work_context.is_some_and(|work| {
                work.project_id == task.project_id && work.task_id == id && work.run_id == Some(run)
            })
            || !self
                .acp
                .get_harness(&session.harness_id)
                .await
                .is_ok_and(|h| h.enabled)
        {
            return Err(Error::Conflict(
                "original session assignment changed or harness disabled",
            ));
        }
        let task = self
            .store
            .change(id, run, |task| {
                task.review(input)?;
                task.begin_revision(&session.id, &session.harness_id)?;
                task.current.status = Status::Queued;
                task.current.dispatch_root_id = Some(id);
                Ok(())
            })
            .await?;
        self.schedule_changed.notify_one();
        Ok(task)
    }
}

impl Task {
    /// Only the scheduler calls this, in the transaction that commits a
    /// validated fork verdict and offers this exact turn as the candidate.
    pub(super) fn accept_goal_audit(
        &mut self,
        turn: Uuid,
        audit_session: &str,
        note: String,
    ) -> Result<()> {
        let run = &self.current;
        if run.candidate_turn_id != Some(turn)
            || run.last_turn_id() != Some(turn)
            || run.turn(turn)?.status != Status::Succeeded
            || !run.execution_policy.as_ref().is_some_and(|p| p.persistent)
        {
            return Err(Error::Conflict(
                "goal deliverable changed before acceptance",
            ));
        }
        self.review(ReviewInput {
            source_turn_ids: Some(vec![turn]),
            through_turn_id: Some(turn),
            version: self.version,
            redispatch: false,
            reviewer: format!("session:{audit_session}"),
            decision: Decision::Accept,
            note: Some(note),
            // Use the actual delivery as the immutable evidence snapshot.
            evidence: None,
        })
    }

    pub(super) fn require_reviewed_session(&self, session: &str, harness: &str) -> Result<()> {
        self.require_unarchived()?;
        if self.cancelled
            || self.current.status != Status::Succeeded
            || self.current.review.is_none()
            || self
                .current
                .binding
                .as_ref()
                .is_none_or(|b| b.session_id != session)
            || self
                .current
                .harness_id
                .as_deref()
                .is_some_and(|h| h != harness)
        {
            return Err(Error::Conflict("reviewed attempt or session changed"));
        }
        Ok(())
    }

    pub(super) fn begin_revision(&mut self, session: &str, harness: &str) -> Result<()> {
        self.require_reviewed_session(session, harness)?;
        let mut next = Run::new(self.current.attempt + 1);
        next.claimed_session_id = Some(session.to_owned());
        next.harness_id = Some(harness.to_owned());
        next.context = self
            .current
            .checkpoint
            .clone()
            .or_else(|| self.current.context.clone());
        self.history
            .push(std::mem::replace(&mut self.current, next));
        self.completed = false;
        self.reopened = false;
        Ok(())
    }

    // A manual handoff must never inherit private feedback meant for another session.
    pub(super) fn revision_request(&self) -> Option<(Uuid, &str)> {
        let previous = self.history.last()?;
        if !previous.returned()
            || self.current.claimed_session_id.as_ref()? != &previous.binding.as_ref()?.session_id
        {
            return None;
        }
        Some((previous.id, &previous.review.as_ref()?.note))
    }

    pub(super) fn check_version(&self, version: u64) -> Result<()> {
        if self.version != version {
            return Err(Error::Conflict("stale task version"));
        }
        Ok(())
    }

    pub(super) fn save_checkpoint(&mut self, request: SaveCheckpoint) -> Result<()> {
        self.check_version(request.version)?;
        if self.current.accepted() || self.status == TaskStatus::Done {
            return Err(Error::Conflict("accepted task is immutable"));
        }
        self.current.checkpoint = Some(request.checkpoint);
        Ok(())
    }

    pub(super) fn review(&mut self, input: ReviewInput) -> Result<()> {
        self.check_version(input.version)?;
        if self.current.status != Status::Succeeded || self.current.review.is_some() {
            return Err(Error::Conflict(
                "only an unreviewed successful run can be reviewed",
            ));
        }
        if input.reviewer.trim().is_empty() {
            return Err(Error::Invalid("reviewer is required"));
        }
        let mut evidence = input.evidence;
        let mut evidence_sha256 = None;
        if matches!(input.decision, Decision::Accept) {
            let snapshot = evidence.get_or_insert_with(|| {
                self.current
                    .result
                    .as_ref()
                    .map(|r| r.assistant_text.clone())
                    .unwrap_or_default()
            });
            if snapshot.trim().is_empty() {
                return Err(Error::Invalid("missing evidence snapshot"));
            }
            evidence_sha256 = Some(digest(snapshot));
            self.reopened = false;
        }
        self.current.review = Some(TaskReview {
            source_turn_ids: input.source_turn_ids.unwrap_or_default(),
            through_turn_id: input.through_turn_id,
            at: now(),
            reviewer: input.reviewer,
            decision: input.decision,
            note: input
                .note
                .filter(|text| !text.trim().is_empty())
                .unwrap_or_default(),
            evidence,
            evidence_sha256,
        });
        Ok(())
    }

    pub(super) fn continue_run(&mut self, request: ContinueInput) -> Result<()> {
        self.check_version(request.version)?;
        if !self.current.returned()
            && !matches!(
                self.current.status,
                Status::Failed | Status::Abandoned | Status::Cancelled
            )
        {
            return Err(Error::Conflict(
                "return the result or resolve the current run first",
            ));
        }
        if !request.confirm_share
            || request.confirmed_workspace_id != self.input.workspace_id
            || (Some(&request.harness_id) != self.current.harness_id.as_ref()
                && (self.input.harness_id.is_empty()
                    || request.harness_id != self.input.harness_id)
                && !self.input.allowed_harness_ids.contains(&request.harness_id))
        {
            return Err(Error::Conflict(
                "confirm workspace and checkpoint sharing with an allowed harness",
            ));
        }
        let checkpoint = self
            .current
            .checkpoint
            .clone()
            .ok_or(Error::Conflict("save a checkpoint before continuing"))?;
        let mut next = Run::new(self.current.attempt + 1);
        next.harness_id = Some(request.harness_id);
        next.context = Some(checkpoint);
        self.history
            .push(std::mem::replace(&mut self.current, next));
        Ok(())
    }
}

impl Run {
    pub(super) fn accepted(&self) -> bool {
        matches!(
            self.review.as_ref().map(|r| &r.decision),
            Some(Decision::Accept)
        )
    }
    pub(super) fn returned(&self) -> bool {
        matches!(
            self.review.as_ref().map(|r| &r.decision),
            Some(Decision::Return)
        )
    }
}
