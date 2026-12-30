use super::projects::ProjectCatalog;
use super::*;
use crate::server::{GatewayError, GatewayState, GatewayUser};
use axum::response::{IntoResponse, Response};
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, post},
};

async fn task_response(state: &GatewayState, mut task: Task) -> Result<Json<Task>> {
    task.attention = task.attention(&state.acp).await;
    Ok(Json(task))
}

pub(crate) fn routes() -> Router<GatewayState> {
    Router::new()
        .route("/acp/sessions/{id}/work", axum::routing::put(bind_task))
        .route("/acp/sessions/{id}/claim", post(claim_task))
        .route("/acp/sessions/{id}/plan", post(session_plan))
        .route(
            "/acp/sessions/{id}/goal/{goal}/persistent",
            post(enable_session_goal_persistent),
        )
        .route(
            "/acp/sessions/{id}/goal/{goal}/stop",
            post(stop_session_goal),
        )
        .route("/projects", get(list_projects).put(save_projects))
        .route("/tasks/{id}/runs/{run}/confirm", post(confirm_schedule))
        .route("/tasks/{id}/actions", post(task_action))
        .route("/tasks/{id}/start", post(start_task))
        .route("/tasks/{id}/plans", post(request_plan))
        .route("/tasks/{id}/plans/{revision}", get(plan_detail))
        .route("/tasks/{id}/plans/{revision}/decide", post(decide_plan))
        .route("/tasks/{id}/runs/{run}/control", post(control_goal))
        .route("/tasks/{id}/dispatch", post(dispatch_tasks))
        .route("/tasks/{id}/subtree-goal/control", post(control_subtree))
        .route("/tasks/{id}/runs/{run}/turns/{turn}", get(turn_detail))
        .route("/tasks/{id}/runs/{run}/turns/{turn}/diff", get(turn_diff))
        .route(
            "/tasks/{id}/runs/{run}/candidate",
            axum::routing::put(select_candidate),
        )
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
        .route("/tasks/{id}/runs/{run}/recover-turn", post(recover_turn))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionPlanRequest {
    instruction: String,
    #[serde(default)]
    materials: String,
}

#[utoipa::path(post,path="/api/v1/acp/sessions/{id}/plan",tag="tasks",request_body=SessionPlanRequest,responses((status=200,body=String)))]
pub(crate) async fn session_plan(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(body): Json<SessionPlanRequest>,
) -> Result<Json<String>> {
    if body.instruction.trim().is_empty()
        || body.instruction.len() > 16_384
        || body.materials.len() > 128 * 1024
    {
        return Err(Error::Invalid(
            "provide a planning instruction and bounded materials",
        ));
    }
    let session = state.acp.get_session(&id).await?;
    let material =
        serde_json::json!({"instruction": body.instruction, "selected_materials": body.materials});
    Ok(Json(
        state
            .tasks
            .plan_from_material(&session.summary.harness_id, material)
            .await?,
    ))
}

#[utoipa::path(post,path="/api/v1/acp/sessions/{id}/goal/{goal}/persistent",tag="tasks",responses((status=204)))]
pub(crate) async fn enable_session_goal_persistent(
    State(state): State<GatewayState>,
    Path((id, goal)): Path<(String, Uuid)>,
) -> Result<StatusCode> {
    state
        .acp
        .enable_session_goal_persistent(&id, goal)
        .await
        .map_err(|_| Error::Conflict("session goal changed"))?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post,path="/api/v1/acp/sessions/{id}/goal/{goal}/stop",tag="tasks",responses((status=204)))]
pub(crate) async fn stop_session_goal(
    State(state): State<GatewayState>,
    Path((id, goal)): Path<(String, Uuid)>,
) -> Result<StatusCode> {
    state
        .acp
        .finish_session_goal(&id, goal, "user".into())
        .await
        .map_err(|_| Error::Conflict("session goal changed"))?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post,path="/api/v1/tasks/{id}/plans",tag="tasks",request_body=PlanRequest,responses((status=200,body=Task)))]
pub(crate) async fn request_plan(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Json(body): Json<PlanRequest>,
) -> Result<Json<Task>> {
    task_response(&state, state.tasks.request_plan(id, body).await?).await
}

#[utoipa::path(get,path="/api/v1/tasks/{id}/plans/{revision}",tag="tasks",responses((status=200,body=PlanRevision)))]
pub(crate) async fn plan_detail(
    State(state): State<GatewayState>,
    Path((id, revision)): Path<(Uuid, u64)>,
) -> Result<Json<PlanRevision>> {
    Ok(Json(state.tasks.store.plan_detail(id, revision).await?))
}

#[utoipa::path(post,path="/api/v1/tasks/{id}/plans/{revision}/decide",tag="tasks",request_body=PlanDecision,responses((status=200,body=Task)))]
pub(crate) async fn decide_plan(
    State(state): State<GatewayState>,
    Path((id, revision)): Path<(Uuid, u64)>,
    Extension(user): Extension<GatewayUser>,
    Json(mut body): Json<PlanDecision>,
) -> Result<Json<Task>> {
    body.reviewer = user.id.to_string();
    task_response(&state, state.tasks.decide_plan(id, revision, body).await?).await
}

#[utoipa::path(post,path="/api/v1/tasks/{id}/runs/{run}/control",tag="tasks",request_body=GoalControl,responses((status=200,body=Task)))]
pub(crate) async fn control_goal(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Json(body): Json<GoalControl>,
) -> Result<Json<Task>> {
    task_response(&state, state.tasks.control_goal(id, run, body).await?).await
}

#[utoipa::path(post,path="/api/v1/tasks/{id}/subtree-goal/control",tag="tasks",request_body=SubtreeControl,responses((status=200,body=Task)))]
pub(crate) async fn control_subtree(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Json(body): Json<SubtreeControl>,
) -> Result<Json<Task>> {
    task_response(&state, state.tasks.control_subtree(id, body).await?).await
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let code = match self {
            Error::Invalid(_) => StatusCode::BAD_REQUEST,
            Error::Missing => StatusCode::NOT_FOUND,
            Error::Conflict(_) | Error::Deferred => StatusCode::CONFLICT,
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
    task_response(&state, state.tasks.submit(id, input).await?).await
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct TaskFilter {
    #[serde(default)]
    include_archived: bool,
    project_id: Option<String>,
    parent_id: Option<Uuid>,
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
    if !filter.include_archived {
        tasks.retain(|task| task.archived_by.is_none());
    }
    if let Some(id) = filter.parent_id {
        tasks.retain(|task| task.parent_id == Some(id));
    }
    for task in &mut tasks {
        task.attention = task.attention(&state.acp).await;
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
    let task = state.tasks.store.get(id).await?;
    task_response(&state, task).await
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
    state.tasks.schedule_changed.notify_one();
    if let Some(binding) = &task.current.binding {
        state
            .acp
            .cancel_turn_if_current(&binding.session_id, &binding.turn_id.to_string())
            .await;
        if task.current.status == Status::Cancelled
            && task.current.goal.as_ref().is_some_and(|g| g.owned)
        {
            let _ = state.acp.stop_idle_task_session(&binding.session_id).await;
        }
    }
    task_response(&state, task).await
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
    state.tasks.launch(&task);
    task_response(&state, task).await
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
            let run = &mut task.current;
            run.finished_at = Some(now());
            if let Some(turn) = run.turns.last_mut() {
                turn.status = Status::Abandoned;
                turn.finished_at = run.finished_at;
            }
            run.status = if run.candidate_turn_id.is_some() {
                Status::Succeeded
            } else {
                Status::Abandoned
            };
            Ok(())
        })
        .await?;
    task_response(&state, task).await
}

#[utoipa::path(post,path="/api/v1/tasks/{id}/actions",tag="tasks",
    request_body=Command,responses((status=200,body=Task),(status=409)))]
pub(crate) async fn task_action(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Extension(user): Extension<GatewayUser>,
    Json(mut input): Json<Command>,
) -> Result<Json<Task>> {
    input.reviewer = user.id.to_string();
    let task = state.tasks.store.command(id, input).await?;
    state.tasks.schedule_changed.notify_one();
    task_response(&state, task).await
}

#[utoipa::path(post, path="/api/v1/tasks/{id}/dispatch", tag="tasks",
    request_body=DispatchRequest, responses((status=200,body=DispatchResult),(status=400),(status=409)))]
pub(crate) async fn dispatch_tasks(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Json(input): Json<DispatchRequest>,
) -> Result<Json<DispatchResult>> {
    Ok(Json(state.tasks.dispatch(id, input).await?))
}

#[utoipa::path(post,path="/api/v1/tasks/{id}/start",tag="tasks",
    request_body=StartTask,responses((status=200,body=Task),(status=409)))]
pub(crate) async fn start_task(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Json(input): Json<StartTask>,
) -> Result<Json<Task>> {
    task_response(&state, state.tasks.start(id, input).await?).await
}

#[utoipa::path(
    post, path="/api/v1/tasks/{id}/runs/{run}/review", tag="tasks",
    request_body=ReviewInput, responses((status=200,body=Task))
)]
pub(crate) async fn review_task(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Extension(user): Extension<GatewayUser>,
    Json(mut review): Json<ReviewInput>,
) -> Result<Json<Task>> {
    review.reviewer = user.id.to_string();
    task_response(&state, state.tasks.review_task(id, run, review).await?).await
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
    task_response(
        &state,
        state
            .tasks
            .store
            .change(id, run, |task| task.save_checkpoint(request))
            .await?,
    )
    .await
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
    task_response(&state, task).await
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
    task_response(&state, task).await
}

#[utoipa::path(get, path = "/api/v1/projects", tag = "projects",
    responses((status = 200, body = ProjectCatalog)))]
pub(crate) async fn list_projects(
    State(state): State<GatewayState>,
) -> Result<Json<ProjectCatalog>> {
    Ok(Json(state.tasks.store.projects().await?))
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
pub(crate) struct SessionTask {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    task_id: Option<Uuid>,
}

#[utoipa::path(put,path="/api/v1/acp/sessions/{id}/work",tag="tasks",request_body=SessionTask,responses((status=204)))]
pub(crate) async fn bind_task(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(body): Json<SessionTask>,
) -> Result<StatusCode> {
    state.tasks.bind_task(&id, body.task_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionClaim {
    execution_policy: Option<TaskExecutionPolicy>,
    task_id: Uuid,
    run_id: Option<Uuid>,
    version: u64,
}

#[utoipa::path(post,path="/api/v1/acp/sessions/{id}/claim",tag="tasks",request_body=SessionClaim,responses((status=200,body=Task)))]
pub(crate) async fn claim_task(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(body): Json<SessionClaim>,
) -> Result<Json<Task>> {
    task_response(
        &state,
        state
            .tasks
            .claim_task(
                &id,
                body.task_id,
                body.run_id,
                body.version,
                false,
                body.execution_policy,
            )
            .await?,
    )
    .await
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeleteTask {
    version: u64,
    /// Confirm the exact set of descendant IDs and versions.
    #[serde(default)]
    tasks: std::collections::HashMap<Uuid, u64>,
}

#[utoipa::path(delete, path="/api/v1/tasks/{id}", tag="tasks", request_body=DeleteTask,
    responses((status=204),(status=404),(status=409)))]
pub(crate) async fn delete_task(
    State(state): State<GatewayState>,
    Path(id): Path<Uuid>,
    Json(DeleteTask { version, tasks }): Json<DeleteTask>,
) -> Result<StatusCode> {
    state
        .tasks
        .delete_work(store::Removal { id, version, tasks })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get,path="/api/v1/tasks/{id}/runs/{run}/turns/{turn}",tag="tasks",responses((status=200,body=TaskTurnDetail),(status=404)))]
pub(crate) async fn turn_detail(
    State(state): State<GatewayState>,
    Path((id, run, turn)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<TaskTurnDetail>> {
    Ok(Json(state.tasks.store.turn_detail(id, run, turn).await?))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct RecoverTurn {
    version: u64,
    session_id: String,
    turn_id: Uuid,
}

#[utoipa::path(post,path="/api/v1/tasks/{id}/runs/{run}/recover-turn",tag="tasks",request_body=RecoverTurn,responses((status=200,body=Task),(status=409)))]
pub(crate) async fn recover_turn(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Json(body): Json<RecoverTurn>,
) -> Result<Json<Task>> {
    let task = state
        .tasks
        .recover_chat_turn(id, run, body.version, body.session_id, body.turn_id)
        .await?;
    task_response(&state, task).await
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SelectCandidate {
    version: u64,
    turn_id: Uuid,
}

#[utoipa::path(put,path="/api/v1/tasks/{id}/runs/{run}/candidate",tag="tasks",request_body=SelectCandidate,responses((status=200,body=Task),(status=409)))]
pub(crate) async fn select_candidate(
    State(state): State<GatewayState>,
    Path((id, run)): Path<(Uuid, Uuid)>,
    Json(body): Json<SelectCandidate>,
) -> Result<Json<Task>> {
    let detail = state.tasks.store.turn_detail(id, run, body.turn_id).await?;
    let task = state
        .tasks
        .store
        .change(id, run, |task| {
            task.check_version(body.version)?;
            let current = &mut task.current;
            if current.review.is_some()
                || current.status != Status::Succeeded
                || current.turn(body.turn_id)?.status != Status::Succeeded
            {
                return Err(Error::Conflict(
                    "select a successful turn in the unreviewed attempt",
                ));
            }
            current.candidate_turn_id = Some(body.turn_id);
            current.result = Some(detail.result.ok_or(Error::Missing)?);
            Ok(())
        })
        .await?;
    task_response(&state, task).await
}

#[utoipa::path(
    get, path="/api/v1/tasks/{id}/runs/{run}/turns/{turn}/diff", tag="tasks",
    responses((status=200, body=acp::TurnDiffSnapshot),(status=404))
)]
pub(crate) async fn turn_diff(
    State(state): State<GatewayState>,
    Path((id, run, turn)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<acp::TurnDiffSnapshot>> {
    Ok(Json(state.tasks.store.turn_diff(id, run, turn).await?))
}
