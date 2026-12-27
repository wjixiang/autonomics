//! Independent embedding configuration for research services.

use axum::{Json, extract::State, http::StatusCode};

use super::error::{GatewayError, GatewayResult};
use super::state::GatewayState;
use crate::proto::{EmbeddingConfigView, SaveEmbeddingConfigRequest};

#[utoipa::path(get, path = "/api/v1/embedding-config", tag = "settings", responses((status = 200, body = EmbeddingConfigView)))]
pub(crate) async fn get_embedding_config(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<EmbeddingConfigView>> {
    let config = match state.config.embedding_settings().map_err(internal)? {
        Some(json) => serde_json::from_str(&json).map_err(internal)?,
        None => state.embedding_defaults,
    };
    Ok(Json(config.into()))
}

#[utoipa::path(put, path = "/api/v1/embedding-config", tag = "settings", request_body = SaveEmbeddingConfigRequest, responses((status = 200, body = EmbeddingConfigView), (status = 400, description = "Invalid embedding config")))]
pub(crate) async fn put_embedding_config(
    State(state): State<GatewayState>,
    Json(req): Json<SaveEmbeddingConfigRequest>,
) -> GatewayResult<Json<EmbeddingConfigView>> {
    let config = text_embedding::EmbeddingConfig::from(req.config);
    let invalid = if config.enabled
        && (config.base_url.trim().is_empty() || config.model.trim().is_empty())
    {
        Some("Ollama base URL and model must not be empty")
    } else if config.batch_size == 0 {
        Some("Ollama batch size must be greater than zero")
    } else if config.timeout_secs == 0 {
        Some("Ollama timeout must be greater than zero")
    } else {
        None
    };
    if let Some(message) = invalid {
        return Err(GatewayError::Message(message.into()));
    }
    state
        .config
        .save_embedding_settings(serde_json::to_string(&config).map_err(internal)?)
        .map_err(internal)?;
    Ok(Json(config.into()))
}

fn internal(error: impl std::fmt::Display) -> GatewayError {
    GatewayError::Status(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
}
