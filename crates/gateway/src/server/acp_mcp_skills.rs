//! Host MCP management, session `/mcp` inspection, dormant command discovery,
//! and Skill discovery/install REST routes (`/api/v1/acp/mcp/*`,
//! `/api/v1/acp/skills/*`, `/api/v1/acp/sessions/{id}/{mcp,restart,commands}`).

use std::collections::BTreeMap;
use std::path::PathBuf;

use acp::mcp::types::{
    DiscoveredMcpServer, McpFileAgent, McpHostList, McpProbeReport, McpServerDetails,
    McpServerInput, McpServerView, McpSignInProgress, McpWorkspaces, SessionMcpView,
};
use acp::skills::install::library::{
    ApplyRequest, ApplyResult, InventoryItem, PreviewRequest, PreviewResult, ResolveRequest,
    ResolveResult,
};
use acp::skills::install::managed::{
    BulkSkillAdoptionItem, BulkSkillAdoptionPreview, BulkSkillAdoptionResult,
    SkillManagementPreview, SkillManagementRequest,
};
use acp::skills::install::{
    ConflictResolution, ManagedSkillInstall, SkillInstallOutcome, SkillInstallSource,
    SkillScope as InstallSkillScope,
};
use acp::skills::providers::skill_providers;
use acp::skills::system::{
    SYSTEM_SKILLS, SystemSkill, SystemSkillChange, SystemSkillPreview, SystemSkillState,
};
use acp::skills::types::SkillDiscoveryResult;
use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use serde::{Deserialize, Serialize};

use super::acp::map_err;
use super::error::{GatewayError, GatewayResult};
use super::state::GatewayState;

pub(super) fn routes() -> Router<GatewayState> {
    Router::new()
        // ── Host MCP servers ─────────────────────────────────────────
        .route(
            "/acp/mcp/servers",
            get(list_mcp_servers).post(add_mcp_servers),
        )
        .route("/acp/mcp/servers/import-paste", post(import_mcp_paste))
        .route("/acp/mcp/install-via-acp", post(install_mcp_via_acp))
        .route(
            "/acp/mcp/install-sessions/{id}",
            get(get_mcp_install_status),
        )
        .route("/acp/mcp/servers/discovered", get(list_discovered_mcp))
        .route(
            "/acp/mcp/servers/import-discovered",
            post(import_discovered_mcp),
        )
        .route(
            "/acp/mcp/servers/{id}",
            get(get_mcp_server_details)
                .put(update_mcp_server)
                .delete(delete_mcp_server),
        )
        .route("/acp/mcp/servers/{id}/enabled", put(set_mcp_enabled))
        .route(
            "/acp/mcp/servers/{id}/shared-process",
            put(set_mcp_shared_process),
        )
        .route(
            "/acp/mcp/servers/{id}/agents/{agent}",
            put(set_mcp_agent_enabled),
        )
        .route("/acp/mcp/servers/{id}/workspaces", put(set_mcp_workspaces))
        .route("/acp/mcp/servers/{id}/probe", post(probe_mcp_server))
        .route("/acp/mcp/servers/{id}/connect", post(connect_mcp_server))
        .route(
            "/acp/mcp/servers/{id}/sign-in",
            get(get_mcp_sign_in_progress)
                .post(start_mcp_sign_in)
                .delete(cancel_mcp_sign_in),
        )
        .route(
            "/acp/mcp/servers/{id}/sign-in/callback",
            post(complete_mcp_sign_in_callback),
        )
        .route("/acp/mcp/servers/{id}/sign-out", post(sign_out_mcp_server))
        .route("/acp/mcp/file-sync/{agent}", put(set_mcp_file_sync_consent))
        // ── Session MCP, Restart & Dormant Commands ──────────────────
        .route("/acp/sessions/{id}/mcp", get(get_session_mcp))
        .route("/acp/sessions/{id}/restart", post(restart_session))
        .route("/acp/sessions/{id}/commands", get(get_session_commands))
        // ── Skills Discovery & Transactional Installation ────────────
        .route("/acp/skills", get(scan_skills))
        .route("/acp/skills/providers", get(list_skill_providers))
        .route("/acp/skills/installed", get(list_installed_skills))
        .route("/acp/skills/inventory", get(skill_inventory))
        .route("/acp/skills/inventory/file", get(skill_inventory_file))
        .route(
            "/acp/skills/discovered/manifest",
            get(discovered_skill_manifest),
        )
        .route("/acp/skills/resolve", post(resolve_skills))
        .route("/acp/skills/preview", post(preview_skill_changes))
        .route("/acp/skills/apply", post(apply_skill_changes))
        .route("/acp/skills/install", post(install_skill))
        .route(
            "/acp/skills/managed/preview",
            post(preview_skill_management),
        )
        .route("/acp/skills/managed/apply", post(apply_skill_management))
        .route(
            "/acp/skills/managed/bulk/preview",
            post(preview_bulk_skill_adoption),
        )
        .route(
            "/acp/skills/managed/bulk/apply",
            post(apply_bulk_skill_adoption),
        )
        .route("/acp/skills/system", get(list_system_skills))
        .route(
            "/acp/skills/system/global",
            get(list_global_system_skills).put(apply_global_system_skill),
        )
        .route("/acp/skills/system/preview", post(preview_system_skill))
        .route("/acp/skills/uninstall", post(uninstall_skill))
}

// ── Request / Response DTOs ──────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub(crate) struct AddMcpServersRequest {
    pub servers: Vec<McpServerInput>,
    #[serde(default = "default_true")]
    pub name_given: bool,
    #[serde(default)]
    pub workspaces: Option<McpWorkspaces>,
    #[serde(default)]
    pub agents_off: Vec<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub(crate) struct UpdateMcpServerRequest {
    pub version: String,
    pub input: McpServerInput,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ImportPasteRequest {
    pub text: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ImportDiscoveredRequest {
    pub key: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ToggleRequest {
    pub enabled: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct SetWorkspacesRequest {
    pub workspaces: McpWorkspaces,
    #[serde(default)]
    pub base: Option<McpWorkspaces>,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct StartSignInRequest {
    #[serde(default)]
    pub redirect_uri: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ConnectMcpServerRequest {
    pub agent: String,
    #[serde(default)]
    pub workspace_key: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum ConnectMcpServerResponse {
    Off,
    Url {
        url: String,
        headers: BTreeMap<String, String>,
    },
    Command {
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
    },
}

#[derive(Debug, Deserialize)]
pub(crate) struct SignInCallbackRequest {
    pub pasted: String,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct CommandsQuery {
    #[serde(default)]
    pub probe: bool,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct ScanSkillsQuery {
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub preset: Option<String>,
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct SkillProviderView {
    pub id: String,
    pub display_name: String,
    pub global_segments: Option<Vec<String>>,
    pub workspace_segments: Option<Vec<String>>,
    pub home_env: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct InstallSkillApiRequest {
    pub source: SkillInstallSource,
    pub scope: Option<InstallSkillScope>,
    #[serde(default)]
    pub providers: Vec<String>,
    #[serde(default)]
    pub copies: bool,
    #[serde(default)]
    pub conflict_resolution: ConflictResolution,
}

#[derive(Debug, Deserialize)]
pub(crate) struct UninstallSkillApiRequest {
    pub name: String,
    pub scope: Option<InstallSkillScope>,
    #[serde(default)]
    pub conflict_resolution: ConflictResolution,
}

#[derive(Debug, Serialize)]
pub(crate) struct UninstallSkillResponse {
    pub removed_paths: Vec<String>,
}

// ── Host MCP Handlers ────────────────────────────────────────────────

async fn list_mcp_servers(State(state): State<GatewayState>) -> GatewayResult<Json<McpHostList>> {
    let list = state.acp.host_mcp().list().await.map_err(map_err)?;
    Ok(Json(list))
}

async fn add_mcp_servers(
    State(state): State<GatewayState>,
    Json(req): Json<AddMcpServersRequest>,
) -> GatewayResult<(StatusCode, Json<Vec<McpServerView>>)> {
    let created = state
        .acp
        .host_mcp()
        .add(&req.servers, req.name_given, req.workspaces, req.agents_off)
        .await
        .map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok((StatusCode::CREATED, Json(created)))
}

async fn import_mcp_paste(
    State(state): State<GatewayState>,
    Json(req): Json<ImportPasteRequest>,
) -> GatewayResult<(StatusCode, Json<Vec<McpServerView>>)> {
    let created = state
        .acp
        .host_mcp()
        .import_paste(&req.text, req.name.as_deref())
        .await
        .map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok((StatusCode::CREATED, Json(created)))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/mcp/install-via-acp",
    tag = "acp",
    request_body = acp::McpInstallRequest,
    responses(
        (status = 201, description = "Started interactive ACP session to install MCP server(s) into Autonomics", body = acp::McpInstallStarted),
        (status = 400, description = "Invalid prompt, preferred server name, or disabled harness"),
        (status = 404, description = "Harness not found")
    )
)]
pub(crate) async fn install_mcp_via_acp(
    State(state): State<GatewayState>,
    Json(req): Json<acp::McpInstallRequest>,
) -> GatewayResult<(StatusCode, Json<acp::McpInstallStarted>)> {
    let builtin_host_mcp_enabled = state.mcp.config_snapshot().enable_host_mcp_write;
    let started = state
        .acp
        .start_mcp_install_session(req, builtin_host_mcp_enabled)
        .await
        .map_err(map_err)?;
    Ok((StatusCode::CREATED, Json(started)))
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/mcp/install-sessions/{id}",
    tag = "acp",
    params(("id" = String, Path, description = "MCP-install ACP session ID")),
    responses(
        (status = 200, description = "Servers added to HostMcp and unmanaged discovered configs since session start", body = acp::McpInstallStatus),
        (status = 404, description = "Session not found or not an MCP installation session")
    )
)]
pub(crate) async fn get_mcp_install_status(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<acp::McpInstallStatus>> {
    let status = state.acp.mcp_install_status(&id).await.map_err(map_err)?;
    Ok(Json(status))
}

async fn list_discovered_mcp(State(state): State<GatewayState>) -> Json<Vec<DiscoveredMcpServer>> {
    Json(state.acp.host_mcp().discovered())
}

async fn import_discovered_mcp(
    State(state): State<GatewayState>,
    Json(req): Json<ImportDiscoveredRequest>,
) -> GatewayResult<(StatusCode, Json<McpServerView>)> {
    let created = state
        .acp
        .host_mcp()
        .import_discovered(&req.key)
        .await
        .map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok((StatusCode::CREATED, Json(created)))
}

async fn get_mcp_server_details(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<McpServerDetails>> {
    let details = state.acp.host_mcp().details(&id).await.map_err(map_err)?;
    Ok(Json(details))
}

async fn update_mcp_server(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<UpdateMcpServerRequest>,
) -> GatewayResult<Json<McpServerView>> {
    let updated = state
        .acp
        .host_mcp()
        .update(&id, &req.version, &req.input)
        .await
        .map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok(Json(updated))
}

async fn delete_mcp_server(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<StatusCode> {
    state.acp.host_mcp().remove(&id).await.map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok(StatusCode::NO_CONTENT)
}

async fn set_mcp_enabled(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<ToggleRequest>,
) -> GatewayResult<Json<McpServerView>> {
    let updated = state
        .acp
        .host_mcp()
        .set_enabled(&id, req.enabled)
        .await
        .map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok(Json(updated))
}

async fn set_mcp_shared_process(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<ToggleRequest>,
) -> GatewayResult<Json<McpServerView>> {
    let updated = state
        .acp
        .host_mcp()
        .set_shared_process(&id, req.enabled)
        .await
        .map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok(Json(updated))
}

async fn set_mcp_agent_enabled(
    State(state): State<GatewayState>,
    Path((id, agent)): Path<(String, String)>,
    Json(req): Json<ToggleRequest>,
) -> GatewayResult<Json<McpServerView>> {
    let updated = state
        .acp
        .host_mcp()
        .set_agent_enabled(&id, &agent, req.enabled)
        .await
        .map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok(Json(updated))
}

async fn set_mcp_workspaces(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<SetWorkspacesRequest>,
) -> GatewayResult<Json<McpServerView>> {
    let updated = state
        .acp
        .host_mcp()
        .set_workspaces(&id, req.workspaces, req.base)
        .await
        .map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok(Json(updated))
}

async fn probe_mcp_server(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<McpProbeReport>> {
    let report = state.acp.host_mcp().probe(&id).await.map_err(map_err)?;
    Ok(Json(report))
}

async fn connect_mcp_server(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<ConnectMcpServerRequest>,
) -> GatewayResult<Json<ConnectMcpServerResponse>> {
    let record = match state.acp.host_mcp().record(&id).await {
        Ok(r) => r,
        Err(_) => return Ok(Json(ConnectMcpServerResponse::Off)),
    };
    if !acp::mcp::host_list::is_on_for_launch(&record, &req.agent, req.workspace_key.as_deref()) {
        return Ok(Json(ConnectMcpServerResponse::Off));
    }
    let normalize = req.agent == "antigravity";
    let origin = {
        let current = acp::mcp::delivery::relay_origin();
        if !current.is_empty() {
            current
        } else if let Some(addr) = state.addr.load_full() {
            let host_port = addr
                .strip_prefix("0.0.0.0:")
                .map(|p| format!("127.0.0.1:{p}"))
                .unwrap_or_else(|| addr.as_ref().clone());
            let resolved = format!("http://{host_port}");
            acp::mcp::delivery::set_relay_origin(&resolved);
            resolved
        } else {
            String::new()
        }
    };
    let grant_session = format!("cli-connect:{}:{}", req.agent, id);
    if record.shared_process && record.transport == acp::mcp::types::McpTransport::Stdio {
        if origin.is_empty() {
            return Ok(Json(ConnectMcpServerResponse::Off));
        }
        let target = acp::mcp::relay::RelayTarget::Process(record.id.clone());
        let token = state
            .acp
            .relay()
            .grants
            .grant(&grant_session, std::collections::BTreeSet::from([target]))
            .await
            .map_err(map_err)?;
        let url = acp::mcp::relay::relay_process_url(&origin, &record.id, normalize);
        return Ok(Json(ConnectMcpServerResponse::Url {
            url,
            headers: BTreeMap::from([("authorization".to_string(), format!("Bearer {token}"))]),
        }));
    }
    if let Some(credential_id) = &record.credential_id {
        if origin.is_empty() {
            return Ok(Json(ConnectMcpServerResponse::Off));
        }
        let target = acp::mcp::relay::RelayTarget::Credential(credential_id.clone());
        let token = state
            .acp
            .relay()
            .grants
            .grant(&grant_session, std::collections::BTreeSet::from([target]))
            .await
            .map_err(map_err)?;
        let url = acp::mcp::relay::relay_server_url(&origin, credential_id, normalize);
        return Ok(Json(ConnectMcpServerResponse::Url {
            url,
            headers: BTreeMap::from([("authorization".to_string(), format!("Bearer {token}"))]),
        }));
    }
    match record.definition() {
        acp::mcp::types::HostServerDef::Http { url, .. } => {
            Ok(Json(ConnectMcpServerResponse::Url {
                url,
                headers: BTreeMap::new(),
            }))
        }
        acp::mcp::types::HostServerDef::Command {
            command, args, env, ..
        } => Ok(Json(ConnectMcpServerResponse::Command {
            command,
            args,
            env,
        })),
    }
}

async fn get_mcp_sign_in_progress(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> Json<McpSignInProgress> {
    Json(state.acp.host_mcp().sign_in_progress(&id).await)
}

async fn start_mcp_sign_in(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    body: Option<Json<StartSignInRequest>>,
) -> GatewayResult<Json<McpSignInProgress>> {
    let redirect_uri = body
        .and_then(|Json(req)| req.redirect_uri)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            let addr = state
                .addr
                .load_full()
                .map(|a| a.as_ref().clone())
                .unwrap_or_else(|| "127.0.0.1:8080".to_string());
            let host_port = addr
                .strip_prefix("0.0.0.0:")
                .map(|p| format!("127.0.0.1:{p}"))
                .unwrap_or(addr);
            format!(
                "http://{host_port}/mcp-relay/oauth/callback?server_id={}",
                percent_encoding::utf8_percent_encode(&id, percent_encoding::NON_ALPHANUMERIC)
            )
        });
    let progress = state
        .acp
        .host_mcp()
        .start_sign_in(&id, &redirect_uri)
        .await
        .map_err(map_err)?;
    Ok(Json(progress))
}

async fn complete_mcp_sign_in_callback(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Json(req): Json<SignInCallbackRequest>,
) -> GatewayResult<Json<McpServerView>> {
    let view = state
        .acp
        .host_mcp()
        .complete_sign_in_pasted(&id, &req.pasted)
        .await
        .map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok(Json(view))
}

async fn cancel_mcp_sign_in(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<StatusCode> {
    state
        .acp
        .host_mcp()
        .cancel_sign_in(&id)
        .await
        .map_err(map_err)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn sign_out_mcp_server(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<McpServerView>> {
    let view = state.acp.host_mcp().sign_out(&id).await.map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    Ok(Json(view))
}

async fn set_mcp_file_sync_consent(
    State(state): State<GatewayState>,
    Path(agent): Path<String>,
    Json(req): Json<ToggleRequest>,
) -> GatewayResult<Json<BTreeMap<String, bool>>> {
    let Some(file_agent) = McpFileAgent::parse(&agent) else {
        return Err(GatewayError::Status(
            StatusCode::BAD_REQUEST,
            format!(
                "unknown file-sync agent `{agent}` (expected grok, cursor, droid, or antigravity)"
            ),
        ));
    };
    state
        .acp
        .host_mcp()
        .set_file_sync_consent(file_agent, req.enabled)
        .await
        .map_err(map_err)?;
    state.acp.emit_mcp_servers_changed();
    let consent = state
        .acp
        .host_mcp()
        .file_sync_consent()
        .await
        .map_err(map_err)?;
    Ok(Json(consent))
}

// ── Session MCP, Restart & Commands ──────────────────────────────────

async fn get_session_mcp(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<SessionMcpView>> {
    let view = state.acp.session_mcp_view(&id).await.map_err(map_err)?;
    Ok(Json(view))
}

async fn restart_session(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
) -> GatewayResult<Json<acp::SessionDetail>> {
    let detail = state.acp.restart_session(&id).await.map_err(map_err)?;
    Ok(Json(detail))
}

async fn get_session_commands(
    State(state): State<GatewayState>,
    Path(id): Path<String>,
    Query(query): Query<CommandsQuery>,
) -> GatewayResult<Json<Vec<acp::AvailableCommand>>> {
    let commands = state
        .acp
        .discover_commands(&id, query.probe)
        .await
        .map_err(map_err)?;
    Ok(Json(commands))
}

// ── Skills Handlers ──────────────────────────────────────────────────

#[derive(Deserialize)]
pub(crate) struct InventoryQuery {
    name: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/acp/skills/inventory", tag = "acp",
    params(("name" = Option<String>, Query, description = "Include the manifest, files and local changes for this skill")),
    responses((status = 200, description = "Global installations and their current health", body = [InventoryItem])))]
pub(crate) async fn skill_inventory(
    State(state): State<GatewayState>,
    Query(query): Query<InventoryQuery>,
) -> GatewayResult<Json<Vec<InventoryItem>>> {
    state
        .acp
        .skill_inventory(query.name)
        .await
        .map(Json)
        .map_err(map_err)
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct InventoryFileQuery {
    name: String,
    /// Installation operation ID. Omit only to preview a bundled manifest.
    revision: Option<String>,
    /// Package-relative path with forward slashes.
    file: String,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(crate) struct InventoryFile {
    /// Null for binary files.
    content: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/acp/skills/inventory/file", tag = "acp",
    params(InventoryFileQuery),
    responses((status = 200, description = "Read one skill file as UTF-8", body = InventoryFile)))]
pub(crate) async fn skill_inventory_file(
    State(state): State<GatewayState>,
    Query(query): Query<InventoryFileQuery>,
) -> GatewayResult<Json<InventoryFile>> {
    let content = state
        .acp
        .skill_inventory_file(query.name, query.revision, query.file)
        .await
        .map_err(map_err)?;
    Ok(Json(InventoryFile { content }))
}

#[derive(Deserialize)]
struct DiscoveredManifestQuery {
    id: String,
    cwd: Option<PathBuf>,
    preset: Option<String>,
}

async fn discovered_skill_manifest(
    State(state): State<GatewayState>,
    Query(query): Query<DiscoveredManifestQuery>,
) -> GatewayResult<Json<InventoryFile>> {
    let content = state
        .acp
        .discovered_skill_manifest(query.id, query.cwd, query.preset)
        .await
        .map_err(map_err)?;
    Ok(Json(InventoryFile { content }))
}

#[utoipa::path(post, path = "/api/v1/acp/skills/resolve", tag = "acp",
    request_body = ResolveRequest,
    responses((status = 200, description = "Source candidates or update checks", body = ResolveResult)))]
pub(crate) async fn resolve_skills(
    State(state): State<GatewayState>,
    Json(request): Json<ResolveRequest>,
) -> GatewayResult<Json<ResolveResult>> {
    state
        .acp
        .resolve_skills(request)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/preview", tag = "acp",
    request_body = PreviewRequest,
    responses((status = 200, description = "Staged changes, affected paths and conflicts", body = PreviewResult)))]
pub(crate) async fn preview_skill_changes(
    State(state): State<GatewayState>,
    Json(request): Json<PreviewRequest>,
) -> GatewayResult<Json<PreviewResult>> {
    state
        .acp
        .preview_skill_changes(request)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(post, path = "/api/v1/acp/skills/apply", tag = "acp",
    request_body = ApplyRequest,
    responses((status = 200, description = "Per-skill results", body = ApplyResult),
              (status = 409, description = "Plan expired or stale")))]
pub(crate) async fn apply_skill_changes(
    State(state): State<GatewayState>,
    Json(request): Json<ApplyRequest>,
) -> GatewayResult<Json<ApplyResult>> {
    state
        .acp
        .apply_skill_changes(request)
        .await
        .map(Json)
        .map_err(map_err)
}

async fn scan_skills(
    State(state): State<GatewayState>,
    Query(query): Query<ScanSkillsQuery>,
) -> Json<SkillDiscoveryResult> {
    let cwd = query
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let presets = query
        .preset
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|p| vec![p.to_string()])
        .unwrap_or_default();
    let result = state
        .acp
        .scan_skills(cwd.as_deref(), Vec::new(), presets, query.refresh)
        .await;
    Json(result)
}

async fn list_skill_providers() -> Json<Vec<SkillProviderView>> {
    let out = skill_providers()
        .iter()
        .map(|p| SkillProviderView {
            id: p.id.to_string(),
            display_name: p.display_name.to_string(),
            global_segments: p
                .global_segments
                .map(|segs| segs.iter().map(|s| (*s).to_string()).collect()),
            workspace_segments: p
                .workspace_segments
                .map(|segs| segs.iter().map(|s| (*s).to_string()).collect()),
            home_env: p.home_env.map(ToOwned::to_owned),
        })
        .collect();
    Json(out)
}

async fn list_installed_skills(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<Vec<ManagedSkillInstall>>> {
    let installed = state.acp.list_installed_skills().map_err(map_err)?;
    Ok(Json(installed))
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/skills/managed/preview",
    tag = "acp",
    request_body = SkillManagementRequest,
    responses((status = 200, description = "Managed location, harness links and conflicts", body = SkillManagementPreview))
)]
pub(crate) async fn preview_skill_management(
    State(state): State<GatewayState>,
    Json(req): Json<SkillManagementRequest>,
) -> GatewayResult<Json<SkillManagementPreview>> {
    state
        .acp
        .preview_skill_management(req)
        .await
        .map(Json)
        .map_err(map_err)
}

#[derive(Deserialize, utoipa::ToSchema)]
pub(crate) struct ApplySkillManagementRequest {
    #[serde(flatten)]
    request: SkillManagementRequest,
    preview: SkillManagementPreview,
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/skills/managed/apply",
    tag = "acp",
    request_body = ApplySkillManagementRequest,
    responses((status = 200, description = "Committed managed skill", body = ManagedSkillInstall))
)]
pub(crate) async fn apply_skill_management(
    State(state): State<GatewayState>,
    Json(req): Json<ApplySkillManagementRequest>,
) -> GatewayResult<Json<ManagedSkillInstall>> {
    state
        .acp
        .apply_skill_management(req.request, req.preview)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/skills/managed/bulk/preview",
    tag = "acp",
    responses((status = 200, description = "Identical global skill groups, groups with versions to choose from, and blocked skills", body = BulkSkillAdoptionPreview))
)]
pub(crate) async fn preview_bulk_skill_adoption(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<BulkSkillAdoptionPreview>> {
    state
        .acp
        .preview_bulk_skill_adoption()
        .await
        .map(Json)
        .map_err(map_err)
}

#[derive(Deserialize, utoipa::ToSchema)]
pub(crate) struct ApplyBulkSkillAdoptionRequest {
    items: Vec<BulkSkillAdoptionItem>,
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/skills/managed/bulk/apply",
    tag = "acp",
    request_body = ApplyBulkSkillAdoptionRequest,
    responses((status = 200, description = "Adopted skills and individual failures", body = BulkSkillAdoptionResult))
)]
pub(crate) async fn apply_bulk_skill_adoption(
    State(state): State<GatewayState>,
    Json(req): Json<ApplyBulkSkillAdoptionRequest>,
) -> GatewayResult<Json<BulkSkillAdoptionResult>> {
    state
        .acp
        .apply_bulk_skill_adoption(req.items)
        .await
        .map(Json)
        .map_err(map_err)
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/skills/system",
    tag = "acp",
    responses((status = 200, description = "Skills shipped with Autonomics ARE", body = [SystemSkill]))
)]
pub(crate) async fn list_system_skills() -> Json<&'static [SystemSkill]> {
    Json(SYSTEM_SKILLS)
}

#[utoipa::path(
    get,
    path = "/api/v1/acp/skills/system/global",
    tag = "acp",
    responses((status = 200, description = "Globally installed versions and harness bindings", body = [SystemSkillState]))
)]
pub(crate) async fn list_global_system_skills(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<Vec<SystemSkillState>>> {
    state.acp.system_skills().map(Json).map_err(map_err)
}

#[derive(Deserialize, utoipa::ToSchema)]
pub(crate) struct PreviewSystemSkillRequest {
    /// A workspace ID in an older client's request is rejected.
    workspace_id: Option<String>,
    #[serde(flatten)]
    change: SystemSkillChange,
}

#[utoipa::path(
    post,
    path = "/api/v1/acp/skills/system/preview",
    tag = "acp",
    request_body = PreviewSystemSkillRequest,
    responses(
        (status = 200, description = "Planned paths and conflicts", body = SystemSkillPreview),
        (status = 400, description = "Requested workspace scope or invalid skill change"),
        (status = 404, description = "Skill or harness not found"),
        (status = 409, description = "Rollback unavailable or skill ledger busy")
    )
)]
pub(crate) async fn preview_system_skill(
    State(state): State<GatewayState>,
    Json(req): Json<PreviewSystemSkillRequest>,
) -> GatewayResult<Json<SystemSkillPreview>> {
    if req.workspace_id.is_some() {
        return Err(workspace_skill_management_error());
    }
    state
        .acp
        .preview_system_skill(req.change)
        .await
        .map(Json)
        .map_err(map_err)
}

#[derive(Deserialize, utoipa::ToSchema)]
pub(crate) struct ApplySystemSkillRequest {
    /// Revision returned by preview. Null represents a skill with no prior changes.
    revision: Option<String>,
    /// A workspace ID in an older client's request is rejected.
    workspace_id: Option<String>,
    #[serde(flatten)]
    change: SystemSkillChange,
}

#[utoipa::path(
    put,
    path = "/api/v1/acp/skills/system/global",
    tag = "acp",
    request_body = ApplySystemSkillRequest,
    responses(
        (status = 200, description = "Applied global skill change", body = SystemSkillState),
        (status = 400, description = "Invalid skill change"),
        (status = 404, description = "Skill or harness not found"),
        (status = 409, description = "Stale revision or install conflict")
    )
)]
pub(crate) async fn apply_global_system_skill(
    State(state): State<GatewayState>,
    Json(req): Json<ApplySystemSkillRequest>,
) -> GatewayResult<Json<SystemSkillState>> {
    if req.workspace_id.is_some() {
        return Err(workspace_skill_management_error());
    }
    state
        .acp
        .apply_system_skill(req.change, req.revision)
        .await
        .map(Json)
        .map_err(map_err)
}

fn workspace_skill_management_error() -> GatewayError {
    GatewayError::Message("Skill management supports global installations only.".into())
}

async fn install_skill(
    State(state): State<GatewayState>,
    Json(req): Json<InstallSkillApiRequest>,
) -> GatewayResult<(StatusCode, Json<SkillInstallOutcome>)> {
    if req.scope.is_some_and(|scope| !scope.is_global()) {
        return Err(workspace_skill_management_error());
    }
    if matches!(&req.source, SkillInstallSource::System { .. }) {
        return Err(GatewayError::Message(
            "Use the system skill installation endpoints".into(),
        ));
    }
    let outcome = state
        .acp
        .install_skill(
            req.source,
            req.providers,
            req.copies,
            req.conflict_resolution,
        )
        .await
        .map_err(map_err)?;
    Ok((StatusCode::CREATED, Json(outcome)))
}

async fn uninstall_skill(
    State(state): State<GatewayState>,
    Json(req): Json<UninstallSkillApiRequest>,
) -> GatewayResult<Json<UninstallSkillResponse>> {
    if req.scope.is_some_and(|scope| !scope.is_global()) {
        return Err(workspace_skill_management_error());
    }
    let removed = state
        .acp
        .uninstall_skill(&req.name, req.conflict_resolution)
        .await
        .map_err(map_err)?;
    Ok(Json(UninstallSkillResponse {
        removed_paths: removed
            .into_iter()
            .map(|p| p.display().to_string())
            .collect(),
    }))
}
