//! Goal decisions are explicit and independent of the ACP session lifetime.
use super::*;
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct GoalInput {
    // None only for snapshots predating project ownership.
    #[serde(default)]
    pub(super) project_id: Option<String>,
    objective: String,
    #[serde(default)]
    pub(super) constraints: Vec<String>,
    criteria: Vec<CriterionInput>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct CriterionInput {
    id: Uuid,
    description: String,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
struct Criterion {
    id: Uuid,
    description: String,
    revision: u64,
    accepted_at_version: Option<u64>,
}

#[derive(Debug, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum GoalStatus {
    Active,
    Paused,
    Closed,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub(crate) struct Goal {
    pub(super) id: Uuid,
    pub(super) original: GoalInput,
    status: GoalStatus,
    pub(super) version: u64,
    criteria: Vec<Criterion>,
    history: Vec<GoalRecord>,
    created_at: i64,
    pub(super) updated_at: i64,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
struct GoalRecord {
    version: u64,
    at: i64,
    reviewer: String,
    action: GoalAction,
    criterion_revision: Option<u64>,
    evidence_sha256: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct GoalCommand {
    version: u64,
    reviewer: String,
    pub(super) action: GoalAction,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum GoalAction {
    Pause,
    Resume,
    Close,
    Revise {
        criterion_id: Uuid,
        description: String,
    },
    Accept {
        criterion_id: Uuid,
        task_id: Uuid,
        run_id: Uuid,
        note: String,
    },
}

impl Goal {
    pub(super) fn references_task(&self, id: Uuid) -> bool {
        self.history
            .iter()
            .any(|entry| matches!(entry.action, GoalAction::Accept{task_id,..} if task_id==id))
    }

    pub(super) fn agent_context(&self) -> serde_json::Value {
        serde_json::json!({
            "project_id": self.original.project_id, "goal_id": self.id, "version": self.version,
            "objective": self.original.objective, "status": self.status,
            "criteria": self.criteria, "constraints": self.original.constraints,
        })
    }

    pub(super) fn from_agent(
        project_id: String,
        id: Uuid,
        objective: String,
        constraints: Vec<String>,
        descriptions: Vec<String>,
    ) -> GoalInput {
        // Stable criterion IDs make a repeated goal creation idempotent.
        let criteria = descriptions
            .into_iter()
            .enumerate()
            .map(|(i, description)| CriterionInput {
                id: Uuid::from_u128(id.as_u128() ^ (i as u128 + 1)),
                description,
            })
            .collect();
        GoalInput {
            project_id: Some(project_id),
            objective,
            constraints,
            criteria,
        }
    }

    pub(super) fn new(id: Uuid, original: GoalInput) -> Result<Self> {
        let mut ids = HashSet::new();
        if original.objective.trim().is_empty()
            || original.criteria.is_empty()
            || original
                .criteria
                .iter()
                .any(|c| c.description.trim().is_empty() || !ids.insert(c.id))
        {
            return Err(Error::Invalid(
                "provide an objective and nonempty criteria with unique IDs",
            ));
        }
        let criteria = original
            .criteria
            .iter()
            .map(|c| Criterion {
                id: c.id,
                description: c.description.clone(),
                revision: 1,
                accepted_at_version: None,
            })
            .collect();
        let time = now();
        Ok(Self {
            id,
            original,
            criteria,
            history: vec![],
            status: GoalStatus::Active,
            version: 1,
            created_at: time,
            updated_at: time,
        })
    }

    pub(super) fn require_active(&self) -> Result<()> {
        if self.status != GoalStatus::Active {
            return Err(Error::Conflict("goal is paused or closed"));
        }
        Ok(())
    }

    fn criterion(&mut self, id: Uuid) -> Result<&mut Criterion> {
        self.criteria
            .iter_mut()
            .find(|c| c.id == id)
            .ok_or(Error::Conflict("unknown criterion"))
    }

    pub(super) fn apply(&mut self, command: GoalCommand, source: Option<&Task>) -> Result<()> {
        if self.version != command.version || self.status == GoalStatus::Closed {
            return Err(Error::Conflict("stale goal version or closed goal"));
        }
        if command.reviewer.trim().is_empty() {
            return Err(Error::Invalid("reviewer is required"));
        }
        let version = self.version + 1;
        let mut evidence_sha256 = None;
        let mut criterion_revision = None;
        match &command.action {
            GoalAction::Pause => {
                self.require_active()?;
                self.status = GoalStatus::Paused;
            }
            GoalAction::Resume => {
                if self.status != GoalStatus::Paused {
                    return Err(Error::Conflict("goal is not paused"));
                }
                self.status = GoalStatus::Active;
            }
            GoalAction::Close => {
                self.require_active()?;
                if self
                    .criteria
                    .iter()
                    .any(|c| c.accepted_at_version.is_none())
                {
                    return Err(Error::Conflict("outstanding acceptance criteria"));
                }
                self.status = GoalStatus::Closed;
            }
            GoalAction::Revise {
                criterion_id,
                description,
            } => {
                let criterion = self.criterion(*criterion_id)?;
                if description.trim().is_empty() || criterion.description == *description {
                    return Err(Error::Invalid("provide a changed, nonempty description"));
                }
                criterion.description.clone_from(description);
                criterion.revision += 1;
                criterion_revision = Some(criterion.revision);
                criterion.accepted_at_version = None;
            }
            GoalAction::Accept {
                criterion_id,
                task_id,
                run_id,
                note,
            } => {
                if note.trim().is_empty() {
                    return Err(Error::Invalid(
                        "explain how the evidence meets this criterion",
                    ));
                }
                let task = source.ok_or(Error::Missing)?;
                if task.id != *task_id
                    || task.input.goal_id != Some(self.id)
                    || task.current.id != *run_id
                {
                    return Err(Error::Conflict("evidence must belong to this goal and run"));
                }
                evidence_sha256 = Some(task.accepted_digest()?);
                let criterion = self.criterion(*criterion_id)?;
                if criterion.accepted_at_version.is_some() {
                    return Err(Error::Conflict("criterion already accepted"));
                }
                criterion.accepted_at_version = Some(version);
                criterion_revision = Some(criterion.revision);
            }
        }
        self.version = version;
        self.updated_at = now();
        self.history.push(GoalRecord {
            version,
            at: self.updated_at,
            reviewer: command.reviewer,
            action: command.action,
            criterion_revision,
            evidence_sha256,
        });
        Ok(())
    }
}
