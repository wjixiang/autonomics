//! Isolated ACP and research gateway for integration tests.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use arc_swap::ArcSwapOption;

use crate::client::GatewayClient;
use crate::hub::EventHub;
use crate::server::{GatewayState, router_with_bib};
use runtime::{ResearchServices, RuntimeConfig};
use tokio_util::sync::CancellationToken;

/// Default wall-clock guard for tests driving this harness.
pub const TEST_TIMEOUT: Duration = Duration::from_secs(30);

/// A booted test daemon. Dropping the [`TestGateway`] (or calling
/// [`TestGateway::stop`]) shuts the server and harnesses down;
/// ephemeral state is removed on drop.
pub struct TestGateway {
    pub addr: std::net::SocketAddr,
    pub token: String,
    server: api_server::HttpServerHandle,
    shutdown: CancellationToken,
    _dir: tempfile::TempDir,
    /// The daemon's shared infrastructure — kept so tests can reach
    /// deterministic infrastructure handles without racing
    /// the process-global singleton other parallel setups swap.
    pub infra: ResearchServices,
    pub acp: Arc<acp::AcpManager>,
    lsp: Arc<autonomics_lsp::LspService>,
}

impl TestGateway {
    /// A connected client (bearer-authenticated).
    pub fn client(&self) -> GatewayClient {
        GatewayClient::new(&self.addr.to_string(), Some(&self.token)).unwrap()
    }

    /// Graceful stop (HTTP shutdown and ACP harness teardown).
    pub async fn stop(self) {
        drop(self.stop_and_keep_state().await);
    }

    /// Restart a default test gateway with its persisted state after downtime.
    pub async fn restart_after(self, downtime: Duration) -> Self {
        let dir = self.stop_and_keep_state().await;
        tokio::time::sleep(downtime).await;
        start_gateway(dir, None, None, false).await
    }

    async fn stop_and_keep_state(self) -> tempfile::TempDir {
        self.shutdown.cancel();
        self.lsp.shutdown().await;
        self.acp.shutdown_all().await;
        let _ = self.server.shutdown().await;
        self._dir
    }
}

/// Redirect EVERY persistent path under the test temp dir —
/// `RuntimeConfig::default()` bakes absolute `~/.autonomics` paths for
/// the databases at resolution time, and an ephemeral run that still
/// writes to the real installation is not ephemeral.
pub fn isolate_runtime_paths(config: &mut RuntimeConfig, data_dir: PathBuf, state_dir: PathBuf) {
    config.data_dir = data_dir;
    config.state_dir = state_dir.clone();
    config.wiki_db_path = state_dir.join("wiki.db");
    config.acp_db_path = state_dir.join("acp.db");
    config.bib_db_path = state_dir.join("bib.db");
    config.app_db_path = state_dir.join("app.db");
    config.browser_download_dir = None;
}

pub async fn start_test_gateway() -> TestGateway {
    let dir = tempfile::tempdir().unwrap();
    start_gateway(dir, None, None, false).await
}

pub async fn start_test_gateway_with_adapter_registry(registry: reqwest::Url) -> TestGateway {
    let dir = tempfile::tempdir().unwrap();
    start_gateway(dir, Some(registry), None, false).await
}

pub async fn start_test_gateway_with_lsp(catalog: &str) -> TestGateway {
    start_gateway(tempfile::tempdir().unwrap(), None, Some(catalog), false).await
}

/// Match an installation with a configured HTTP API token, including bibliography and Wiki.
pub async fn start_gated_test_gateway() -> TestGateway {
    start_gateway(tempfile::tempdir().unwrap(), None, None, true).await
}

async fn start_gateway(
    dir: tempfile::TempDir,
    adapter_registry: Option<reqwest::Url>,
    lsp_catalog: Option<&str>,
    gated: bool,
) -> TestGateway {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .try_init();

    let root = dir.path().to_path_buf();
    let mut config = RuntimeConfig::default();
    isolate_runtime_paths(&mut config, root.join("data"), root.join("state"));
    config.embedding.enabled = false;
    let config_store = Arc::new(
        autonomics_config::ConfigStore::open(&config.app_db_path).expect("open config store"),
    );
    let infra = ResearchServices::open_with_store(&config, config_store.clone())
        .await
        .unwrap();
    let hub = EventHub::new();
    let shutdown = CancellationToken::new();
    let token = uuid::Uuid::new_v4().simple().to_string();
    let addr_slot: Arc<ArcSwapOption<String>> = Arc::new(ArcSwapOption::default());
    let acp_storage = acp::AcpStorage::open(&config.acp_db_path).await.unwrap();
    let acp_home = root.join("acp-home");
    std::fs::create_dir_all(&acp_home).unwrap();
    let acp_manager = acp::AcpManager::with_state_dir_and_home(
        acp_storage,
        config.data_dir.clone(),
        config.data_dir.join("acp-state"),
        Some(acp::McpEndpointConfig {
            addr: addr_slot.clone(),
            bearer_token: token.clone(),
        }),
        acp_home,
        Default::default(),
    )
    .await
    .unwrap();
    acp_manager
        .workspaces()
        .set_datalake(infra.datalake.clone());
    let initial_mcp_config = config_store
        .section_typed::<autonomics_config::RuntimeMcpConfig>()
        .unwrap_or_default();
    let initial_acp_config = config_store
        .section_typed::<autonomics_config::RuntimeAcpConfig>()
        .unwrap_or_default();
    crate::server::config::apply_acp_config(&acp_manager, &initial_acp_config);
    let mcp_server = crate::server::mcp::McpServer::from_infra(
        &infra,
        acp_manager.clone(),
        initial_mcp_config,
        "test",
    );
    let service = match lsp_catalog {
        Some(catalog) => {
            autonomics_lsp::LspService::from_catalog(catalog, shutdown.child_token()).unwrap()
        }
        None => autonomics_lsp::LspService::new(shutdown.child_token()),
    };
    let lsp_installs = Arc::new(
        crate::server::workspace_lsp::install::LanguageServerInstalls::new(
            config.data_dir.join("language-servers"),
            acp_manager.clone(),
        ),
    );
    let installs = lsp_installs.clone();
    let lsp =
        Arc::new(service.with_program_resolver(Arc::new(move |server| installs.resolve(server))));
    let tasks = crate::control_plane::ControlPlane::open(
        &config.state_dir,
        acp_manager.clone(),
        shutdown.clone(),
    )
    .await
    .unwrap();
    acp_manager
        .relay()
        .register_builtin(
            acp::mcp::relay::BUILTIN_RESEARCH,
            Arc::new(crate::server::mcp_relay::BuiltinResearchMcp {
                mcp: mcp_server.clone(),
                tasks: Arc::downgrade(&tasks),
                acp: acp_manager.clone(),
                lsp: lsp.clone(),
            }),
        )
        .await;
    crate::hub::spawn_acp_event_bridge(hub.clone(), acp_manager.clone());
    #[cfg(unix)]
    let remote_hosts = crate::server::remote_hosts::RemoteHosts::load(&config.state_dir).unwrap();
    #[cfg(unix)]
    crate::server::remote_hosts::register_mcp(&acp_manager, remote_hosts.clone()).await;
    let state = GatewayState {
        tasks: tasks.clone(),
        #[cfg(unix)]
        remote_hosts,
        hub: hub.clone(),
        acp: acp_manager.clone(),
        acp_adapter_releases: Arc::new(
            adapter_registry
                .map(crate::server::acp_versions::AdapterReleases::new)
                .unwrap_or_default(),
        ),
        mcp: mcp_server,
        lsp: lsp.clone(),
        lsp_installs,
        infra: infra.clone(),
        config: config_store,
        embedding_defaults: config.embedding.clone(),
        addr: addr_slot.clone(),
        started: std::time::Instant::now(),
        shutdown: shutdown.clone(),
        version: "test",
    };

    let bib_shared = state.infra.bib.as_ref().clone();
    let wiki_shared = state.infra.wiki.clone();
    crate::hub::attach_acp_to_wiki(wiki_shared.clone(), acp_manager.clone()).await;
    crate::hub::spawn_wiki_event_bridge(state.hub.clone(), (*wiki_shared).clone());
    let router = router_with_bib(
        state,
        token.clone(),
        bib_shared,
        wiki_shared,
        gated.then(|| token.clone()),
    );
    let server = api_server::server::start(router, "127.0.0.1:0")
        .await
        .unwrap();
    addr_slot.store(Some(Arc::new(server.addr().to_string())));
    tasks.resume_preparing().await;
    tasks.start_scheduler();
    let addr = server.addr();

    TestGateway {
        addr,
        token,
        server,
        shutdown,
        _dir: dir,
        infra,
        acp: acp_manager,
        lsp,
    }
}
