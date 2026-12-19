//! Hard-coded default paths and environment-variable names.

use std::path::PathBuf;

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/// Default file-storage root — files downloaded by agent tools (OpenGWAS
/// summary stats, GWAS Catalog data, etc.) land here.
///
/// Override via builder `.data_dir(…)` or env `AUTONOMICS_DATA_DIR`.
/// Defaults to `$HOME/.autonomics/data` (absolute, independent of CWD).
pub(crate) const DEFAULT_DATA_DIR: &str = ".autonomics/data";

/// Default directory for local databases and gateway state.
///
/// Override via builder `.state_dir(…)` or env `AUTONOMICS_STATE_DIR`.
/// Defaults to `~/.autonomics` (absolute, independent of CWD).
pub(crate) const DEFAULT_STATE_DIR: &str = ".autonomics";

/// Default conversation archive filename (relative to `state_dir`).
pub(crate) const DEFAULT_AGENT_DB: &str = "agent.db";

/// Default file name of the wiki knowledge db under the state dir.
pub(crate) const DEFAULT_WIKI_DB: &str = "wiki.db";

/// Default file name of the independent ACP harness/session db under the state dir.
pub(crate) const DEFAULT_ACP_DB: &str = "acp.db";

/// Default bibliography database path.
///
/// Override via builder `.bib_db_path(…)` or env `AUTONOMICS_BIB_DB`.
pub(crate) const DEFAULT_BIB_DB: &str = "bib.db";

/// Default application configuration database.
///
/// Override via builder `.app_db_path(…)` or env `AUTONOMICS_APP_DB`.
pub(crate) const DEFAULT_APP_DB: &str = "config.db";

// ---------------------------------------------------------------------------
// Environment variable names
// ---------------------------------------------------------------------------

/// Env var overriding the file-storage root.
pub const ENV_DATA_DIR: &str = "AUTONOMICS_DATA_DIR";

/// Env var overriding the internal-state directory.
pub const ENV_STATE_DIR: &str = "AUTONOMICS_STATE_DIR";

/// Env var overriding the browser download directory.
pub const ENV_BROWSER_DOWNLOAD_DIR: &str = "AUTONOMICS_BROWSER_DOWNLOAD_DIR";

/// Env var overriding the bibliography DB path.
pub const ENV_BIB_DB: &str = "AUTONOMICS_BIB_DB";

/// Env var overriding the wiki knowledge DB path.
pub const ENV_WIKI_DB: &str = "AUTONOMICS_WIKI_DB";

/// Env var overriding the independent ACP harness/session DB path.
pub const ENV_ACP_DB: &str = "AUTONOMICS_ACP_DB";

/// Env var naming the unified configuration database (Bootstrap layer).
/// `AUTONOMICS_APP_DB` is kept as a compatible alias.
pub const ENV_CONFIG_DB: &str = "AUTONOMICS_CONFIG_DB";

/// Alias of [`ENV_CONFIG_DB`] kept for compatibility.
pub const ENV_APP_DB: &str = "AUTONOMICS_APP_DB";

/// Env var supplying the OpenGWAS API token.
pub const ENV_OPENGWAS_TOKEN: &str = "OPENGWAS_TOKEN";

/// Env var overriding the OpenGWAS on-disk cache directory.
pub const ENV_OPENGWAS_CACHE_DIR: &str = "OPENGWAS_CACHE_DIR";

/// Env var overriding the bibliography HTTP client's `User-Agent`
/// header.
pub const ENV_HTTP_USER_AGENT: &str = "AUTONOMICS_HTTP_USER_AGENT";

/// Env var overriding the bibliography HTTP client's connect timeout
/// (whole seconds).
pub const ENV_HTTP_CONNECT_TIMEOUT_SECS: &str = "AUTONOMICS_HTTP_CONNECT_TIMEOUT_SECS";

/// Env var overriding the bibliography HTTP client's per-request
/// timeout (whole seconds).
pub const ENV_HTTP_REQUEST_TIMEOUT_SECS: &str = "AUTONOMICS_HTTP_REQUEST_TIMEOUT_SECS";

/// Env var pointing the bibliography HTTP client at an HTTP or SOCKS5
/// proxy (e.g. `http://proxy.corp:3128`).
pub const ENV_HTTP_PROXY: &str = "AUTONOMICS_HTTP_PROXY";

/// Read a non-empty env var as a [`PathBuf`].
pub(crate) fn env_path(var: &str) -> Option<PathBuf> {
    std::env::var_os(var)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}
