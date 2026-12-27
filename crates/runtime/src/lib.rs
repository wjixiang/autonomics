//! Research service configuration and shared infrastructure.

pub mod acp_tools;
pub mod config;
pub mod datalake_tools;
pub mod desktop_browser;
pub mod error;
pub mod instance_lock;
mod research_services;
mod storage_dirs;

pub use config::{RuntimeConfig, RuntimeConfigBuilder};
pub use error::{Error, Result};
pub use research_services::ResearchServices;
pub use storage_dirs::bibliography_file_storage;

pub use embedding_runtime;
