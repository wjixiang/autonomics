//! The daemon entry point — `scifleet serve`.
//!
//! Owns the state directory, research services and external ACP sessions.

use std::sync::Arc;

use arc_swap::ArcSwapOption;
use runtime::{ResearchServices, RuntimeConfig};
use tokio_util::sync::CancellationToken;

use crate::hub::EventHub;
use crate::server::{GatewayState, router_with_bib};

pub const GATEWAY_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Where `manager::read_token` looks for the daemon's bearer token.
pub const TOKEN_FILE: &str = "gateway.token";
/// Where the daemon's pid is recorded for diagnostics.
pub const PID_FILE: &str = "gateway.pid";
/// Bound HTTP address for local desktop clients.
const ADDRESS_FILE: &str = "gateway.addr";

/// Errors from running the daemon.
#[derive(Debug, thiserror::Error)]
pub enum DaemonError {
    #[error(
        "another instance holds the single-writer lock: {path} — is a gateway already running? (`scifleet serve stop` to stop it)"
    )]
    InstanceLockHeld { path: std::path::PathBuf },
    #[error("failed to open research services: {0}")]
    HostOpen(#[from] runtime::Error),
    #[error("configuration store: {0}")]
    Config(#[from] scifleet_config::ConfigError),
    #[error("failed to bind HTTP server on {addr}: {source}")]
    Bind {
        addr: String,
        source: std::io::Error,
    },
    #[error("{0}")]
    Message(String),
}

/// Options for [`run_daemon`].
pub struct DaemonOptions {
    pub config: RuntimeConfig,
    /// Bind address (default `127.0.0.1:8765`, `SCIFLEET_HTTP_API_ADDR`).
    pub addr: String,
    /// Explicit bearer token (from `SCIFLEET_HTTP_API_TOKEN`); when
    /// absent a fresh token is generated per start and written to
    /// `<state_dir>/gateway.token`.
    pub env_token: Option<String>,
    /// Detach stdin/stdout/stderr once the server is bound. Startup
    /// diagnostics remain visible to the spawning frontend, while later
    /// daemon output cannot corrupt a terminal owned by a TUI.
    pub detach_stdio_on_ready: bool,
}

/// Resolve the bind address and token policy from the environment
/// (shared by the daemon and the manager so they always agree).
pub fn env_addr() -> String {
    #[cfg(windows)]
    if let Some(address) = published_addr() {
        return address;
    }
    RuntimeConfig::default().gateway.bind_addr
}

/// Read the live address without opening the database owned by the daemon.
#[cfg(windows)]
pub(crate) fn published_addr() -> Option<String> {
    let path = scifleet_config::state_dir().join(ADDRESS_FILE);
    let address = std::fs::read_to_string(path).ok()?;
    let mut address = address.trim().parse::<std::net::SocketAddr>().ok()?;
    if address.ip().is_unspecified() {
        address.set_ip(if address.is_ipv4() {
            std::net::Ipv4Addr::LOCALHOST.into()
        } else {
            std::net::Ipv6Addr::LOCALHOST.into()
        });
    }
    Some(address.to_string())
}

pub fn env_token() -> Option<String> {
    scifleet_config::env_var("SCIFLEET_HTTP_API_TOKEN")
        .and_then(|v| v.into_string().ok())
        .filter(|value| !value.trim().is_empty())
}

pub fn token_path(config: &RuntimeConfig) -> std::path::PathBuf {
    config.state_dir.join(TOKEN_FILE)
}

#[cfg(windows)]
pub(crate) fn shutdown_request_path(state_dir: &std::path::Path, pid: u32) -> std::path::PathBuf {
    state_dir.join(format!("gateway-{pid}.stop"))
}

/// Run the daemon until the shutdown token fires (SIGTERM — the
/// `scifleet serve stop` path — or, for foreground mode, the caller
/// cancels it).
pub async fn run_daemon(
    opts: DaemonOptions,
    shutdown: CancellationToken,
) -> Result<(), DaemonError> {
    #[cfg(unix)]
    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|e| DaemonError::Message(format!("install SIGTERM handler: {e}")))?;
    let DaemonOptions {
        config,
        addr,
        env_token,
        detach_stdio_on_ready,
    } = opts;

    let _instance_lock = match runtime::instance_lock::acquire(&config.state_dir) {
        Ok(lock) => lock,
        Err(runtime::Error::InstanceLockHeld { path }) => {
            return Err(DaemonError::InstanceLockHeld { path });
        }
        Err(error) => return Err(error.into()),
    };
    #[cfg(windows)]
    let shutdown_request = {
        let path = shutdown_request_path(&config.state_dir, std::process::id());
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(DaemonError::Message(format!(
                    "clear shutdown request: {error}"
                )));
            }
        }
        path
    };
    let config_store = Arc::new(scifleet_config::ConfigStore::open(&config.app_db_path)?);
    let infra = ResearchServices::open_with_store(&config, config_store.clone()).await?;
    let hub = EventHub::new();

    // The bound address is only known after `start()` — bind resolves
    // after the router is built — so handlers read it through this cell,
    // installed once the server owns its socket (before the token file
    // is published, so no authenticated client can observe it empty).
    let gateway_token = match env_token.as_deref() {
        Some(token) => token.to_string(),
        None => generate_token(),
    };
    let addr_slot: Arc<ArcSwapOption<String>> = Arc::new(ArcSwapOption::default());
    let acp_storage = acp::AcpStorage::open(&config.acp_db_path)
        .await
        .map_err(|error| DaemonError::Message(format!("open ACP storage: {error}")))?;
    let acp_manager = acp::AcpManager::with_managed_skill_root(
        acp_storage,
        config.data_dir.clone(),
        config.data_dir.join("acp-state"),
        Some(acp::McpEndpointConfig {
            addr: addr_slot.clone(),
            bearer_token: gateway_token.clone(),
        }),
        config.state_dir.join("skills"),
    )
    .await
    .map_err(|error| DaemonError::Message(format!("init ACP manager: {error}")))?;
    acp_manager
        .workspaces()
        .set_datalake(infra.datalake.clone());
    let initial_mcp_config = config_store
        .section_typed::<scifleet_config::RuntimeMcpConfig>()
        .unwrap_or_default();
    let mcp_server = crate::server::mcp::McpServer::from_infra(
        &infra,
        acp_manager.clone(),
        initial_mcp_config,
        GATEWAY_VERSION,
    );
    let registry = config.data_dir.join("languages.toml");
    let overrides = match std::fs::read_to_string(&registry) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(DaemonError::Message(format!("{}: {e}", registry.display()))),
    };
    let service = scifleet_lsp::LspService::with_overrides(&overrides, shutdown.child_token())
        .map_err(|e| DaemonError::Message(format!("{}: {e}", registry.display())))?;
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
    .map_err(DaemonError::Message)?;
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
    let initial_distillation_config = config_store
        .section_typed::<scifleet_config::WikiDistillationConfig>()
        .unwrap_or_default();
    crate::server::config::apply_distillation_config(&acp_manager, &initial_distillation_config);
    let initial_acp_config = config_store
        .section_typed::<scifleet_config::RuntimeAcpConfig>()
        .unwrap_or_default();
    crate::server::config::apply_acp_config(&acp_manager, &initial_acp_config);
    crate::hub::spawn_acp_event_bridge(hub.clone(), acp_manager.clone());
    // Poll external harness account quotas until the daemon stops.
    acp_manager.start_usage_monitor(shutdown.clone());
    // Watch idle ACP turns for automatic Wiki experience distillation.
    acp_manager.start_distillation_monitor(shutdown.clone());
    #[cfg(unix)]
    let remote_hosts = crate::server::remote_hosts::RemoteHosts::load(&config.state_dir)
        .map_err(|error| DaemonError::Message(format!("load remote hosts: {error}")))?;
    #[cfg(unix)]
    crate::server::remote_hosts::register_mcp(&acp_manager, remote_hosts.clone()).await;
    let state = GatewayState {
        tasks: tasks.clone(),
        #[cfg(unix)]
        remote_hosts,
        hub: hub.clone(),
        infra,
        acp: acp_manager.clone(),
        acp_adapter_releases: Arc::default(),
        mcp: mcp_server,
        lsp: lsp.clone(),
        lsp_installs,
        config: config_store,
        embedding_defaults: config.embedding.clone(),
        addr: addr_slot.clone(),
        started: std::time::Instant::now(),
        shutdown: shutdown.clone(),
        version: GATEWAY_VERSION,
    };
    let bib_shared = state.infra.bib.as_ref().clone();
    // Clone for the extraction sweep before the move into the router.
    let sweep_shared = bib_shared.clone();
    let wiki_shared = state.infra.wiki.clone();
    crate::hub::attach_acp_to_wiki(wiki_shared.clone(), acp_manager.clone()).await;
    crate::hub::spawn_wiki_event_bridge(state.hub.clone(), (*wiki_shared).clone());
    let router = router_with_bib(
        state,
        gateway_token.clone(),
        bib_shared,
        wiki_shared,
        env_token.clone(),
    );

    let server = api_server::server::start(router, &addr)
        .await
        .map_err(|source| DaemonError::Bind {
            addr: addr.clone(),
            source,
        })?;

    if detach_stdio_on_ready {
        detach_stdio().map_err(|source| DaemonError::Message(format!("detach stdio: {source}")))?;
    }

    // Server is up — publish the bound address to the handlers, then the
    // token + pid files. Permissions are owner-only: the token is a
    // filesystem permission gate for local processes.
    let bound_address = server.addr().to_string();
    addr_slot.store(Some(Arc::new(bound_address.clone())));
    tasks.resume_preparing().await;
    tasks.start_scheduler();
    if env_token.is_none() {
        let token_path = token_path(&config);
        write_private_file(&token_path, &gateway_token);
    }
    write_private_file(
        &config.state_dir.join(PID_FILE),
        &std::process::id().to_string(),
    );

    write_private_file(&config.state_dir.join(ADDRESS_FILE), &bound_address);

    let shutdown_on_signal = shutdown.clone();
    #[cfg(unix)]
    tokio::spawn(async move {
        tokio::select! {
            _ = shutdown_on_signal.cancelled() => {}
            signal = sigterm.recv() => {
                if signal.is_some() {
                    tracing::info!("SIGTERM received; shutting down");
                    shutdown_on_signal.cancel();
                }
            }
        }
    });
    #[cfg(windows)]
    tokio::spawn(async move {
        let mut poll = tokio::time::interval(std::time::Duration::from_millis(250));
        loop {
            tokio::select! {
                _ = shutdown_on_signal.cancelled() => break,
                _ = poll.tick() => {
                    if std::fs::remove_file(&shutdown_request).is_ok() {
                        shutdown_on_signal.cancel();
                        break;
                    }
                }
            }
        }
    });

    tracing::info!(
        addr = %server.addr(),
        "gateway daemon listening (ACP sessions keep running after frontends disconnect)"
    );

    // Resume unfinished full-text extractions (rows left pending/running
    // by a previous session), previously kicked off by the TUI's HTTP
    // server startup. Fire-and-forget: the semaphore inside
    // BibShared caps the concurrency.
    crate::supervise::spawn_safe(
        &tokio::runtime::Handle::current(),
        "bib-extraction-sweep",
        async move {
            bib_base::sweep_pending(&sweep_shared).await;
        },
    );

    shutdown.cancelled().await;

    lsp.shutdown().await;
    if let Err(error) = server.shutdown().await {
        tracing::warn!(error = %error, "failed to shut down HTTP server");
    }
    acp_manager.shutdown_all().await;
    let _ = std::fs::remove_file(config.state_dir.join(ADDRESS_FILE));
    let _ = std::fs::remove_file(config.state_dir.join(PID_FILE));
    tracing::info!("gateway daemon stopped");
    Ok(())
}

fn generate_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

#[cfg(unix)]
fn detach_stdio() -> std::io::Result<()> {
    use std::os::fd::AsRawFd;

    let null = std::fs::File::open("/dev/null")?;
    let null_fd = null.as_raw_fd();
    for target in [libc::STDIN_FILENO, libc::STDOUT_FILENO, libc::STDERR_FILENO] {
        // SAFETY: duplicating an open file descriptor over the process's
        // standard descriptors; no borrowed Rust resources are invalidated.
        if unsafe { libc::dup2(null_fd, target) } == -1 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn detach_stdio() -> std::io::Result<()> {
    Ok(())
}

/// Write a file with owner-only permissions (best-effort on non-unix).
fn write_private_file(path: &std::path::Path, contents: &str) {
    use std::io::Write;

    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = options
        .open(path)
        .and_then(|mut file| file.write_all(contents.as_bytes()));
    if let Err(error) = result {
        tracing::warn!(path = %path.display(), error = %error, "failed to write gateway file");
    }
}
