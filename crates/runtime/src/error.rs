use thiserror::Error;

use agentik_core::storage::StorageError;

pub type Result<T> = std::result::Result<T, Error>;

/// Errors raised while opening or operating the runtime host.
#[derive(Debug, Error)]
#[non_exhaustive]
pub enum Error {
    #[error("OpenGWAS setup failed: {0}")]
    Opengwas(#[from] opengwas::OpengwasError),

    #[error("agent storage error: {0}")]
    Storage(#[from] StorageError),

    #[error("bibliography init failed: {0}")]
    Bib(#[from] bib_base::Error),

    /// Another process already holds the single-writer lock for this
    /// state directory (`<state_dir>/runtime.lock`). The second instance
    /// must not open the shared databases; see [`crate::instance_lock`].
    #[error("another instance holds the single-writer lock: {path}")]
    InstanceLockHeld { path: std::path::PathBuf },

    #[error("{0}")]
    Other(String),
}

impl From<String> for Error {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}
