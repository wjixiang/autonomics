use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use acp::deployment::{BinaryArtifact, write_selection};
use acp::{AcpError, AcpManager};
use arc_swap::ArcSwap;
use autonomics_lsp::{Launch, LspService, ProgramSource, ServerStatus};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use utoipa::ToSchema;

#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct InstallStatus {
    pub analysis: ServerStatus,
    pub revision: u64,
    pub selected: Option<String>,
    pub previous: Option<String>,
    pub releases: Vec<String>,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Runtime {
    #[default]
    Native,
    Node,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Encoding {
    Archive,
    GzipBinary,
}

#[derive(Deserialize)]
struct Artifact {
    url: String,
    sha256: String,
    entry: String,
    encoding: Encoding,
}

impl Artifact {
    fn binary(&self) -> Option<BinaryArtifact> {
        let artifact =
            BinaryArtifact::new(self.url.parse().ok()?, &self.sha256, &self.entry, false)?;
        Some(match self.encoding {
            Encoding::Archive => artifact,
            Encoding::GzipBinary => artifact.gzip_binary(),
        })
    }
}

#[derive(Deserialize)]
struct Release {
    version: String,
    #[serde(default)]
    runtime: Runtime,
    artifacts: BTreeMap<String, Artifact>,
}

impl Release {
    fn artifact(&self) -> Option<&Artifact> {
        self.artifacts
            .get(host_target())
            .or_else(|| self.artifacts.get("any"))
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Installed {
    version: String,
    entry: PathBuf,
    runtime: Runtime,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct Selection {
    active: Option<Installed>,
    previous: Option<Installed>,
    revision: u64,
}

pub(crate) struct LanguageServerInstalls {
    root: PathBuf,
    bundled: Option<PathBuf>,
    catalog: BTreeMap<String, Vec<Release>>,
    selections: ArcSwap<BTreeMap<String, Selection>>,
    changes: Mutex<()>,
    acp: Arc<AcpManager>,
}

impl LanguageServerInstalls {
    pub(crate) fn new(root: PathBuf, acp: Arc<AcpManager>) -> Self {
        let selections = match std::fs::read(root.join("selection.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                tracing::warn!(%error, "could not read language server selections");
                BTreeMap::new()
            }),
            Err(error) => {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(%error, "could not load language server selections");
                }
                BTreeMap::new()
            }
        };
        Self {
            root,
            bundled: std::env::current_exe()
                .ok()
                .and_then(|exe| Some(exe.parent()?.join("lsp"))),
            catalog: serde_json::from_str(include_str!("../../../language-server-releases.json"))
                .expect("valid built-in language server release manifest"),
            selections: ArcSwap::from_pointee(selections),
            changes: Mutex::new(()),
            acp,
        }
    }

    pub(crate) fn resolve(&self, server: &str) -> Option<Launch> {
        let selections = self.selections.load();
        if let Some(launch) = selections.get(server).and_then(|selection| {
            selection
                .active
                .as_ref()
                .and_then(|entry| self.launch(entry))
        }) {
            return Some(launch);
        }
        let release = self.catalog.get(server)?.first()?;
        if !matches!(release.runtime, Runtime::Native) {
            return None;
        }
        let artifact = release.artifact()?;
        let directory = self.bundled.as_ref()?.join(server).join(&release.version);
        let program = checked_file(&directory, Path::new(&artifact.entry))?;
        Some(Launch {
            program,
            prefix_args: Vec::new(),
            source: ProgramSource::Bundled,
            version: Some(release.version.clone()),
        })
    }

    pub(super) fn status(&self, analysis: ServerStatus) -> InstallStatus {
        let selections = self.selections.load();
        let selected = selections.get(&analysis.server);
        let version = |entry: Option<&Installed>| {
            entry
                .filter(|entry| self.launch(entry).is_some())
                .map(|entry| entry.version.clone())
        };
        let releases = self
            .catalog
            .get(&analysis.server)
            .into_iter()
            .flatten()
            .filter(|release| release.artifact().is_some())
            .map(|release| release.version.clone())
            .collect();
        InstallStatus {
            analysis,
            revision: selected.map_or(0, |selection| selection.revision),
            selected: version(selected.and_then(|selection| selection.active.as_ref())),
            previous: version(selected.and_then(|selection| selection.previous.as_ref())),
            releases,
        }
    }

    pub(super) async fn install(
        &self,
        lsp: &LspService,
        server: &str,
        version: &str,
        revision: u64,
        scope: &CancellationToken,
    ) -> acp::Result<()> {
        let _guard = self.changes.lock().await;
        let current = self.current(server);
        if current
            .active
            .as_ref()
            .is_some_and(|entry| entry.version == version && self.launch(entry).is_some())
        {
            return Ok(());
        }
        check_revision(&current, revision)?;
        let release = self
            .catalog
            .get(server)
            .into_iter()
            .flatten()
            .find(|release| release.version == version && release.artifact().is_some())
            .ok_or_else(|| {
                AcpError::InvalidConfig(
                    "language server version is unavailable for this platform".into(),
                )
            })?;
        let artifact = release
            .artifact()
            .and_then(Artifact::binary)
            .ok_or_else(|| AcpError::InvalidConfig("invalid language server release".into()))?;
        let entry = artifact.install(&self.root, server, version).await?;
        if matches!(release.runtime, Runtime::Node) {
            self.acp.runners().ensure_node().await?;
        }
        let installed = Installed {
            version: version.to_owned(),
            entry: entry
                .strip_prefix(&self.root)
                .map_err(storage_error)?
                .to_owned(),
            runtime: release.runtime,
        };
        self.verify(lsp, server, &installed, scope).await?;
        self.select(lsp, server, current, installed, scope)
    }

    pub(super) async fn restore(
        &self,
        lsp: &LspService,
        server: &str,
        revision: u64,
        scope: &CancellationToken,
    ) -> acp::Result<()> {
        let _guard = self.changes.lock().await;
        let current = self.current(server);
        check_revision(&current, revision)?;
        let previous = current
            .previous
            .clone()
            .ok_or_else(|| AcpError::Conflict("no previous language server version".into()))?;
        self.verify(lsp, server, &previous, scope).await?;
        self.select(lsp, server, current, previous, scope)
    }

    fn current(&self, server: &str) -> Selection {
        self.selections
            .load()
            .get(server)
            .cloned()
            .unwrap_or_default()
    }

    fn launch(&self, installed: &Installed) -> Option<Launch> {
        let entry = checked_file(&self.root, &installed.entry)?;
        let (program, prefix_args) = match installed.runtime {
            Runtime::Native => (entry, Vec::new()),
            Runtime::Node => (
                self.acp.runners().node_program()?,
                vec![entry.into_os_string()],
            ),
        };
        Some(Launch {
            program,
            prefix_args,
            source: ProgramSource::Managed,
            version: Some(installed.version.clone()),
        })
    }

    async fn verify(
        &self,
        lsp: &LspService,
        server: &str,
        candidate: &Installed,
        scope: &CancellationToken,
    ) -> acp::Result<()> {
        let launch = self
            .launch(candidate)
            .ok_or_else(|| AcpError::Process("language server executable is unavailable".into()))?;
        let directory = tempfile::tempdir().map_err(storage_error)?;
        let root = directory.path().canonicalize().map_err(storage_error)?;
        lsp.probe(server, &launch, &root, scope)
            .await
            .map_err(|error| {
                AcpError::Process(format!("language server handshake failed: {error}"))
            })
    }

    fn select(
        &self,
        lsp: &LspService,
        server: &str,
        current: Selection,
        installed: Installed,
        scope: &CancellationToken,
    ) -> acp::Result<()> {
        if scope.is_cancelled() {
            return Err(AcpError::Conflict("language service access changed".into()));
        }
        let mut selections = self.selections.load().as_ref().clone();
        selections.insert(
            server.to_owned(),
            Selection {
                active: Some(installed),
                previous: current.active.filter(|entry| self.launch(entry).is_some()),
                revision: current.revision + 1,
            },
        );
        write_selection(&self.root, &selections).map_err(storage_error)?;
        self.selections.store(Arc::new(selections));
        lsp.refresh_program(server);
        Ok(())
    }
}

fn checked_file(root: &Path, relative: &Path) -> Option<PathBuf> {
    if !relative
        .components()
        .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return None;
    }
    let root = root.canonicalize().ok()?;
    let path = root.join(relative).canonicalize().ok()?;
    (path.starts_with(&root) && path.is_file()).then_some(path)
}

fn check_revision(current: &Selection, revision: u64) -> acp::Result<()> {
    if current.revision != revision {
        return Err(AcpError::Conflict(
            "language server version changed; refresh its status first".into(),
        ));
    }
    Ok(())
}

fn storage_error(error: impl std::fmt::Display) -> AcpError {
    AcpError::Storage(format!("language server deployment: {error}"))
}

fn host_target() -> &'static str {
    if cfg!(all(
        target_os = "linux",
        target_arch = "x86_64",
        target_env = "gnu"
    )) {
        "x86_64-unknown-linux-gnu"
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "aarch64-apple-darwin"
    } else if cfg!(all(
        target_os = "windows",
        target_arch = "x86_64",
        target_env = "msvc"
    )) {
        "x86_64-pc-windows-msvc"
    } else {
        ""
    }
}
