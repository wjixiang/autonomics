//! Built-in MCP tools for inspecting and managing Autonomics's host-managed
//! MCP server registry (`HostMcp`).
//!
//! Exposed on `/mcp` and `/mcp-relay/builtin/autonomics-research/mcp` only when
//! `runtime.mcp.enable_host_mcp_write` is enabled in settings.

use std::collections::BTreeMap;
use std::sync::Arc;

use acp::mcp::types::{McpSecretRow, McpServerInput, McpTransport, McpWorkspaces};
use async_trait::async_trait;
use research_tools::tools::{ToolError, ToolFunction, ToolRegistration};
use research_tools::{ToolDefinition, ToolInput, ToolInputSchema, ToolResult};
use serde::{Deserialize, Serialize};
use serde_json::json;

/// Resolve a server by either its stable `id` or exact `name`.
async fn resolve_server_id(
    acp: &acp::AcpManager,
    id_or_name: &str,
) -> Result<(String, String), ToolError> {
    let key = id_or_name.trim();
    if key.is_empty() {
        return Err(ToolError::ValidationFailed {
            message: "server id or name must not be empty".into(),
        });
    }
    let records = acp
        .host_mcp()
        .records()
        .await
        .map_err(|err| ToolError::ExecutionFailed {
            source: Box::new(err),
        })?;
    if let Some(found) = records
        .iter()
        .find(|record| record.id == key || record.name == key)
    {
        return Ok((found.id.clone(), found.name.clone()));
    }
    Err(ToolError::ValidationFailed {
        message: format!("no host-managed MCP server matches `{key}`"),
    })
}

fn secret_rows_from_map(map: BTreeMap<String, String>) -> Vec<McpSecretRow> {
    map.into_iter()
        .map(|(key, value)| McpSecretRow {
            key,
            value: Some(value),
            keep: None,
        })
        .collect()
}

// ── host_mcp_list ──────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HostMcpListInput {}

impl ToolInput for HostMcpListInput {
    fn definition() -> ToolDefinition {
        ToolDefinition {
            name: "host_mcp_list".into(),
            description: concat!(
                "List all MCP servers currently managed by Autonomics on this host, ",
                "including their id, name, transport, target detail, enabled status, ",
                "shared_process flag, and OAuth sign-in state (never exposes secret values)."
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

struct HostMcpListTool {
    acp: Arc<acp::AcpManager>,
}

#[async_trait]
impl ToolFunction for HostMcpListTool {
    type Input = HostMcpListInput;

    async fn run(&self, _input: Self::Input) -> Result<ToolResult, ToolError> {
        let list = self
            .acp
            .host_mcp()
            .list()
            .await
            .map_err(|err| ToolError::ExecutionFailed {
                source: Box::new(err),
            })?;
        Ok(ToolResult::success_json(json!({
            "servers": list.servers,
            "agent_files": list.agent_files,
        })))
    }
}

// ── host_mcp_probe ─────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HostMcpProbeInput {
    /// Host MCP server `id` or exact `name`.
    server: String,
}

impl ToolInput for HostMcpProbeInput {
    fn definition() -> ToolDefinition {
        ToolDefinition {
            name: "host_mcp_probe".into(),
            description: concat!(
                "Probe a host-managed MCP server in Autonomics by its id or name, ",
                "running an MCP initialize + tools/list handshake and returning latency, ",
                "tool_count, sample tools, and any startup/connection error."
            )
            .into(),
            input_schema: ToolInputSchema::from_root_schema(json!({
                "type": "object",
                "properties": {
                    "server": {
                        "type": "string",
                        "description": "Server ID or exact server name from host_mcp_list."
                    }
                },
                "required": ["server"],
                "additionalProperties": false,
            })),
        }
    }
}

struct HostMcpProbeTool {
    acp: Arc<acp::AcpManager>,
}

#[async_trait]
impl ToolFunction for HostMcpProbeTool {
    type Input = HostMcpProbeInput;

    fn timeout_seconds(&self) -> u64 {
        150
    }

    async fn run(&self, input: Self::Input) -> Result<ToolResult, ToolError> {
        let (id, name) = resolve_server_id(&self.acp, &input.server).await?;
        let report =
            self.acp
                .host_mcp()
                .probe(&id)
                .await
                .map_err(|err| ToolError::ExecutionFailed {
                    source: Box::new(err),
                })?;
        Ok(ToolResult::success_json(json!({
            "id": id,
            "name": name,
            "ok": report.ok,
            "latency_ms": report.latency_ms,
            "tool_count": report.tool_count,
            "tools": report.tools,
            "error": report.error,
        })))
    }
}

// ── host_mcp_add ───────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HostMcpAddInput {
    /// Server name (`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`).
    name: String,
    /// `"http"` for Streamable HTTP MCP or `"command"` for stdio command MCP.
    kind: String,
    /// HTTP(S) endpoint URL (required when `kind == "http"`).
    #[serde(default)]
    url: Option<String>,
    /// HTTP headers to seal in Autonomics's encrypted vault (only for `kind == "http"`).
    #[serde(default)]
    headers: BTreeMap<String, String>,
    /// Executable path or name (required when `kind == "command"`).
    #[serde(default)]
    command: Option<String>,
    /// Command arguments (only for `kind == "command"`).
    #[serde(default)]
    args: Vec<String>,
    /// Environment variables for the stdio process (only for `kind == "command"`).
    #[serde(default)]
    env: BTreeMap<String, String>,
    /// When `true` and `kind == "command"`, share one host process across sessions.
    #[serde(default)]
    shared_process: bool,
    /// When `false`, register the server disabled initially.
    #[serde(default = "default_true")]
    enabled: bool,
    /// When `true`, update an existing server with the same `name` in place instead of failing.
    #[serde(default)]
    upsert: bool,
    /// Optional workspace scope (`later`, `on`, `off`).
    #[serde(default)]
    workspaces: Option<McpWorkspaces>,
    /// Optional harness preset IDs for which this server is initially disabled.
    #[serde(default)]
    agents_off: Vec<String>,
}

fn default_true() -> bool {
    true
}

impl ToolInput for HostMcpAddInput {
    fn definition() -> ToolDefinition {
        ToolDefinition {
            name: "host_mcp_add".into(),
            description: concat!(
                "Register (or upsert) an MCP server into Autonomics's host-managed MCP registry ",
                "so it is automatically delivered to ACP harnesses. Supports Streamable HTTP ",
                "(headers sealed in the local encrypted vault; OAuth discovered automatically) ",
                "and stdio command servers. Call host_mcp_probe afterwards to verify connectivity."
            )
            .into(),
            input_schema: ToolInputSchema::from_root_schema(json!({
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Unique server name matching ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$."
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["http", "command"],
                        "description": "Transport kind: 'http' (Streamable HTTP) or 'command' (stdio)."
                    },
                    "url": {
                        "type": "string",
                        "description": "HTTP/HTTPS URL (required when kind='http')."
                    },
                    "headers": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "description": "Optional HTTP headers to store encrypted in Autonomics's vault."
                    },
                    "command": {
                        "type": "string",
                        "description": "Executable name or absolute path (required when kind='command')."
                    },
                    "args": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Command arguments for kind='command'."
                    },
                    "env": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "description": "Environment variables for kind='command'."
                    },
                    "shared_process": {
                        "type": "boolean",
                        "description": "Share a single managed stdio process across sessions (command only)."
                    },
                    "enabled": {
                        "type": "boolean",
                        "description": "Whether the server is enabled immediately (default: true)."
                    },
                    "upsert": {
                        "type": "boolean",
                        "description": "Update an existing server with the same name instead of failing with name-taken."
                    },
                    "workspaces": {
                        "type": "object",
                        "properties": {
                            "later": { "type": "boolean" },
                            "on": { "type": "array", "items": { "type": "string" } },
                            "off": { "type": "array", "items": { "type": "string" } }
                        }
                    },
                    "agents_off": {
                        "type": "array",
                        "items": { "type": "string" }
                    }
                },
                "required": ["name", "kind"],
                "additionalProperties": false,
            })),
        }
    }
}

struct HostMcpAddTool {
    acp: Arc<acp::AcpManager>,
}

#[async_trait]
impl ToolFunction for HostMcpAddTool {
    type Input = HostMcpAddInput;

    async fn run(&self, input: Self::Input) -> Result<ToolResult, ToolError> {
        let server_input = match input.kind.trim().to_ascii_lowercase().as_str() {
            "http" => {
                let url = input
                    .url
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| ToolError::ValidationFailed {
                        message: "`url` is required when kind is `http`".into(),
                    })?
                    .to_string();
                McpServerInput::Http {
                    name: input.name.trim().to_string(),
                    url,
                    headers: secret_rows_from_map(input.headers),
                }
            }
            "command" => {
                let command = input
                    .command
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| ToolError::ValidationFailed {
                        message: "`command` is required when kind is `command`".into(),
                    })?
                    .to_string();
                McpServerInput::Command {
                    name: input.name.trim().to_string(),
                    command,
                    args: input.args,
                    env: secret_rows_from_map(input.env),
                }
            }
            other => {
                return Err(ToolError::ValidationFailed {
                    message: format!("invalid kind `{other}` (expected `http` or `command`)"),
                });
            }
        };

        let host_mcp = self.acp.host_mcp();
        let existing_id = if input.upsert {
            host_mcp
                .records()
                .await
                .map_err(|err| ToolError::ExecutionFailed {
                    source: Box::new(err),
                })?
                .into_iter()
                .find(|record| record.name == server_input.name())
                .map(|record| record.id)
        } else {
            None
        };

        let (mut view, action) = if let Some(id) = existing_id {
            let details =
                host_mcp
                    .details(&id)
                    .await
                    .map_err(|err| ToolError::ExecutionFailed {
                        source: Box::new(err),
                    })?;
            let updated = host_mcp
                .update(&id, &details.version, &server_input)
                .await
                .map_err(|err| ToolError::ExecutionFailed {
                    source: Box::new(err),
                })?;
            (updated, "updated")
        } else {
            let created = host_mcp
                .add(&[server_input], true, input.workspaces, input.agents_off)
                .await
                .map_err(|err| ToolError::ExecutionFailed {
                    source: Box::new(err),
                })?
                .into_iter()
                .next()
                .ok_or_else(|| ToolError::ValidationFailed {
                    message: "server registration returned no entry".into(),
                })?;
            (created, "created")
        };

        if view.transport == McpTransport::Stdio && view.shared_process != input.shared_process {
            view = host_mcp
                .set_shared_process(&view.id, input.shared_process)
                .await
                .map_err(|err| ToolError::ExecutionFailed {
                    source: Box::new(err),
                })?;
        }
        if view.enabled != input.enabled {
            view = host_mcp
                .set_enabled(&view.id, input.enabled)
                .await
                .map_err(|err| ToolError::ExecutionFailed {
                    source: Box::new(err),
                })?;
        }

        self.acp.emit_mcp_servers_changed();
        Ok(ToolResult::success_json(json!({
            "action": action,
            "server": view,
        })))
    }
}

// ── host_mcp_import_paste ──────────────────────────────────────────────────

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HostMcpImportPasteInput {
    /// Pasted URL, start command, `mcpServers` JSON snippet, or `claude`/`codex mcp add` line.
    text: String,
    /// Optional name override when importing a single server.
    #[serde(default)]
    name: Option<String>,
}

impl ToolInput for HostMcpImportPasteInput {
    fn definition() -> ToolDefinition {
        ToolDefinition {
            name: "host_mcp_import_paste".into(),
            description: concat!(
                "Parse a pasted MCP URL, command line, mcpServers JSON snippet, or ",
                "`claude mcp add` / `codex mcp add` command and add the resulting server(s) ",
                "to Autonomics's host-managed MCP registry."
            )
            .into(),
            input_schema: ToolInputSchema::from_root_schema(json!({
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "Configuration text, URL, JSON snippet, or mcp add command."
                    },
                    "name": {
                        "type": "string",
                        "description": "Optional server name override for a single-server paste."
                    }
                },
                "required": ["text"],
                "additionalProperties": false,
            })),
        }
    }
}

struct HostMcpImportPasteTool {
    acp: Arc<acp::AcpManager>,
}

#[async_trait]
impl ToolFunction for HostMcpImportPasteTool {
    type Input = HostMcpImportPasteInput;

    async fn run(&self, input: Self::Input) -> Result<ToolResult, ToolError> {
        let created = self
            .acp
            .host_mcp()
            .import_paste(input.text.trim(), input.name.as_deref())
            .await
            .map_err(|err| ToolError::ExecutionFailed {
                source: Box::new(err),
            })?;
        self.acp.emit_mcp_servers_changed();
        Ok(ToolResult::success_json(json!({
            "servers": created,
        })))
    }
}

// ── host_mcp_remove ────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HostMcpRemoveInput {
    /// Host MCP server `id` or exact `name`.
    server: String,
}

impl ToolInput for HostMcpRemoveInput {
    fn definition() -> ToolDefinition {
        ToolDefinition {
            name: "host_mcp_remove".into(),
            description: concat!(
                "Permanently remove a host-managed MCP server from Autonomics by its id or name, ",
                "revoking any sealed credentials and stopping its shared process."
            )
            .into(),
            input_schema: ToolInputSchema::from_root_schema(json!({
                "type": "object",
                "properties": {
                    "server": {
                        "type": "string",
                        "description": "Server ID or exact server name to remove."
                    }
                },
                "required": ["server"],
                "additionalProperties": false,
            })),
        }
    }
}

struct HostMcpRemoveTool {
    acp: Arc<acp::AcpManager>,
}

#[async_trait]
impl ToolFunction for HostMcpRemoveTool {
    type Input = HostMcpRemoveInput;

    async fn run(&self, input: Self::Input) -> Result<ToolResult, ToolError> {
        let (id, name) = resolve_server_id(&self.acp, &input.server).await?;
        self.acp
            .host_mcp()
            .remove(&id)
            .await
            .map_err(|err| ToolError::ExecutionFailed {
                source: Box::new(err),
            })?;
        self.acp.emit_mcp_servers_changed();
        Ok(ToolResult::success_json(json!({
            "removed": true,
            "id": id,
            "name": name,
        })))
    }
}

// ── Registration helpers ───────────────────────────────────────────────────

pub(super) fn host_mcp_read_registrations(acp: Arc<acp::AcpManager>) -> Vec<ToolRegistration> {
    vec![
        HostMcpListTool {
            acp: Arc::clone(&acp),
        }
        .into(),
        HostMcpProbeTool { acp }.into(),
    ]
}

pub(super) fn host_mcp_curate_registrations(acp: Arc<acp::AcpManager>) -> Vec<ToolRegistration> {
    vec![
        HostMcpAddTool {
            acp: Arc::clone(&acp),
        }
        .into(),
        HostMcpImportPasteTool { acp }.into(),
    ]
}

pub(super) fn host_mcp_destructive_registrations(
    acp: Arc<acp::AcpManager>,
) -> Vec<ToolRegistration> {
    vec![HostMcpRemoveTool { acp }.into()]
}
