//! The typed configuration sections kept in `config_sections`, their
//! environment-variable overrides, and the
//! `CLI > Env > Db > Default` resolution.

use std::collections::BTreeMap;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{ConfigError, Result};

/// Where an effective value came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum ConfigSource {
    Default,
    Db,
    Env,
    Cli,
}

/// How a field's string form (env var, `autonomics config set`) is parsed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Str,
    Path,
    Bool,
    U64,
}

impl Kind {
    /// Parse the textual form of a value.
    pub fn parse(self, raw: &str) -> Result<Value> {
        match self {
            Kind::Str | Kind::Path => Ok(Value::String(raw.to_string())),
            Kind::Bool => match raw.trim().to_ascii_lowercase().as_str() {
                "1" | "true" | "yes" | "on" => Ok(Value::Bool(true)),
                "0" | "false" | "no" | "off" => Ok(Value::Bool(false)),
                _ => Err(ConfigError::Invalid(format!(
                    "expected true or false, found {raw:?}"
                ))),
            },
            Kind::U64 => raw
                .trim()
                .parse::<u64>()
                .map(Value::from)
                .map_err(|_| ConfigError::Invalid(format!("expected a number, found {raw:?}"))),
        }
    }

    /// Check that a stored value has the JSON type this field declares.
    pub(crate) fn accepts(self, value: &Value) -> bool {
        match (self, value) {
            (Kind::Str | Kind::Path, Value::String(_)) | (Kind::Bool, Value::Bool(_)) => true,
            (Kind::U64, Value::Number(n)) => n.as_u64().is_some(),
            _ => false,
        }
    }
}

/// One field of a section: its key, its optional environment override, its
/// type, and whether its value is a secret.
#[derive(Clone, Copy, Debug)]
pub struct FieldSpec {
    pub name: &'static str,
    pub env: Option<&'static str>,
    pub kind: Kind,
    pub secret: bool,
}

const fn field(name: &'static str, env: Option<&'static str>, kind: Kind) -> FieldSpec {
    FieldSpec {
        name,
        env,
        kind,
        secret: false,
    }
}

const fn secret(name: &'static str, env: Option<&'static str>) -> FieldSpec {
    FieldSpec {
        name,
        env,
        kind: Kind::Str,
        secret: true,
    }
}

/// A section: its namespace, its fields, and whether a change needs a
/// daemon restart to take effect.
#[derive(Clone, Copy, Debug)]
pub struct SectionSpec {
    pub namespace: &'static str,
    pub restart_required: bool,
    pub fields: &'static [FieldSpec],
}

impl SectionSpec {
    pub fn field(&self, name: &str) -> Option<&'static FieldSpec> {
        self.fields.iter().find(|f| f.name == name)
    }

    /// The environment variable currently overriding `field`, if any.
    pub fn overriding_env(&self, field: &str) -> Option<&'static str> {
        let spec = self.field(field)?;
        spec.env
            .filter(|var| std::env::var_os(var).is_some_and(|v| !v.is_empty()))
    }
}

/// A section kept in `config_sections`: a typed document with a spec.
pub trait Section: Serialize + DeserializeOwned + Default {
    const SPEC: SectionSpec;

    /// Section-wide invariants beyond field types.
    fn validate(&self) -> Result<()> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/// `runtime.http` — the shared HTTP client for every literature source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RuntimeHttpConfig {
    pub user_agent: String,
    pub connect_timeout_secs: u64,
    pub request_timeout_secs: u64,
    pub proxy_url: Option<String>,
    pub accept_invalid_certs: bool,
}

impl Default for RuntimeHttpConfig {
    fn default() -> Self {
        Self {
            user_agent: "autonomics-bib-base".to_string(),
            connect_timeout_secs: 10,
            request_timeout_secs: 60,
            proxy_url: None,
            accept_invalid_certs: false,
        }
    }
}

impl Section for RuntimeHttpConfig {
    const SPEC: SectionSpec = SectionSpec {
        namespace: "runtime.http",
        restart_required: true,
        fields: &[
            field("user_agent", Some("AUTONOMICS_HTTP_USER_AGENT"), Kind::Str),
            field(
                "connect_timeout_secs",
                Some("AUTONOMICS_HTTP_CONNECT_TIMEOUT_SECS"),
                Kind::U64,
            ),
            field(
                "request_timeout_secs",
                Some("AUTONOMICS_HTTP_REQUEST_TIMEOUT_SECS"),
                Kind::U64,
            ),
            field("proxy_url", Some("AUTONOMICS_HTTP_PROXY"), Kind::Str),
            field("accept_invalid_certs", None, Kind::Bool),
        ],
    };

    fn validate(&self) -> Result<()> {
        if self.connect_timeout_secs == 0 || self.request_timeout_secs == 0 {
            return Err(ConfigError::Invalid(
                "http timeouts must be whole seconds greater than zero".into(),
            ));
        }
        Ok(())
    }
}

/// `runtime.gateway` — where the daemon listens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RuntimeGatewayConfig {
    pub bind_addr: String,
}

impl Default for RuntimeGatewayConfig {
    fn default() -> Self {
        Self {
            bind_addr: "127.0.0.1:8765".to_string(),
        }
    }
}

impl Section for RuntimeGatewayConfig {
    const SPEC: SectionSpec = SectionSpec {
        namespace: "runtime.gateway",
        restart_required: true,
        fields: &[field(
            "bind_addr",
            Some("AUTONOMICS_HTTP_API_ADDR"),
            Kind::Str,
        )],
    };

    fn validate(&self) -> Result<()> {
        self.bind_addr
            .parse::<std::net::SocketAddr>()
            .map(|_| ())
            .map_err(|_| {
                ConfigError::Invalid(format!(
                    "bind_addr must be an ip:port address, found {:?}",
                    self.bind_addr
                ))
            })
    }
}

/// `runtime.display` — how transcripts render (was the `settings` KV).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct RuntimeDisplayConfig {
    pub collapse_thinking: bool,
    pub collapse_tool_calls: bool,
    pub collapse_tool_results: bool,
    pub hide_tool_results: bool,
    pub hide_turn_diffs: bool,
    pub collapse_turn_diffs: bool,
    pub hide_turn_images: bool,
    pub hide_workspace_disk_images: bool,
    pub hide_viewed_images: bool,
    pub disable_markdown_local_images: bool,
    pub disable_image_link_previews: bool,
    pub disable_inline_visuals: bool,
    pub restrict_images_to_workspace: bool,
    pub chat_only: bool,
}

impl Section for RuntimeDisplayConfig {
    const SPEC: SectionSpec = SectionSpec {
        namespace: "runtime.display",
        restart_required: false,
        fields: &[
            field("collapse_thinking", None, Kind::Bool),
            field("collapse_tool_calls", None, Kind::Bool),
            field("collapse_tool_results", None, Kind::Bool),
            field("hide_tool_results", None, Kind::Bool),
            field("hide_turn_diffs", None, Kind::Bool),
            field("collapse_turn_diffs", None, Kind::Bool),
            field("hide_turn_images", None, Kind::Bool),
            field("hide_workspace_disk_images", None, Kind::Bool),
            field("hide_viewed_images", None, Kind::Bool),
            field("disable_markdown_local_images", None, Kind::Bool),
            field("disable_image_link_previews", None, Kind::Bool),
            field("disable_inline_visuals", None, Kind::Bool),
            field("restrict_images_to_workspace", None, Kind::Bool),
            field("chat_only", None, Kind::Bool),
        ],
    };
}

/// `external.resources` — API keys and polite-pool credentials for external
/// scientific databases and tools. Secrets are sealed at
/// rest and every field reloads live when saved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ExternalResourcesConfig {
    pub pubmed_api_key: Option<String>,
    pub pubmed_email: Option<String>,
    pub pubmed_tool: Option<String>,
    pub openalex_api_key: Option<String>,
    pub crossref_mailto: Option<String>,
    pub crossref_plus_api_token: Option<String>,
    pub semantic_scholar_api_key: Option<String>,
}

impl Section for ExternalResourcesConfig {
    const SPEC: SectionSpec = SectionSpec {
        namespace: "external.resources",
        restart_required: false,
        fields: &[
            secret("pubmed_api_key", Some("EUTILS_API_KEY")),
            field("pubmed_email", Some("EUTILS_EMAIL"), Kind::Str),
            field("pubmed_tool", Some("EUTILS_TOOL"), Kind::Str),
            secret("openalex_api_key", Some("OPENALEX_API_KEY")),
            field("crossref_mailto", Some("CROSSREF_MAILTO"), Kind::Str),
            secret("crossref_plus_api_token", Some("CROSSREF_PLUS_API_TOKEN")),
            secret("semantic_scholar_api_key", Some("S2_API_KEY")),
        ],
    };

    fn validate(&self) -> Result<()> {
        if let Some(tool) = self.pubmed_tool.as_deref()
            && !tool.is_empty()
            && tool.chars().any(char::is_whitespace)
        {
            return Err(ConfigError::Invalid(format!(
                "pubmed_tool must not contain whitespace, found {tool:?}"
            )));
        }
        Ok(())
    }
}

/// `wiki.preferences` — persistent user preferences for the Wiki canvas,
/// Markdown editor, and reading experience.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct WikiPreferencesConfig {
    /// Default entry view mode when an entry has no per-entry layout saved:
    /// `"canvas"` or `"tiling"`.
    pub default_view_mode: String,
    /// Default tiling layout preset: `"bsp"` or `"master-stack"`.
    pub default_tiling_preset: String,
    /// Enable canvas snap-to-grid by default.
    pub snap_to_grid: bool,
    /// Enable canvas object alignment snapping by default.
    pub snap_to_objects: bool,
    /// Open Wiki entries in read-only mode by default.
    pub default_readonly: bool,
    /// Markdown editor mode: `"ir"` (Live Preview) or `"sv"` (Source).
    pub editing_mode: String,
    /// Auto-convert Chinese `【【` into `[[` wikilinks while typing.
    pub chinese_bracket_conversion: bool,
    /// Open the Markdown heading outline panel by default.
    pub show_outline_by_default: bool,
    /// Enable browser spellcheck inside the Markdown editor.
    pub spellcheck: bool,
    /// Show rich hover preview cards over wikilinks.
    pub wikilink_hover_preview: bool,
    /// Expand entry properties (tags and aliases) by default in the info panel.
    pub show_properties_by_default: bool,
}

impl Default for WikiPreferencesConfig {
    fn default() -> Self {
        Self {
            default_view_mode: "canvas".to_string(),
            default_tiling_preset: "bsp".to_string(),
            snap_to_grid: true,
            snap_to_objects: true,
            default_readonly: false,
            editing_mode: "ir".to_string(),
            chinese_bracket_conversion: true,
            show_outline_by_default: false,
            spellcheck: false,
            wikilink_hover_preview: true,
            show_properties_by_default: true,
        }
    }
}

impl Section for WikiPreferencesConfig {
    const SPEC: SectionSpec = SectionSpec {
        namespace: "wiki.preferences",
        restart_required: false,
        fields: &[
            field("default_view_mode", None, Kind::Str),
            field("default_tiling_preset", None, Kind::Str),
            field("snap_to_grid", None, Kind::Bool),
            field("snap_to_objects", None, Kind::Bool),
            field("default_readonly", None, Kind::Bool),
            field("editing_mode", None, Kind::Str),
            field("chinese_bracket_conversion", None, Kind::Bool),
            field("show_outline_by_default", None, Kind::Bool),
            field("spellcheck", None, Kind::Bool),
            field("wikilink_hover_preview", None, Kind::Bool),
            field("show_properties_by_default", None, Kind::Bool),
        ],
    };

    fn validate(&self) -> Result<()> {
        if !matches!(self.default_view_mode.as_str(), "canvas" | "tiling") {
            return Err(ConfigError::Invalid(format!(
                "default_view_mode must be canvas or tiling, found {:?}",
                self.default_view_mode
            )));
        }
        if !matches!(self.default_tiling_preset.as_str(), "bsp" | "master-stack") {
            return Err(ConfigError::Invalid(format!(
                "default_tiling_preset must be bsp or master-stack, found {:?}",
                self.default_tiling_preset
            )));
        }
        if !matches!(self.editing_mode.as_str(), "ir" | "sv") {
            return Err(ConfigError::Invalid(format!(
                "editing_mode must be ir or sv, found {:?}",
                self.editing_mode
            )));
        }
        Ok(())
    }
}

/// `runtime.mcp` — Research Information Layer MCP server access policy.
///
/// Controls direct `/mcp` access tier, per-domain write switches (Wiki &
/// Bibliography), and maximum JSON-RPC request payload size. Every field
/// applies live without restarting the daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RuntimeMcpConfig {
    /// Access tier for direct `/mcp` callers: `"read_only"`,
    /// `"curate"` (default, reversible/versioned writes + soft delete), or `"full"`
    /// (includes permanent purge / erase).
    pub access_mode: String,
    /// Allow Wiki curation/maintenance write tools when the caller's access
    /// mode permits writes.
    pub enable_wiki_write: bool,
    /// Allow Bibliography discovery/curation/maintenance write tools when the
    /// caller's access mode permits writes.
    pub enable_bib_write: bool,
    /// Expose host-managed MCP registry tools (`host_mcp_*`) on the built-in
    /// MCP server so agents can inspect, add, probe, and manage Autonomics
    /// hosted MCP servers. Disabled by default.
    pub enable_host_mcp_write: bool,
    /// Maximum JSON-RPC request body size in MiB (1..=128, default 64 to
    /// accommodate base64-encoded Wiki image attachments).
    pub max_body_mb: u64,
    pub recommend_skills: bool,
    pub recommend_wiki: bool,
    pub show_recommendation_status: bool,
}

impl Default for RuntimeMcpConfig {
    fn default() -> Self {
        Self {
            access_mode: "curate".to_string(),
            enable_wiki_write: true,
            enable_bib_write: true,
            enable_host_mcp_write: false,
            max_body_mb: 64,
            recommend_skills: true,
            recommend_wiki: true,
            show_recommendation_status: true,
        }
    }
}

impl Section for RuntimeMcpConfig {
    const SPEC: SectionSpec = SectionSpec {
        namespace: "runtime.mcp",
        restart_required: false,
        fields: &[
            field("access_mode", Some("AUTONOMICS_MCP_ACCESS_MODE"), Kind::Str),
            field(
                "enable_wiki_write",
                Some("AUTONOMICS_MCP_ENABLE_WIKI_WRITE"),
                Kind::Bool,
            ),
            field(
                "enable_bib_write",
                Some("AUTONOMICS_MCP_ENABLE_BIB_WRITE"),
                Kind::Bool,
            ),
            field(
                "enable_host_mcp_write",
                Some("AUTONOMICS_MCP_ENABLE_HOST_MCP_WRITE"),
                Kind::Bool,
            ),
            field("recommend_skills", None, Kind::Bool),
            field("recommend_wiki", None, Kind::Bool),
            field("show_recommendation_status", None, Kind::Bool),
            field("max_body_mb", Some("AUTONOMICS_MCP_MAX_BODY_MB"), Kind::U64),
        ],
    };

    fn validate(&self) -> Result<()> {
        if !matches!(self.access_mode.as_str(), "read_only" | "curate" | "full") {
            return Err(ConfigError::Invalid(format!(
                "access_mode must be read_only, curate or full, found {:?}",
                self.access_mode
            )));
        }
        if !(1..=128).contains(&self.max_body_mb) {
            return Err(ConfigError::Invalid(format!(
                "max_body_mb must be between 1 and 128, found {}",
                self.max_body_mb
            )));
        }
        Ok(())
    }
}

/// `wiki.distillation` — automatic idle-turn experience distillation into Wiki.
///
/// When an ACP session stays idle after completing a turn for at least
/// `idle_threshold_secs`, the gateway forks the session and prompts the
/// forked agent to extract reusable knowledge into curated Wiki entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct WikiDistillationConfig {
    /// Master switch for automatic idle-triggered distillation. Manual
    /// distillation remains available even when `false`.
    pub enabled: bool,
    /// Seconds a session must remain idle after its last completed turn before
    /// automatic distillation triggers (30..=86400, default 600 = 10 min).
    pub idle_threshold_secs: u64,
    /// Minimum number of new completed turns since the session's last
    /// distillation before triggering automatically (1..=50, default 1).
    pub min_turns_since_last: u64,
    /// Minimum seconds after a previous distillation attempt on the same
    /// session before trying again automatically (0..=86400, default 300).
    pub cooldown_secs: u64,
    /// Maximum number of background distillation forks running concurrently
    /// (1..=4, default 1).
    pub max_concurrent: u64,
    /// Comma-separated default Wiki tags applied to distilled entries.
    pub default_tags: String,
    /// Optional extra instructions appended to the built-in distillation prompt.
    pub prompt_template: String,
}

impl WikiDistillationConfig {
    /// Parse `default_tags` into normalized, deduplicated tags.
    pub fn parsed_tags(&self) -> Vec<String> {
        let mut out = Vec::new();
        for raw in self.default_tags.split([',', '，', ';']) {
            let tag = raw.trim();
            if !tag.is_empty()
                && !out
                    .iter()
                    .any(|item: &String| item.eq_ignore_ascii_case(tag))
            {
                out.push(tag.to_string());
            }
        }
        out
    }
}

impl Default for WikiDistillationConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            idle_threshold_secs: 600,
            min_turns_since_last: 1,
            cooldown_secs: 300,
            max_concurrent: 1,
            default_tags: "experience,distilled".to_string(),
            prompt_template: String::new(),
        }
    }
}

impl Section for WikiDistillationConfig {
    const SPEC: SectionSpec = SectionSpec {
        namespace: "wiki.distillation",
        restart_required: false,
        fields: &[
            field(
                "enabled",
                Some("AUTONOMICS_WIKI_DISTILL_ENABLED"),
                Kind::Bool,
            ),
            field(
                "idle_threshold_secs",
                Some("AUTONOMICS_WIKI_DISTILL_IDLE_SECS"),
                Kind::U64,
            ),
            field("min_turns_since_last", None, Kind::U64),
            field("cooldown_secs", None, Kind::U64),
            field("max_concurrent", None, Kind::U64),
            field("default_tags", None, Kind::Str),
            field("prompt_template", None, Kind::Str),
        ],
    };

    fn validate(&self) -> Result<()> {
        if !(30..=86_400).contains(&self.idle_threshold_secs) {
            return Err(ConfigError::Invalid(format!(
                "idle_threshold_secs must be between 30 and 86400, found {}",
                self.idle_threshold_secs
            )));
        }
        if !(1..=50).contains(&self.min_turns_since_last) {
            return Err(ConfigError::Invalid(format!(
                "min_turns_since_last must be between 1 and 50, found {}",
                self.min_turns_since_last
            )));
        }
        if self.cooldown_secs > 86_400 {
            return Err(ConfigError::Invalid(format!(
                "cooldown_secs must be at most 86400, found {}",
                self.cooldown_secs
            )));
        }
        if !(1..=4).contains(&self.max_concurrent) {
            return Err(ConfigError::Invalid(format!(
                "max_concurrent must be between 1 and 4, found {}",
                self.max_concurrent
            )));
        }
        Ok(())
    }
}

/// `runtime.acp` — default launch settings for external ACP sessions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RuntimeAcpConfig {
    /// Preferred harness in the GUI when the workspace has no default.
    /// An empty ID leaves the choice automatic.
    pub default_harness_id: String,
    pub lsp_access: String,
    /// Global default permission mode for newly created ACP sessions when
    /// neither the session request, workspace, nor harness overrides it:
    /// `"ask"`, `"auto_allow_workspace"`, or `"auto_allow_all"`.
    pub default_permission_mode: String,
}

impl Default for RuntimeAcpConfig {
    fn default() -> Self {
        Self {
            default_harness_id: String::new(),
            lsp_access: "editor".to_string(),
            default_permission_mode: "ask".to_string(),
        }
    }
}

impl Section for RuntimeAcpConfig {
    const SPEC: SectionSpec = SectionSpec {
        namespace: "runtime.acp",
        restart_required: false,
        fields: &[
            field("default_harness_id", None, Kind::Str),
            field("lsp_access", None, Kind::Str),
            field(
                "default_permission_mode",
                Some("AUTONOMICS_ACP_DEFAULT_PERMISSION_MODE"),
                Kind::Str,
            ),
        ],
    };

    fn validate(&self) -> Result<()> {
        if !matches!(
            self.lsp_access.as_str(),
            "disabled" | "editor" | "editor_and_agent"
        ) {
            return Err(ConfigError::Invalid(
                "lsp_access must be disabled, editor or editor_and_agent".into(),
            ));
        }
        if !matches!(
            self.default_permission_mode.as_str(),
            "ask" | "auto_allow_workspace" | "auto_allow_all"
        ) {
            return Err(ConfigError::Invalid(format!(
                "default_permission_mode must be ask, auto_allow_workspace or auto_allow_all, found {:?}",
                self.default_permission_mode
            )));
        }
        Ok(())
    }
}

/// Every section kept in `config_sections`.
pub const SECTIONS: &[SectionSpec] = &[
    <RuntimeHttpConfig as Section>::SPEC,
    <RuntimeGatewayConfig as Section>::SPEC,
    <RuntimeDisplayConfig as Section>::SPEC,
    <ExternalResourcesConfig as Section>::SPEC,
    <WikiPreferencesConfig as Section>::SPEC,
    <WikiDistillationConfig as Section>::SPEC,
    <RuntimeMcpConfig as Section>::SPEC,
    <RuntimeAcpConfig as Section>::SPEC,
];

/// The spec of the section named `namespace`.
pub fn spec(namespace: &str) -> Result<&'static SectionSpec> {
    SECTIONS
        .iter()
        .find(|s| s.namespace == namespace)
        .ok_or_else(|| ConfigError::UnknownNamespace(namespace.to_string()))
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/// Where one effective value came from, and which variable supplied it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FieldOrigin {
    pub source: ConfigSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
}

/// A section with every field resolved and traced to its source. Secret
/// fields hold plaintext here; use [`Resolved::redacted`] before showing.
#[derive(Clone, Debug)]
pub struct Resolved {
    pub namespace: &'static str,
    pub values: Map<String, Value>,
    pub origins: BTreeMap<String, FieldOrigin>,
}

impl Resolved {
    /// The resolved values as the section's type.
    pub fn typed<T: Section>(&self) -> Result<T> {
        serde_json::from_value(Value::Object(self.values.clone()))
            .map_err(|e| ConfigError::Invalid(format!("{}: {e}", self.namespace)))
    }

    fn spec(&self) -> &'static SectionSpec {
        spec(self.namespace).expect("resolved section is a known namespace")
    }

    /// Whether `field` holds a secret.
    pub fn is_secret(&self, field: &str) -> bool {
        self.spec().field(field).is_some_and(|f| f.secret)
    }

    /// The values with secrets replaced by [`crate::REDACTED`]. An unset
    /// secret (`null`) stays `null`, so "configured" remains answerable.
    pub fn redacted(&self) -> Map<String, Value> {
        self.values
            .iter()
            .map(|(key, value)| {
                let value = if self.is_secret(key) && !value.is_null() {
                    Value::String(crate::REDACTED.to_string())
                } else {
                    value.clone()
                };
                (key.clone(), value)
            })
            .collect()
    }
}

/// Resolve a section field by field: `cli` beats the environment, which
/// beats `db`, which beats the built-in default. An environment variable
/// that does not parse as its field's type is ignored (the next layer
/// applies) rather than silently becoming a wrong value.
pub fn resolve<T: Section>(
    db: Option<&Map<String, Value>>,
    cli: Option<&Map<String, Value>>,
) -> Resolved {
    let defaults: Map<String, Value> = serde_json::to_value(T::default())
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let mut values = Map::new();
    let mut origins = BTreeMap::new();
    for field in T::SPEC.fields {
        let mut value = defaults.get(field.name).cloned();
        let mut origin = FieldOrigin {
            source: ConfigSource::Default,
            env: None,
        };
        if let Some(stored) = db.and_then(|m| m.get(field.name)) {
            if stored.is_null() || field.kind.accepts(stored) {
                value = Some(stored.clone());
                origin = FieldOrigin {
                    source: ConfigSource::Db,
                    env: None,
                };
            } else {
                tracing::warn!(
                    namespace = T::SPEC.namespace,
                    field = field.name,
                    "stored config value has the wrong type; using the default"
                );
            }
        }
        if let Some(var) = field.env {
            if let Some(raw) = std::env::var_os(var).filter(|v| !v.is_empty()) {
                // The OpenAI callback listener used to treat any set value
                // as its address; keep accepting plain host names.
                if let Ok(parsed) = field.kind.parse(&raw.to_string_lossy()) {
                    value = Some(parsed);
                    origin = FieldOrigin {
                        source: ConfigSource::Env,
                        env: Some(var.to_string()),
                    };
                }
            }
        }
        if let Some(explicit) = cli.and_then(|m| m.get(field.name)) {
            if !explicit.is_null() {
                value = Some(explicit.clone());
                origin = FieldOrigin {
                    source: ConfigSource::Cli,
                    env: None,
                };
            }
        }
        if let Some(value) = value {
            values.insert(field.name.to_string(), value);
            origins.insert(field.name.to_string(), origin);
        }
    }
    Resolved {
        namespace: T::SPEC.namespace,
        values,
        origins,
    }
}

/// Check a whole section object against its type and invariants.
pub fn validate<T: Section>(values: &Map<String, Value>) -> Result<T> {
    let typed: T = serde_json::from_value(Value::Object(values.clone()))
        .map_err(|e| ConfigError::Invalid(format!("{}: {e}", T::SPEC.namespace)))?;
    typed.validate()?;
    Ok(typed)
}

// ── Namespace-keyed entry points (for callers that learned the
//    namespace at run time: the CLI, the HTTP API, import) ─────────────

macro_rules! per_section {
    ($namespace:expr, $t:ident => $body:expr) => {
        match $namespace {
            "runtime.http" => {
                type $t = RuntimeHttpConfig;
                $body
            }
            "runtime.gateway" => {
                type $t = RuntimeGatewayConfig;
                $body
            }
            "runtime.display" => {
                type $t = RuntimeDisplayConfig;
                $body
            }
            "external.resources" => {
                type $t = ExternalResourcesConfig;
                $body
            }
            "wiki.preferences" => {
                type $t = WikiPreferencesConfig;
                $body
            }
            "wiki.distillation" => {
                type $t = WikiDistillationConfig;
                $body
            }
            "runtime.mcp" => {
                type $t = RuntimeMcpConfig;
                $body
            }
            "runtime.acp" => {
                type $t = RuntimeAcpConfig;
                $body
            }
            other => return Err(ConfigError::UnknownNamespace(other.to_string())),
        }
    };
}

/// [`resolve`] for a namespace known only at run time. The stored map must
/// already have its secrets opened (see [`crate::ConfigStore::section`]).
pub fn resolve_values(
    namespace: &str,
    db: Option<&Map<String, Value>>,
    cli: Option<&Map<String, Value>>,
) -> Result<Resolved> {
    per_section!(namespace, T => Ok(resolve::<T>(db, cli)))
}

/// [`validate`] for a namespace known only at run time.
pub fn validate_values(namespace: &str, values: &Map<String, Value>) -> Result<()> {
    per_section!(namespace, T => validate::<T>(values).map(|_| ()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn db(values: &[(&str, Value)]) -> Map<String, Value> {
        values
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect()
    }

    #[test]
    fn defaults_apply_without_db_env_or_cli() {
        let _guard = env_lock();
        let r = resolve::<RuntimeHttpConfig>(None, None);
        assert_eq!(
            r.typed::<RuntimeHttpConfig>().unwrap(),
            RuntimeHttpConfig::default()
        );
        assert_eq!(r.origins["proxy_url"].source, ConfigSource::Default);
    }

    #[test]
    fn db_beats_default_and_cli_beats_db() {
        let _guard = env_lock();
        let stored = db(&[("proxy_url", Value::String("http://db:1".into()))]);
        let cli = db(&[("proxy_url", Value::String("http://cli:2".into()))]);
        let r = resolve::<RuntimeHttpConfig>(Some(&stored), None);
        assert_eq!(r.values["proxy_url"], "http://db:1");
        assert_eq!(r.origins["proxy_url"].source, ConfigSource::Db);
        let r = resolve::<RuntimeHttpConfig>(Some(&stored), Some(&cli));
        assert_eq!(r.values["proxy_url"], "http://cli:2");
        assert_eq!(r.origins["proxy_url"].source, ConfigSource::Cli);
    }

    #[test]
    fn env_beats_db_and_is_traced_to_its_variable() {
        let _guard = env_lock();
        let stored = db(&[("proxy_url", Value::String("http://db:1".into()))]);
        unsafe { std::env::set_var("AUTONOMICS_HTTP_PROXY", "http://env:3") };
        let r = resolve::<RuntimeHttpConfig>(Some(&stored), None);
        unsafe { std::env::remove_var("AUTONOMICS_HTTP_PROXY") };
        assert_eq!(r.values["proxy_url"], "http://env:3");
        assert_eq!(
            r.origins["proxy_url"],
            FieldOrigin {
                source: ConfigSource::Env,
                env: Some("AUTONOMICS_HTTP_PROXY".into())
            }
        );
    }

    #[test]
    fn malformed_env_value_falls_through_to_db() {
        let _guard = env_lock();
        let stored = db(&[("connect_timeout_secs", Value::from(7u64))]);
        unsafe { std::env::set_var("AUTONOMICS_HTTP_CONNECT_TIMEOUT_SECS", "soon") };
        let r = resolve::<RuntimeHttpConfig>(Some(&stored), None);
        unsafe { std::env::remove_var("AUTONOMICS_HTTP_CONNECT_TIMEOUT_SECS") };
        assert_eq!(r.values["connect_timeout_secs"], 7);
        assert_eq!(r.origins["connect_timeout_secs"].source, ConfigSource::Db);
    }

    #[test]
    fn a_stored_value_of_the_wrong_type_is_ignored() {
        let _guard = env_lock();
        let stored = db(&[("connect_timeout_secs", Value::String("soon".into()))]);
        let r = resolve::<RuntimeHttpConfig>(Some(&stored), None);
        assert_eq!(
            r.values["connect_timeout_secs"],
            RuntimeHttpConfig::default().connect_timeout_secs
        );
        assert_eq!(
            r.origins["connect_timeout_secs"].source,
            ConfigSource::Default
        );
    }

    #[test]
    fn secrets_are_redacted_and_unset_secrets_stay_null() {
        let stored = db(&[
            ("pubmed_api_key", Value::String("s3cr3t".into())),
            ("pubmed_email", Value::String("id".into())),
        ]);
        let r = resolve::<ExternalResourcesConfig>(Some(&stored), None);
        assert_eq!(r.values["pubmed_api_key"], "s3cr3t");
        let redacted = r.redacted();
        assert_eq!(redacted["pubmed_api_key"], crate::REDACTED);
        assert_eq!(redacted["pubmed_email"], "id");
        assert!(redacted["openalex_api_key"].is_null());
    }

    #[test]
    fn validation_rejects_invalid_gateway_addresses() {
        let bad = db(&[("bind_addr", Value::String("everywhere".into()))]);
        assert!(validate::<RuntimeGatewayConfig>(&bad).is_err());
    }

    #[test]
    fn every_section_is_reachable_by_namespace() {
        for s in SECTIONS {
            assert_eq!(spec(s.namespace).unwrap().namespace, s.namespace);
        }
        assert!(spec("runtime.nope").is_err());
    }

    #[test]
    fn namespace_keyed_entry_points_cover_every_section() {
        for s in SECTIONS {
            assert!(resolve_values(s.namespace, None, None).is_ok());
            assert!(validate_values(s.namespace, &Map::new()).is_ok());
        }
        assert!(resolve_values("runtime.nope", None, None).is_err());
        assert!(validate_values("runtime.nope", &Map::new()).is_err());
    }

    #[test]
    fn boolean_text_forms_parse() {
        assert_eq!(Kind::Bool.parse("ON").unwrap(), Value::Bool(true));
        assert_eq!(Kind::Bool.parse("0").unwrap(), Value::Bool(false));
        assert!(Kind::Bool.parse("maybe").is_err());
        assert_eq!(Kind::U64.parse(" 12 ").unwrap(), 12);
    }

    #[test]
    fn external_resources_validate_redact_and_honour_env_override() {
        let _guard = env_lock();
        let bad_tool = db(&[("pubmed_tool", Value::String("has space".into()))]);
        assert!(validate::<ExternalResourcesConfig>(&bad_tool).is_err());
        let stored = db(&[
            ("pubmed_api_key", Value::String("ncbi-secret".into())),
            ("pubmed_email", Value::String("lab@example.org".into())),
        ]);
        assert!(validate::<ExternalResourcesConfig>(&stored).is_ok());
        let r = resolve::<ExternalResourcesConfig>(Some(&stored), None);
        assert_eq!(r.values["pubmed_api_key"], "ncbi-secret");
        let redacted = r.redacted();
        assert_eq!(redacted["pubmed_api_key"], crate::REDACTED);
        assert_eq!(redacted["pubmed_email"], "lab@example.org");
        assert!(redacted["openalex_api_key"].is_null());

        unsafe { std::env::set_var("EUTILS_API_KEY", "env-ncbi-key") };
        let overridden = resolve::<ExternalResourcesConfig>(Some(&stored), None);
        unsafe { std::env::remove_var("EUTILS_API_KEY") };
        assert_eq!(overridden.values["pubmed_api_key"], "env-ncbi-key");
        assert_eq!(
            overridden.origins["pubmed_api_key"],
            FieldOrigin {
                source: ConfigSource::Env,
                env: Some("EUTILS_API_KEY".into()),
            }
        );
    }

    #[test]
    fn wiki_preferences_defaults_and_enum_validation() {
        let r = resolve::<WikiPreferencesConfig>(None, None);
        assert_eq!(
            r.typed::<WikiPreferencesConfig>().unwrap(),
            WikiPreferencesConfig::default()
        );
        assert!(
            validate::<WikiPreferencesConfig>(&db(&[(
                "default_view_mode",
                Value::String("list".into()),
            )]))
            .is_err()
        );
        assert!(
            validate::<WikiPreferencesConfig>(&db(&[(
                "default_tiling_preset",
                Value::String("grid".into()),
            )]))
            .is_err()
        );
        assert!(
            validate::<WikiPreferencesConfig>(&db(&[(
                "editing_mode",
                Value::String("wysiwyg".into()),
            )]))
            .is_err()
        );
        let valid = db(&[
            ("default_view_mode", Value::String("tiling".into())),
            (
                "default_tiling_preset",
                Value::String("master-stack".into()),
            ),
            ("editing_mode", Value::String("sv".into())),
            ("snap_to_grid", Value::Bool(false)),
            ("wikilink_hover_preview", Value::Bool(false)),
        ]);
        let parsed = validate::<WikiPreferencesConfig>(&valid).unwrap();
        assert_eq!(parsed.default_view_mode, "tiling");
        assert_eq!(parsed.default_tiling_preset, "master-stack");
        assert_eq!(parsed.editing_mode, "sv");
        assert!(!parsed.snap_to_grid);
        assert!(!parsed.wikilink_hover_preview);
    }

    #[test]
    fn runtime_mcp_defaults_and_validation() {
        let _guard = env_lock();
        let r = resolve::<RuntimeMcpConfig>(None, None);
        assert_eq!(r.typed::<RuntimeMcpConfig>().unwrap().access_mode, "curate");
        assert_eq!(
            r.typed::<RuntimeMcpConfig>().unwrap(),
            RuntimeMcpConfig::default()
        );
        assert!(
            validate::<RuntimeMcpConfig>(&db(&[("access_mode", Value::String("admin".into()))]))
                .is_err()
        );
        assert!(validate::<RuntimeMcpConfig>(&db(&[("max_body_mb", Value::from(0))])).is_err());
        assert!(validate::<RuntimeMcpConfig>(&db(&[("max_body_mb", Value::from(256))])).is_err());

        let valid = db(&[
            ("access_mode", Value::String("curate".into())),
            ("enable_wiki_write", Value::Bool(true)),
            ("enable_bib_write", Value::Bool(false)),
            ("enable_host_mcp_write", Value::Bool(true)),
            ("max_body_mb", Value::from(32)),
        ]);
        let parsed = validate::<RuntimeMcpConfig>(&valid).unwrap();
        assert_eq!(parsed.access_mode, "curate");
        assert!(parsed.enable_wiki_write);
        assert!(!parsed.enable_bib_write);
        assert!(parsed.enable_host_mcp_write);
        assert!(!RuntimeMcpConfig::default().enable_host_mcp_write);
        assert_eq!(parsed.max_body_mb, 32);
    }

    #[test]
    fn runtime_acp_defaults_validation_and_env_override() {
        assert_eq!(RuntimeAcpConfig::default().lsp_access, "editor");
        for id in ["codex", ""] {
            let parsed = validate::<RuntimeAcpConfig>(&db(&[(
                "default_harness_id",
                Value::String(id.into()),
            )]))
            .unwrap();
            assert_eq!(parsed.default_harness_id, id);
        }
        let _guard = env_lock();
        let r = resolve::<RuntimeAcpConfig>(None, None);
        assert_eq!(
            r.typed::<RuntimeAcpConfig>().unwrap(),
            RuntimeAcpConfig::default()
        );
        assert_eq!(
            r.typed::<RuntimeAcpConfig>()
                .unwrap()
                .default_permission_mode,
            "ask"
        );
        assert!(
            validate::<RuntimeAcpConfig>(&db(&[(
                "default_permission_mode",
                Value::String("inherit".into()),
            )]))
            .is_err()
        );
        for mode in ["ask", "auto_allow_workspace", "auto_allow_all"] {
            let parsed = validate::<RuntimeAcpConfig>(&db(&[(
                "default_permission_mode",
                Value::String(mode.into()),
            )]))
            .unwrap();
            assert_eq!(parsed.default_permission_mode, mode);
        }

        let stored = db(&[(
            "default_permission_mode",
            Value::String("auto_allow_workspace".into()),
        )]);
        unsafe { std::env::set_var("AUTONOMICS_ACP_DEFAULT_PERMISSION_MODE", "auto_allow_all") };
        let overridden = resolve::<RuntimeAcpConfig>(Some(&stored), None);
        unsafe { std::env::remove_var("AUTONOMICS_ACP_DEFAULT_PERMISSION_MODE") };
        assert_eq!(
            overridden.values["default_permission_mode"],
            "auto_allow_all"
        );
        assert_eq!(
            overridden.origins["default_permission_mode"],
            FieldOrigin {
                source: ConfigSource::Env,
                env: Some("AUTONOMICS_ACP_DEFAULT_PERMISSION_MODE".into()),
            }
        );
    }
}
