//! CLI arguments for `autonomics mcp` host-managed MCP registry and bridge subcommands.

use clap::{Args, Subcommand};

#[derive(Debug, Args)]
pub struct McpArgs {
    #[command(subcommand)]
    pub action: McpAction,
}

#[derive(Debug, Subcommand)]
pub enum McpAction {
    /// List host-managed MCP servers registered in the running Autonomics daemon.
    List(McpListArgs),

    /// Add (or upsert) an HTTP or stdio command MCP server in Autonomics's host registry.
    Add(McpAddArgs),

    /// Import one or more MCP servers from a pasted URL, command, mcpServers JSON,
    /// or `claude`/`codex mcp add` line.
    ImportPaste(McpImportPasteArgs),

    /// Probe a host-managed MCP server (by ID or name) with initialize + tools/list.
    Probe(McpServerTargetArgs),

    /// Remove a host-managed MCP server (by ID or name) from Autonomics.
    Remove(McpServerTargetArgs),

    /// Bridge a host-managed MCP server from the running Autonomics ARE daemon to
    /// stdio (used by file-synced CLI harnesses: Grok, Cursor, Droid, Antigravity).
    Connect(McpConnectArgs),

    /// Transparent stdio MCP bridge for wrapped Antigravity stdio servers
    /// (reads target command/args/env from `AUTONOMICS_MCP_STDIO_TARGET[_N]`
    /// or trailing positional arguments, normalizing `tools/list` schemas).
    StdioBridge(McpStdioBridgeArgs),
}

#[derive(Debug, Args)]
pub struct McpListArgs {
    /// Emit machine-readable JSON.
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct McpAddArgs {
    /// Unique server name (`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`).
    pub name: String,

    /// Streamable HTTP(S) MCP server URL.
    #[arg(long, conflicts_with = "command")]
    pub url: Option<String>,

    /// HTTP header to seal in Autonomics's encrypted vault (`Name: value`).
    #[arg(long = "header", short = 'H')]
    pub headers: Vec<String>,

    /// Read an HTTP header value from a host environment variable (`HeaderName=ENV_VAR`).
    #[arg(long = "header-from-env")]
    pub headers_from_env: Vec<String>,

    /// Executable path or name for a stdio MCP server.
    #[arg(long, conflicts_with = "url")]
    pub command: Option<String>,

    /// Argument passed to `--command` (repeatable).
    #[arg(long = "arg", allow_hyphen_values = true)]
    pub args: Vec<String>,

    /// Environment variable for a stdio server (`KEY=VALUE`).
    #[arg(long = "env", short = 'e')]
    pub env: Vec<String>,

    /// Read a stdio environment variable from the current process environment (`KEY` or `KEY=SOURCE_VAR`).
    #[arg(long = "env-from-env")]
    pub env_from_env: Vec<String>,

    /// Share a single managed stdio process across sessions (command servers only).
    #[arg(long)]
    pub shared_process: bool,

    /// Register the server initially disabled.
    #[arg(long)]
    pub disabled: bool,

    /// Update an existing server with the same name in place instead of failing.
    #[arg(long)]
    pub upsert: bool,

    /// Emit machine-readable JSON.
    #[arg(long)]
    pub json: bool,

    /// Optional trailing stdio command and arguments after `--` (alternative to `--command`/`--arg`).
    #[arg(last = true, allow_hyphen_values = true)]
    pub trailing_command: Vec<String>,
}

#[derive(Debug, Args)]
pub struct McpImportPasteArgs {
    /// Optional server name override when pasting a single server.
    #[arg(long)]
    pub name: Option<String>,

    /// Read the pasted configuration text from standard input.
    #[arg(long)]
    pub stdin: bool,

    /// Emit machine-readable JSON.
    #[arg(long)]
    pub json: bool,

    /// Configuration text (URL, JSON snippet, command, or `claude`/`codex mcp add`).
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub text: Vec<String>,
}

#[derive(Debug, Args)]
pub struct McpServerTargetArgs {
    /// Host MCP server ID or exact server name.
    pub server: String,

    /// Emit machine-readable JSON.
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct McpConnectArgs {
    /// Host MCP server ID to connect to.
    pub server_id: String,

    /// Calling agent slug (`grok`, `cursor`, `droid`, `antigravity`).
    #[arg(long)]
    pub agent: String,

    /// Optional workspace key override (defaults to current working directory).
    #[arg(long)]
    pub workspace: Option<String>,
}

#[derive(Debug, Args)]
pub struct McpStdioBridgeArgs {
    /// Optional fallback command and arguments when `AUTONOMICS_MCP_STDIO_TARGET`
    /// is not set in the environment.
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub command: Vec<String>,
}
