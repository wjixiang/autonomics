//! Frontend bootstrap handlers.

use axum::Json;
use axum::extract::State;

use super::state::GatewayState;
use crate::proto::*;

#[utoipa::path(get, path = "/api/v1/state", tag = "hydration", responses((status = 200, body = GatewaySnapshot)))]
pub(crate) async fn get_state(State(state): State<GatewayState>) -> Json<GatewaySnapshot> {
    let display_settings = super::settings::display_settings(&state);
    Json(GatewaySnapshot {
        last_seq: state.hub.last_seq(),
        display_settings,
    })
}
