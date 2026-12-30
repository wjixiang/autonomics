//! Hard-coded default paths and environment-variable names.

use std::path::PathBuf;

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/// Default file-storage root — files downloaded or saved by agent tools land here.
///
/// Override via builder `.data_dir(…)` or env `SCIFLEET_DATA_DIR`.
/// Defaults to `$HOME/.scifleet/data` (absolute, independent of CWD).
pub(crate) const DEFAULT_DATA_DIR: &str = ".scifleet/data";

/// Default directory for local databases and gateway state.
///
/// Override via builder `.state_dir(…)` or env `SCIFLEET_STATE_DIR`.
/// Defaults to `~/.scifleet` (absolute, independent of CWD).
pub(crate) const DEFAULT_STATE_DIR: &str = ".scifleet";

/// Default file name of the wiki knowledge db under the state dir.
pub(crate) const DEFAULT_WIKI_DB: &str = "wiki.db";

/// Default file name of the independent ACP harness/session db under the state dir.
pub(crate) const DEFAULT_ACP_DB: &str = "acp.db";

/// Default bibliography database path.
///
/// Override via builder `.bib_db_path(…)` or env `SCIFLEET_BIB_DB`.
pub(crate) const DEFAULT_BIB_DB: &str = "bib.db";

/// Default application configuration database.
///
/// Override via builder `.app_db_path(…)` or env `SCIFLEET_APP_DB`.
pub(crate) const DEFAULT_APP_DB: &str = "config.db";

// ---------------------------------------------------------------------------
// Environment variable names
// ---------------------------------------------------------------------------

/// Env var overriding the file-storage root.
pub const ENV_DATA_DIR: &str = "SCIFLEET_DATA_DIR";

/// Env var overriding the internal-state directory.
pub const ENV_STATE_DIR: &str = "SCIFLEET_STATE_DIR";

/// Env var overriding the browser download directory.
pub const ENV_BROWSER_DOWNLOAD_DIR: &str = "SCIFLEET_BROWSER_DOWNLOAD_DIR";

/// Env var overriding the bibliography DB path.
pub const ENV_BIB_DB: &str = "SCIFLEET_BIB_DB";

/// Env var overriding the wiki knowledge DB path.
pub const ENV_WIKI_DB: &str = "SCIFLEET_WIKI_DB";

/// Env var overriding the independent ACP harness/session DB path.
pub const ENV_ACP_DB: &str = "SCIFLEET_ACP_DB";

/// Env var naming the unified configuration database (Bootstrap layer).
/// `SCIFLEET_APP_DB` is kept as a compatible alias.
pub const ENV_CONFIG_DB: &str = "SCIFLEET_CONFIG_DB";

/// Alias of [`ENV_CONFIG_DB`] kept for compatibility.
pub const ENV_APP_DB: &str = "SCIFLEET_APP_DB";

/// Env var overriding the bibliography HTTP client's `User-Agent`
/// header.
pub const ENV_HTTP_USER_AGENT: &str = "SCIFLEET_HTTP_USER_AGENT";

/// Env var overriding the bibliography HTTP client's connect timeout
/// (whole seconds).
pub const ENV_HTTP_CONNECT_TIMEOUT_SECS: &str = "SCIFLEET_HTTP_CONNECT_TIMEOUT_SECS";

/// Env var overriding the bibliography HTTP client's per-request
/// timeout (whole seconds).
pub const ENV_HTTP_REQUEST_TIMEOUT_SECS: &str = "SCIFLEET_HTTP_REQUEST_TIMEOUT_SECS";

/// Env var pointing the bibliography HTTP client at an HTTP or SOCKS5
/// proxy (e.g. `http://proxy.corp:3128`).
pub const ENV_HTTP_PROXY: &str = "SCIFLEET_HTTP_PROXY";

/// Read a non-empty env var as a [`PathBuf`].
pub(crate) fn env_path(var: &str) -> Option<PathBuf> {
    scifleet_config::env_var(var)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}
