//! The fully resolved [`RuntimeConfig`](super::RuntimeConfig) and its
//! env/default resolution logic.

use std::path::PathBuf;

use autonomics_config::{ExternalResourcesConfig, RuntimeGatewayConfig, RuntimeTectonicConfig};
use bib_base::BibHttpOptions;

use super::builder::RuntimeConfigBuilder;
use super::defaults::*;

// ---------------------------------------------------------------------------
// RuntimeConfig
// ---------------------------------------------------------------------------

/// Fully resolved configuration for the gateway and shared research services.
///
/// Built via [`RuntimeConfig::builder()`] (or [`RuntimeConfig::default()`]
/// for the current hard-coded defaults) and consumed by
/// [`ResearchServices::open`](crate::ResearchServices::open).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct RuntimeConfig {
    /// Human-readable name for this gateway instance.
    pub name: String,

    // ── Storage ───────────────────────────────────────────────────────
    /// Root directory for the virtual file system exposed to agent tools
    /// (downloads, scratch files, artifacts).
    pub data_dir: PathBuf,

    /// Directory for local databases and gateway state.
    pub state_dir: PathBuf,

    /// Path to the bibliography SQLite database.
    pub bib_db_path: PathBuf,

    /// Path to the application configuration database.
    pub app_db_path: PathBuf,

    /// Path to the conversation archive (Turso/SQLite).
    pub agent_db: PathBuf,

    /// Path to the wiki knowledge database (Turso/SQLite).
    #[serde(default = "default_wiki_db_path")]
    pub wiki_db_path: PathBuf,

    /// Path to the independent ACP harness/session database (Turso/SQLite).
    #[serde(default = "default_acp_db_path")]
    pub acp_db_path: PathBuf,

    // ── External service credentials ──────────────────────────────────
    /// OpenGWAS API token. If `None`, the runtime attempts to read it from
    /// the [`ENV_OPENGWAS_TOKEN`] env var at construction time.
    pub opengwas_token: Option<String>,

    /// OpenGWAS on-disk cache directory override. If `None`, the opengwas
    /// crate's own resolution logic is used (env → `$HOME/.cache/opengwas`
    /// → temp dir).
    pub opengwas_cache_dir: Option<PathBuf>,

    /// Directory used by agent browser sessions for Chromium downloads.
    ///
    /// `None` resolves to `<state_dir>/browser-downloads`; the directory is
    /// mounted in the agent VFS at `/browser-downloads`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_download_dir: Option<PathBuf>,

    /// Default text-embedding provider configuration, persisted via
    /// the gateway's embedding-config endpoints; per-feature consumers
    /// (bibliography semantic search) construct their own embedders
    /// from it.
    #[serde(default)]
    pub embedding: text_embedding::EmbeddingConfig,

    // ── HTTP client (shared via `BibShared`) ─────────────────────────
    /// Configuration for the process-wide `reqwest::Client` used by
    /// every literature source (PubMed / arXiv / bioRxiv) and by the
    /// Europe PMC full-text fetcher. Touched fields flow through env
    /// vars [`ENV_HTTP_USER_AGENT`], [`ENV_HTTP_CONNECT_TIMEOUT_SECS`],
    /// [`ENV_HTTP_REQUEST_TIMEOUT_SECS`], and [`ENV_HTTP_PROXY`].
    #[serde(default)]
    pub bib_http: BibHttpOptions,
    /// Embedded manuscript compiler settings (`runtime.tectonic`).
    #[serde(default)]
    pub tectonic: RuntimeTectonicConfig,
    /// Daemon listen address (`runtime.gateway`).
    #[serde(default)]
    pub gateway: RuntimeGatewayConfig,
    /// External scientific database and PDF extraction credentials
    /// (`external.resources`). Secrets are opened; never log or serialize
    /// this field to an untrusted sink.
    #[serde(default)]
    pub external_resources: ExternalResourcesConfig,
}

impl Default for RuntimeConfig {
    fn default() -> Self {
        Self::resolve(None)
    }
}

fn default_wiki_db_path() -> PathBuf {
    std::env::var_os("HOME")
        .map(|h| {
            PathBuf::from(h)
                .join(DEFAULT_STATE_DIR)
                .join(DEFAULT_WIKI_DB)
        })
        .unwrap_or_else(|| PathBuf::from(DEFAULT_WIKI_DB))
}

fn default_acp_db_path() -> PathBuf {
    std::env::var_os("HOME")
        .map(|h| {
            PathBuf::from(h)
                .join(DEFAULT_STATE_DIR)
                .join(DEFAULT_ACP_DB)
        })
        .unwrap_or_else(|| PathBuf::from(DEFAULT_ACP_DB))
}

impl RuntimeConfig {
    /// Create a new [`RuntimeConfigBuilder`].
    pub fn builder() -> RuntimeConfigBuilder {
        RuntimeConfigBuilder::new()
    }

    /// Resolve all fields from environment variables + defaults.
    ///
    /// Pass `base` to overlay explicit values from a partially-filled
    /// builder; pass `None` for the pure env+default resolution.
    pub(crate) fn resolve(base: Option<&RuntimeConfigBuilder>) -> Self {
        let data_dir = base
            .and_then(|b| b.data_dir.clone())
            .or_else(|| env_path(ENV_DATA_DIR))
            .unwrap_or_else(|| {
                // Default: $HOME/.autonomics/data (absolute, independent of CWD).
                std::env::var_os("HOME")
                    .map(|h| PathBuf::from(h).join(DEFAULT_DATA_DIR))
                    .unwrap_or_else(|| PathBuf::from(DEFAULT_DATA_DIR))
            });

        let state_dir = base
            .and_then(|b| b.state_dir.clone())
            .or_else(|| env_path(ENV_STATE_DIR))
            .unwrap_or_else(|| {
                // Default: ~/.autonomics (absolute, independent of CWD).
                std::env::var_os("HOME")
                    .map(|h| PathBuf::from(h).join(DEFAULT_STATE_DIR))
                    .unwrap_or_else(|| PathBuf::from(DEFAULT_STATE_DIR))
            });

        let bib_db_path = base
            .and_then(|b| b.bib_db_path.clone())
            .or_else(|| env_path(ENV_BIB_DB))
            .unwrap_or_else(|| state_dir.join(DEFAULT_BIB_DB));

        let app_db_path = base
            .and_then(|b| b.app_db_path.clone())
            .or_else(|| env_path(ENV_CONFIG_DB))
            .or_else(|| env_path(ENV_APP_DB))
            .unwrap_or_else(|| state_dir.join(DEFAULT_APP_DB));

        // The unified configuration database, when it exists. It is opened
        // read-mostly here (opening it also completes any pending
        // migration); a database that cannot be opened is reported and
        // skipped so a broken one degrades to env + defaults for the
        // non-secret settings rather than blocking every front-end.
        // The daemon and the model store still fail hard on it.
        let config_db = open_config_db(&app_db_path);
        let section = |namespace: &str| -> Option<autonomics_config::Resolved> {
            config_db
                .as_ref()
                .and_then(|store| store.resolve(namespace, None).ok())
        };
        let http = section("runtime.http");
        let tectonic = section("runtime.tectonic");
        let gateway = section("runtime.gateway");
        let external_resources: ExternalResourcesConfig = section("external.resources")
            .unwrap_or_else(|| autonomics_config::resolve::<ExternalResourcesConfig>(None, None))
            .typed()
            .unwrap_or_default();

        let agent_db = base
            .and_then(|b| b.agent_db.clone())
            .unwrap_or_else(|| state_dir.join(DEFAULT_AGENT_DB));

        let wiki_db_path = base
            .and_then(|b| b.wiki_db_path.clone())
            .or_else(|| env_path(ENV_WIKI_DB))
            .unwrap_or_else(|| state_dir.join(DEFAULT_WIKI_DB));

        let acp_db_path = base
            .and_then(|b| b.acp_db_path.clone())
            .or_else(|| env_path(ENV_ACP_DB))
            .unwrap_or_else(|| state_dir.join(DEFAULT_ACP_DB));

        let browser_download_dir = base
            .and_then(|b| b.browser_download_dir.clone())
            .or_else(|| env_path(ENV_BROWSER_DOWNLOAD_DIR));
        let name = base
            .and_then(|b| b.name.clone())
            .unwrap_or_else(|| "default".to_string());

        let opengwas_token = base
            .and_then(|b| b.opengwas_token.clone())
            .or_else(|| external_resources.opengwas_token.clone());

        let opengwas_cache_dir = base.and_then(|b| b.opengwas_cache_dir.clone()).or_else(|| {
            external_resources
                .opengwas_cache_dir
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        });

        Self {
            name,
            data_dir,
            state_dir,
            bib_db_path,
            app_db_path,
            agent_db,
            wiki_db_path,
            acp_db_path,
            opengwas_token,
            opengwas_cache_dir,
            browser_download_dir,
            embedding: base.and_then(|b| b.embedding.clone()).unwrap_or_default(),
            bib_http: resolve_bib_http(base, http.as_ref()),
            tectonic: tectonic
                .as_ref()
                .and_then(|r| r.typed().ok())
                .unwrap_or_default(),
            gateway: gateway
                .as_ref()
                .and_then(|r| r.typed().ok())
                .unwrap_or_default(),
            external_resources,
        }
    }
}
fn open_config_db(app_db_path: &std::path::Path) -> Option<autonomics_config::ConfigStore> {
    if !app_db_path.exists() {
        return None;
    }
    match autonomics_config::ConfigStore::open_existing_readonly(app_db_path) {
        Ok(Some(store)) => Some(store),
        Ok(None) => None,
        Err(error) => {
            tracing::warn!(
                db = %app_db_path.display(),
                %error,
                "configuration database unavailable; using environment variables and defaults"
            );
            None
        }
    }
}

/// Resolve [`BibHttpOptions`] from the builder overlay and the
/// `runtime.http` section (environment variable over the stored value).
/// Builder-explicit fields win; a field the builder leaves unset takes the
/// section's value when the environment or the database sets one, and
/// stays `None` otherwise (i.e. the default applied by
/// [`BibHttpOptions::apply_to`]).
fn resolve_bib_http(
    base: Option<&RuntimeConfigBuilder>,
    http: Option<&autonomics_config::Resolved>,
) -> BibHttpOptions {
    let overlay = base.and_then(|b| b.bib_http.clone());
    // Only a field the environment or the database actually sets is
    // carried over, so the client builder keeps applying its own defaults.
    let set = |name: &str| -> Option<serde_json::Value> {
        http.filter(|r| {
            r.origins
                .get(name)
                .is_some_and(|o| o.source != autonomics_config::ConfigSource::Default)
        })
        .and_then(|r| r.values.get(name).cloned())
    };
    let text = |name: &str| set(name).and_then(|v| v.as_str().map(str::to_string));
    let secs = |name: &str| {
        set(name)
            .and_then(|v| v.as_u64())
            .map(std::time::Duration::from_secs)
    };
    BibHttpOptions {
        user_agent: overlay
            .as_ref()
            .and_then(|o| o.user_agent.clone())
            .or_else(|| text("user_agent")),
        connect_timeout: overlay
            .as_ref()
            .and_then(|o| o.connect_timeout)
            .or_else(|| secs("connect_timeout_secs")),
        request_timeout: overlay
            .as_ref()
            .and_then(|o| o.request_timeout)
            .or_else(|| secs("request_timeout_secs")),
        proxy_url: overlay
            .as_ref()
            .and_then(|o| o.proxy_url.clone())
            .or_else(|| text("proxy_url")),
        accept_invalid_certs: overlay
            .as_ref()
            .and_then(|o| o.accept_invalid_certs)
            .or_else(|| set("accept_invalid_certs").and_then(|v| v.as_bool())),
    }
}
