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
    version: u64,
    // Older clients send this field. The HTTP handler always replaces it
    // with the authenticated actor before applying the operation.
    #[serde(default)]
    #[schema(ignore)]
    pub(super) reviewer: String,
    pub(super) decision: Decision,
    note: String,
    pub(super) evidence: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub(super) struct TaskReview {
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

pub(super) fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

impl Task {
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
        if input.reviewer.trim().is_empty() || input.note.trim().is_empty() {
            return Err(Error::Invalid("reviewer and review note are required"));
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
        }
        self.current.review = Some(TaskReview {
            at: now(),
            reviewer: input.reviewer,
            decision: input.decision,
            note: input.note,
            evidence,
            evidence_sha256,
        });
        Ok(())
    }

    pub(super) fn accepted_digest(&self) -> Result<String> {
        if let Some(review) = &self.current.review
            && matches!(review.decision, Decision::Accept)
            && let Some(snapshot) = &review.evidence
            && let Some(hash) = &review.evidence_sha256
            && digest(snapshot) == *hash
        {
            return Ok(hash.clone());
        }
        Err(Error::Conflict(
            "accepted task evidence is missing or has changed",
        ))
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
