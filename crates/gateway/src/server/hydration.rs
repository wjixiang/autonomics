//! Frontend bootstrap handlers.

use axum::Json;
use axum::extract::State;
#[cfg(feature = "test-util")]
use axum::http::StatusCode;

#[cfg(feature = "test-util")]
use super::error::GatewayError;
use super::error::GatewayResult;
use super::state::GatewayState;
use crate::proto::*;

#[utoipa::path(get, path = "/api/v1/state", tag = "hydration", responses((status = 200, body = GatewaySnapshot)))]
pub(crate) async fn get_state(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<serde_json::Value>> {
    let display_settings = super::settings::display_settings(&state);
    #[cfg(feature = "test-util")]
    if let Some(harness) = &state.legacy {
        let catalog: ModelCatalog = harness
            .models
            .catalog()
            .await
            .map_err(|error| {
                GatewayError::Status(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            })?
            .into();
        let agents = harness
            .control
            .get_status()
            .await
            .map(|status| status.agents)
            .unwrap_or_default();
        return Ok(Json(serde_json::json!(StateSnapshot {
            last_seq: state.hub.last_seq(),
            active_model_spec: catalog.active_model.clone(),
            agents,
            contexts: harness.contexts.snapshot(),
            display_settings,
            runtime_defaults: harness.infra.memory.runtime_config(),
            model_catalog: catalog,
        })));
    }
    Ok(Json(serde_json::json!(GatewaySnapshot {
        last_seq: state.hub.last_seq(),
        display_settings,
    })))
}
