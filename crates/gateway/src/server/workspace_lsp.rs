use std::{path::Path, sync::Arc};

use acp::{AcpManager, Workspace, WorkspaceLspAccess};
use autonomics_lsp::{DefinitionQuery, DefinitionResult, LspError, LspService};
use axum::extract::{Path as RoutePath, State};
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use research_tools::tools::{ToolError, ToolFunction, ToolRegistration};
use research_tools::{ToolResult, tool};
use serde::Deserialize;
use serde_json::json;

use super::error::{GatewayError, GatewayResult};
use super::state::GatewayState;

pub(super) fn routes() -> Router<GatewayState> {
    Router::new().route("/acp/workspaces/{id}/lsp/definition", post(definition))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/workspaces/{id}/lsp/definition",
    tag = "acp",
    params(("id" = String, Path, description = "Workspace ID")),
    request_body = DefinitionQuery,
    responses(
        (status = 200, body = DefinitionResult),
        (status = 403, description = "Language services disabled"),
        (status = 409, description = "Saved file revision changed"),
        (status = 503, description = "Language server unavailable or indexing"),
    )
)]
pub(crate) async fn definition(
    State(state): State<GatewayState>,
    RoutePath(id): RoutePath<String>,
    Json(query): Json<DefinitionQuery>,
) -> GatewayResult<Json<DefinitionResult>> {
    let workspace = state
        .acp
        .workspaces()
        .get(&id)
        .await
        .map_err(super::acp::map_err)?;
    if workspace.lsp_access == WorkspaceLspAccess::Disabled || !active_local(&workspace) {
        return Err(GatewayError::Coded(
            StatusCode::FORBIDDEN,
            "lsp_disabled",
            "Enable language services in this local workspace's settings.".to_owned(),
        ));
    }
    let result = query_definition(&state.acp, &state.lsp, &workspace, query)
        .await
        .map_err(http_error)?;
    let current = state
        .acp
        .workspaces()
        .get(&id)
        .await
        .map_err(super::acp::map_err)?;
    if current.root_path != workspace.root_path
        || current.lsp_access == WorkspaceLspAccess::Disabled
        || !active_local(&current)
    {
        return Err(http_error(LspError::Cancelled));
    }
    Ok(Json(result))
}

fn active_local(workspace: &Workspace) -> bool {
    !workspace.archived && workspace.remote_root_path.is_none()
}

async fn query_definition(
    acp: &AcpManager,
    lsp: &LspService,
    workspace: &Workspace,
    query: DefinitionQuery,
) -> Result<DefinitionResult, LspError> {
    let root = Path::new(&workspace.root_path);
    if tokio::fs::canonicalize(root).await.as_deref().ok() != Some(root) {
        return Err(LspError::InvalidPath);
    }
    let files = acp
        .workspaces()
        .files(workspace)
        .map_err(|_| LspError::InvalidPath)?;
    lsp.definition(&workspace.id, &files, query).await
}

fn http_error(error: LspError) -> GatewayError {
    let status = match error {
        LspError::InvalidPath | LspError::InvalidText | LspError::InvalidPosition => {
            StatusCode::UNPROCESSABLE_ENTITY
        }
        LspError::UnsupportedLanguage
        | LspError::ProjectNotFound
        | LspError::UnsupportedCapability => StatusCode::NOT_IMPLEMENTED,
        LspError::StaleRevision => StatusCode::CONFLICT,
        LspError::Timeout => StatusCode::GATEWAY_TIMEOUT,
        LspError::Cancelled => StatusCode::FORBIDDEN,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    };
    GatewayError::Coded(status, error.code(), error.to_string())
}

#[derive(Deserialize, serde::Serialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CodeAction {
    Definition,
}

#[tool(
    name = "code_intel",
    description = "Find symbol definitions in saved code in the current ACP workspace. Pass a workspace-relative file path and a one-based line and UTF-16 column on the symbol. Results contain paths and ranges you can cite as path:line:column."
)]
#[serde(deny_unknown_fields)]
pub struct CodeIntelInput {
    #[desc = "Read-only action. Use definition to resolve a symbol at the given position."]
    action: CodeAction,
    #[desc = "Path of the saved source file, relative to this workspace."]
    path: String,
    #[desc = "One-based line number."]
    line: u32,
    #[desc = "One-based column in UTF-16 code units."]
    column: u32,
    #[desc = "Revision of this file from a previous query, if known."]
    expected_revision: Option<String>,
}

struct CodeIntel {
    acp: Arc<AcpManager>,
    lsp: Arc<LspService>,
    session_id: String,
    workspace: Workspace,
}

pub(super) async fn code_intel_registration(
    acp: &Arc<AcpManager>,
    lsp: &Arc<LspService>,
    session_id: &str,
    workspace_id: &str,
) -> Option<ToolRegistration> {
    let workspace = acp.workspaces().get(workspace_id).await.ok()?;
    if !active_local(&workspace) || workspace.lsp_access != WorkspaceLspAccess::EditorAndAgent {
        return None;
    }
    Some(ToolRegistration::from(CodeIntel {
        acp: acp.clone(),
        lsp: lsp.clone(),
        session_id: session_id.to_owned(),
        workspace,
    }))
}

#[async_trait::async_trait]
impl ToolFunction for CodeIntel {
    type Input = CodeIntelInput;

    fn timeout_seconds(&self) -> u64 {
        35
    }

    async fn run(&self, input: CodeIntelInput) -> Result<ToolResult, ToolError> {
        let outcome = match input.action {
            CodeAction::Definition => {
                query_definition(
                    &self.acp,
                    &self.lsp,
                    &self.workspace,
                    DefinitionQuery {
                        path: input.path,
                        line: input.line,
                        column: input.column,
                        expected_revision: input.expected_revision,
                    },
                )
                .await
            }
        };
        // Tool listings can be cached by the harness, and access can change
        // while the language server is busy. Check again before returning.
        let session = self.acp.session_research_mcp_policy(&self.session_id).await;
        let workspace = self.acp.workspaces().get(&self.workspace.id).await;
        if !session.is_ok_and(|session| {
            session.is_some_and(|scope| {
                !scope.citation_verification
                    && scope.workspace_id.as_ref() == Some(&self.workspace.id)
            })
        }) || !workspace.is_ok_and(|ws| {
            active_local(&ws)
                && ws.root_path == self.workspace.root_path
                && ws.lsp_access == WorkspaceLspAccess::EditorAndAgent
        }) {
            return Ok(tool_error(LspError::Cancelled));
        }
        match outcome {
            Ok(mut response) => {
                let mut value =
                    serde_json::to_value(&response).expect("definition result serializes");
                while serde_json::to_string_pretty(&value)
                    .expect("value serializes")
                    .len()
                    > 16 * 1024
                {
                    response.items.pop();
                    response.truncated = true;
                    value = serde_json::to_value(&response).expect("definition result serializes");
                }
                Ok(ToolResult::success_json(value))
            }
            Err(error) => Ok(tool_error(error)),
        }
    }
}

fn tool_error(error: LspError) -> ToolResult {
    let mut result = ToolResult::success_json(json!({
        "state": error.code(),
        "error": error.to_string(),
    }));
    result.is_error = Some(true);
    result
}
