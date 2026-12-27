//! Wire protocol types shared by the gateway server and its clients.
use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

fn opaque_object() -> utoipa::openapi::Object {
    utoipa::openapi::Object::new()
}

// ── Bibliography ────────────────────────────────────────────────────────

/// Bounded library snapshot for the TUI bibliography popup: collections plus
/// the articles matching the current search query. The endpoint remains the
/// source of truth for ranking/FTS; the TUI only refines locally while typing.
#[derive(Debug, Clone, Deserialize)]
pub struct BibliographySnapshot {
    pub collections: Vec<bib_types::Collection>,
    pub articles: Vec<bib_types::Article>,
}

/// Article details shown in the popup's right pane.
#[derive(Debug, Clone, Deserialize)]
pub struct BibliographyArticleDetail {
    pub article: bib_types::Article,
    pub fulltext: Option<bib_types::FullText>,
    pub annotations: Vec<bib_types::Annotation>,
}

// ── Wiki ────────────────────────────────────────────────────────────────

/// Summary row for one live wiki entry returned by `GET /wiki/entries`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WikiEntrySummary {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub alias: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub ctime: i64,
    #[serde(default)]
    pub mtime: i64,
}

/// Full wiki entry returned by `GET /wiki/entries/{id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WikiEntryDetail {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub alias: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub ctime: i64,
    #[serde(default)]
    pub mtime: i64,
}

/// Reference to a linked wiki entry (`{ id, title }`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WikiLinkRef {
    pub id: String,
    pub title: String,
}

/// Outgoing and incoming wiki links returned by `GET /wiki/entries/{id}/links`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WikiEntryLinks {
    #[serde(default)]
    pub out_links: Vec<WikiLinkRef>,
    #[serde(default)]
    pub in_links: Vec<WikiLinkRef>,
}

/// One BM25 search hit returned by `GET /wiki/search`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WikiSearchHit {
    pub entry_id: String,
    pub score: f64,
}

// ── Hydration ─────────────────────────────────────────────────────────

/// One frame of a `Lagged` notification: the subscriber fell behind the
/// broadcast buffer and must re-hydrate from `GET /state`.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct LagFrame {
    pub missed: u64,
    pub resume_seq: u64,
}

/// Bootstrap state for ACP clients subscribing to the gateway event stream.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct GatewaySnapshot {
    pub last_seq: u64,
    pub display_settings: DisplaySettings,
}

/// Display toggles persisted in the daemon's `settings` table.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, utoipa::ToSchema)]
pub struct DisplaySettings {
    pub collapse_thinking: bool,
    pub collapse_tool_calls: bool,
    pub collapse_tool_results: bool,
    #[serde(default)]
    pub hide_tool_results: bool,
    #[serde(default)]
    pub hide_turn_diffs: bool,
    #[serde(default)]
    pub collapse_turn_diffs: bool,
    #[serde(default)]
    pub hide_turn_images: bool,
    #[serde(default)]
    pub hide_workspace_disk_images: bool,
    #[serde(default)]
    pub hide_viewed_images: bool,
    #[serde(default)]
    pub disable_markdown_local_images: bool,
    #[serde(default)]
    pub disable_image_link_previews: bool,
    #[serde(default)]
    pub disable_inline_visuals: bool,
    #[serde(default)]
    pub restrict_images_to_workspace: bool,
    /// Chat-only transcript view: non-dialogue lines dropped entirely.
    pub chat_only: bool,
}

/// `GET /api/v1/gateway/status` — liveness probe for `manager::probe`.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct GatewayStatus {
    pub pid: u32,
    pub addr: String,
    pub version: String,
    pub uptime_secs: u64,
    pub last_seq: u64,
    #[serde(default)]
    pub acp_session_count: usize,
}

// ── Requests / responses ──────────────────────────────────────────────

/// Ollama embedding configuration exposed by `/embedding-config`.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct EmbeddingConfigView {
    pub enabled: bool,
    pub base_url: String,
    pub model: String,
    pub batch_size: usize,
    pub timeout_secs: u64,
}

impl From<text_embedding::EmbeddingConfig> for EmbeddingConfigView {
    fn from(config: text_embedding::EmbeddingConfig) -> Self {
        Self {
            enabled: config.enabled,
            base_url: config.base_url,
            model: config.model,
            batch_size: config.batch_size,
            timeout_secs: config.timeout_secs,
        }
    }
}

impl From<EmbeddingConfigView> for text_embedding::EmbeddingConfig {
    fn from(view: EmbeddingConfigView) -> Self {
        Self {
            enabled: view.enabled,
            base_url: view.base_url,
            model: view.model,
            batch_size: view.batch_size,
            timeout_secs: view.timeout_secs,
        }
    }
}

/// `PUT /api/v1/embedding-config` body.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct SaveEmbeddingConfigRequest {
    pub config: EmbeddingConfigView,
}

/// `GET /api/v1/settings` / `PUT /api/v1/settings` body.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct SettingsMap {
    pub settings: HashMap<String, String>,
}

// ── unified configuration (/api/v1/config) ───────────────────────────────

/// Every configuration section with its effective values.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct ConfigOverview {
    pub sections: Vec<ConfigSection>,
}

/// One `runtime.*` section: effective values (secrets redacted) and the
/// source of each.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct ConfigSection {
    pub namespace: String,
    /// Whether a change needs a daemon restart to take effect.
    pub restart_required: bool,
    /// Field name → effective value. A configured secret is `<redacted>`;
    /// an unset one is `null`.
    #[schema(schema_with = opaque_object)]
    pub values: HashMap<String, serde_json::Value>,
    /// Field name → where its effective value came from.
    pub sources: HashMap<String, ConfigFieldOrigin>,
}

/// Where an effective value came from.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct ConfigFieldOrigin {
    /// `default` | `db` | `env` | `cli`
    pub source: autonomics_config::ConfigSource,
    /// The environment variable that supplied the value, when it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
}

/// The outcome of replacing part of a section.
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct ConfigUpdateResult {
    pub namespace: String,
    pub restart_required: bool,
    /// Field name → the value now in effect for it.
    #[schema(schema_with = opaque_object)]
    pub applied: HashMap<String, serde_json::Value>,
    /// Field name → the environment variable that hides the stored value.
    #[schema(schema_with = opaque_object)]
    pub overridden: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct PutSettingRequest {
    pub key: String,
    pub value: String,
}

pub use runtime::embedding_runtime::{
    EmbeddingCatalog, EmbeddingPreset, EmbeddingProfile, EmbeddingProfiles, ProfileSettings,
};
pub use text_embedding::ProfileRef;

pub use runtime::embedding_runtime::{InstallJob, RuntimeStatus as EmbeddingRuntimeStatus};
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, utoipa::ToSchema)]
pub struct EmbeddingProbe {
    pub profile: ProfileRef,
    pub device: String,
    pub dimensions: usize,
    pub elapsed_ms: u64,
}

pub use wiki::semantic::{
    Fallback as WikiFallback, Mode as WikiMode, Search as WikiSearch, Selection as WikiSelection,
};
