//! Request state shared by all gateway handlers.

use std::sync::Arc;
use std::time::Instant;

use arc_swap::ArcSwapOption;
use runtime::ResearchServices;
use tokio_util::sync::CancellationToken;

use crate::hub::EventHub;
use crate::server::mcp::McpServer;

/// Shared state for every gateway request handler. Cheap to clone —
/// everything inside is an Arc or a channel sender.
#[derive(Clone)]
pub struct GatewayState {
    #[cfg(unix)]
    pub(crate) remote_hosts: super::remote_hosts::RemoteHosts,
    pub hub: EventHub,
    pub infra: ResearchServices,
    #[cfg(feature = "test-util")]
    pub(crate) legacy: Option<LegacyHarness>,
    /// Independent external ACP harness & session manager.
    pub acp: Arc<acp::AcpManager>,
    pub(crate) acp_adapter_releases: Arc<super::acp_versions::AdapterReleases>,
    /// Shared Research Information Layer MCP server (serves `/mcp` and the
    /// loopback ACP relay `/mcp-relay/builtin/autonomics-research/mcp`).
    pub mcp: McpServer,
    pub config: Arc<autonomics_config::ConfigStore>,
    pub(crate) embedding_defaults: text_embedding::EmbeddingConfig,
    /// The bound API address, installed by the daemon after
    /// `api_server::server::start` returns — bind resolves only after
    /// the router (and this state) is built (`127.0.0.1:0` in tests
    /// binds an ephemeral port, so the pre-bind string is not the
    /// truth).
    pub addr: Arc<ArcSwapOption<String>>,
    pub started: Instant,
    pub shutdown: CancellationToken,
    pub version: &'static str,
}

/// Compatibility fixture for suites that exercise the outgoing runtime.
#[cfg(feature = "test-util")]
#[derive(Clone)]
pub(crate) struct LegacyHarness {
    pub control: runtime::control::HostControl,
    pub contexts: crate::driver::ContextCache,
    pub infra: runtime::SharedInfra,
    pub models: runtime::model_actor::ModelHandle,
    pub model_slot: Arc<ArcSwapOption<agentik_sdk::model::Model>>,
}
