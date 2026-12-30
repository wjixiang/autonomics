//! Locating the configuration database itself.
//!
//! These are Bootstrap settings: they say where `config.db` is, so they
//! cannot be stored inside it. They are read from the environment only.

use std::path::PathBuf;

use crate::sections::Section;
use crate::{ConfigStore, Result};

/// Env var naming the internal-state directory (default `~/.scifleet`).
pub const ENV_STATE_DIR: &str = "SCIFLEET_STATE_DIR";
/// Env var naming the configuration database.
pub const ENV_CONFIG_DB: &str = "SCIFLEET_CONFIG_DB";
/// Compatible alias of [`ENV_CONFIG_DB`].
pub const ENV_APP_DB: &str = "SCIFLEET_APP_DB";
/// File name of the database inside the state directory.
pub const CONFIG_DB: &str = "config.db";

/// Accept pre-rename settings only when the SciFleet variable is absent.
pub fn env_var(var: &str) -> Option<std::ffi::OsString> {
    std::env::var_os(var).or_else(|| {
        let suffix = var.strip_prefix("SCIFLEET_")?;
        std::env::var_os(format!("AUTONOMICS_{suffix}"))
    })
}

/// Preserve existing installations, including symlinks to external storage.
pub fn default_state_dir(home: &std::path::Path) -> PathBuf {
    let current = home.join(".scifleet");
    let legacy = home.join(".autonomics");
    if !current.exists() && legacy.is_dir() {
        legacy
    } else {
        current
    }
}

fn env_path(var: &str) -> Option<PathBuf> {
    env_var(var).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// Where the configuration database lives: `SCIFLEET_CONFIG_DB` (or its
/// alias `SCIFLEET_APP_DB`), else `config.db` under `SCIFLEET_STATE_DIR`
/// or `~/.scifleet`. The file need not exist yet.
pub fn config_db_path() -> PathBuf {
    env_path(ENV_CONFIG_DB)
        .or_else(|| env_path(ENV_APP_DB))
        .unwrap_or_else(|| state_dir().join(CONFIG_DB))
}

/// The state directory: `SCIFLEET_STATE_DIR`, else `~/.scifleet`.
pub fn state_dir() -> PathBuf {
    env_path(ENV_STATE_DIR)
        .unwrap_or_else(|| default_state_dir(&std::env::home_dir().unwrap_or_default()))
}

/// Open the default configuration database, creating it if needed.
pub fn open() -> Result<ConfigStore> {
    ConfigStore::open(&config_db_path())
}

/// Open the default configuration database to read it, only if it
/// already exists. Creates nothing and migrates nothing.
pub fn open_existing() -> Result<Option<ConfigStore>> {
    ConfigStore::open_existing_readonly(&config_db_path())
}

/// Resolve the `runtime.gateway` section from the default database.
pub fn gateway_bind_addr() -> Result<String> {
    Ok(open_existing()?
        .map(|store| store.section_typed::<crate::RuntimeGatewayConfig>())
        .transpose()?
        .unwrap_or_default()
        .bind_addr)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefer_current_directory_but_reuse_legacy_data() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let current = home.join(".scifleet");
        let legacy = home.join(".autonomics");
        assert_eq!(default_state_dir(home), current);
        std::fs::create_dir(&legacy).unwrap();
        assert_eq!(default_state_dir(home), legacy);
        assert!(!current.exists());
        std::fs::create_dir(&current).unwrap();
        assert_eq!(default_state_dir(home), current);
    }
}
