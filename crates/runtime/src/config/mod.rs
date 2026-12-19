//! Configuration for the gateway and research services.

mod builder;
mod defaults;
mod runtime;

pub use builder::RuntimeConfigBuilder;
pub use defaults::{
    ENV_ACP_DB, ENV_APP_DB, ENV_BIB_DB, ENV_BROWSER_DOWNLOAD_DIR, ENV_CONFIG_DB, ENV_DATA_DIR,
    ENV_HTTP_CONNECT_TIMEOUT_SECS, ENV_HTTP_PROXY, ENV_HTTP_REQUEST_TIMEOUT_SECS,
    ENV_HTTP_USER_AGENT, ENV_OPENGWAS_CACHE_DIR, ENV_OPENGWAS_TOKEN, ENV_STATE_DIR, ENV_WIKI_DB,
};
pub use runtime::RuntimeConfig;

#[cfg(test)]
mod tests;
