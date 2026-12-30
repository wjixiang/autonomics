//! Independent ACP external harness & session REST API (`/api/v1/acp/*`).

use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response, sse};
use axum::routing::{get, patch, post, put};
use serde::{Deserialize, Serialize};

use super::error::{GatewayError, GatewayResult};
use super::state::GatewayState;

pub(super) fn routes() -> Router<GatewayState> {
    Router::new()
        .route("/acp/presets", get(list_presets))
        .route("/acp/registry", get(list_registry))
        .route("/acp/registry/{id}/deploy", post(deploy_registry_harness))
        .route("/acp/complete", post(complete))
        .route("/acp/probe", post(probe_draft))
        .route("/acp/harnesses", get(list_harnesses).post(create_harness))
        .route("/acp/harnesses/discover", post(discover_harnesses))
        .route(
            "/acp/harnesses/{id}",
            put(update_harness).delete(delete_harness),
        )
        .route("/acp/harnesses/{id}/probe", post(probe_harness))
        .route("/acp/sessions", get(list_sessions).post(create_session))
        .route(
            "/acp/sessions/{id}",
            get(get_session)
                .patch(update_session)
                .delete(delete_session),
        )
        .route("/acp/sessions/{id}/events", get(list_session_events))
        .route("/acp/sessions/{id}/start", post(start_session))
        .route("/acp/sessions/{id}/fork", post(fork_session))
        .route("/acp/sessions/{id}/distill", post(distill_session))
        .route(
            "/acp/sessions/{id}/distillations",
            get(list_session_distillations),
        )
        .route("/acp/sessions/{id}/btw", post(answer_side_question))
        .route("/acp/sessions/{id}/handoff", post(handoff_session))
        .route(
            "/acp/sessions/{id}/rewind-checkpoint",
            get(check_rewind_checkpoint),
        )
        .route("/acp/sessions/{id}/rewind", post(rewind_session))
        // Prompt bodies carry base64 attachments.
        .route(
            "/acp/sessions/{id}/prompt",
            post(send_prompt).layer(axum::extract::DefaultBodyLimit::max(160 * 1024 * 1024)),
        )
        .route(
            "/acp/sessions/{id}/events/{seq}/images/{index}",
            get(get_prompt_image),
        )
        .route(
            "/acp/sessions/{id}/media/{media_id}",
            get(get_session_media),
        )
        .route("/acp/sessions/{id}/image", get(get_session_image))
        .route("/acp/sessions/{id}/visual/{file}", get(get_session_visual))
        .route(
            "/acp/sessions/{id}/queue/reorder",
            put(reorder_queued_prompts),
        )
        .route(
            "/acp/sessions/{id}/queue/{turn_id}",
            patch(update_queued_prompt).delete(delete_queued_prompt),
        )
        .route(
            "/acp/sessions/{id}/queue/{turn_id}/steer",
            post(steer_queued_prompt),
        )
        .route("/acp/sessions/{id}/cancel", post(cancel_turn))
        .route("/acp/sessions/{id}/stop", post(stop_session))
        .route(
            "/acp/sessions/{id}/permissions/{request_id}",
            post(respond_permission),
        )
        .route("/acp/sessions/{id}/config", put(set_config_option))
        .route("/acp/sessions/{id}/mode", put(set_mode))
        .route("/acp/sessions/{id}/model", put(set_model))
        .merge(super::acp_mcp_skills::routes())
        .merge(super::acp_skill_history::routes())
        .merge(super::acp_skill_lifecycle::routes())
        .merge(super::acp_usage::routes())
        .merge(super::acp_versions::routes())
        .merge(super::acp_runners::routes())
        .merge(super::acp_native::routes())
        .merge(super::acp_workspaces::routes())
        .merge(super::workspace_lsp::routes())
        .merge(super::acp_git::routes())
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct RegistryQuery {
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct ListSessionsQuery {
    #[serde(default)]
    pub include_archived: bool,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub include_worktrees: bool,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub exclude_session_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct SessionEventsQuery {
    #[serde(default)]
    pub after_seq: Option<i64>,
    pub before_seq: Option<i64>,
    pub turn_id: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    /// Comma-separated event kinds (e.g. `user_prompt,assistant_message,tool_call,turn_end,error`).
    #[serde(default)]
    pub kinds: Option<String>,
    /// Optional per-event JSON payload character cap for compact polling.
    #[serde(default)]
    pub max_payload_chars: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct HarnessUpdateQuery {
    revision: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct RewindCheckpointQuery {
    pub seq: i64,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub(crate) struct PromptAcceptedResponse {
    pub turn_id: String,
    pub queued: bool,
}

pub(super) fn map_err(err: acp::AcpError) -> GatewayError {
    match err {
        acp::AcpError::Mcp { code, message } => {
            let status = match code {
                acp::mcp::types::McpErrorCode::ServerGone => StatusCode::NOT_FOUND,
                acp::mcp::types::McpErrorCode::ServerNameTaken
                | acp::mcp::types::McpErrorCode::ServerStale => StatusCode::CONFLICT,
                acp::mcp::types::McpErrorCode::ServersNotYet => StatusCode::SERVICE_UNAVAILABLE,
                _ => StatusCode::BAD_REQUEST,
            };
            GatewayError::Coded(status, code.as_str(), message)
        }
        other => {
            let status = match &other {
                acp::AcpError::InvalidConfig(_) => StatusCode::BAD_REQUEST,
                acp::AcpError::NotFound(_) => StatusCode::NOT_FOUND,
                acp::AcpError::Conflict(_) | acp::AcpError::Busy(_) => StatusCode::CONFLICT,
                acp::AcpError::Timeout(_) => StatusCode::GATEWAY_TIMEOUT,
                acp::AcpError::Cancelled => StatusCode::CONFLICT,
                acp::AcpError::Process(_) | acp::AcpError::Protocol(_) => StatusCode::BAD_GATEWAY,
                acp::AcpError::Storage(_) => StatusCode::INTERNAL_SERVER_ERROR,
                acp::AcpError::Mcp { .. } => unreachable!(),
            };
            GatewayError::Status(status, other.to_string())
        }
    }
}

async fn get_prompt_image(
    State(state): State<GatewayState>,
    Path((id, seq, index)): Path<(String, i64, i64)>,
) -> GatewayResult<impl axum::response::IntoResponse> {
    let (mime, bytes) = state
        .acp
        .prompt_image(&id, seq, index)
        .await
        .map_err(map_err)?
        .ok_or_else(|| {
            GatewayError::Status(StatusCode::NOT_FOUND, "Prompt image not found".into())
        })?;
    Ok((
        [
            ("content-type", mime),
            ("cache-control", "private, no-store".into()),
            ("x-content-type-options", "nosniff".into()),
        ],
        bytes,
    ))
}

#[derive(Debug, Deserialize)]
struct SessionImageQuery {
    path: String,
}

fn build_image_response(
    mime: &str,
    bytes: Vec<u8>,
    cache_control: &str,
    etag: Option<&str>,
) -> GatewayResult<Response> {
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, cache_control)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if let Some(tag) = etag {
        builder = builder.header(header::ETAG, tag);
    }
    if mime.eq_ignore_ascii_case("image/svg+xml") {
        builder = builder.header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
    }
    builder
        .body(Body::from(bytes))
        .map_err(|err| GatewayError::Status(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()))
}

async fn get_session_media(
    State(state): State<GatewayState>,
    Path((id, media_id)): Path<(String, String)>,
) -> GatewayResult<Response> {
    let (mime, bytes) = state
        .acp
        .session_media(&id, &media_id)
        .await
        .map_err(map_err)?
        .ok_or_else(|| {
            GatewayError::Status(StatusCode::NOT_FOUND, "Session media not found".into())
        })?;
    let etag = format!("\"{media_id}\"");
    build_image_response(
        &mime,
        bytes,
        "private, max-age=31536000, immutable",
        Some(&etag),
    )
}

async fn get_session_image(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Query(query): Query<SessionImageQuery>,
    headers: HeaderMap,
) -> GatewayResult<Response> {
    let restrict = super::settings::display_settings(&state).restrict_images_to_workspace;
    let payload = state
        .acp
        .read_session_image_with_policy(&id, &query.path, restrict)
        .await
        .map_err(map_err)?;
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|tag| tag.trim() == payload.etag)
    {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, &payload.etag)
            .header(header::CACHE_CONTROL, "private, no-cache")
            .body(Body::empty())
            .map_err(|err| {
                GatewayError::Status(StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
            });
    }
    build_image_response(
        &payload.mime_type,
        payload.bytes,
        "private, no-cache",
        Some(&payload.etag),
    )
}

async fn get_session_visual(
    State(state): State<GatewayState>,
    Path((id, file)): Path<(String, String)>,
) -> GatewayResult<Json<acp::ResolvedSessionVisual>> {
    let display = super::settings::display_settings(&state);
    if display.disable_inline_visuals {
        return Err(GatewayError::Status(
            StatusCode::FORBIDDEN,
            "Inline HTML visuals are disabled in display settings".into(),
        ));
    }
    let visual = state
        .acp
        .read_session_visual_with_policy(&id, &file, display.restrict_images_to_workspace)
        .await
        .map_err(map_err)?;
    Ok(Json(visual))
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/presets",
    tag = "acp",
    responses((status = 200, body = Vec<acp::HarnessPreset>))
)]
pub(crate) async fn list_presets(
    State(state): State<GatewayState>,
) -> Json<Vec<acp::HarnessPreset>> {
    Json(state.acp.list_presets())
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/registry",
    tag = "acp",
    params(("refresh" = Option<bool>, Query, description = "Force bypass the 1-hour registry cache")),
    responses((status = 200, body = Vec<acp::RegistryAgentEntry>))
)]
pub(crate) async fn list_registry(
    State(state): State<GatewayState>,
    Query(query): Query<RegistryQuery>,
) -> GatewayResult<Json<Vec<acp::RegistryAgentEntry>>> {
    let entries = state
        .acp
        .list_registry(query.refresh)
        .await
        .map_err(map_err)?;
    Ok(Json(entries))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeployRegistryHarness {
    version: String,
    harness_id: Option<String>,
    revision: Option<i64>,
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/registry/{id}/deploy",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Registry entry ID")),
    request_body = DeployRegistryHarness,
    responses(
        (status = 200, body = acp::HarnessConfig),
        (status = 400, description = "Unsupported release or invalid request"),
        (status = 404, description = "Registry entry or harness not found"),
        (status = 409, description = "Configuration or selected release changed"),
        (status = 502, description = "Deployment or ACP handshake failed")
    )
)]
pub(crate) async fn deploy_registry_harness(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(input): Json<DeployRegistryHarness>,
) -> GatewayResult<Json<acp::HarnessConfig>> {
    let existing = match (input.harness_id.as_deref(), input.revision) {
        (Some(id), Some(revision)) => Some((id, revision)),
        (None, None) => None,
        _ => {
            return Err(GatewayError::Message(
                "harness_id and revision must be supplied together".into(),
            ));
        }
    };
    let config = state
        .acp
        .deploy_registry_harness(&id, &input.version, existing)
        .await
        .map_err(map_err)?;
    Ok(Json(config))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/harnesses/discover",
    tag = "acp",
    responses((status = 200, body = acp::DiscoverHarnessesResult))
)]
pub(crate) async fn discover_harnesses(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<acp::DiscoverHarnessesResult>> {
    let result = state
        .acp
        .discover_and_import_harnesses()
        .await
        .map_err(map_err)?;
    Ok(Json(result))
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/harnesses",
    tag = "acp",
    responses((status = 200, body = Vec<acp::HarnessConfig>))
)]
pub(crate) async fn list_harnesses(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<Vec<acp::HarnessConfig>>> {
    let list = state.acp.list_harnesses().await.map_err(map_err)?;
    Ok(Json(list))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/harnesses",
    tag = "acp",
    request_body = acp::HarnessInput,
    responses((status = 201, body = acp::HarnessConfig))
)]
pub(crate) async fn create_harness(
    State(state): State<GatewayState>,
    Json(input): Json<acp::HarnessInput>,
) -> GatewayResult<(StatusCode, Json<acp::HarnessConfig>)> {
    let created = state.acp.create_harness(&input).await.map_err(map_err)?;
    Ok((StatusCode::CREATED, Json(created)))
}

#[utoipa::path(
    put,
    path = "/api/v1/acp/harnesses/{id}",
    tag = "acp",
    params(
        ("id" = String, Path, description = "Harness ID"),
        ("revision" = Option<i64>, Query, description = "Expected managed adapter launch revision")
    ),
    request_body = acp::HarnessInput,
    responses((status = 200, body = acp::HarnessConfig), (status = 409, description = "Launch configuration changed"))
)]
pub(crate) async fn update_harness(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Query(query): Query<HarnessUpdateQuery>,
    Json(input): Json<acp::HarnessInput>,
) -> GatewayResult<Json<acp::HarnessConfig>> {
    let updated = match query.revision {
        Some(revision) => {
            state
                .acp
                .update_harness_at_revision(&id, &input, revision)
                .await
        }
        None => state.acp.update_harness(&id, &input).await,
    }
    .map_err(map_err)?;
    Ok(Json(updated))
}

#[utoipa::path(
    delete,
    path = "/api/v1/acp/harnesses/{id}",
    tag = "acp",
    params(("id" = String, Path, description = "Harness ID")),
    responses((status = 204, description = "Harness deleted"))
)]
pub(crate) async fn delete_harness(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<StatusCode> {
    state.acp.delete_harness(&id).await.map_err(map_err)?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/harnesses/{id}/probe",
    tag = "acp",
    params(("id" = String, Path, description = "Harness ID")),
    responses((status = 200, body = acp::ProbeResult))
)]
pub(crate) async fn probe_harness(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<acp::ProbeResult>> {
    let result = state.acp.probe_harness_id(&id).await.map_err(map_err)?;
    Ok(Json(result))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/probe",
    tag = "acp",
    request_body = acp::HarnessInput,
    responses((status = 200, body = acp::ProbeResult))
)]
pub(crate) async fn probe_draft(
    State(state): State<GatewayState>,
    Json(input): Json<acp::HarnessInput>,
) -> GatewayResult<Json<acp::ProbeResult>> {
    let result = state
        .acp
        .probe_harness_draft(&input)
        .await
        .map_err(map_err)?;
    Ok(Json(result))
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/sessions",
    tag = "acp",
    params(
        ("include_archived" = Option<bool>, Query, description = "Also return archived sessions"),
        ("workspace_id" = Option<String>, Query, description = "Filter to sessions belonging to this workspace ID"),
        ("include_worktrees" = Option<bool>, Query, description = "When workspace_id is set, also include parent and sibling/child Git worktree workspaces"),
        ("status" = Option<String>, Query, description = "Filter by live status: stopped, starting, idle, running, waiting_permission, error"),
        ("exclude_session_id" = Option<String>, Query, description = "Exclude a specific session ID (e.g. your own AUTONOMICS_SESSION_ID)")
    ),
    responses(
        (status = 200, body = Vec<acp::SessionSummary>),
        (status = 400, description = "Invalid filter value")
    )
)]
pub(crate) async fn list_sessions(
    State(state): State<GatewayState>,
    Query(query): Query<ListSessionsQuery>,
) -> GatewayResult<Json<Vec<acp::SessionSummary>>> {
    let status = match query
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(acp::SessionStatus::try_parse(raw).ok_or_else(|| {
            GatewayError::Status(
                StatusCode::BAD_REQUEST,
                format!(
                    "Invalid status `{raw}`: expected one of stopped, starting, idle, running, waiting_permission, error"
                ),
            )
        })?),
        None => None,
    };
    let filter = acp::SessionListFilter {
        include_archived: query.include_archived,
        workspace_id: query.workspace_id,
        include_worktrees: query.include_worktrees,
        status,
        exclude_session_id: query.exclude_session_id,
    };
    let sessions = state
        .acp
        .list_sessions_with_filter(&filter)
        .await
        .map_err(map_err)?;
    Ok(Json(sessions))
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub(crate) struct CreateAcpSessionRequest {
    #[serde(flatten)]
    session: acp::CreateSessionRequest,
    /// Optional research workflow. Citation verification requires an active managed workspace
    /// with the evidence skill enabled for the selected ACP harness.
    research_task: Option<acp::ResearchTask>,
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions",
    tag = "acp",
    request_body = CreateAcpSessionRequest,
    responses(
        (status = 201, body = acp::SessionDetail),
        (status = 400, description = "Invalid workspace, harness, or Research MCP configuration"),
        (status = 404, description = "Workspace or harness not found"),
        (status = 409, description = "Required system skill is unavailable"),
        (status = 422, description = "Invalid request fields"),
        (status = 503, description = "Required Research MCP tools are unavailable")
    )
)]
pub(crate) async fn create_session(
    State(state): State<GatewayState>,
    Json(req): Json<CreateAcpSessionRequest>,
) -> GatewayResult<(StatusCode, Json<acp::SessionDetail>)> {
    let session = match req.research_task {
        Some(acp::ResearchTask::VerifyCitations) => {
            let wants_mcp = match req.session.attach_mcp {
                Some(flag) => flag,
                None => state
                    .acp
                    .get_harness(&req.session.harness_id)
                    .await
                    .map(|harness| harness.attach_mcp)
                    .unwrap_or(false),
            };
            if wants_mcp {
                state
                    .mcp
                    .preflight_citation_verification()
                    .map_err(|reason| {
                        GatewayError::Status(StatusCode::SERVICE_UNAVAILABLE, reason)
                    })?;
            }
            state
                .acp
                .create_citation_verification_session(req.session)
                .await
        }
        Some(acp::ResearchTask::ExperienceDistillation) => {
            return Err(map_err(acp::AcpError::InvalidConfig(
                "Use POST /api/v1/acp/sessions/{id}/distill to start experience distillation"
                    .into(),
            )));
        }
        None => {
            let mode = acp::McpAccessMode::parse(&state.mcp.config_snapshot().access_mode);
            state
                .acp
                .create_session_with_default_mcp_access(req.session, Some(mode))
                .await
        }
    }
    .map_err(map_err)?;
    Ok((StatusCode::CREATED, Json(session)))
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/sessions/{id}",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    responses((status = 200, body = acp::SessionDetail))
)]
pub(crate) async fn get_session(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<acp::SessionDetail>> {
    let detail = state.acp.get_session(&id).await.map_err(map_err)?;
    Ok(Json(detail))
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/sessions/{id}/events",
    tag = "acp",
    params(
        ("id" = String, Path, description = "ACP Session ID"),
        ("after_seq" = Option<i64>, Query, description = "Return only events with seq > after_seq (default 0)"),
        ("before_seq" = Option<i64>, Query, description = "Return only events with seq < before_seq"),
        ("turn_id" = Option<String>, Query, description = "Restrict events to one ACP turn"),
        ("limit" = Option<usize>, Query, description = "Maximum number of latest matching events to return (default 50, max 200)"),
        ("kinds" = Option<String>, Query, description = "Comma-separated event kind filter (e.g. user_prompt,assistant_message,tool_call,turn_end,error)"),
        ("max_payload_chars" = Option<usize>, Query, description = "Optional per-event JSON payload character cap for compact inspection")
    ),
    responses(
        (status = 200, body = acp::SessionEventsPage),
        (status = 404, description = "Session not found")
    )
)]
pub(crate) async fn list_session_events(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Query(query): Query<SessionEventsQuery>,
) -> GatewayResult<Json<acp::SessionEventsPage>> {
    let kinds = query
        .kinds
        .as_deref()
        .map(|raw| {
            raw.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let filter = acp::SessionEventsFilter {
        after_seq: query.after_seq.unwrap_or(0),
        before_seq: query.before_seq,
        turn_id: query.turn_id,
        limit: query.limit,
        kinds,
        max_payload_chars: query.max_payload_chars,
    };
    let page = state
        .acp
        .get_session_events(&id, &filter)
        .await
        .map_err(map_err)?;
    Ok(Json(page))
}

#[utoipa::path(
    patch,
    path = "/api/v1/acp/sessions/{id}",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    request_body = acp::UpdateSessionRequest,
    responses((status = 200, body = acp::SessionSummary))
)]
pub(crate) async fn update_session(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<acp::UpdateSessionRequest>,
) -> GatewayResult<Json<acp::SessionSummary>> {
    let summary = state.acp.update_session(&id, req).await.map_err(map_err)?;
    Ok(Json(summary))
}

#[utoipa::path(
    delete,
    path = "/api/v1/acp/sessions/{id}",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    responses((status = 204, description = "ACP session deleted"))
)]
pub(crate) async fn delete_session(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<StatusCode> {
    state.acp.delete_session(&id).await.map_err(map_err)?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/start",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    responses((status = 200, body = acp::SessionDetail))
)]
pub(crate) async fn start_session(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<acp::SessionDetail>> {
    let detail = state.acp.start_session(&id).await.map_err(map_err)?;
    Ok(Json(detail))
}

/// Generate one text reply without saving an ACP session or loading conversation history.
#[utoipa::path(
    post,
    path = "/api/v1/acp/complete",
    tag = "acp",
    request_body = acp::CompletionRequest,
    responses(
        (status = 200, body = acp::CompletionResponse),
        (status = 400, description = "Invalid input or no unambiguous enabled harness"),
        (status = 404, description = "Harness not found"),
        (status = 429, description = "Too many concurrent completions"),
        (status = 502, description = "Harness or protocol failure"),
        (status = 504, description = "Completion timed out")
    )
)]
pub(crate) async fn complete(
    State(state): State<GatewayState>,
    Json(req): Json<acp::CompletionRequest>,
) -> GatewayResult<Json<acp::CompletionResponse>> {
    // Each request launches a new harness process. Avoid an unbounded process queue.
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let _slot = SLOTS.try_acquire().map_err(|_| {
        GatewayError::Status(
            StatusCode::TOO_MANY_REQUESTS,
            "too many concurrent ACP completions".into(),
        )
    })?;
    let id = match req.harness_id {
        Some(id) if id.trim().is_empty() => {
            return Err(GatewayError::Message("harness_id must not be blank".into()));
        }
        Some(id) => Some(id),
        None => {
            let cfg = state
                .config
                .section_typed::<autonomics_config::RuntimeAcpConfig>()
                .map_err(|e| {
                    GatewayError::Status(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
                })?;
            (!cfg.default_harness_id.is_empty()).then_some(cfg.default_harness_id)
        }
    };
    state
        .acp
        .complete(id.as_deref(), &req.prompt)
        .await
        .map(Json)
        .map_err(map_err)
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub(crate) struct SideQuestionRequest {
    question: String,
    /// Emit SSE JSON frames with delta, then done or error, instead of a single answer.
    #[serde(default)]
    stream: bool,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub(crate) struct SideQuestionResponse {
    answer: String,
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/btw",
    tag = "acp",
    params(("id" = String, Path, description = "Source ACP session ID")),
    request_body = SideQuestionRequest,
    responses((status = 200, description = "JSON answer by default, or server-sent events when stream is true",
        content((SideQuestionResponse = "application/json"), (String = "text/event-stream"))))
)]
pub(crate) async fn answer_side_question(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<SideQuestionRequest>,
) -> GatewayResult<Response> {
    if req.stream {
        // Only nonempty text deltas are queued, bounded by the ACP turn's byte limit.
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            let turn = state
                .acp
                .answer_side_question_with_chunks(&id, &req.question, |delta| {
                    let _ = tx.send(serde_json::json!({ "delta": delta }));
                });
            // Dropping the turn also tears down its private ACP process.
            tokio::select! {
                () = tx.closed() => {}
                result = turn => {
                    let terminal = match result {
                        Ok(_) => serde_json::json!({ "done": true }),
                        Err(error) => serde_json::json!({ "error": error.to_string() }),
                    };
                    let _ = tx.send(terminal);
                }
            }
        });
        let frames = futures::stream::unfold(rx, |mut rx| async move {
            let data = rx.recv().await?;
            Some((sse::Event::default().json_data(data), rx))
        });
        return Ok(sse::Sse::new(frames)
            .keep_alive(sse::KeepAlive::default())
            .into_response());
    }

    let answer = state
        .acp
        .answer_side_question(&id, &req.question)
        .await
        .map_err(map_err)?;
    Ok(Json(SideQuestionResponse { answer }).into_response())
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/fork",
    tag = "acp",
    params(("id" = String, Path, description = "Source ACP Session ID")),
    request_body = acp::ForkSessionRequest,
    responses((status = 200, body = acp::SessionDetail))
)]
pub(crate) async fn fork_session(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<acp::ForkSessionRequest>,
) -> GatewayResult<Json<acp::SessionDetail>> {
    let detail = state.acp.fork_session(&id, req).await.map_err(map_err)?;
    Ok(Json(detail))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/distill",
    tag = "acp",
    params(("id" = String, Path, description = "Source ACP Session ID")),
    request_body = acp::DistillSessionRequest,
    responses(
        (status = 202, body = acp::WikiDistillationRecord),
        (status = 400, description = "Session cannot be distilled or has no finished response"),
        (status = 404, description = "ACP session not found"),
        (status = 409, description = "Distillation is already running for this session")
    )
)]
pub(crate) async fn distill_session(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    req: Option<Json<acp::DistillSessionRequest>>,
) -> GatewayResult<(StatusCode, Json<acp::WikiDistillationRecord>)> {
    let force = req.map(|Json(body)| body.force).unwrap_or(false);
    let record = state
        .acp
        .trigger_distillation(&id, acp::DistillationTriggerKind::Manual, force)
        .await
        .map_err(map_err)?;
    Ok((StatusCode::ACCEPTED, Json(record)))
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/sessions/{id}/distillations",
    tag = "acp",
    params(("id" = String, Path, description = "Source ACP Session ID")),
    responses(
        (status = 200, body = Vec<acp::WikiDistillationRecord>),
        (status = 404, description = "ACP session not found")
    )
)]
pub(crate) async fn list_session_distillations(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<Vec<acp::WikiDistillationRecord>>> {
    let records = state.acp.list_distillations(&id).await.map_err(map_err)?;
    Ok(Json(records))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/handoff",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    request_body = acp::HandoffRequest,
    responses((status = 200, body = acp::SessionDetail))
)]
pub(crate) async fn handoff_session(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<acp::HandoffRequest>,
) -> GatewayResult<Json<acp::SessionDetail>> {
    let detail = state.acp.handoff_session(&id, req).await.map_err(map_err)?;
    Ok(Json(detail))
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/sessions/{id}/rewind-checkpoint",
    tag = "acp",
    params(
        ("id" = String, Path, description = "ACP Session ID"),
        ("seq" = i64, Query, description = "Target user_prompt event seq")
    ),
    responses((status = 200, body = acp::RewindCheckpointStatus))
)]
pub(crate) async fn check_rewind_checkpoint(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Query(query): Query<RewindCheckpointQuery>,
) -> GatewayResult<Json<acp::RewindCheckpointStatus>> {
    let status = state
        .acp
        .check_rewind_checkpoint(&id, query.seq)
        .await
        .map_err(map_err)?;
    Ok(Json(status))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/rewind",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    request_body = acp::RewindSessionRequest,
    responses(
        (status = 200, body = acp::RewindSessionResponse),
        (status = 400, description = "Invalid rewind target or unsupported session"),
        (status = 404, description = "ACP session not found"),
        (status = 409, description = "Session busy, stale conversation, or checkpoint unavailable")
    )
)]
pub(crate) async fn rewind_session(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<acp::RewindSessionRequest>,
) -> GatewayResult<Json<acp::RewindSessionResponse>> {
    let outcome = state.acp.rewind_session(&id, req).await.map_err(map_err)?;
    Ok(Json(outcome))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/prompt",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    request_body = acp::PromptRequest,
    responses((status = 202, body = PromptAcceptedResponse))
)]
pub(crate) async fn send_prompt(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<acp::PromptRequest>,
) -> GatewayResult<(StatusCode, Json<PromptAcceptedResponse>)> {
    let (turn_id, queued) = state.acp.submit_prompt(&id, req).await.map_err(map_err)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(PromptAcceptedResponse { turn_id, queued }),
    ))
}

#[utoipa::path(
    patch,
    path = "/api/v1/acp/sessions/{id}/queue/{turn_id}",
    tag = "acp",
    params(
        ("id" = String, Path, description = "ACP Session ID"),
        ("turn_id" = String, Path, description = "Queued prompt ID")
    ),
    request_body = acp::UpdateQueuedPromptRequest,
    responses(
        (status = 200, body = Vec<acp::QueuedPrompt>),
        (status = 400, description = "Invalid prompt text"),
        (status = 404, description = "Session or queued prompt not found")
    )
)]
pub(crate) async fn update_queued_prompt(
    State(state): State<GatewayState>,
    Path((id, turn_id)): Path<(String, String)>,
    Json(req): Json<acp::UpdateQueuedPromptRequest>,
) -> GatewayResult<Json<Vec<acp::QueuedPrompt>>> {
    let queue = state
        .acp
        .update_queued_prompt(&id, &turn_id, req.text)
        .await
        .map_err(map_err)?;
    Ok(Json(queue))
}

#[utoipa::path(
    delete,
    path = "/api/v1/acp/sessions/{id}/queue/{turn_id}",
    tag = "acp",
    params(
        ("id" = String, Path, description = "ACP Session ID"),
        ("turn_id" = String, Path, description = "Queued prompt ID")
    ),
    responses(
        (status = 200, body = Vec<acp::QueuedPrompt>),
        (status = 404, description = "Session or queued prompt not found")
    )
)]
pub(crate) async fn delete_queued_prompt(
    State(state): State<GatewayState>,
    Path((id, turn_id)): Path<(String, String)>,
) -> GatewayResult<Json<Vec<acp::QueuedPrompt>>> {
    let queue = state
        .acp
        .delete_queued_prompt(&id, &turn_id)
        .await
        .map_err(map_err)?;
    Ok(Json(queue))
}

#[utoipa::path(
    put,
    path = "/api/v1/acp/sessions/{id}/queue/reorder",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    request_body = acp::ReorderQueuedPromptsRequest,
    responses(
        (status = 200, body = Vec<acp::QueuedPrompt>),
        (status = 404, description = "Session not found")
    )
)]
pub(crate) async fn reorder_queued_prompts(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<acp::ReorderQueuedPromptsRequest>,
) -> GatewayResult<Json<Vec<acp::QueuedPrompt>>> {
    let queue = state
        .acp
        .reorder_queued_prompts(&id, req.ids)
        .await
        .map_err(map_err)?;
    Ok(Json(queue))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/queue/{turn_id}/steer",
    tag = "acp",
    params(
        ("id" = String, Path, description = "ACP Session ID"),
        ("turn_id" = String, Path, description = "Queued prompt ID")
    ),
    responses(
        (status = 200, body = Vec<acp::QueuedPrompt>),
        (status = 404, description = "Session or queued prompt not found")
    )
)]
pub(crate) async fn steer_queued_prompt(
    State(state): State<GatewayState>,
    Path((id, turn_id)): Path<(String, String)>,
) -> GatewayResult<Json<Vec<acp::QueuedPrompt>>> {
    let queue = state
        .acp
        .steer_queued_prompt(&id, &turn_id)
        .await
        .map_err(map_err)?;
    Ok(Json(queue))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/cancel",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    responses((status = 204, description = "Cancellation signaled"))
)]
pub(crate) async fn cancel_turn(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<StatusCode> {
    state.acp.cancel_turn(&id).await.map_err(map_err)?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/stop",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    responses((status = 200, body = acp::SessionSummary))
)]
pub(crate) async fn stop_session(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<acp::SessionSummary>> {
    let summary = state.acp.stop_session(&id).await.map_err(map_err)?;
    Ok(Json(summary))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/sessions/{id}/permissions/{request_id}",
    tag = "acp",
    params(
        ("id" = String, Path, description = "ACP Session ID"),
        ("request_id" = String, Path, description = "Permission request ID")
    ),
    request_body = acp::PermissionDecision,
    responses((status = 204, description = "Permission decision delivered"))
)]
pub(crate) async fn respond_permission(
    State(state): State<GatewayState>,
    Path((id, request_id)): Path<(String, String)>,
    Json(decision): Json<acp::PermissionDecision>,
) -> GatewayResult<StatusCode> {
    state
        .acp
        .respond_permission(&id, &request_id, decision)
        .await
        .map_err(map_err)?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    put,
    path = "/api/v1/acp/sessions/{id}/config",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    request_body = acp::SetConfigOptionRequest,
    responses((status = 200, body = Vec<acp::ConfigOption>))
)]
pub(crate) async fn set_config_option(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<acp::SetConfigOptionRequest>,
) -> GatewayResult<Json<Vec<acp::ConfigOption>>> {
    let options = state
        .acp
        .set_config_option(&id, req.config_id, req.value)
        .await
        .map_err(map_err)?;
    Ok(Json(options))
}

#[utoipa::path(
    put,
    path = "/api/v1/acp/sessions/{id}/mode",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    request_body = acp::SetModeRequest,
    responses((status = 200, body = acp::SessionModesState))
)]
pub(crate) async fn set_mode(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<acp::SetModeRequest>,
) -> GatewayResult<Json<acp::SessionModesState>> {
    let modes = state
        .acp
        .set_mode(&id, req.mode_id)
        .await
        .map_err(map_err)?;
    Ok(Json(modes))
}

#[utoipa::path(
    put,
    path = "/api/v1/acp/sessions/{id}/model",
    tag = "acp",
    params(("id" = String, Path, description = "ACP Session ID")),
    request_body = acp::SetModelRequest,
    responses((status = 200, body = acp::SessionModelsState))
)]
pub(crate) async fn set_model(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<acp::SetModelRequest>,
) -> GatewayResult<Json<acp::SessionModelsState>> {
    let models = state
        .acp
        .set_model(&id, req.model_id)
        .await
        .map_err(map_err)?;
    Ok(Json(models))
}
