//! Gateway for ACP sessions and research services.

mod control_plane;
mod supervise;

pub mod client;
pub mod daemon;
pub mod hub;
pub mod manager;
pub mod proto;
pub mod server;

#[cfg(feature = "test-util")]
pub mod testing;

pub use acp;
pub use client::{ClientError, GatewayClient, GatewayFrame};
pub use daemon::{DaemonError, DaemonOptions, GATEWAY_VERSION, run_daemon};
pub use hub::EventHub;

// Re-exports so frontends depend on `gateway` alone — the runtime types
// frontends legitimately need (config paths for the standalone CLI
// subcommands, model bootstrap for `autonomics run`) without a direct runtime
// dependency.
/// Daemon startup error type — re-exported so frontends can pattern-match
/// (e.g. `autonomics run`'s lock-conflict hint) without a direct runtime dep.
pub use runtime::Error as RuntimeError;
pub use runtime::bibliography_file_storage;
pub use runtime::{RuntimeConfig, RuntimeConfigBuilder};
