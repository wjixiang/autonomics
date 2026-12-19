//! Builder overlay for [`RuntimeConfig`](super::RuntimeConfig).

use std::path::PathBuf;

use bib_base::BibHttpOptions;

use super::runtime::RuntimeConfig;

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/// Builder for [`RuntimeConfig`].
///
/// Every method is optional; unset fields fall through to environment
/// variables and then hard-coded defaults. Call [`build`](Self::build) to
/// produce a fully resolved [`RuntimeConfig`].
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct RuntimeConfigBuilder {
    pub(crate) name: Option<String>,
    pub(crate) data_dir: Option<PathBuf>,
    pub(crate) state_dir: Option<PathBuf>,
    pub(crate) bib_db_path: Option<PathBuf>,
    pub(crate) app_db_path: Option<PathBuf>,
    pub(crate) agent_db: Option<PathBuf>,
    pub(crate) wiki_db_path: Option<PathBuf>,
    pub(crate) acp_db_path: Option<PathBuf>,
    pub(crate) opengwas_token: Option<String>,
    pub(crate) opengwas_cache_dir: Option<PathBuf>,
    pub(crate) browser_download_dir: Option<PathBuf>,
    pub(crate) embedding: Option<text_embedding::EmbeddingConfig>,
    pub(crate) bib_http: Option<BibHttpOptions>,
}

impl RuntimeConfigBuilder {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Human-readable name for this runtime instance.
    pub fn name(mut self, name: impl Into<String>) -> Self {
        self.name = Some(name.into());
        self
    }

    /// Root directory for the virtual file system exposed to agent tools.
    pub fn data_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.data_dir = Some(dir.into());
        self
    }

    /// Directory for agent-internal state.
    pub fn state_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.state_dir = Some(dir.into());
        self
    }

    /// Path to the bibliography SQLite database.
    pub fn bib_db_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.bib_db_path = Some(path.into());
        self
    }

    /// Path to the TUI / application SQLite database.
    pub fn app_db_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.app_db_path = Some(path.into());
        self
    }

    /// Path to the agent persistence database (Turso/SQLite).
    pub fn agent_db(mut self, path: impl Into<PathBuf>) -> Self {
        self.agent_db = Some(path.into());
        self
    }

    /// Override the wiki knowledge DB path.
    pub fn wiki_db_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.wiki_db_path = Some(path.into());
        self
    }

    /// Override the independent ACP harness/session DB path.
    pub fn acp_db_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.acp_db_path = Some(path.into());
        self
    }

    /// OpenGWAS API token. If not set, `OPENGWAS_TOKEN` env var is used.
    pub fn opengwas_token(mut self, token: impl Into<String>) -> Self {
        self.opengwas_token = Some(token.into());
        self
    }

    /// OpenGWAS on-disk cache directory override.
    pub fn opengwas_cache_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.opengwas_cache_dir = Some(dir.into());
        self
    }

    /// Use a custom Chromium download directory.
    pub fn browser_download_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.browser_download_dir = Some(dir.into());
        self
    }

    pub fn embedding(mut self, config: text_embedding::EmbeddingConfig) -> Self {
        self.embedding = Some(config);
        self
    }

    /// Override the bibliography HTTP client configuration. Merged on
    /// top of any env-var defaults already resolved by
    /// [`RuntimeConfig::resolve`].
    pub fn bib_http(mut self, opts: BibHttpOptions) -> Self {
        self.bib_http = Some(opts);
        self
    }

    /// Resolve into a fully-resolved [`RuntimeConfig`].
    pub fn build(self) -> RuntimeConfig {
        RuntimeConfig::resolve(Some(&self))
    }
}
