//! Per-session skill recommendations and confirmed reads.
use acp::skills::history::SkillEvidence;
use axum::extract::{Path, Query, State};
use axum::routing::{get, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use super::acp::map_err;
use super::error::GatewayResult;
use super::state::GatewayState;

pub(super) fn routes() -> Router<GatewayState> {
    Router::new()
        .route("/acp/skills/history", get(skill_history))
        .route("/acp/sessions/{id}/skills/{name}", put(mute_session_skill))
}

#[derive(Deserialize)]
pub(crate) struct HistoryQuery {
    name: Option<String>,
    session_id: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/acp/skills/history", tag = "acp",
    params(("name" = Option<String>, Query, description = "Filter by full skill name"),
           ("session_id" = Option<String>, Query, description = "Include all turns from this session")),
    responses((status = 200, description = "Skill evidence, newest first. Up to 50 rows when querying across sessions.", body = [SkillEvidence])))]
pub(crate) async fn skill_history(
    State(state): State<GatewayState>,
    Query(filter): Query<HistoryQuery>,
) -> GatewayResult<Json<Vec<SkillEvidence>>> {
    state
        .acp
        .skill_history(filter.name.as_deref(), filter.session_id.as_deref())
        .await
        .map(Json)
        .map_err(map_err)
}

#[derive(Deserialize, Serialize, utoipa::ToSchema)]
pub(crate) struct MuteRequest {
    muted: bool,
}

#[utoipa::path(put, path = "/api/v1/acp/sessions/{id}/skills/{name}", tag = "acp",
    params(("id" = String, Path), ("name" = String, Path)),
    request_body = MuteRequest,
    responses((status = 200, description = "Session recommendation preference", body = MuteRequest)))]
pub(crate) async fn mute_session_skill(
    State(state): State<GatewayState>,
    Path((id, name)): Path<(String, String)>,
    Json(request): Json<MuteRequest>,
) -> GatewayResult<Json<MuteRequest>> {
    state
        .acp
        .mute_session_skill(&id, &name, request.muted)
        .await
        .map_err(map_err)?;
    Ok(Json(request))
}
