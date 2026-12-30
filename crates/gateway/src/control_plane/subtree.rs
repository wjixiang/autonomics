//! A reviewed dispatch owns one shared budget on its root task. Membership
//! and destinations are frozen. Readiness is projected from the live tree.
use super::*;
use std::collections::HashSet;

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum ParentMode {
    Rollup,
    Summarize,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SubtreeOptions {
    pub parent_mode: ParentMode,
    pub max_turns: u32,
    pub window_minutes: u32,
    pub max_parallel: u32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, utoipa::ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum SubtreeRole {
    Leaf,
    Summary,
    Rollup,
    Skipped,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub(super) struct SubtreeAssignment {
    pub id: Uuid,
    pub role: SubtreeRole,
    pub children: Vec<Uuid>,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub(super) struct SubtreeMember {
    pub task_id: Uuid,
    pub version: u64,
    pub role: SubtreeRole,
    pub run_id: Option<Uuid>,
    pub harness_id: Option<String>,
    pub session_id: Option<String>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum SubtreeState {
    #[default]
    Running,
    Waiting,
    Paused,
    TurnLimit,
    TimeLimit,
    Finished,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum SubtreeWait {
    Paused,
    TurnLimit,
    TimeLimit,
    Parallel,
    Dependency,
    Children,
    ScopeChanged,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub(super) struct SubtreeGoal {
    pub id: Uuid,
    pub revision: u64,
    pub options: SubtreeOptions,
    pub members: Vec<SubtreeMember>,
    pub started_at: i64,
    pub deadline: i64,
    pub used_turns: u32,
    pub paused: bool,
    pub stopped: bool,
    #[serde(skip_deserializing)]
    pub state: SubtreeState,
}

#[derive(Deserialize, utoipa::ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum SubtreeAction {
    Pause,
    Resume,
    Stop,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SubtreeControl {
    id: Uuid,
    revision: u64,
    action: SubtreeAction,
    #[serde(default)]
    add_turns: u32,
    #[serde(default)]
    add_minutes: u32,
}

impl SubtreeGoal {
    pub fn new(options: SubtreeOptions) -> Result<Self> {
        if !(1..=10000).contains(&options.max_turns)
            || !(1..=10080).contains(&options.window_minutes)
            || !(1..=32).contains(&options.max_parallel)
        {
            return Err(Error::Invalid(
                "invalid shared turn, time or parallelism limit",
            ));
        }
        let started_at = now();
        Ok(Self {
            id: Uuid::new_v4(),
            revision: 1,
            deadline: started_at + i64::from(options.window_minutes) * 60_000,
            started_at,
            options,
            members: Vec::new(),
            used_turns: 0,
            paused: false,
            stopped: false,
            state: SubtreeState::Running,
        })
    }

    pub fn active(&self) -> bool {
        !matches!(self.state, SubtreeState::Finished | SubtreeState::Stopped)
    }

    pub fn needs_attention(&self) -> bool {
        matches!(
            self.state,
            SubtreeState::TurnLimit | SubtreeState::TimeLimit
        )
    }

    fn control(&mut self, input: &SubtreeControl) -> Result<()> {
        if self.id != input.id || self.revision != input.revision || !self.active() {
            return Err(Error::Conflict("subtree goal has changed or finished"));
        }
        match input.action {
            SubtreeAction::Pause => self.paused = true,
            SubtreeAction::Stop => self.stopped = true,
            SubtreeAction::Resume => {
                if input.add_turns > 10000 - self.options.max_turns || input.add_minutes > 10080 {
                    return Err(Error::Invalid("invalid shared budget extension"));
                }
                self.options.max_turns += input.add_turns;
                if input.add_minutes > 0 {
                    self.deadline =
                        self.deadline.max(now()) + i64::from(input.add_minutes) * 60_000;
                }
                if self.used_turns >= self.options.max_turns || self.deadline <= now() {
                    return Err(Error::Conflict("extend the exhausted shared budget"));
                }
                self.paused = false;
            }
        }
        self.revision += 1;
        Ok(())
    }
}

impl Run {
    pub fn includes_child(&self, id: Uuid) -> bool {
        self.subtree
            .as_ref()
            .is_none_or(|s| s.children.contains(&id))
    }

    fn belongs_to(&self, group: Uuid) -> bool {
        self.subtree.as_ref().is_some_and(|s| s.id == group)
    }

    fn automated(&self) -> bool {
        self.goal.as_ref().is_some_and(GoalDrive::active)
            && (self.status == Status::Queued || self.status.is_active())
    }
}

impl Tree {
    // Only actual execution consumes a turn. Preparing workers hold a slot
    // until they either register or fail. A check retains the parallel
    // slot but never spends a turn. Human waits hold neither.
    pub(super) fn refresh_subtrees(&mut self) -> Result<()> {
        let mut roots = Vec::new();
        for task in self.nodes.values_mut() {
            task.subtree_wait = None;
            if task.subtree_goal.is_some() {
                roots.push(task.id);
            }
        }
        for root in roots {
            let group = self
                .get(root)?
                .subtree_goal
                .as_ref()
                .ok_or(Error::Missing)?;
            let mut pending = vec![];
            let mut waits = vec![];
            let mut busy = 0;
            let mut preparing = 0;
            let mut active = false;
            let at = now();
            for member in &group.members {
                let Some(t) = self.nodes.get(&member.task_id) else {
                    continue;
                };
                let run = &t.current;
                if !run.belongs_to(group.id) || !run.automated() {
                    continue;
                }
                active = true;
                if matches!(run.status, Status::Running | Status::Dispatching) {
                    busy += 1;
                    continue;
                }
                if run.goal_waiting() {
                    continue;
                }
                let phase = run.goal.as_ref().ok_or(Error::Missing)?.phase;
                if run.status == Status::Preparing {
                    preparing += 1;
                }
                let wait = if group.paused || group.stopped {
                    Some(SubtreeWait::Paused)
                } else if self.dispatchable(t).is_err() {
                    Some(SubtreeWait::Dependency)
                } else if self.spec(t)? != run.goal.as_ref().ok_or(Error::Missing)?.spec {
                    // Once a turn exists the single-goal controller owns
                    // scope confirmation. Let it pause the pending job.
                    (run.status != Status::Driving).then_some(SubtreeWait::ScopeChanged)
                } else if run.subtree.as_ref().is_some_and(|s| {
                    s.children.iter().any(|id| {
                        self.nodes.get(id).is_none_or(|child| {
                            child.archived_by.is_some() || child.parent_id != Some(t.id)
                        })
                    })
                }) {
                    Some(SubtreeWait::ScopeChanged)
                } else if run.subtree.as_ref().is_some_and(|s| {
                    s.role == SubtreeRole::Summary
                        && s.children
                            .iter()
                            .any(|id| self.nodes[id].status != TaskStatus::Done)
                }) {
                    Some(SubtreeWait::Children)
                } else if phase == GoalPhase::Checking {
                    busy += 1;
                    None
                } else if group.deadline <= at {
                    Some(SubtreeWait::TimeLimit)
                } else if group.used_turns >= group.options.max_turns {
                    Some(SubtreeWait::TurnLimit)
                } else {
                    if run.status != Status::Preparing {
                        pending.push((
                            phase != GoalPhase::ContinuePending,
                            std::cmp::Reverse(t.priority),
                            run.created_at,
                            t.sort_order,
                            t.id,
                        ));
                    }
                    None
                };
                if let Some(wait) = wait {
                    waits.push((t.id, wait));
                }
            }
            pending.sort_unstable();
            let capacity = group.options.max_parallel.saturating_sub(busy + preparing);
            let remaining = group
                .options
                .max_turns
                .saturating_sub(group.used_turns + preparing);
            let available = capacity.min(remaining) as usize;
            for &(_, _, _, _, id) in pending.iter().skip(available) {
                waits.push((id, SubtreeWait::Parallel));
            }
            let state = if group.stopped {
                SubtreeState::Stopped
            } else if !active {
                SubtreeState::Finished
            } else if group.paused {
                SubtreeState::Paused
            } else if busy + preparing > 0 || !pending.is_empty() && available > 0 {
                SubtreeState::Running
            } else if group.deadline <= at {
                SubtreeState::TimeLimit
            } else if group.used_turns >= group.options.max_turns {
                SubtreeState::TurnLimit
            } else {
                SubtreeState::Waiting
            };
            for (id, wait) in waits {
                self.nodes.get_mut(&id).ok_or(Error::Missing)?.subtree_wait = Some(wait);
            }
            self.nodes
                .get_mut(&root)
                .and_then(|t| t.subtree_goal.as_mut())
                .ok_or(Error::Missing)?
                .state = state;
        }
        Ok(())
    }

    // Called inside register_turn's transaction. The task has been removed
    // from nodes for mutation, so the root may be the task itself.
    pub(super) fn debit_subtree(&mut self, task: &mut Task) -> Result<Option<Uuid>> {
        let run = &task.current;
        let Some(assignment) = &run.subtree else {
            return Ok(None);
        };
        let root = run.dispatch_root_id.ok_or(Error::Missing)?;
        let group = if root == task.id {
            task.subtree_goal.as_mut()
        } else {
            self.nodes
                .get_mut(&root)
                .and_then(|t| t.subtree_goal.as_mut())
        }
        .ok_or(Error::Conflict("missing shared budget"))?;
        if group.paused || group.deadline <= now() || group.used_turns >= group.options.max_turns {
            return Err(Error::Deferred);
        }
        if group.id != assignment.id
            || group.stopped
            || !group.members.iter().any(|m| {
                m.task_id == task.id
                    && m.run_id == Some(run.id)
                    && m.harness_id == run.harness_id
                    && m.session_id == run.claimed_session_id
            })
        {
            return Err(Error::Conflict("subtree assignment is not ready"));
        }
        group.used_turns += 1;
        Ok((root != task.id).then_some(root))
    }
}

impl ControlPlane {
    pub(super) async fn control_subtree(&self, root: Uuid, input: SubtreeControl) -> Result<Task> {
        let mut cancel = Vec::new();
        let task = {
            let mut conn = self.store.db.lock().await;
            let mut tree = store::load(&conn).await?;
            store::project_access(&conn, tree.get(root)?).await?;
            let t = tree.nodes.get_mut(&root).ok_or(Error::Missing)?;
            t.require_unarchived()?;
            t.subtree_goal
                .as_mut()
                .ok_or(Error::Missing)?
                .control(&input)?;
            t.bump();
            let mut changed = HashSet::from([root]);
            if input.action == SubtreeAction::Stop {
                for task in tree.nodes.values_mut() {
                    let run = &task.current;
                    if !run.belongs_to(input.id) || !run.automated() {
                        continue;
                    }
                    if matches!(run.status, Status::Queued | Status::Preparing) {
                        // No prompt has been registered. Release the reservation
                        // so the user can dispatch the planned task again.
                        task.current = Run::planned();
                    } else {
                        if let Some(b) = &run.binding {
                            cancel.push((b.clone(), run.goal.as_ref().is_some_and(|g| g.owned)));
                        }
                        task.cancel()?;
                    }
                    if task.id != root {
                        task.bump();
                    }
                    changed.insert(task.id);
                }
            }
            tree.refresh()?;
            let tx = conn.transaction().await?;
            for id in changed {
                store::save(&tx, tree.get(id)?).await?;
            }
            tx.commit().await?;
            tree.take(root)?
        };
        self.schedule_changed.notify_one();
        for (b, owned) in cancel {
            self.acp
                .cancel_turn_if_current(&b.session_id, &b.turn_id.to_string())
                .await;
            if owned {
                let _ = self.acp.stop_idle_task_session(&b.session_id).await;
            }
        }
        Ok(task)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_budget_requires_more_time_and_never_resets_consumption() {
        let mut group = SubtreeGoal::new(SubtreeOptions {
            parent_mode: ParentMode::Rollup,
            max_turns: 7,
            window_minutes: 1,
            max_parallel: 2,
        })
        .unwrap();
        group.used_turns = 6;
        group.deadline = now() - 1;
        let mut extend = SubtreeControl {
            id: group.id,
            revision: group.revision,
            action: SubtreeAction::Resume,
            add_turns: 0,
            add_minutes: 0,
        };
        assert!(group.control(&extend).is_err());
        extend.add_minutes = 10;
        let before = now();
        group.control(&extend).unwrap();
        assert!(group.deadline >= before + 600_000);
        assert_eq!(group.used_turns, 6);
        assert!(group.control(&extend).is_err());
    }
}
