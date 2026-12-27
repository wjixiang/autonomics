//! Independent embedding configuration for research services.

use axum::{Json, extract::State, http::StatusCode};

use crate::proto::{
    EmbeddingCatalog, EmbeddingProfile, EmbeddingProfiles, ProfileRef, ProfileSettings,
};
use runtime::embedding_runtime::RegistryError;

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

fn registry_error(err: RegistryError) -> GatewayError {
    let status = match err {
        RegistryError::Invalid(_) => StatusCode::BAD_REQUEST,
        RegistryError::Missing => StatusCode::NOT_FOUND,
        RegistryError::Corrupt => StatusCode::CONFLICT,
        _ => return internal("embedding registry unavailable"),
    };
    GatewayError::Status(status, err.to_string())
}

#[utoipa::path(get, path = "/api/v1/embedding/catalog", tag = "embedding", responses((status = 200, body = EmbeddingCatalog)))]
pub(crate) async fn embedding_catalog(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<EmbeddingCatalog>> {
    Ok(Json(state.infra.embeddings.catalog()))
}

#[utoipa::path(get, path = "/api/v1/embedding/profiles", tag = "embedding", responses((status = 200, body = EmbeddingProfiles)))]
pub(crate) async fn embedding_profiles(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<EmbeddingProfiles>> {
    Ok(Json(
        state.infra.embeddings.profiles().map_err(registry_error)?,
    ))
}

#[utoipa::path(post, path = "/api/v1/embedding/profiles", tag = "embedding", request_body = ProfileSettings, responses((status = 200, body = EmbeddingProfile)))]
pub(crate) async fn register_embedding_profile(
    State(state): State<GatewayState>,
    Json(input): Json<ProfileSettings>,
) -> GatewayResult<Json<EmbeddingProfile>> {
    Ok(Json(
        state
            .infra
            .embeddings
            .register(input)
            .map_err(registry_error)?,
    ))
}

#[utoipa::path(put, path = "/api/v1/embedding/profiles/default", tag = "embedding", request_body = ProfileRef, responses((status = 200, body = ProfileRef)))]
pub(crate) async fn set_default_embedding_profile(
    State(state): State<GatewayState>,
    Json(input): Json<ProfileRef>,
) -> GatewayResult<Json<ProfileRef>> {
    state
        .infra
        .embeddings
        .set_default(&input)
        .map_err(registry_error)?;
    Ok(Json(input))
}
