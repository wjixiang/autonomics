//! The gateway's axum server for ACP sessions, research services,
//! configuration, and events.

mod acp;
mod acp_git;
mod acp_mcp_skills;
mod acp_native;
mod acp_runners;
mod acp_skill_history;
mod acp_skill_lifecycle;
mod acp_usage;
pub(crate) mod acp_versions;
mod acp_workspaces;
mod auth;
pub(crate) mod config;
mod datalake;
mod docs;
mod embedding;
mod error;
mod events;
mod gui;
mod hydration;
mod lifecycle;
pub(crate) mod mcp;
mod mcp_host_tools;
pub(crate) mod mcp_relay;
#[cfg(unix)]
pub(crate) mod remote_hosts;
pub(crate) mod resources;
mod router;
mod settings;
pub(crate) mod state;
pub(crate) mod workspace_lsp;

pub(crate) use auth::GatewayUser;
pub use error::GatewayError;
pub use router::{api_router, router_with_bib};
pub use state::GatewayState;
