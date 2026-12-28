mod agent;
pub(crate) mod install;
mod npm;

use std::convert::Infallible;
use std::path::Path;
use std::time::Duration;

use acp::{AcpManager, LspAccess, Workspace};
use autonomics_lsp::{
    CompletionResult, Cursor, DefinitionQuery, DefinitionResult, DiagnosticsResult, DraftView,
    FileQuery, HoverResult, LspError, Query, QueryResult,
};
use axum::extract::{DefaultBodyLimit, Path as RoutePath, Query as RouteQuery, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures::Stream;
use local_fs::workspace::WorkspaceFiles;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use self::install::InstallStatus;
use super::error::{GatewayError, GatewayResult};
use super::state::GatewayState;

pub(super) use agent::code_intel_registration;

pub(super) fn routes() -> Router<GatewayState> {
    Router::new()
        .route("/lsp/servers", get(servers))
        .route("/lsp/servers/{server}/check", post(check_server))
        .route("/lsp/server", post(change_global_server))
        .route("/acp/workspaces/{id}/lsp/servers", get(workspace_servers))
        .route(
            "/acp/workspaces/{id}/lsp/servers/{server}/check",
            post(check_workspace_server),
        )
        .route(
            "/acp/workspaces/{id}/lsp/server",
            get(server_status).post(change_server),
        )
        .route("/acp/workspaces/{id}/lsp/definition", post(definition))
        .route(
            "/acp/workspaces/{id}/lsp/query",
            post(editor_query).layer(DefaultBodyLimit::max(7 * 1024 * 1024)),
        )
        .route(
            "/acp/workspaces/{id}/lsp/diagnostic-events",
            get(diagnostic_events),
        )
}

#[derive(Serialize, utoipa::ToSchema)]
pub(crate) struct RegistryEntry {
    languages: Vec<String>,
    command: String,
    package: Option<String>,
    status: InstallStatus,
}

#[utoipa::path(get, path = "/api/v1/acp/workspaces/{id}/lsp/servers", tag = "acp",
    params(("id" = String, Path)), responses((status = 200, body = [RegistryEntry])))]
pub(crate) async fn workspace_servers(
    State(state): State<GatewayState>,
    RoutePath(id): RoutePath<String>,
) -> GatewayResult<Json<Vec<RegistryEntry>>> {
    editor_workspace(&state.acp, &id).await?;
    servers(State(state)).await
}

#[utoipa::path(get, path = "/api/v1/lsp/servers", tag = "acp",
    responses((status = 200, body = [RegistryEntry])))]
pub(crate) async fn servers(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<Vec<RegistryEntry>>> {
    require_editor(&state.acp)?;
    Ok(Json(
        state
            .lsp
            .servers()
            .into_iter()
            .map(|info| RegistryEntry {
                languages: info.languages,
                command: info.command,
                package: info.package,
                status: state.lsp_installs.status(info.analysis),
            })
            .collect(),
    ))
}

#[utoipa::path(post, path = "/api/v1/acp/workspaces/{id}/lsp/servers/{server}/check", tag = "acp",
    params(("id" = String, Path), ("server" = String, Path)), responses((status = 204, description = "Handshake succeeded")))]
pub(crate) async fn check_workspace_server(
    State(state): State<GatewayState>,
    RoutePath((id, server)): RoutePath<(String, String)>,
) -> GatewayResult<StatusCode> {
    let workspace = editor_workspace(&state.acp, &id).await?;
    let status = check_server(State(state.clone()), RoutePath(server)).await?;
    confirm_editor_scope(&state.acp, &workspace).await?;
    Ok(status)
}

#[utoipa::path(post, path = "/api/v1/lsp/servers/{server}/check", tag = "acp",
    params(("server" = String, Path)), responses((status = 204, description = "Handshake succeeded")))]
pub(crate) async fn check_server(
    State(state): State<GatewayState>,
    RoutePath(server): RoutePath<String>,
) -> GatewayResult<StatusCode> {
    let scope = state.lsp.workspace_scope("");
    require_editor(&state.acp)?;
    let dir = tempfile::tempdir().map_err(|e| GatewayError::Message(e.to_string()))?;
    let root = dir
        .path()
        .canonicalize()
        .map_err(|e| GatewayError::Message(e.to_string()))?;
    state
        .lsp
        .check_server(&server, &root, &scope)
        .await
        .map_err(http_error)?;
    require_editor(&state.acp)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub(crate) struct ServerPath {
    path: String,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ChangeServer {
    path: Option<String>,
    server: Option<String>,
    revision: u64,
    /// Omit to restore the previous managed release.
    version: Option<String>,
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/workspaces/{id}/lsp/server",
    tag = "acp",
    params(("id" = String, Path), ("path" = String, Query)),
    responses((status = 200, body = InstallStatus), (status = 403, description = "Language services disabled"))
)]
pub(crate) async fn server_status(
    State(state): State<GatewayState>,
    RoutePath(id): RoutePath<String>,
    RouteQuery(input): RouteQuery<ServerPath>,
) -> GatewayResult<Json<InstallStatus>> {
    let workspace = editor_workspace(&state.acp, &id).await?;
    let files = workspace_files(&state.acp, &workspace)
        .await
        .map_err(http_error)?;
    let analysis = state
        .lsp
        .status(&id, &files, &input.path)
        .await
        .map_err(http_error)?;
    confirm_editor_scope(&state.acp, &workspace).await?;
    Ok(Json(state.lsp_installs.status(analysis)))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/workspaces/{id}/lsp/server",
    tag = "acp",
    params(("id" = String, Path)),
    request_body = ChangeServer,
    responses(
        (status = 200, body = InstallStatus),
        (status = 403, description = "Language services disabled"),
        (status = 409, description = "The selected version changed"),
        (status = 502, description = "Language server download or handshake failed"),
    )
)]
pub(crate) async fn change_server(
    State(state): State<GatewayState>,
    RoutePath(id): RoutePath<String>,
    Json(input): Json<ChangeServer>,
) -> GatewayResult<Json<InstallStatus>> {
    change_target(&state, Some(&id), input).await
}

#[utoipa::path(post, path = "/api/v1/lsp/server", tag = "acp", request_body = ChangeServer,
    responses((status = 200, body = InstallStatus)))]
pub(crate) async fn change_global_server(
    State(state): State<GatewayState>,
    Json(input): Json<ChangeServer>,
) -> GatewayResult<Json<InstallStatus>> {
    change_target(&state, None, input).await
}

async fn change_target(
    state: &GatewayState,
    id: Option<&str>,
    input: ChangeServer,
) -> GatewayResult<Json<InstallStatus>> {
    let scope = state.lsp.workspace_scope(id.unwrap_or_default());
    require_editor(&state.acp)?;
    let workspace = match id {
        Some(id) => Some(editor_workspace(&state.acp, id).await?),
        None => None,
    };
    let analysis_for_target = || async {
        match (&input.path, &input.server) {
            (Some(path), None) => {
                let workspace = workspace
                    .as_ref()
                    .ok_or_else(|| GatewayError::Message("Supply a server name".into()))?;
                let files = workspace_files(&state.acp, workspace)
                    .await
                    .map_err(http_error)?;
                state
                    .lsp
                    .status(&workspace.id, &files, path)
                    .await
                    .map_err(http_error)
            }
            (None, Some(server)) => state
                .lsp
                .servers()
                .into_iter()
                .find(|info| &info.analysis.server == server)
                .map(|info| info.analysis)
                .ok_or_else(|| GatewayError::Message("Unknown language server".into())),
            _ => Err(GatewayError::Message("Supply either path or server".into())),
        }
    };
    let analysis = analysis_for_target().await?;
    let change = async {
        if let Some(version) = input.version.as_deref() {
            state
                .lsp_installs
                .install(
                    &state.lsp,
                    &analysis.server,
                    version,
                    input.revision,
                    &scope,
                )
                .await
        } else {
            state
                .lsp_installs
                .restore(&state.lsp, &analysis.server, input.revision, &scope)
                .await
        }
    };
    tokio::select! {
        biased;
        _ = scope.cancelled() => return Err(http_error(LspError::Cancelled)),
        result = change => result.map_err(super::acp::map_err)?,
    }
    require_editor(&state.acp)?;
    if let Some(workspace) = &workspace {
        confirm_editor_scope(&state.acp, workspace).await?;
    }
    let analysis = analysis_for_target().await?;
    Ok(Json(state.lsp_installs.status(analysis)))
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
    let workspace = editor_workspace(&state.acp, &id).await?;
    let files = workspace_files(&state.acp, &workspace)
        .await
        .map_err(http_error)?;
    let result = state
        .lsp
        .definition(&id, &files, query)
        .await
        .map_err(http_error)?;
    confirm_editor_scope(&state.acp, &workspace).await?;
    Ok(Json(result))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum EditorAction {
    Definition,
    Diagnostics,
    Hover,
    References,
    Completion,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct EditorQuery {
    action: EditorAction,
    path: String,
    line: Option<u32>,
    column: Option<u32>,
    expected_revision: Option<String>,
    include_declaration: Option<bool>,
    trigger_character: Option<String>,
    draft: Option<DraftView>,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(untagged)]
pub(crate) enum EditorResult {
    Hover(HoverResult),
    References(DefinitionResult),
    Completion(CompletionResult),
    Diagnostics(DiagnosticsResult),
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/workspaces/{id}/lsp/query",
    tag = "acp",
    params(("id" = String, Path, description = "Workspace ID")),
    request_body = EditorQuery,
    responses(
        (status = 200, body = EditorResult),
        (status = 403, description = "Language services disabled"),
        (status = 409, description = "Saved file revision changed"),
        (status = 503, description = "Language server unavailable or indexing"),
    )
)]
pub(crate) async fn editor_query(
    State(state): State<GatewayState>,
    RoutePath(id): RoutePath<String>,
    Json(input): Json<EditorQuery>,
) -> GatewayResult<Json<EditorResult>> {
    let workspace = editor_workspace(&state.acp, &id).await?;
    let scope = state.lsp.workspace_scope(&id);
    confirm_editor_scope(&state.acp, &workspace).await?;
    let files = workspace_files(&state.acp, &workspace)
        .await
        .map_err(http_error)?;
    let at = Cursor {
        line: input.line.unwrap_or_default(),
        column: input.column.unwrap_or_default(),
    };
    let operation = match input.action {
        EditorAction::Definition => Query::Definition(at),
        EditorAction::Diagnostics => Query::Diagnostics,
        EditorAction::Hover => Query::Hover(at),
        EditorAction::References => {
            Query::References(at, input.include_declaration.unwrap_or(false))
        }
        EditorAction::Completion => Query::Completion(
            at,
            input.trigger_character.filter(|c| c.chars().count() == 1),
        ),
    };
    let file = FileQuery {
        path: input.path,
        expected_revision: input.expected_revision,
    };
    let result = state
        .lsp
        .query_editor(&id, &files, file, operation, input.draft, &scope)
        .await
        .map_err(http_error)?;
    confirm_editor_scope(&state.acp, &workspace).await?;
    Ok(Json(match result {
        QueryResult::Hover(result) => EditorResult::Hover(result),
        QueryResult::Locations(mut result) => {
            let limit = if matches!(input.action, EditorAction::Definition) {
                20
            } else {
                500
            };
            result.truncated |= result.items.len() > limit;
            result.items.truncate(limit);
            EditorResult::References(result)
        }
        QueryResult::Completion(result) => EditorResult::Completion(result),
        QueryResult::Diagnostics(mut result) => {
            limit_diagnostics(&mut result);
            EditorResult::Diagnostics(result)
        }
        QueryResult::Symbols(_) => unreachable!("editor requests do not include symbols"),
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/workspaces/{id}/lsp/diagnostic-events",
    tag = "acp",
    params(
        ("id" = String, Path, description = "Workspace ID"),
        ("path" = String, Query, description = "Workspace-relative path"),
        ("expected_revision" = Option<String>, Query, description = "Saved document revision"),
    ),
    responses(
        (status = 200, content_type = "text/event-stream", description = "Saved-file diagnostic snapshots"),
        (status = 403, description = "Language services disabled"),
    )
)]
pub(crate) async fn diagnostic_events(
    State(state): State<GatewayState>,
    RoutePath(id): RoutePath<String>,
    RouteQuery(file): RouteQuery<FileQuery>,
) -> GatewayResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    let workspace = editor_workspace(&state.acp, &id).await?;
    let snapshots = futures::stream::unfold(
        (state, workspace, file, Value::Null, Duration::ZERO),
        |(state, workspace, file, mut previous, mut delay)| async move {
            loop {
                let value = tokio::select! {
                    _ = state.shutdown.cancelled() => return None,
                    result = async {
                        tokio::time::sleep(delay).await;
                        diagnostic_snapshot(&state, &workspace, &file).await
                    } => result?,
                };
                delay = if value["state"] == "pending" || value["state"] == "indexing" {
                    Duration::from_millis(500)
                } else {
                    Duration::from_secs(2)
                };
                if value != previous {
                    let event = Event::default().event("snapshot").data(value.to_string());
                    previous = value;
                    return Some((Ok(event), (state, workspace, file, previous, delay)));
                }
            }
        },
    );
    Ok(Sse::new(snapshots).keep_alive(KeepAlive::default()))
}

async fn diagnostic_snapshot(
    state: &GatewayState,
    workspace: &Workspace,
    file: &FileQuery,
) -> Option<Value> {
    if confirm_editor_scope(&state.acp, workspace).await.is_err() {
        return None;
    }
    let files = workspace_files(&state.acp, workspace).await.ok()?;
    let result = state
        .lsp
        .query(
            &workspace.id,
            &files,
            FileQuery {
                path: file.path.clone(),
                expected_revision: file.expected_revision.clone(),
            },
            Query::Diagnostics,
        )
        .await;
    confirm_editor_scope(&state.acp, workspace).await.ok()?;
    match result {
        Ok(QueryResult::Diagnostics(mut report)) => {
            limit_diagnostics(&mut report);
            serde_json::to_value(report).ok()
        }
        Err(error) => {
            let capabilities = state
                .lsp
                .status(&workspace.id, &files, &file.path)
                .await
                .ok()
                .and_then(|status| status.capabilities);
            Some(
                json!({"state": error.code(), "capabilities": capabilities, "error": error.to_string()}),
            )
        }
        _ => None,
    }
}

fn require_editor(acp: &AcpManager) -> GatewayResult<()> {
    if acp.lsp_access() == LspAccess::Disabled {
        return Err(GatewayError::Coded(
            StatusCode::FORBIDDEN,
            "lsp_disabled",
            "Enable language services in global settings.".into(),
        ));
    }
    Ok(())
}

async fn editor_workspace(acp: &AcpManager, id: &str) -> GatewayResult<Workspace> {
    let workspace = acp
        .workspaces()
        .get(id)
        .await
        .map_err(super::acp::map_err)?;
    require_editor(acp)?;
    if !active_local(&workspace) {
        return Err(GatewayError::Coded(
            StatusCode::FORBIDDEN,
            "lsp_disabled",
            "Language services require an active local workspace.".to_owned(),
        ));
    }
    Ok(workspace)
}

async fn confirm_editor_scope(acp: &AcpManager, previous: &Workspace) -> GatewayResult<()> {
    let workspace = editor_workspace(acp, &previous.id).await?;
    if workspace.root_path != previous.root_path {
        return Err(http_error(LspError::Cancelled));
    }
    Ok(())
}

fn active_local(workspace: &Workspace) -> bool {
    !workspace.archived && workspace.remote_root_path.is_none()
}

async fn workspace_files(
    acp: &AcpManager,
    workspace: &Workspace,
) -> Result<WorkspaceFiles, LspError> {
    let root = Path::new(&workspace.root_path);
    if tokio::fs::canonicalize(root).await.as_deref().ok() != Some(root) {
        return Err(LspError::InvalidPath);
    }
    acp.workspaces()
        .files(workspace)
        .map_err(|_| LspError::InvalidPath)
}

fn http_error(error: LspError) -> GatewayError {
    let status = match error {
        LspError::InvalidPath
        | LspError::InvalidText
        | LspError::InvalidPosition
        | LspError::InvalidDraft => StatusCode::UNPROCESSABLE_ENTITY,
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

fn limit_diagnostics(result: &mut DiagnosticsResult) {
    result.truncated |= result.items.len() > 500;
    result.items.truncate(500);
}
