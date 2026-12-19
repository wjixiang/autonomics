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
        #[cfg(feature = "test-util")]
        agent_count: state
            .legacy
            .as_ref()
            .map_or(0, |harness| harness.contexts.snapshot().len()),
        #[cfg(not(feature = "test-util"))]
        agent_count: 0,
    })
}

pub(crate) async fn api_index() -> Json<serde_json::Value> {
    Json(json!({
        "name": "autonomics-gateway",
        "version": 1,
        "modules": ["gateway", "acp", "storage", "bib", "wiki"],
        "swagger_url": "/swagger-ui",
        "openapi_url": "/api/v1/api-docs/openapi.json",
    }))
}
