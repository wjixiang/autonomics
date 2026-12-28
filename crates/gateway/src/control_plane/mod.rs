//! Durable, manual and one-shot scheduled work. An ACP turn is one attempt, never
//! authoritative evidence of user acceptance.
mod agent;
pub(crate) mod api;
mod goals;
mod inbox;
mod projects;
mod review;
mod scheduler;
mod session;
mod store;
mod worker;

use std::sync::Arc;

use acp::AcpManager;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub(crate) use api::routes;
use goals::*;
use inbox::*;
use review::*;
use store::Store;

pub(crate) struct ControlPlane {
    store: Store,
    acp: Arc<AcpManager>,
    shutdown: CancellationToken,
    // Serialize project binding with workspace archive/delete across the two stores.
    pub(crate) project_binding: tokio::sync::Mutex<()>,
    work_gate: tokio::sync::Mutex<()>,
    schedule_changed: Arc<tokio::sync::Notify>,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum Error {
    #[error("provide a nonempty objective and harness IDs without surrounding whitespace")]
    InvalidInput,
    #[error("{0}")]
    Invalid(&'static str),
    #[error("goal not found")]
    MissingGoal,
    #[error("task not found")]
    Missing,
    #[error("{0}")]
    Conflict(&'static str),
    #[error("session binding cleanup: {0}")]
    Session(#[from] acp::AcpError),
    #[error("task storage: {0}")]
    Database(#[from] turso::Error),
    #[error("task snapshot: {0}")]
    Snapshot(#[from] serde_json::Error),
}

type Result<T> = std::result::Result<T, Error>;

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ControlPlaneInput)]
pub(crate) struct Input {
    objective: String,
    #[serde(default)]
    workspace_id: String,
    harness_id: String,
    goal_id: Option<Uuid>,
    #[serde(default)]
    await_claim: bool,
    scheduled_at: Option<i64>,
    #[serde(default)]
    allowed_harness_ids: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = ControlPlaneTask)]
pub(crate) struct Task {
    id: Uuid,
    input: Input,
    #[serde(default)]
    goal_constraints: Vec<String>,
    #[serde(default)]
    version: u64,
    created_at: i64,
    updated_at: i64,
    status: TaskStatus,
    current: Run,
    history: Vec<Run>,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ControlPlaneTaskStatus)]
enum TaskStatus {
    AwaitingClaim,
    Scheduled,
    NeedsConfirmation,
    Executing,
    NeedsReview,
    Accepted,
    ChangesRequested,
    NeedsReconciliation,
    Failed,
    Cancelled,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ControlPlaneStatus)]
enum Status {
    AwaitingClaim,
    Scheduled,
    NeedsConfirmation,
    Preparing,
    Dispatching,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Unknown,
    Abandoned,
}

impl Status {
    fn occupies_workspace(self) -> bool {
        matches!(
            self,
            Self::Preparing | Self::Dispatching | Self::Running | Self::Unknown
        )
    }
}

impl From<Status> for TaskStatus {
    fn from(status: Status) -> Self {
        match status {
            Status::AwaitingClaim => Self::AwaitingClaim,
            Status::Scheduled => Self::Scheduled,
            Status::NeedsConfirmation => Self::NeedsConfirmation,
            Status::Preparing | Status::Dispatching | Status::Running => Self::Executing,
            Status::Succeeded => Self::NeedsReview,
            Status::Unknown => Self::NeedsReconciliation,
            Status::Failed | Status::Abandoned => Self::Failed,
            Status::Cancelled => Self::Cancelled,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = ControlPlaneRun)]
struct Run {
    id: Uuid,
    attempt: usize,
    status: Status,
    created_at: i64,
    finished_at: Option<i64>,
    cancel_requested_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claimed_session_id: Option<String>,
    binding: Option<Binding>,
    model: Option<String>,
    harness_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    goal_context: Option<serde_json::Value>,
    context: Option<Checkpoint>,
    checkpoint: Option<Checkpoint>,
    review: Option<TaskReview>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    read_items: Vec<String>,
    result: Option<ExecutionResult>,
    reconciliation: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = ControlPlaneBinding)]
struct Binding {
    session_id: String,
    turn_id: Uuid,
}

#[derive(Debug, Default, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = ControlPlaneExecutionResult)]
struct ExecutionResult {
    stop_reason: Option<String>,
    error: Option<String>,
    assistant_text: String,
    touched_paths: Vec<String>,
    usage: Option<acp::UsageInfo>,
}

impl ExecutionResult {
    fn error(message: impl ToString) -> Self {
        Self {
            error: Some(message.to_string()),
            ..Self::default()
        }
    }

    fn status(&self) -> Status {
        match self.stop_reason.as_deref() {
            Some("end_turn") if self.error.is_none() => Status::Succeeded,
            Some("cancelled") if self.error.is_none() => Status::Cancelled,
            Some("error" | "max_tokens" | "max_turn_requests" | "refusal") => Status::Failed,
            _ => Status::Unknown,
        }
    }
}

impl Run {
    fn new(attempt: usize) -> Self {
        Self {
            id: Uuid::new_v4(),
            attempt,
            status: Status::Preparing,
            created_at: now(),
            finished_at: None,
            cancel_requested_at: None,
            claimed_session_id: None,
            binding: None,
            model: None,
            harness_id: None,
            goal_context: None,
            context: None,
            checkpoint: None,
            review: None,
            read_items: vec![],
            result: None,
            reconciliation: None,
        }
    }

    fn finish(&mut self, status: Status, result: ExecutionResult) -> Result<()> {
        if !matches!(
            self.status,
            Status::Preparing | Status::Dispatching | Status::Running
        ) {
            return Err(Error::Conflict("run already settled"));
        }
        self.status = status;
        self.finished_at = (status != Status::Unknown).then(now);
        self.result = Some(result);
        Ok(())
    }
}

impl Task {
    fn new(id: Uuid, input: Input) -> Self {
        let mut current = Run::new(1);
        current.harness_id = Some(input.harness_id.clone());
        if input.await_claim {
            current.status = Status::AwaitingClaim;
        } else if input.scheduled_at.is_some() {
            current.status = Status::Scheduled;
        }
        Self {
            id,
            input,
            version: 1,
            goal_constraints: vec![],
            status: current.task_status(),
            created_at: current.created_at,
            updated_at: current.created_at,
            current,
            history: vec![],
        }
    }

    fn retry(&mut self) -> Result<()> {
        if !matches!(
            self.current.status,
            Status::Failed | Status::Cancelled | Status::Abandoned
        ) {
            return Err(Error::Conflict("run is not eligible for retry"));
        }
        let mut next = Run::new(self.current.attempt + 1);
        next.harness_id.clone_from(&self.current.harness_id);
        next.context.clone_from(&self.current.context);
        self.history
            .push(std::mem::replace(&mut self.current, next));
        Ok(())
    }

    fn cancel(&mut self) -> Result<()> {
        let run = &mut self.current;
        match run.status {
            Status::AwaitingClaim | Status::Scheduled | Status::NeedsConfirmation => {
                let time = now();
                run.cancel_requested_at = Some(time);
                run.finished_at = Some(time);
                run.status = Status::Cancelled;
                Ok(())
            }
            Status::Preparing => {
                run.cancel_requested_at = Some(now());
                run.finish(Status::Cancelled, ExecutionResult::default())
            }
            Status::Dispatching | Status::Running => {
                run.cancel_requested_at.get_or_insert_with(now);
                Ok(())
            }
            Status::Cancelled => Ok(()),
            _ => Err(Error::Conflict("run cannot be cancelled")),
        }
    }
}
