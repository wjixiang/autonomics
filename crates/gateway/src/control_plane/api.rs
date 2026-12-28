use super::projects::ProjectCatalog;
use super::*;
use crate::server::{GatewayError, GatewayState};
use axum::response::{IntoResponse, Response};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, post},
};

pub(crate) fn routes() -> Router<GatewayState> {
    Router::new()
        .route("/acp/sessions/{id}/work", axum::routing::put(bind_goal))
        .route("/acp/sessions/{id}/claim", post(claim_task))
        .route("/projects", get(list_projects).put(save_projects))
        .route("/inbox", get(list_inbox))
        .route("/inbox/{id}/{run}/read", axum::routing::put(read_inbox))
        .route("/inbox/{id}/{run}/decision", post(decide_inbox))
        .route("/tasks/{id}/runs/{run}/confirm", post(confirm_schedule))
        .route("/goals", get(list_goals))
        .route(
            "/goals/{id}",
            get(detail_goal).put(create_goal).delete(delete_goal),
        )
        .route("/goals/{id}/actions", post(goal_action))
        .route("/tasks/{id}/runs/{run}/review", post(review_task))
        .route(
            "/tasks/{id}/runs/{run}/checkpoint",
            axum::routing::put(save_checkpoint),
        )
        .route("/tasks/{id}/runs/{run}/continue", post(continue_task))
        .route("/tasks", get(list_tasks))
        .route(
            "/tasks/{id}",
            get(detail_task).put(create_task).delete(delete_task),
        )
        .route("/tasks/{id}/runs/{run}/cancel", post(cancel_task))
        .route("/tasks/{id}/runs/{run}/retry", post(retry_task))
        .route("/tasks/{id}/runs/{run}/reconcile", post(reconcile_task))
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let code = match self {
            Error::InvalidInput | Error::Invalid(_) => StatusCode::BAD_REQUEST,
            Error::Missing | Error::MissingGoal => StatusCode::NOT_FOUND,
            Error::Conflict(_) => StatusCode::CONFLICT,
            _ => {
                tracing::error!(%self, "task request failed");
                return GatewayError::Status(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "task storage unavailable".into(),
                )
                .into_response();
            }
        };
        GatewayError::Status(code, self.to_string()).into_response()
    }
}

#[utoipa::path(
    put, path = "/api/v1/tasks/{id}", tag = "tasks",
    request_body = Input,
    responses((status = 200, body = Task))
)]
pub(crate) async fn create_task(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Json(input): Json<Input>,
) -> Result<Json<Task>> {
    if input.goal_id.is_none() {
        return Err(Error::Invalid("goal_id is required"));
    }
    if input.objective.trim().is_empty()
        || input.harness_id.trim().is_empty()
        || input
            .allowed_harness_ids
            .iter()
            .any(|id| id.trim().is_empty() || id.trim() != id)
        || input.harness_id.trim() != input.harness_id
        || input.workspace_id.trim() != input.workspace_id
    {
        return Err(Error::InvalidInput);
    }
    Ok(Json(state.tasks.submit(id, input).await?))
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct ProjectFilter {
    project_id: Option<String>,
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct TaskFilter {
    project_id: Option<String>,
    goal_id: Option<Uuid>,
}

#[utoipa::path(
    get, path = "/api/v1/tasks", tag = "tasks",
    params(TaskFilter),
    responses((status = 200, body = Vec<Task>))
)]
pub(crate) async fn list_tasks(
    State(state): State<GatewayState>,
    Query(filter): Query<TaskFilter>,
) -> Result<Json<Vec<Task>>> {
    let mut tasks = state
        .tasks
        .store
        .scoped_tasks(filter.project_id.as_deref())
        .await?;
    if let Some(id) = filter.goal_id {
        tasks.retain(|task| task.input.goal_id == Some(id));
    }
    Ok(Json(tasks))
}

#[utoipa::path(
    get, path = "/api/v1/tasks/{id}", tag = "tasks",
    responses((status = 200, body = Task))
)]
pub(crate) async fn detail_task(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
) -> Result<Json<Task>> {
    Ok(Json(state.tasks.store.get(id).await?))
}

#[utoipa::path(
    post, path = "/api/v1/tasks/{id}/runs/{run}/cancel", tag = "tasks",
    responses((status = 200, body = Task))
)]
pub(crate) async fn cancel_task(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
) -> Result<Json<Task>> {
    let task = state.tasks.store.change(id, run, Task::cancel).await?;
    if let Some(binding) = &task.current.binding {
        state
            .acp
            .cancel_turn_if_current(&binding.session_id, &binding.turn_id.to_string())
            .await;
    }
    Ok(Json(task))
}

#[utoipa::path(
    post, path = "/api/v1/tasks/{id}/runs/{run}/retry", tag = "tasks",
    responses((status = 200, body = Task))
)]
pub(crate) async fn retry_task(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
) -> Result<Json<Task>> {
    let task = state.tasks.store.change(id, run, Task::retry).await?;
    state.tasks.spawn(&task);
    Ok(Json(task))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[schema(as = RunReconciliation)]
pub(crate) struct Resolution {
    confirmed_stopped: bool,
    note: String,
}

#[utoipa::path(
    post, path = "/api/v1/tasks/{id}/runs/{run}/reconcile", tag = "tasks",
    request_body = Resolution,
    responses((status = 200, body = Task))
)]
pub(crate) async fn reconcile_task(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Json(resolution): Json<Resolution>,
) -> Result<Json<Task>> {
    let task = state
        .tasks
        .store
        .change(id, run, |task| {
            if task.current.status != Status::Unknown
                || !resolution.confirmed_stopped
                || resolution.note.trim().is_empty()
            {
                return Err(Error::Conflict(
                    "an unknown run requires confirmation of shutdown and a reconciliation note",
                ));
            }
            task.current.reconciliation = Some(resolution.note);
            task.current.status = Status::Abandoned;
            task.current.finished_at = Some(now());
            Ok(())
        })
        .await?;
    Ok(Json(task))
}

#[utoipa::path(
    put, path="/api/v1/goals/{id}", tag="goals",
    request_body=GoalInput, responses((status=200,body=Goal))
)]
pub(crate) async fn create_goal(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Json(input): Json<GoalInput>,
) -> Result<Json<Goal>> {
    Ok(Json(state.tasks.store.create_goal(id, input).await?))
}

#[utoipa::path(
    get, path="/api/v1/goals", tag="goals", params(ProjectFilter), responses((status=200,body=Vec<Goal>))
)]
pub(crate) async fn list_goals(
    State(state): State<GatewayState>,
    Query(filter): Query<ProjectFilter>,
) -> Result<Json<Vec<Goal>>> {
    let mut goals = state.tasks.store.goals().await?;
    if let Some(project) = filter.project_id {
        goals.retain(|g| g.original.project_id.as_deref().unwrap_or("global") == project);
    }
    Ok(Json(goals))
}

#[utoipa::path(
    get, path="/api/v1/goals/{id}", tag="goals", responses((status=200,body=Goal))
)]
pub(crate) async fn detail_goal(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
) -> Result<Json<Goal>> {
    Ok(Json(state.tasks.store.goal(id).await?))
}

#[utoipa::path(
    post, path="/api/v1/goals/{id}/actions", tag="goals",
    request_body=GoalCommand, responses((status=200,body=Goal))
)]
pub(crate) async fn goal_action(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Json(command): Json<GoalCommand>,
) -> Result<Json<Goal>> {
    Ok(Json(state.tasks.store.command(id, command).await?))
}

#[utoipa::path(
    post, path="/api/v1/tasks/{id}/runs/{run}/review", tag="tasks",
    request_body=ReviewInput, responses((status=200,body=Task))
)]
pub(crate) async fn review_task(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Json(review): Json<ReviewInput>,
) -> Result<Json<Task>> {
    Ok(Json(
        state
            .tasks
            .store
            .change(id, run, |task| task.review(review))
            .await?,
    ))
}

#[utoipa::path(
    put, path="/api/v1/tasks/{id}/runs/{run}/checkpoint", tag="tasks",
    request_body=SaveCheckpoint, responses((status=200,body=Task))
)]
pub(crate) async fn save_checkpoint(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Json(request): Json<SaveCheckpoint>,
) -> Result<Json<Task>> {
    Ok(Json(
        state
            .tasks
            .store
            .change(id, run, |task| task.save_checkpoint(request))
            .await?,
    ))
}

#[utoipa::path(
    post, path="/api/v1/tasks/{id}/runs/{run}/continue", tag="tasks",
    request_body=ContinueInput, responses((status=200,body=Task))
)]
pub(crate) async fn continue_task(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Json(request): Json<ContinueInput>,
) -> Result<Json<Task>> {
    let task = state
        .tasks
        .store
        .change(id, run, |task| task.continue_run(request))
        .await?;
    state.tasks.spawn(&task);
    Ok(Json(task))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ConfirmSchedule {
    version: u64,
}

/// Explicitly run a one-shot task that became due while the gateway was offline.
#[utoipa::path(
    post,path="/api/v1/tasks/{id}/runs/{run}/confirm",tag="tasks",
    request_body=ConfirmSchedule,responses((status=200,body=Task),(status=409))
)]
pub(crate) async fn confirm_schedule(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Json(input): Json<ConfirmSchedule>,
) -> Result<Json<Task>> {
    let task = state
        .tasks
        .store
        .change(id, run, |task| {
            task.check_version(input.version)?;
            if task.current.status != Status::NeedsConfirmation {
                return Err(Error::Conflict("no missed schedule to confirm"));
            }
            task.current.status = Status::Preparing;
            Ok(())
        })
        .await?;
    state.tasks.spawn(&task);
    Ok(Json(task))
}

#[utoipa::path(get,path="/api/v1/inbox",tag="inbox",params(ProjectFilter),responses((status=200,body=Vec<InboxItem>)))]
pub(crate) async fn list_inbox(
    State(state): State<GatewayState>,
    Query(filter): Query<ProjectFilter>,
) -> Result<Json<Vec<InboxItem>>> {
    Ok(Json(state.tasks.inbox(filter.project_id.as_deref()).await?))
}

#[utoipa::path(put,path="/api/v1/inbox/{id}/{run}/read",tag="inbox",
    request_body=InboxRead,responses((status=204),(status=409)))]
pub(crate) async fn read_inbox(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Json(input): Json<InboxRead>,
) -> Result<StatusCode> {
    state.tasks.mark_read(id, run, input).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post,path="/api/v1/inbox/{id}/{run}/decision",tag="inbox",
    request_body=InboxDecision,responses((status=204),(status=400),(status=409)))]
pub(crate) async fn decide_inbox(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Json(input): Json<InboxDecision>,
) -> Result<StatusCode> {
    state.tasks.decide(id, run, input).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/projects", tag = "projects",
    responses((status = 200, body = ProjectCatalog)))]
pub(crate) async fn list_projects(
    State(state): State<GatewayState>,
) -> Result<Json<ProjectCatalog>> {
    Ok(Json(state.tasks.store.projects(&state.acp).await?))
}

#[utoipa::path(put, path = "/api/v1/projects", tag = "projects",
    request_body = ProjectCatalog,
    responses((status = 200, body = ProjectCatalog), (status = 400, description = "Invalid project"),
        (status = 409, description = "Reload projects and reapply changes")))]
pub(crate) async fn save_projects(
    State(state): State<GatewayState>,
    Json(catalog): Json<ProjectCatalog>,
) -> Result<Json<ProjectCatalog>> {
    let _binding = state.tasks.project_binding.lock().await;
    Ok(Json(
        state.tasks.store.save_projects(catalog, &state.acp).await?,
    ))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionGoal {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    goal_id: Option<Uuid>,
}

#[utoipa::path(put,path="/api/v1/acp/sessions/{id}/work",tag="tasks",request_body=SessionGoal,responses((status=204)))]
pub(crate) async fn bind_goal(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(body): Json<SessionGoal>,
) -> Result<StatusCode> {
    state.tasks.bind_goal(&id, body.goal_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionClaim {
    task_id: Uuid,
    run_id: Uuid,
    version: u64,
}

#[utoipa::path(post,path="/api/v1/acp/sessions/{id}/claim",tag="tasks",request_body=SessionClaim,responses((status=200,body=Task)))]
pub(crate) async fn claim_task(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(body): Json<SessionClaim>,
) -> Result<Json<Task>> {
    Ok(Json(
        state
            .tasks
            .claim_task(&id, body.task_id, body.run_id, body.version)
            .await?,
    ))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeleteGoal {
    version: u64,
    /// Confirm the exact set of child task IDs and versions to delete with this goal.
    #[serde(default)]
    tasks: std::collections::HashMap<Uuid, u64>,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeleteTask {
    version: u64,
}

#[utoipa::path(delete, path="/api/v1/goals/{id}", tag="goals", request_body=DeleteGoal,
    responses((status=204),(status=404),(status=409)))]
pub(crate) async fn delete_goal(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Json(DeleteGoal { version, tasks }): Json<DeleteGoal>,
) -> Result<StatusCode> {
    state
        .tasks
        .delete_work(store::Removal::Goal { id, version, tasks })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(delete, path="/api/v1/tasks/{id}", tag="tasks", request_body=DeleteTask,
    responses((status=204),(status=404),(status=409)))]
pub(crate) async fn delete_task(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Json(DeleteTask { version }): Json<DeleteTask>,
) -> Result<StatusCode> {
    state
        .tasks
        .delete_work(store::Removal::Task { id, version })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
