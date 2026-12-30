//! Durable, manual and one-shot scheduled work. Each attempt can span multiple ACP turns.
mod agent;
pub(crate) mod api;
mod diffs;
mod dispatch;
mod goal;
mod plans;
mod projects;
mod review;
mod scheduler;
mod session;
mod store;
mod subtree;
mod tree;
mod turns;
mod worker;

use std::sync::Arc;

use acp::AcpManager;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use acp::{TaskExecutionMode, TaskExecutionPolicy};
pub(crate) use api::routes;
use dispatch::{DispatchRequest, DispatchResult};
use goal::*;
use plans::*;
use review::*;
use store::Store;
use subtree::*;
use tree::*;
use turns::*;

pub(crate) struct ControlPlane {
    store: Store,
    acp: Arc<AcpManager>,
    shutdown: CancellationToken,
    // Serialize project binding with workspace archive/delete across the two stores.
    pub(crate) project_binding: tokio::sync::Mutex<()>,
    pub(crate) draining: tokio::sync::RwLock<bool>,
    work_gate: tokio::sync::Mutex<()>,
    jobs: std::sync::Mutex<std::collections::HashSet<(Uuid, Uuid)>>,
    turn_settled: tokio::sync::Notify,
    schedule_changed: Arc<tokio::sync::Notify>,
}

impl ControlPlane {
    pub(crate) async fn set_draining(&self, enabled: bool) {
        *self.draining.write().await = enabled;
        self.schedule_changed.notify_one();
    }

    pub(crate) async fn pending_work(&self) -> Result<usize> {
        let active = self
            .store
            .list(false)
            .await?
            .into_iter()
            .filter(|t| {
                t.current.status.is_unresolved()
                    || t.discussions.iter().any(|d| d.status == Status::Running)
            })
            .count();
        Ok(active + self.jobs.lock().unwrap().len())
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum Error {
    #[error("{0}")]
    Invalid(&'static str),
    #[error("task not found")]
    Missing,
    #[error("{0}")]
    Conflict(&'static str),
    #[error("subtree assignment is not ready")]
    Deferred,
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

/// Immutable creation request, used for replay detection even after edits or moves.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(default, deny_unknown_fields)]
#[schema(as = ControlPlaneInput)]
pub(crate) struct Input {
    project_id: Option<String>,
    parent_id: Option<Uuid>,
    title: String,
    description: String,
    constraints: Vec<String>,
    priority: i32,
    sort_order: Option<i64>,
    /// Wait for all preceding unarchived siblings in this project.
    ordered: bool,
    depends_on: Vec<Uuid>,
    workspace_id: String,
    harness_id: String,
    await_claim: bool,
    when_ready: bool,
    scheduled_at: Option<i64>,
    allowed_harness_ids: Vec<String>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum TaskAttention {
    Review,
    Plan,
    Goal,
    ChangesRequested,
    Reconciliation,
    Failure,
    MissedSchedule,
    Permission,
    Question,
}

impl Task {
    async fn attention(&self, acp: &acp::AcpManager) -> Option<TaskAttention> {
        if self.archived_by.is_some()
            || matches!(self.status, TaskStatus::Done | TaskStatus::Cancelled)
        {
            return None;
        }
        if self.plan.as_ref().is_some_and(PlanSummary::needs_decision) {
            return Some(TaskAttention::Plan);
        }
        if self.current.goal_waiting()
            || self.subtree_wait == Some(SubtreeWait::ScopeChanged)
            || self
                .subtree_goal
                .as_ref()
                .is_some_and(SubtreeGoal::needs_attention)
                && self.status != TaskStatus::InReview
                && !matches!(self.current.status, Status::Running | Status::Dispatching)
        {
            return Some(TaskAttention::Goal);
        }
        match self.current.status {
            Status::NeedsConfirmation => Some(TaskAttention::MissedSchedule),
            Status::Unknown => Some(TaskAttention::Reconciliation),
            Status::Failed | Status::Abandoned => Some(TaskAttention::Failure),
            Status::Succeeded if self.current.returned() => Some(TaskAttention::ChangesRequested),
            Status::Dispatching | Status::Running if self.current.cancel_requested_at.is_none() => {
                let binding = self.current.binding.as_ref()?;
                let pending = acp
                    .pending_for_turn(&binding.session_id, &binding.turn_id.to_string())
                    .await;
                if pending.iter().any(|request| request.question.is_none()) {
                    Some(TaskAttention::Permission)
                } else if !pending.is_empty() {
                    Some(TaskAttention::Question)
                } else {
                    None
                }
            }
            _ if self.status == TaskStatus::InReview => Some(TaskAttention::Review),
            _ => None,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = ControlPlaneTask)]
pub(crate) struct Task {
    id: Uuid,
    project_id: String,
    parent_id: Option<Uuid>,
    title: String,
    description: String,
    priority: i32,
    sort_order: i64,
    #[serde(default)]
    ordered: bool,
    /// First unfinished predecessor of this task or its parent branch.
    /// Recomputed from the current tree, never treated as an explicit link.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    order_blocked_by: Option<Uuid>,
    depends_on: Vec<Uuid>,
    constraints: Vec<String>,
    decisions: Vec<Record>,
    /// Root of the archive operation, preserving independently archived branches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    archived_by: Option<Uuid>,
    paused: bool,
    // Explicit completion. Review-based completion is derived by Tree::refresh.
    completed: bool,
    // An earlier approval cannot cover work added after completion.
    #[serde(default)]
    reopened: bool,
    cancelled: bool,
    /// Computed for task queries only. Live ACP requests are never persisted.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    attention: Option<TaskAttention>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subtree_goal: Option<SubtreeGoal>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    subtree_wait: Option<SubtreeWait>,
    input: Input,
    version: u64,
    created_at: i64,
    updated_at: i64,
    status: TaskStatus,
    #[serde(default)]
    progress: Progress,
    #[serde(default = "Run::planned", skip_serializing_if = "Run::is_planned")]
    current: Run,
    history: Vec<Run>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plan: Option<PlanSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    discussions: Vec<TaskDiscussion>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ControlPlaneTaskStatus)]
enum TaskStatus {
    Todo,
    InProgress,
    Blocked,
    InReview,
    Done,
    Cancelled,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ControlPlaneStatus)]
enum Status {
    Planned,
    AwaitingClaim,
    Queued,
    Scheduled,
    NeedsConfirmation,
    Preparing,
    Dispatching,
    Running,
    Driving,
    Succeeded,
    Failed,
    Cancelled,
    Unknown,
    Abandoned,
}

impl Status {
    fn is_active(self) -> bool {
        matches!(
            self,
            Self::Preparing | Self::Dispatching | Self::Running | Self::Driving
        )
    }

    fn is_unresolved(self) -> bool {
        // An unknown outcome still reserves the binding for reconciliation,
        // but its idle ACP process can be released.
        self.is_active() || self == Self::Unknown
    }
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = ControlPlaneRun)]
struct Run {
    id: Uuid,
    attempt: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    execution_policy: Option<TaskExecutionPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    goal: Option<GoalDrive>,
    status: Status,
    created_at: i64,
    finished_at: Option<i64>,
    cancel_requested_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claimed_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    dispatch_root_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subtree: Option<SubtreeAssignment>,
    /// Most recent turn, used for live operations only while the run is active.
    binding: Option<Binding>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    turns: Vec<TaskTurn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    candidate_turn_id: Option<Uuid>,
    model: Option<String>,
    harness_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    task_context: Option<serde_json::Value>,
    #[serde(default)]
    scheduled_at: Option<i64>,
    context: Option<Checkpoint>,
    checkpoint: Option<Checkpoint>,
    review: Option<TaskReview>,
    result: Option<ExecutionResult>,
    reconciliation: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = ControlPlaneBinding)]
struct Binding {
    session_id: String,
    turn_id: Uuid,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = ControlPlaneExecutionResult)]
struct ExecutionResult {
    stop_reason: Option<String>,
    error: Option<String>,
    assistant_text: String,
    touched_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    diff_turn_id: Option<Uuid>,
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
    fn reserved_session(&self) -> Option<&str> {
        if self.status != Status::Queued && !self.status.is_unresolved() {
            return None;
        }
        self.claimed_session_id
            .as_deref()
            .or_else(|| self.binding.as_ref().map(|b| b.session_id.as_str()))
    }

    fn planned() -> Self {
        Self {
            id: Uuid::nil(),
            created_at: 0,
            status: Status::Planned,
            attempt: 0,
            execution_policy: None,
            goal: None,
            finished_at: None,
            cancel_requested_at: None,
            claimed_session_id: None,
            dispatch_root_id: None,
            subtree: None,
            binding: None,
            turns: vec![],
            candidate_turn_id: None,
            model: None,
            harness_id: None,
            task_context: None,
            scheduled_at: None,
            context: None,
            checkpoint: None,
            review: None,
            result: None,
            reconciliation: None,
        }
    }

    fn is_planned(&self) -> bool {
        self.status == Status::Planned
    }

    fn new(attempt: usize) -> Self {
        Self {
            id: Uuid::new_v4(),
            attempt,
            status: Status::Preparing,
            created_at: now(),
            ..Self::planned()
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
        self.stop_goal();
        self.finished_at = (status != Status::Unknown).then(now);
        self.result = Some(result);
        Ok(())
    }
}

impl Task {
    fn new(id: Uuid, input: Input) -> Result<Self> {
        let time = now();
        let current = if input.harness_id.is_empty() && !input.await_claim {
            Run::planned()
        } else {
            Run::reserve(
                input.harness_id.clone(),
                input.await_claim,
                input.when_ready,
                input.scheduled_at,
            )
        };
        Ok(Self {
            id,
            project_id: input
                .project_id
                .clone()
                .ok_or(Error::Invalid("project_id or parent_id is required"))?,
            parent_id: input.parent_id,
            title: input.title.clone(),
            description: input.description.clone(),
            constraints: input.constraints.clone(),
            priority: input.priority,
            sort_order: input.sort_order.unwrap_or(time),
            ordered: input.ordered,
            order_blocked_by: None,
            depends_on: input.depends_on.clone(),
            decisions: vec![],
            archived_by: None,
            paused: false,
            completed: false,
            reopened: false,
            cancelled: false,
            attention: None,
            subtree_goal: None,
            subtree_wait: None,
            input,
            version: 1,
            status: TaskStatus::Todo,
            progress: Progress::default(),
            created_at: time,
            updated_at: time,
            current,
            history: vec![],
            plan: None,
            discussions: vec![],
        })
    }

    fn retry(&mut self) -> Result<()> {
        if !matches!(
            self.current.status,
            Status::Failed | Status::Cancelled | Status::Abandoned
        ) {
            return Err(Error::Conflict("run is not eligible for retry"));
        }
        let mut next = Run::new(self.current.attempt + 1);
        // Cancelling an open claim before any session took it leaves no
        // harness to retry. Re-open the claim instead of starting a process.
        if self.current.harness_id.is_none() && self.input.harness_id.is_empty() {
            next.status = Status::AwaitingClaim;
        }
        next.harness_id.clone_from(&self.current.harness_id);
        next.context.clone_from(&self.current.context);
        self.history
            .push(std::mem::replace(&mut self.current, next));
        Ok(())
    }

    fn cancel(&mut self) -> Result<()> {
        let run = &mut self.current;
        match run.status {
            Status::Driving
            | Status::AwaitingClaim
            | Status::Queued
            | Status::Scheduled
            | Status::NeedsConfirmation => {
                let time = now();
                run.cancel_requested_at = Some(time);
                run.finished_at = Some(time);
                run.status = Status::Cancelled;
                run.stop_goal();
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
