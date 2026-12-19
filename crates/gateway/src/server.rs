//! The gateway's axum server for ACP sessions, research services,
//! archived conversations, configuration, and events.

mod acp;
mod acp_git;
mod acp_mcp_skills;
mod acp_native;
mod acp_runners;
mod acp_usage;
pub(crate) mod acp_versions;
mod acp_workspaces;
mod auth;
mod config;
mod context;
mod datalake;
mod docs;
mod embedding;
mod error;
mod events;
mod gui;
mod hydration;
mod lifecycle;
pub(crate) mod mcp;
pub(crate) mod mcp_relay;
#[cfg(unix)]
pub(crate) mod remote_hosts;
mod router;
mod settings;
pub(crate) mod state;
mod storage;

pub use error::GatewayError;
pub use router::{api_router, router_with_bib};
pub use state::GatewayState;
