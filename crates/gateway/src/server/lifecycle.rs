//! Daemon lifecycle and API metadata handlers.

use axum::Json;
use axum::extract::State;
use serde_json::json;

use super::state::GatewayState;
use crate::proto::*;

// ── daemon lifecycle ─────────────────────────────────────────────────

#[utoipa::path(get, path = "/api/v1/gateway/status", tag = "gateway", responses((status = 200, body = GatewayStatus)))]
pub(crate) async fn gateway_status(State(state): State<GatewayState>) -> Json<GatewayStatus> {
    Json(GatewayStatus {
        pid: std::process::id(),
        addr: state
            .addr
            .load_full()
            .map(|addr| addr.to_string())
            .unwrap_or_default(),
        version: state.version.to_string(),
        uptime_secs: state.started.elapsed().as_secs(),
        last_seq: state.hub.last_seq(),
        acp_session_count: state.acp.active_session_ids().await.len(),
    })
}

pub(crate) async fn api_index() -> Json<serde_json::Value> {
    Json(json!({
        "name": "scifleet-gateway",
        "version": 1,
        "modules": ["gateway", "acp", "storage", "bib", "wiki"],
        "swagger_url": "/swagger-ui",
        "openapi_url": "/api/v1/api-docs/openapi.json",
    }))
}

use axum::{
    extract::Request,
    http::StatusCode,
    middleware::Next,
    response::{IntoResponse, Response},
};

pub(super) async fn check_ready(
    State(state): State<GatewayState>,
    req: Request,
    next: Next,
) -> Response {
    if req.uri().path() == "/api/ready"
        && (state.shutdown.is_cancelled()
            || state.addr.load().is_none()
            || *state.tasks.draining.read().await)
    {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    next.run(req).await
}

pub(super) async fn admit_work(
    State(state): State<GatewayState>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();
    if req.method().is_safe()
        || path.ends_with("/stop")
        || path.ends_with("/cancel")
        || path.contains("/permissions/")
    {
        return next.run(req).await;
    }
    let draining = state.tasks.draining.read().await;
    if *draining {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    next.run(req).await
}

pub(super) async fn drain(
    State(state): State<GatewayState>,
    Json(enabled): Json<bool>,
) -> Response {
    state.tasks.set_draining(enabled).await;
    drain_status(State(state)).await
}

pub(super) async fn drain_status(State(state): State<GatewayState>) -> Response {
    let draining = *state.tasks.draining.read().await;
    let Ok(work) = state.tasks.pending_work().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let sessions = state.acp.active_session_ids().await.len();
    Json(json!({
        "draining": draining,
        "pending_work": work,
        "live_sessions": sessions,
        "idle": draining && work == 0 && sessions == 0
    }))
    .into_response()
}
