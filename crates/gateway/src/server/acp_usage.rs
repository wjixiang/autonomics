//! External harness account usage REST API (`/api/v1/acp/usage/*`): the
//! quota readings shown in the status bar, their display preferences, and
//! the optional credentials some providers need. Saved credentials are
//! sealed in the vault on the host and never appear in a response.

use std::collections::BTreeMap;
use std::sync::Arc;

use acp::usage::{
    AccountUsageState, RefreshUsageRequest, SaveUsageCredentialRequest,
    UpdateUsagePreferencesRequest, UsageProviderId,
};
use async_trait::async_trait;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use research_tools::tools::{ToolError, ToolFunction};
use research_tools::{ToolDefinition, ToolInput, ToolInputSchema, ToolResult};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::acp::map_err;
use super::error::{GatewayError, GatewayResult};
use super::state::GatewayState;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AcpGetUsageInput {}

impl ToolInput for AcpGetUsageInput {
    fn definition() -> ToolDefinition {
        ToolDefinition {
            name: "acp_get_usage".into(),
            description: concat!(
                "Read current Autonomics ACP account usage snapshots, including provider status, ",
                "quota windows, reset times, and refresh status. Reads the existing usage monitor ",
                "without triggering a refresh."
            )
            .into(),
            input_schema: ToolInputSchema::from_root_schema(json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false,
            })),
        }
    }
}

pub(super) struct AcpGetUsageTool {
    pub(super) acp: Arc<acp::AcpManager>,
}

#[async_trait]
impl ToolFunction for AcpGetUsageTool {
    type Input = AcpGetUsageInput;

    async fn run(&self, _input: Self::Input) -> Result<ToolResult, ToolError> {
        let usage = self.acp.account_usage_state();
        Ok(ToolResult::success_json(json!({
            "providers": usage.providers,
            "refreshing": usage.refreshing,
            "last_full_refresh_at": usage.last_full_refresh_at,
        })))
    }
}

pub(super) fn routes() -> Router<GatewayState> {
    Router::new()
        .route("/acp/usage", get(get_usage))
        .route("/acp/usage/refresh", post(refresh_usage))
        .route("/acp/usage/preferences", put(update_preferences))
        .route(
            "/acp/usage/credentials/{provider}",
            put(save_credential).delete(clear_credential),
        )
}

fn parse_provider(provider: &str) -> Result<UsageProviderId, GatewayError> {
    UsageProviderId::parse(provider).ok_or_else(|| {
        GatewayError::Status(
            StatusCode::NOT_FOUND,
            format!("unknown usage provider `{provider}`"),
        )
    })
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/usage",
    tag = "acp",
    responses((status = 200, body = AccountUsageState))
)]
pub(crate) async fn get_usage(State(state): State<GatewayState>) -> Json<AccountUsageState> {
    Json(state.acp.account_usage_state())
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/usage/refresh",
    tag = "acp",
    request_body(content = RefreshUsageRequest),
    responses((status = 200, body = AccountUsageState))
)]
pub(crate) async fn refresh_usage(
    State(state): State<GatewayState>,
    body: Bytes,
) -> GatewayResult<Json<AccountUsageState>> {
    // An empty body means "every provider, now".
    let request: RefreshUsageRequest = if body.is_empty() {
        RefreshUsageRequest {
            provider: None,
            force: true,
        }
    } else {
        serde_json::from_slice(&body).map_err(|error| {
            GatewayError::Status(
                StatusCode::BAD_REQUEST,
                format!("invalid refresh request: {error}"),
            )
        })?
    };
    let state = state
        .acp
        .refresh_account_usage(request.provider, request.force)
        .await;
    Ok(Json(state))
}

#[utoipa::path(
    put,
    path = "/api/v1/acp/usage/preferences",
    tag = "acp",
    request_body(content = UpdateUsagePreferencesRequest),
    responses((status = 200, body = AccountUsageState))
)]
pub(crate) async fn update_preferences(
    State(state): State<GatewayState>,
    Json(patch): Json<UpdateUsagePreferencesRequest>,
) -> GatewayResult<Json<AccountUsageState>> {
    let usage = state
        .acp
        .update_usage_preferences(patch)
        .await
        .map_err(map_err)?;
    Ok(Json(usage))
}

#[utoipa::path(
    put,
    path = "/api/v1/acp/usage/credentials/{provider}",
    tag = "acp",
    params(("provider" = UsageProviderId, Path, description = "Provider that takes a saved credential")),
    request_body(content = SaveUsageCredentialRequest),
    responses((status = 200, body = AccountUsageState))
)]
pub(crate) async fn save_credential(
    State(state): State<GatewayState>,
    Path(provider): Path<String>,
    Json(request): Json<SaveUsageCredentialRequest>,
) -> GatewayResult<Json<AccountUsageState>> {
    let provider = parse_provider(&provider)?;
    let allowed = allowed_fields(provider);
    if let Some(field) = request
        .fields
        .keys()
        .find(|field| !allowed.contains(&field.as_str()))
    {
        return Err(GatewayError::Status(
            StatusCode::BAD_REQUEST,
            format!(
                "`{field}` is not a credential {} takes ({})",
                provider.display_name(),
                allowed.join(", ")
            ),
        ));
    }
    if request
        .fields
        .iter()
        .any(|(field, value)| field.len() > 64 || value.len() > 16 * 1024)
    {
        return Err(GatewayError::Status(
            StatusCode::BAD_REQUEST,
            "credential field is too large".into(),
        ));
    }
    let usage = state
        .acp
        .save_usage_credential(provider, &request.fields)
        .await
        .map_err(map_err)?;
    Ok(Json(usage))
}

#[utoipa::path(
    delete,
    path = "/api/v1/acp/usage/credentials/{provider}",
    tag = "acp",
    params(("provider" = UsageProviderId, Path, description = "Provider whose saved credential is forgotten")),
    responses((status = 200, body = AccountUsageState))
)]
pub(crate) async fn clear_credential(
    State(state): State<GatewayState>,
    Path(provider): Path<String>,
) -> GatewayResult<Json<AccountUsageState>> {
    let provider = parse_provider(&provider)?;
    let usage = state
        .acp
        .clear_usage_credential(provider)
        .await
        .map_err(map_err)?;
    Ok(Json(usage))
}

/// The credential fields a provider takes.
fn allowed_fields(provider: UsageProviderId) -> &'static [&'static str] {
    match provider {
        UsageProviderId::Deepseek => &["api_key"],
        UsageProviderId::Minimax => &["api_key", "cookie", "group_id"],
        UsageProviderId::OpencodeGo => &["api_key", "cookie", "workspace_id"],
        UsageProviderId::Zcode => &["api_key"],
        _ => &[],
    }
}
