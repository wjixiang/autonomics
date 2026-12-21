//! Skill collections, project reproduction and draft distribution.
use super::{acp::map_err, error::GatewayResult, state::GatewayState};
use acp::skills::install::{
    library::{
        PreviewResult,
        project::{
            BundleImport, CheckResult, Collection, ExportSelection, MAX_ARCHIVE_BYTES, ProjectFile,
            RestoreRequest, SaveCollection, SkillLock, WriteLock,
        },
    },
    sources::SkillCandidate,
    studio::{Draft, DraftSummary, StudioRequest, TrialRequest, TrialStarted},
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde::Deserialize;

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct DraftRevision {
    name: String,
    revision: String,
}

#[derive(Deserialize)]
pub(crate) struct RevisionQuery {
    revision: String,
}

#[derive(Deserialize)]
pub(crate) struct ProjectQuery {
    workspace_id: String,
}

fn archive(bytes: Vec<u8>) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/zip"),
            (header::CONTENT_DISPOSITION, "attachment"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        bytes,
    )
        .into_response()
}

#[utoipa::path(get, path = "/api/v1/acp/skills/collections", tag = "acp",
    responses((status = 200, description = "Reusable skill collections", body = [Collection])))]
pub(crate) async fn skill_collections(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<Vec<Collection>>> {
    state
        .acp
        .skill_collections()
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/collections", tag = "acp",
    request_body = SaveCollection,
    responses((status = 200, description = "Create or revise a collection", body = Collection)))]
pub(crate) async fn save_skill_collection(
    State(state): State<GatewayState>,
    Json(request): Json<SaveCollection>,
) -> GatewayResult<Json<Collection>> {
    state
        .acp
        .save_skill_collection(request)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(delete, path = "/api/v1/acp/skills/collections/{id}", tag = "acp",
    params(("id" = String, Path), ("revision" = String, Query)),
    responses((status = 200, description = "Delete a collection at a known revision")))]
pub(crate) async fn delete_skill_collection(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Query(query): Query<RevisionQuery>,
) -> GatewayResult<Json<serde_json::Value>> {
    state
        .acp
        .delete_skill_collection(id, query.revision)
        .await
        .map(|()| Json(serde_json::json!({})))
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/locks/export", tag = "acp",
    request_body = ExportSelection,
    responses((status = 200, description = "Exact portable versions for a selection or verified session reads", body = SkillLock)))]
pub(crate) async fn export_skill_lock(
    State(state): State<GatewayState>,
    Json(request): Json<ExportSelection>,
) -> GatewayResult<Json<SkillLock>> {
    state
        .acp
        .export_skill_lock(request)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/locks/bundle", tag = "acp",
    request_body = ExportSelection,
    responses((status = 200, description = "Offline ZIP of the lock and its files", content_type = "application/zip", body = Vec<u8>)))]
pub(crate) async fn export_skill_bundle(
    State(state): State<GatewayState>,
    Json(request): Json<ExportSelection>,
) -> GatewayResult<Response> {
    state
        .acp
        .export_skill_bundle(request)
        .await
        .map(archive)
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/locks/import", tag = "acp",
    request_body(content = Vec<u8>, content_type = "application/zip"),
    responses((status = 200, description = "Verify an offline ZIP without installing its contents", body = BundleImport)))]
pub(crate) async fn import_skill_bundle(
    State(state): State<GatewayState>,
    body: Bytes,
) -> GatewayResult<Json<BundleImport>> {
    state
        .acp
        .import_skill_bundle(body.to_vec())
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(get, path = "/api/v1/acp/skills/locks/project", tag = "acp",
    params(("workspace_id" = String, Query)),
    responses((status = 200, description = "Read the local workspace lock", body = ProjectFile)))]
pub(crate) async fn read_project_skill_lock(
    State(state): State<GatewayState>,
    Query(query): Query<ProjectQuery>,
) -> GatewayResult<Json<ProjectFile>> {
    state
        .acp
        .read_project_skill_lock(&query.workspace_id)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(put, path = "/api/v1/acp/skills/locks/project", tag = "acp",
    request_body = WriteLock,
    responses((status = 200, description = "Save a lock if the workspace file is unchanged", body = ProjectFile)))]
pub(crate) async fn write_project_skill_lock(
    State(state): State<GatewayState>,
    Json(request): Json<WriteLock>,
) -> GatewayResult<Json<ProjectFile>> {
    state
        .acp
        .write_project_skill_lock(request)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/locks/check", tag = "acp",
    request_body = RestoreRequest,
    responses((status = 200, description = "Inspect project directories without downloading packages", body = [CheckResult])))]
pub(crate) async fn check_project_skills(
    State(state): State<GatewayState>,
    Json(request): Json<RestoreRequest>,
) -> GatewayResult<Json<Vec<CheckResult>>> {
    state
        .acp
        .check_project_skills(request)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/locks/preview", tag = "acp",
    request_body = RestoreRequest,
    responses((status = 200, description = "Stage and verify project changes before apply", body = PreviewResult)))]
pub(crate) async fn preview_project_skills(
    State(state): State<GatewayState>,
    Json(request): Json<RestoreRequest>,
) -> GatewayResult<Json<PreviewResult>> {
    state
        .acp
        .preview_project_skills(request)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(get, path = "/api/v1/acp/skills/studio", tag = "acp",
    responses((status = 200, description = "Private drafts", body = [DraftSummary])))]
pub(crate) async fn skill_drafts(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<Vec<DraftSummary>>> {
    state.acp.skill_drafts().await.map(Json).map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/studio", tag = "acp",
    request_body = StudioRequest,
    responses((status = 200, description = "Create, inspect or save a draft", body = Draft)))]
pub(crate) async fn edit_skill_draft(
    State(state): State<GatewayState>,
    Json(request): Json<StudioRequest>,
) -> GatewayResult<Json<Draft>> {
    state
        .acp
        .edit_skill_draft(request)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/studio/delete", tag = "acp",
    request_body = DraftRevision,
    responses((status = 200, description = "Delete the selected draft revision")))]
pub(crate) async fn delete_skill_draft(
    State(state): State<GatewayState>,
    Json(request): Json<DraftRevision>,
) -> GatewayResult<Json<serde_json::Value>> {
    state
        .acp
        .delete_skill_draft(request.name, request.revision)
        .await
        .map(|()| Json(serde_json::json!({})))
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/studio/package", tag = "acp",
    request_body = DraftRevision,
    responses((status = 200, description = "Prepare a draft for the installation preview", body = SkillCandidate)))]
pub(crate) async fn package_skill_draft(
    State(state): State<GatewayState>,
    Json(request): Json<DraftRevision>,
) -> GatewayResult<Json<SkillCandidate>> {
    state
        .acp
        .package_skill_draft(request.name, request.revision)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/studio/export", tag = "acp",
    request_body = DraftRevision,
    responses((status = 200, description = "Download a standard single-skill ZIP", content_type = "application/zip", body = Vec<u8>)))]
pub(crate) async fn export_skill_draft(
    State(state): State<GatewayState>,
    Json(request): Json<DraftRevision>,
) -> GatewayResult<Response> {
    state
        .acp
        .export_skill_draft(request.name, request.revision)
        .await
        .map(archive)
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/studio/trial", tag = "acp",
    request_body = TrialRequest,
    responses((status = 200, description = "Start a separate session to try this revision", body = TrialStarted)))]
pub(crate) async fn trial_skill_draft(
    State(state): State<GatewayState>,
    Json(request): Json<TrialRequest>,
) -> GatewayResult<Json<TrialStarted>> {
    state
        .acp
        .trial_skill_draft(request)
        .await
        .map(Json)
        .map_err(map_err)
}

pub(super) fn routes() -> Router<GatewayState> {
    Router::new()
        .route(
            "/acp/skills/collections",
            get(skill_collections).post(save_skill_collection),
        )
        .route(
            "/acp/skills/collections/{id}",
            delete(delete_skill_collection),
        )
        .route("/acp/skills/locks/export", post(export_skill_lock))
        .route("/acp/skills/locks/bundle", post(export_skill_bundle))
        .route(
            "/acp/skills/locks/import",
            post(import_skill_bundle).layer(DefaultBodyLimit::max(MAX_ARCHIVE_BYTES)),
        )
        .route(
            "/acp/skills/locks/project",
            get(read_project_skill_lock).put(write_project_skill_lock),
        )
        .route("/acp/skills/locks/check", post(check_project_skills))
        .route("/acp/skills/locks/preview", post(preview_project_skills))
        .route(
            "/acp/skills/studio",
            get(skill_drafts)
                .post(edit_skill_draft)
                // Allow a full-sized text asset plus JSON escaping.
                .layer(DefaultBodyLimit::max(
                    2 * acp::skills::install::SKILL_PACKAGE_MAX_SINGLE_FILE_BYTES as usize + 4096,
                )),
        )
        .route("/acp/skills/studio/delete", post(delete_skill_draft))
        .route("/acp/skills/studio/package", post(package_skill_draft))
        .route("/acp/skills/studio/export", post(export_skill_draft))
        .route("/acp/skills/studio/trial", post(trial_skill_draft))
}
