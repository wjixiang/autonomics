//! Domain and wire types for the independent ACP harness & session subsystem.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Single text-only ACP turn, independent of any saved session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct CompletionRequest {
    pub prompt: String,
    /// Omit to use the gateway's configured default harness.
    pub harness_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct CompletionResponse {
    pub harness_id: String,
    pub text: String,
    /// "end_turn" for a complete reply or "max_tokens" for truncated text.
    pub stop_reason: String,
}

/// How an ACP session handles `session/request_permission` requests from
/// the external harness.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum PermissionMode {
    /// Pause and ask the user for every permission request.
    #[default]
    Ask,
    /// Auto-approve read/search/think calls and edits confined within the
    /// session working directory; ask for shell execution, deletion, or
    /// outside-workspace paths.
    AutoAllowWorkspace,
    /// Auto-approve every permission request using the harness's allow option.
    AutoAllowAll,
}

impl PermissionMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::AutoAllowWorkspace => "auto_allow_workspace",
            Self::AutoAllowAll => "auto_allow_all",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "auto_allow_workspace" => Self::AutoAllowWorkspace,
            "auto_allow_all" => Self::AutoAllowAll,
            _ => Self::Ask,
        }
    }

    /// Parse an optional override (`"inherit"` or empty => `None`).
    pub fn parse_optional(raw: &str) -> Option<Self> {
        match raw.trim() {
            "ask" => Some(Self::Ask),
            "auto_allow_workspace" => Some(Self::AutoAllowWorkspace),
            "auto_allow_all" => Some(Self::AutoAllowAll),
            _ => None,
        }
    }

    /// Database representation for an optional override (`None` => `"inherit"`).
    pub fn storage_str(mode: Option<Self>) -> &'static str {
        match mode {
            Some(mode) => mode.as_str(),
            None => "inherit",
        }
    }

    /// Numeric permissiveness rank (`Ask < AutoAllowWorkspace < AutoAllowAll`).
    pub const fn rank(self) -> u8 {
        match self {
            Self::Ask => 0,
            Self::AutoAllowWorkspace => 1,
            Self::AutoAllowAll => 2,
        }
    }

    /// Enforce downgrade-only permission capping: returns the less permissive
    /// of `self` and `max_allowed` so an orchestrator agent can never escalate
    /// beyond the harness policy configured by the user.
    pub const fn clamp_to_max(self, max_allowed: Self) -> Self {
        if self.rank() <= max_allowed.rank() {
            self
        } else {
            max_allowed
        }
    }
}

/// Deserialize an optional [`PermissionMode`] where `null`, `""`, and `"inherit"`
/// all mean "follow the next default tier" (`None`).
pub fn deserialize_optional_permission_mode<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<PermissionMode>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<String>::deserialize(deserializer)?;
    match raw.as_deref().map(str::trim) {
        None | Some("") | Some("inherit") => Ok(None),
        Some("ask") => Ok(Some(PermissionMode::Ask)),
        Some("auto_allow_workspace") => Ok(Some(PermissionMode::AutoAllowWorkspace)),
        Some("auto_allow_all") => Ok(Some(PermissionMode::AutoAllowAll)),
        Some(other) => Err(serde::de::Error::custom(format!(
            "unknown permission_mode `{other}`; expected `inherit`, `ask`, `auto_allow_workspace`, or `auto_allow_all`"
        ))),
    }
}

/// Deserialize a patchable optional [`PermissionMode`]: omitted => `None`,
/// `null`/`"inherit"` => `Some(None)`, concrete mode => `Some(Some(mode))`.
pub fn deserialize_double_option_permission_mode<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<Option<PermissionMode>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    deserialize_optional_permission_mode(deserializer).map(Some)
}

/// A session can focus on a task without owning an execution attempt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionWorkContext {
    pub project_id: String,
    pub task_id: uuid::Uuid,
    pub run_id: Option<uuid::Uuid>,
}

/// Explicit choice for an already reviewed attempt. Never infer a revision
/// from the user's message or from its position in the queue.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum TaskPromptIntent {
    Discussion,
    Revise,
}

/// A one-time choice carried with the exact queued prompt. The gateway owns
/// all mutable scheduling state, including the authority to send another turn.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct TaskExecutionPolicy {
    pub mode: TaskExecutionMode,
    /// Opt in to a separate ACP audit fork and automatic acceptance for this Goal.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub persistent: bool,
    pub plan_revision: Option<u64>,
    /// Required for interactive starts, where the normal turn has no version.
    pub task_version: Option<u64>,
    /// Allow the exact running turn to settle while this prompt waits in FIFO.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_turn: Option<uuid::Uuid>,
    #[serde(default)]
    pub objective: String,
    #[serde(default)]
    pub done_when: String,
    #[serde(default)]
    pub required_paths: Vec<String>,
    #[serde(default)]
    pub limits: TaskExecutionLimits,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum TaskExecutionMode {
    Direct,
    Goal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct TaskExecutionLimits {
    pub max_turns: u32,
    pub window_minutes: u32,
    pub max_stalled_turns: u32,
}

impl Default for TaskExecutionLimits {
    fn default() -> Self {
        Self {
            max_turns: 5,
            window_minutes: 30,
            max_stalled_turns: 2,
        }
    }
}

/// A user prompt already reserved by ACP. The task system must never resend it.
pub struct InteractiveWorkTurn<'a> {
    pub prompt: &'a str,
    /// Create the project task together with this first Goal turn.
    pub create_goal: bool,
    pub intent: Option<TaskPromptIntent>,
    pub execution_policy: Option<TaskExecutionPolicy>,
    pub session_id: &'a str,
    pub workspace_id: &'a str,
    pub harness_id: &'a str,
    pub turn_id: uuid::Uuid,
    pub model: Option<String>,
}

/// Resolve the latest project context at prompt time, without coupling ACP to gateway storage.
#[async_trait::async_trait]
pub trait WorkContextProvider: Send + Sync {
    /// Resolve the current project and optional task focus without starting a run.
    async fn plan_scope(
        &self,
        workspace: &str,
        target: Option<&SessionWorkContext>,
    ) -> crate::Result<Option<Value>>;

    /// An explicitly task-free Goal lives only as long as the current ACP process.
    async fn start_session_goal(
        self: std::sync::Arc<Self>,
        session: &str,
        goal: SessionGoal,
        policy: TaskExecutionPolicy,
        outcome: tokio::sync::oneshot::Receiver<TurnOutcome>,
    ) -> crate::Result<()>;

    /// Return a run ID and a terminal-result channel only for an eligible task.
    async fn track_prompt(
        self: std::sync::Arc<Self>,
        work: &SessionWorkContext,
        turn: InteractiveWorkTurn<'_>,
    ) -> crate::Result<Option<(uuid::Uuid, tokio::sync::oneshot::Sender<TurnOutcome>)>>;

    async fn prompt_context(
        &self,
        session: &str,
        workspace: &str,
        work: &SessionWorkContext,
    ) -> Option<String>;
}

/// The persisted scope of a session eligible for the built-in MCP relay.
pub struct ResearchMcpSession {
    pub work_context: Option<SessionWorkContext>,
    pub harness_id: String,
    pub created_by_agent: Option<String>,
    pub access: McpAccessMode,
    pub citation_verification: bool,
    pub workspace_id: Option<String>,
}

/// Access level granted to an external ACP harness or session on Autonomics's
/// built-in Research Information Layer MCP server (`autonomics-research`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum McpAccessMode {
    /// Read-only Wiki & Bibliography queries plus append-only `wiki_attach_artifact`.
    ReadOnly,
    /// Reversible/versioned Wiki & Bibliography curation and maintenance
    /// (create, edit, patch, soft-delete/restore, literature search/import,
    /// collection management without `erase`, inline citation export).
    #[default]
    Curate,
    /// Full knowledge-base maintenance including irreversible cleanup
    /// (`wiki_purge`, `wiki_detach`, `bib_empty_trash`, `bib_manage_collection(erase)`).
    Full,
}

impl McpAccessMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::Curate => "curate",
            Self::Full => "full",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "curate" => Self::Curate,
            "full" => Self::Full,
            _ => Self::ReadOnly,
        }
    }

    /// Numeric permissiveness rank (`ReadOnly < Curate < Full`).
    pub const fn rank(self) -> u8 {
        match self {
            Self::ReadOnly => 0,
            Self::Curate => 1,
            Self::Full => 2,
        }
    }

    /// Enforce downgrade-only capping so an orchestrator agent can never
    /// escalate a spawned session beyond the harness's configured MCP access.
    pub const fn clamp_to_max(self, max_allowed: Self) -> Self {
        if self.rank() <= max_allowed.rank() {
            self
        } else {
            max_allowed
        }
    }
}

/// Grouping for built-in harness presets in the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum PresetCategory {
    Flagship,
    Coding,
    Ecosystem,
}

/// How a built-in preset can be launched on the current host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum PresetAvailability {
    /// Native CLI/adapter executable is installed locally.
    Native,
    /// Native binary is absent, but a runner fallback (`npx`/`uvx`) is ready.
    Fallback,
    /// Neither native binary nor fallback runner is available locally.
    Unavailable,
}

/// Persisted external ACP harness definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct HarnessConfig {
    pub id: String,
    pub name: String,
    /// Optional preset slug (`claude-code`, `codex`, `antigravity`, `dsh`, ...).
    #[serde(default)]
    pub preset: Option<String>,
    /// Executable name or absolute path (e.g. `claude-agent-acp`, `agy`, `npx`).
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// Extra environment variables injected when spawning the harness.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Environment variables explicitly removed before spawning (e.g. `CLAUDECODE`).
    #[serde(default)]
    pub env_remove: Vec<String>,
    /// Optional default working directory used when creating new sessions.
    #[serde(default)]
    pub default_cwd: Option<String>,
    /// Optional ACP `authenticate` methodId selected before session creation
    /// (e.g. `oauth-personal`, `gemini-api-key`, `xai.api_key`, `cached_token`).
    #[serde(default)]
    pub auth_method: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_permission_mode")]
    pub permission_mode: Option<PermissionMode>,
    /// Optional human-readable description of what this harness is best suited for
    /// (surfaced to built-in orchestrator agents for routing).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Optional capability/role tags (e.g. `["coding", "bioinformatics", "python"]`).
    #[serde(default)]
    pub tags: Vec<String>,
    /// Whether new sessions attach Autonomics's local Streamable HTTP `/mcp`
    /// endpoint when the harness advertises `mcpCapabilities.http`.
    #[serde(default = "default_true")]
    pub attach_mcp: bool,
    /// Default (and agent-spawn ceiling) access tier on the built-in research
    /// MCP server when `attach_mcp` is enabled.
    #[serde(default)]
    pub mcp_access: McpAccessMode,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
    /// Optimistic concurrency token for the saved launch configuration.
    #[serde(default)]
    pub(crate) launch_revision: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) previous_deployed_command: Option<String>,
    #[serde(skip)]
    pub(crate) previous_adapter_version: Option<String>,
    #[serde(skip)]
    pub(crate) adapter_verification: Option<crate::adapter_version::AdapterVerification>,
}

fn default_true() -> bool {
    true
}

/// Input payload for creating, updating, or probing a harness configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct HarnessInput {
    pub name: String,
    #[serde(default)]
    pub preset: Option<String>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub env_remove: Vec<String>,
    #[serde(default)]
    pub default_cwd: Option<String>,
    #[serde(default)]
    pub auth_method: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_permission_mode")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default = "default_true")]
    pub attach_mcp: bool,
    #[serde(default)]
    pub mcp_access: McpAccessMode,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// Built-in harness template enriched with live local executable detection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct HarnessPreset {
    pub id: String,
    pub name: String,
    pub description: String,
    pub category: PresetCategory,
    /// Primary native command (or fallback command if `availability == Fallback`).
    pub command: String,
    pub args: Vec<String>,
    /// Fallback runner command (e.g. `npx` / `uvx`) when the native binary is absent.
    #[serde(default)]
    pub fallback_command: Option<String>,
    #[serde(default)]
    pub fallback_args: Vec<String>,
    /// A packaged fallback can be deployed on this Gateway, bootstrapping the runner if needed.
    #[serde(default)]
    pub fallback_deployable: bool,
    #[serde(default)]
    pub native_deployable: bool,
    pub env: BTreeMap<String, String>,
    pub env_remove: Vec<String>,
    pub detected: bool,
    pub availability: PresetAvailability,
    /// Whether an associated host CLI (e.g. `codex` for `codex-acp`) was detected.
    #[serde(default)]
    pub host_cli_detected: bool,
    pub resolved_path: Option<String>,
    #[serde(default)]
    pub install_hint: Option<String>,
    /// Whether the harness supports syncing permission modes via ACP config/mode.
    #[serde(default)]
    pub supports_wire_permission_modes: bool,
}

/// Live agent entry parsed from the official ACP Registry JSON.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct RegistryAgentEntry {
    pub id: String,
    /// Preset identity used to preserve built-in behavior for this catalog entry.
    #[serde(default)]
    pub preset: String,
    pub name: String,
    pub version: String,
    pub description: String,
    #[serde(default)]
    pub repository: Option<String>,
    /// Distribution type ready for local invocation (`npx`, `uvx`, `binary`).
    pub distribution: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Whether the runner (`npx`/`uvx`) or binary is currently invokable on this host.
    pub runnable: bool,
    #[serde(default)]
    pub archive_url: Option<String>,
    #[serde(default)]
    pub installable: bool,
    #[serde(default)]
    pub has_native_release: bool,
    #[serde(skip)]
    pub(crate) binary_entrypoint: Option<String>,
    #[serde(skip)]
    pub(crate) binary_artifact: Option<crate::deployment::BinaryArtifact>,
}

/// Result of scanning the local machine and importing newly detected harnesses.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct DiscoverHarnessesResult {
    pub added: Vec<HarnessConfig>,
    pub skipped_existing: Vec<String>,
    pub scanned: usize,
}

/// External harness identity reported during `initialize`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct AgentInfo {
    pub name: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
}

/// Negotiated ACP v1 capabilities summarized for UI display and runtime decisions.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct AgentCapabilitiesView {
    #[serde(default)]
    pub load_session: bool,
    #[serde(default)]
    pub resume_session: bool,
    #[serde(default)]
    pub close_session: bool,
    #[serde(default)]
    pub fork_session: bool,
    #[serde(default)]
    pub additional_directories: bool,
    #[serde(default)]
    pub prompt_image: bool,
    #[serde(default)]
    pub prompt_embedded_context: bool,
    #[serde(default)]
    pub mcp_http: bool,
    #[serde(default)]
    pub mcp_sse: bool,
    /// Whether `agentCapabilities.mcpCapabilities` was present at all.
    ///
    /// Agents that omit the object (Hermes, Droid) still take HTTP servers,
    /// so an absent object must never read as "unsupported"; only an explicit
    /// `false` does.
    #[serde(default)]
    pub mcp_capabilities_declared: bool,
    /// `agentCapabilities._meta.antigravity.systemPrompt.append == true`: the
    /// agent appends the `session/new` `_meta` text to its system prompt.
    #[serde(default)]
    pub antigravity_system_prompt_append: bool,
    #[serde(default)]
    pub raw: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct AuthMethodView {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// Result of probing a harness configuration via ACP `initialize`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ProbeResult {
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(default)]
    pub protocol_version: Option<u64>,
    #[serde(default)]
    pub agent_info: Option<AgentInfo>,
    #[serde(default)]
    pub capabilities: Option<AgentCapabilitiesView>,
    #[serde(default)]
    pub auth_methods: Vec<AuthMethodView>,
    #[serde(default)]
    pub stderr: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// One selectable value inside an ACP `configOption`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ConfigOptionChoice {
    pub value: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
}

/// ACP v1 session configuration option (model, mode, reasoning level, etc.).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ConfigOption {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    pub current_value: String,
    #[serde(default)]
    pub options: Vec<ConfigOptionChoice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionModeInfo {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionModesState {
    pub current_mode_id: String,
    #[serde(default)]
    pub available_modes: Vec<SessionModeInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionModelInfo {
    pub model_id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// Legacy ACP `models` state returned by harnesses that expose `session/set_model`
/// instead of (or alongside) `configOptions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionModelsState {
    pub current_model_id: String,
    #[serde(default)]
    pub available_models: Vec<SessionModelInfo>,
}

/// Whether a session row the agent reported is one of its slash commands or
/// one of its skills. ACP flattens both into `available_commands_update`;
/// [`crate::dialect`] tells them apart per harness.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum CommandKind {
    Command,
    Skill,
}

/// Where a command row came from: the running agent's own report, or a scan
/// of the skill folders this harness reads (before its first message).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum CommandSource {
    Reported,
    Scanned,
}

/// One command or skill a session's harness offers, with the text that
/// invokes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct AvailableCommand {
    /// The name as the harness reports it (`skill:my-skill`, `compact`).
    pub name: String,
    pub kind: CommandKind,
    pub source: CommandSource,
    /// What precedes the name to invoke it: `/` for most harnesses, `$` for
    /// Codex.
    pub invoke_prefix: String,
    /// What follows the prefix: the reported name, or `skill:<name>` where
    /// the harness only expands that form (Pi, Auggie, OMP, Kimi).
    pub invoke_name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub input_hint: Option<String>,
    /// One of the harness's own built-ins rather than a user-installed skill
    /// or command.
    #[serde(default)]
    pub builtin: bool,
}

impl AvailableCommand {
    /// The full text that invokes this command in a prompt (`/skill:x`).
    pub fn invocation(&self) -> String {
        format!("{}{}", self.invoke_prefix, self.invoke_name)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct PlanEntry {
    pub content: String,
    #[serde(default)]
    pub priority: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ToolCallLocation {
    pub path: String,
    #[serde(default)]
    pub line: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct PermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct QuestionChoice {
    pub value: String,
    pub label: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum QuestionFieldKind {
    String,
    Boolean,
    Number,
    Integer,
    Array,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct QuestionField {
    pub key: String,
    pub label: String,
    pub description: Option<String>,
    pub kind: QuestionFieldKind,
    pub choices: Vec<QuestionChoice>,
    pub required: bool,
    pub secret: bool,
    pub default: Option<Value>,
    pub min_length: Option<u64>,
    pub max_length: Option<u64>,
    pub minimum: Option<f64>,
    pub maximum: Option<f64>,
    pub min_items: Option<u64>,
    pub max_items: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct AgentQuestion {
    pub fields: Vec<QuestionField>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct PendingPermission {
    pub request_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub locations: Vec<ToolCallLocation>,
    #[serde(default)]
    pub raw_input: Option<Value>,
    #[serde(default)]
    pub options: Vec<PermissionOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<AgentQuestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question_source: Option<String>,
    pub created_at: i64,
}

/// User (or automatic policy) answer to an ACP permission request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum PermissionDecision {
    Selected { option_id: String },
    Answered { content: Value },
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct UsageInfo {
    #[serde(default)]
    pub used: Option<u64>,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub cost_amount: Option<f64>,
    #[serde(default)]
    pub cost_currency: Option<String>,
    #[serde(default)]
    pub raw: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum SessionStatus {
    #[default]
    Stopped,
    Starting,
    Idle,
    Running,
    WaitingPermission,
    Error,
}

impl SessionStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Starting => "starting",
            Self::Idle => "idle",
            Self::Running => "running",
            Self::WaitingPermission => "waiting_permission",
            Self::Error => "error",
        }
    }

    pub fn try_parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "stopped" => Some(Self::Stopped),
            "starting" => Some(Self::Starting),
            "idle" => Some(Self::Idle),
            "running" => Some(Self::Running),
            "waiting_permission" => Some(Self::WaitingPermission),
            "error" => Some(Self::Error),
            _ => None,
        }
    }

    pub fn parse(raw: &str) -> Self {
        Self::try_parse(raw).unwrap_or(Self::Stopped)
    }
}

/// How a forked ACP session was created.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum SessionForkKind {
    /// A new harness-native session made with ACP `session/fork`.
    #[default]
    Native,
    /// Orca-side copy of the stored transcript; the first prompt hands it over as context.
    Portable,
}

impl SessionForkKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::Portable => "portable",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "portable" => Self::Portable,
            _ => Self::Native,
        }
    }
}

/// The chat a session was forked from, resolved against the current store when read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionForkedFrom {
    pub session_id: String,
    /// The last copied event seq in this session's own history; `0` when nothing precedes it.
    pub through_seq: i64,
    pub kind: SessionForkKind,
    /// The source chat's shown name when it still exists on this host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    /// The source is itself a fork, so its name carries the fork mark.
    #[serde(default)]
    pub source_forked: bool,
    /// No readable source chat on this host: the divider names no chat to open.
    #[serde(default)]
    pub source_missing: bool,
}

/// Compact summary of one ACP session for sidebar lists and updates.
/// A system-managed research workflow in an ACP session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum ResearchTask {
    VerifyCitations,
    ExperienceDistillation,
}

/// What triggered a Wiki experience distillation run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum DistillationTriggerKind {
    #[default]
    Idle,
    Manual,
}

impl DistillationTriggerKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Manual => "manual",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "manual" => Self::Manual,
            _ => Self::Idle,
        }
    }
}

/// Lifecycle state of one Wiki experience distillation run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum DistillationStatus {
    #[default]
    Running,
    Completed,
    Skipped,
    Failed,
}

impl DistillationStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Skipped => "skipped",
            Self::Failed => "failed",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "completed" => Self::Completed,
            "skipped" => Self::Skipped,
            "failed" => Self::Failed,
            _ => Self::Running,
        }
    }
}

/// One Wiki entry created or updated during a distillation run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct DistilledWikiEntry {
    pub id: String,
    pub title: String,
    /// `"created"` or `"updated"`.
    pub action: String,
}

/// Persisted record of one Wiki experience distillation run forked from a session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct WikiDistillationRecord {
    pub id: String,
    pub source_session_id: String,
    pub source_through_seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fork_session_id: Option<String>,
    pub trigger_kind: DistillationTriggerKind,
    pub status: DistillationStatus,
    #[serde(default)]
    pub wiki_entries: Vec<DistilledWikiEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
}

/// Request payload for manually triggering Wiki experience distillation.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct DistillSessionRequest {
    /// Distill even when no new turns arrived since the previous distillation.
    #[serde(default)]
    pub force: bool,
}

/// Live progress snapshot projected onto [`SessionSummary`] so global status UIs
/// can show what each background agent is doing without loading full transcripts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionActivitySummary {
    /// When the current (or most recently finished) turn started, in unix ms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_started_at: Option<i64>,
    /// Last time the session emitted visible progress (text, tool call, plan,
    /// permission, or turn completion), in unix ms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<i64>,
    /// Total entries in the latest reported plan.
    #[serde(default)]
    pub plan_total: usize,
    /// Number of completed entries in the latest reported plan.
    #[serde(default)]
    pub plan_completed: usize,
    /// Active plan step (`in_progress`, falling back to the first `pending` step).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_step: Option<String>,
    /// Title of the most recent tool call in the current turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_tool_title: Option<String>,
    /// Kind of the most recent tool call (`execute`, `edit`, `read`, `search`, etc.).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_tool_kind: Option<String>,
    /// Status of the most recent tool call (`pending`, `in_progress`, `completed`, `failed`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_tool_status: Option<String>,
    /// Short compacted preview of the latest assistant text or reasoning.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_preview: Option<String>,
    /// Number of pending attention items that are structured agent questions.
    #[serde(default)]
    pub pending_question_count: usize,
    /// Title of the oldest pending permission/question waiting for user action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_attention_title: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum GoalVerdict {
    Met,
    Continue,
    NeedsInput,
    Blocked,
}

/// The latest validated decision, without the underlying evidence or transcript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionGoalCheck {
    pub verdict: GoalVerdict,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit_session_id: Option<String>,
    pub reason: String,
    pub next_step: String,
    pub unmet: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionGoal {
    pub id: uuid::Uuid,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub persistent: bool,
    /// Implicit objectives are already available in the initial user prompt.
    #[serde(default)]
    pub objective: Option<String>,
    #[serde(default)]
    pub last_check: Option<Box<SessionGoalCheck>>,
    pub turns: u32,
    pub max_turns: u32,
    pub deadline: i64,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionSummary {
    #[serde(default)]
    pub session_goal: Option<SessionGoal>,
    #[serde(default)]
    pub work_context: Option<SessionWorkContext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub research_task: Option<ResearchTask>,
    pub id: String,
    pub harness_id: String,
    pub harness_name: String,
    pub title: String,
    pub cwd: String,
    #[serde(default)]
    pub additional_dirs: Vec<String>,
    /// The workspace the session was opened in, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    /// Roots the session may read but never change without asking.
    #[serde(default)]
    pub read_only_dirs: Vec<String>,
    #[serde(default)]
    pub external_session_id: Option<String>,
    pub permission_mode: PermissionMode,
    pub attach_mcp: bool,
    #[serde(default)]
    pub mcp_access: McpAccessMode,
    pub mcp_attached: bool,
    pub status: SessionStatus,
    pub live: bool,
    pub pending_permissions_count: usize,
    #[serde(default)]
    pub last_error: Option<String>,
    /// Optional live progress snapshot for active or recently active runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<SessionActivitySummary>,
    /// Optional built-in agent path that spawned this session (e.g. `/root/researcher`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_agent: Option<String>,
    /// Optional Wiki entry UUID this session is bound to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wiki_entry_id: Option<String>,
    /// Extra skill directories linked into this session at launch.
    #[serde(default)]
    pub linked_skill_roots: Vec<String>,
    /// Optional standing instructions delivered via the harness's native channel
    /// (or prepended as prompt context when the harness has none).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standing_instructions: Option<String>,
    /// Reason why the harness did not receive session MCP servers, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools_off: Option<String>,
    /// Present on a forked chat: the source and where its inherited history ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<SessionForkedFrom>,
    /// This chat was switched from another harness: what it still owes that switch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<HarnessHandoff>,
    #[serde(default)]
    pub archived: bool,
    /// When true, the idle distillation monitor skips this session.
    #[serde(default)]
    pub distillation_opt_out: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// State of an in-chat harness switch. The chat keeps its transcript; the
/// incoming harness starts a fresh native session and is handed the prior
/// conversation as budgeted context on its first ordinary prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct HarnessHandoff {
    pub from_harness_id: String,
    pub from_harness_name: String,
    /// Native session the original harness owned. Kept so switching back
    /// before sending resumes it instead of handing context over again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_session_id: Option<String>,
    pub switched_at: i64,
    /// Seq of the `harness_switched` divider event of this switch; the handed
    /// context covers the transcript before it.
    pub switch_seq: i64,
    /// The next ordinary prompt carries the prior conversation as context.
    pub context_pending: bool,
}

/// One persisted timeline record for an ACP session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct StoredSessionEvent {
    pub seq: i64,
    pub session_id: String,
    #[serde(default)]
    pub turn_id: Option<String>,
    pub kind: String,
    pub payload: Value,
    pub created_at: i64,
}

/// One user prompt waiting behind an active turn in a live ACP session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct QueuedPrompt {
    #[serde(default)]
    pub plan_only: bool,
    #[serde(default)]
    pub goal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_target: Option<SessionWorkContext>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_intent: Option<TaskPromptIntent>,
    pub id: String,
    pub text: String,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct UpdateQueuedPromptRequest {
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ReorderQueuedPromptsRequest {
    pub ids: Vec<String>,
}

/// Filter parameters for listing ACP sessions.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionListFilter {
    pub include_archived: bool,
    pub workspace_id: Option<String>,
    pub include_worktrees: bool,
    pub status: Option<SessionStatus>,
    pub exclude_session_id: Option<String>,
}

/// Filter parameters for reading a bounded slice of a session's event timeline.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionEventsFilter {
    pub after_seq: i64,
    pub before_seq: Option<i64>,
    pub turn_id: Option<String>,
    pub limit: Option<usize>,
    pub kinds: Vec<String>,
    pub max_payload_chars: Option<usize>,
}

/// Lightweight snapshot of a session's live status and bounded timeline events.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionEventsPage {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub status: SessionStatus,
    pub live: bool,
    pub pending_permissions_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<SessionActivitySummary>,
    pub total_matching_events: usize,
    pub skipped_older_events: usize,
    /// Highest persisted event sequence number for this session (0 when empty).
    pub last_seq: i64,
    pub events: Vec<StoredSessionEvent>,
}

/// Full hydrated view of an ACP session for its editor tab.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SessionDetail {
    #[serde(flatten)]
    pub summary: SessionSummary,
    #[serde(default)]
    pub agent_info: Option<AgentInfo>,
    #[serde(default)]
    pub capabilities: Option<AgentCapabilitiesView>,
    #[serde(default)]
    pub config_options: Vec<ConfigOption>,
    #[serde(default)]
    pub modes: Option<SessionModesState>,
    #[serde(default)]
    pub models: Option<SessionModelsState>,
    #[serde(default)]
    pub available_commands: Vec<AvailableCommand>,
    #[serde(default)]
    pub prompt_suggestion: Option<String>,
    #[serde(default)]
    pub plan: Vec<PlanEntry>,
    #[serde(default)]
    pub usage: Option<UsageInfo>,
    #[serde(default)]
    pub pending_permissions: Vec<PendingPermission>,
    #[serde(default)]
    pub queued_prompts: Vec<QueuedPrompt>,
    #[serde(default)]
    pub stderr: Vec<String>,
    #[serde(default)]
    pub events: Vec<StoredSessionEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct CreateSessionRequest {
    pub harness_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub additional_dirs: Vec<String>,
    #[serde(default, deserialize_with = "deserialize_optional_permission_mode")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub attach_mcp: Option<bool>,
    #[serde(default)]
    pub mcp_access: Option<McpAccessMode>,
    #[serde(default)]
    pub created_by_agent: Option<String>,
    #[serde(default)]
    pub wiki_entry_id: Option<String>,
    #[serde(default)]
    pub linked_skill_roots: Vec<String>,
    /// Standard sessions also receive per-task skill guidance, alongside any
    /// workspace or custom instructions. An empty string suppresses guidance.
    #[serde(default)]
    pub standing_instructions: Option<String>,
    /// Open the session in this workspace. Its directory becomes the working
    /// directory and its mounts, defaults and instructions apply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    /// When `true`, immediately warm up the harness process in the background
    /// after creating the session so available models, modes, and config
    /// options populate before the first prompt is sent.
    #[serde(default)]
    pub auto_start: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct UpdateSessionRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_permission_mode")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub attach_mcp: Option<bool>,
    #[serde(default)]
    pub mcp_access: Option<McpAccessMode>,
    #[serde(default)]
    pub linked_skill_roots: Option<Vec<String>>,
    #[serde(default)]
    pub standing_instructions: Option<String>,
    #[serde(default)]
    pub archived: Option<bool>,
    #[serde(default)]
    pub distillation_opt_out: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct PromptFileMention {
    /// UTF-16 offset of the quoted path in the original message.
    pub from: u32,
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct PromptRequest {
    /// Append planning guidance to this live ACP turn without recording a task attempt.
    #[serde(default)]
    pub plan_only: bool,
    /// Send outside the saved assignment (also used for session-only goals).
    #[serde(default)]
    pub skip_task: bool,
    /// First Goal in an unbound project session. Checked again at dequeue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_project_id: Option<String>,
    /// Require this assignment at execution, including after queueing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_target: Option<SessionWorkContext>,
    /// A post-review action requires an exact task_target including its run ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_intent: Option<TaskPromptIntent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_policy: Option<TaskExecutionPolicy>,
    /// Display metadata only. Never sent to the harness or used for file access.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub file_mentions: Vec<PromptFileMention>,
    /// Text may be empty when `attachments` is non-empty.
    pub text: String,
    /// Binary attachments for the prompt. Images go to the harness as a
    /// native ACP image block when it advertises
    /// `promptCapabilities.image`; anything else is written under the
    /// manager's attachment directory and the wire prompt gains a path the
    /// harness can open with its own tools.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<PromptAttachment>,
    /// Earliest send time as Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct PromptAttachment {
    /// Display name; also the fallback file name (sanitized).
    pub name: String,
    pub mime_type: String,
    /// Raw file bytes, base64-encoded (no data-URL prefix).
    pub data: String,
}

impl PromptAttachment {
    pub fn is_image(&self) -> bool {
        self.mime_type.starts_with("image/")
    }
}

/// Fork an ACP session through a finished assistant response (or the latest finished one).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ForkSessionRequest {
    /// The assistant_message event seq to fork through. Omit to use the latest finished response.
    #[serde(default)]
    pub through_seq: Option<i64>,
    /// The turn to fork through. Omit with `through_seq` to use the latest finished turn.
    #[serde(default)]
    pub through_turn_id: Option<String>,
    /// Title of the fork; defaults to the source chat's title.
    #[serde(default)]
    pub title: Option<String>,
}

/// Switch a chat to another harness, handing its conversation over.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct HandoffRequest {
    /// Harness (id, name, or unique preset) the chat continues on.
    pub harness_id: String,
    /// Hand off from a finished response instead of moving the whole chat: a
    /// new chat on the target harness receives the conversation through it.
    /// Either its event seq, or its turn id.
    #[serde(default)]
    pub through_seq: Option<i64>,
    #[serde(default)]
    pub through_turn_id: Option<String>,
}

/// Why workspace files cannot be restored for a rewind target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum RewindCheckpointReason {
    /// The session's working directory is not inside a Git repository.
    NonGit,
    /// Another session is active in the same workspace repository.
    WorkspaceBusy,
    /// Saving the baseline snapshot failed when the turn began.
    CaptureFailed,
    /// No baseline snapshot was recorded for this message.
    NoCheckpoint,
    /// The recorded snapshot commit or Git ref is no longer available.
    CheckpointUnavailable,
    /// Another Git process currently holds `.git/index.lock`.
    GitIndexLocked,
}

/// Availability of a saved workspace file snapshot for rewinding to a prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct RewindCheckpointStatus {
    pub can_restore_files: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<RewindCheckpointReason>,
}

/// Rewind an ACP session to before an earlier user prompt, discarding that
/// prompt and every event after it so the prompt returns to the composer.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct RewindSessionRequest {
    /// Event `seq` of the `user_prompt` to rewind to (discarded along with everything after it).
    pub seq: i64,
    /// Optimistic concurrency guard: the latest `seq` the caller observed.
    #[serde(default)]
    pub expected_last_seq: Option<i64>,
    /// When `true`, also restore workspace files to the Git snapshot captured
    /// before this prompt ran.
    #[serde(default)]
    pub restore_files: bool,
}

/// Outcome of rewinding an ACP session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct RewindSessionResponse {
    /// Updated session detail after truncating the transcript.
    pub detail: SessionDetail,
    /// Raw text of the rewound user prompt so the UI can return it to the composer.
    pub rewound_text: String,
    /// Present when `restore_files` was requested: `true` if workspace files were
    /// restored cleanly, `false` if chat rewound but file restore failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files_restored: Option<bool>,
    /// `true` if file restore failed and rolling back to the pre-rewind backup
    /// did not finish cleanly (the safety backup ref remains in Git).
    #[serde(default)]
    pub files_rollback_incomplete: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SetConfigOptionRequest {
    pub config_id: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SetModeRequest {
    pub mode_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SetModelRequest {
    pub model_id: String,
}

/// Real-time ACP events bridged onto the gateway SSE stream (`event: acp`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum AcpGatewayEvent {
    HarnessesChanged,
    TaskTreeChanged {
        project_id: String,
    },
    SessionCreated {
        session: SessionSummary,
    },
    SessionUpdated {
        session: SessionSummary,
    },
    SessionDeleted {
        session_id: String,
    },
    SessionRewound {
        session_id: String,
        detail: Box<SessionDetail>,
    },
    SessionEvent {
        session_id: String,
        event: StoredSessionEvent,
    },
    MessageChunk {
        session_id: String,
        turn_id: String,
        text: String,
    },
    ThoughtChunk {
        session_id: String,
        turn_id: String,
        text: String,
    },
    ToolCall {
        session_id: String,
        turn_id: String,
        tool_call: Value,
    },
    PlanUpdated {
        session_id: String,
        #[serde(default)]
        turn_id: Option<String>,
        entries: Vec<PlanEntry>,
    },
    ConfigOptionsUpdated {
        session_id: String,
        config_options: Vec<ConfigOption>,
    },
    ModeUpdated {
        session_id: String,
        current_mode_id: String,
        modes: Option<SessionModesState>,
    },
    ModelsUpdated {
        session_id: String,
        models: SessionModelsState,
    },
    CommandsUpdated {
        session_id: String,
        commands: Vec<AvailableCommand>,
    },
    PromptSuggestionUpdated {
        session_id: String,
        suggestion: Option<String>,
    },
    UsageUpdated {
        session_id: String,
        usage: UsageInfo,
    },
    /// A workspace was created or changed (`workspace_updated`). With
    /// `files_changed`, its files changed too and a file panel should reload.
    WorkspaceUpdated {
        workspace: crate::workspace::Workspace,
        files_changed: bool,
    },
    /// A workspace was deleted (`workspace_deleted`).
    WorkspaceDeleted {
        workspace_id: String,
    },
    /// An external harness account's quota reading changed (`account_usage_updated`).
    AccountUsageUpdated {
        state: crate::usage::AccountUsageState,
    },
    PermissionRequested {
        session_id: String,
        permission: PendingPermission,
    },
    QuestionResolved {
        session_id: String,
        request_id: String,
    },
    PermissionResolved {
        session_id: String,
        request_id: String,
        decision: PermissionDecision,
        auto_approved: bool,
    },
    StderrLine {
        session_id: String,
        line: String,
    },
    TurnFinished {
        session_id: String,
        turn_id: String,
        stop_reason: String,
        error: Option<String>,
    },
    QueueUpdated {
        session_id: String,
        queued_prompts: Vec<QueuedPrompt>,
    },
    McpServersChanged,
    SkillsChanged,
    /// A Wiki experience distillation run started or finished.
    WikiDistillationUpdated {
        record: WikiDistillationRecord,
    },
}

/// Compact summary of one tool call executed by an external ACP harness during a turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCallDigest {
    pub tool_call_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub locations: Vec<String>,
}

/// Structured live progress updates emitted by [`crate::AcpManager::send_prompt_tracked`]
/// without forcing callers to consume high-volume token deltas over the global broadcast bus.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TurnProgress {
    ToolCall {
        tool_call_id: String,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_kind: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<String>,
    },
    PlanUpdated {
        total: usize,
        completed: usize,
        in_progress: usize,
    },
    PermissionRequested {
        permission: PendingPermission,
    },
    PermissionResolved {
        request_id: String,
        auto_approved: bool,
        outcome: String,
    },
}

/// Ordered, completed file edits. No prompts, tool logs, or read results.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct TurnDiffSnapshot {
    pub edits: Vec<serde_json::Value>,
}

/// Reliable terminal result delivered once when a tracked ACP turn completes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnOutcome {
    pub session_id: String,
    pub turn_id: String,
    pub stop_reason: String,
    pub assistant_text: String,
    #[serde(default)]
    pub tool_calls: Vec<ToolCallDigest>,
    #[serde(default)]
    pub plan: Vec<PlanEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageInfo>,
    #[serde(default)]
    pub touched_paths: Vec<String>,
    #[serde(skip)]
    pub diff_snapshot: TurnDiffSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
