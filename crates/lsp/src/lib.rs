//! The workspace LSP client behind workbench and ACP queries.

mod catalog;
pub use catalog::ServerInfo;
use catalog::{Catalog, ServerConfig};
mod diagnostics;
mod documents;
mod locations;
mod query;
mod session;

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use local_fs::workspace::WorkspaceFiles;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use documents::{Document, DocumentPath};
pub use query::*;
use session::{RawResult, Session};

const DEFINITION_LIMIT: usize = 20;
const IDLE_TIMEOUT: Duration = Duration::from_mins(5);

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct DefinitionQuery {
    pub path: String,
    /// One-based line number.
    pub line: u32,
    /// One-based UTF-16 column.
    pub column: u32,
    pub expected_revision: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct DraftView {
    pub id: String,
    pub documents: Vec<DraftDocument>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct DraftDocument {
    pub path: String,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct Definition {
    pub path: String,
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub revision: String,
    pub writable: bool,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct DefinitionResult {
    pub state: &'static str,
    pub source: &'static str,
    pub revision: String,
    pub items: Vec<Definition>,
    pub truncated: bool,
    pub outside_workspace: bool,
}

#[derive(Clone, Debug, thiserror::Error)]
pub enum LspError {
    #[error("Choose an existing source file inside this workspace.")]
    InvalidPath,
    #[error("The source must be a UTF-8 text file no larger than 1 MiB.")]
    InvalidText,
    #[error("The draft view is invalid or exceeds its document limits.")]
    InvalidDraft,
    #[error("Line and column must address the source in one-based UTF-16 coordinates.")]
    InvalidPosition,
    #[error("No language server is configured for this file.")]
    UnsupportedLanguage,
    #[error("No project root was found inside this workspace.")]
    ProjectNotFound,
    #[error("Install {0} on the Gateway host and make it available on PATH.")]
    ServerMissing(String),
    #[error("The language server could not start or has disconnected.")]
    ServerUnavailable,
    #[error("The language server does not support this query.")]
    UnsupportedCapability,
    #[error("The language server is still loading this project. Try again shortly.")]
    Indexing,
    #[error("The language server request timed out.")]
    Timeout,
    #[error("The language server could not complete this query.")]
    QueryFailed,
    #[error("The saved file changed. Reload the file and retry the query.")]
    StaleRevision,
    #[error("The language service is no longer available for this request.")]
    Cancelled,
}

impl LspError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidPath => "invalid_path",
            Self::InvalidText => "invalid_text",
            Self::InvalidDraft => "invalid_draft",
            Self::InvalidPosition => "invalid_position",
            Self::UnsupportedLanguage | Self::UnsupportedCapability => "unsupported",
            Self::ProjectNotFound => "project_not_found",
            Self::ServerMissing(_) => "server_missing",
            Self::ServerUnavailable => "server_unavailable",
            Self::Indexing => "indexing",
            Self::Timeout => "timeout",
            Self::QueryFailed => "query_failed",
            Self::StaleRevision => "stale_revision",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum ProgramSource {
    Configured,
    Managed,
    System,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Launch {
    pub program: PathBuf,
    pub prefix_args: Vec<OsString>,
    pub source: ProgramSource,
    pub version: Option<String>,
}

pub type ProgramResolver = dyn Fn(&str) -> Option<Launch> + Send + Sync;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveLspProcess {
    pub workspace_id: String,
    pub server_id: String,
    pub language: String,
    pub root: String,
    pub view: Option<String>,
    pub pid: Option<u32>,
    pub busy: bool,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct SessionKey {
    workspace_id: String,
    root: PathBuf,
    server_id: String,
    view: Option<String>,
}

#[derive(Default)]
struct Sessions {
    live: HashMap<SessionKey, Session>,
    starts: HashMap<(SessionKey, Launch), Vec<Instant>>,
    workspaces: HashMap<String, CancellationToken>,
}

/// The Agent shares saved sessions with clean editor windows. Each draft
/// view has its own process and receives a complete overlay with each query.
pub struct LspService {
    catalog: Catalog,
    sessions: Mutex<Sessions>,
    shutdown: CancellationToken,
    resolver: Option<Arc<ProgramResolver>>,
}

impl LspService {
    pub fn new(shutdown: CancellationToken) -> Self {
        Self::with_overrides("", shutdown).expect("built-in LSP catalog is valid")
    }

    pub fn with_overrides(user: &str, shutdown: CancellationToken) -> Result<Self, String> {
        Self::from_layers(
            &[
                include_str!("../languages.toml"),
                include_str!("../registry.toml"),
                user,
            ],
            shutdown,
        )
    }

    /// The catalog is application configuration, supplied by the caller.
    pub fn from_catalog(toml: &str, shutdown: CancellationToken) -> Result<Self, String> {
        Self::from_layers(&[toml], shutdown)
    }

    fn from_layers(layers: &[&str], shutdown: CancellationToken) -> Result<Self, String> {
        Ok(Self {
            catalog: Catalog::load(layers)?,
            sessions: Mutex::default(),
            shutdown,
            resolver: None,
        })
    }

    pub fn with_program_resolver(mut self, resolver: Arc<ProgramResolver>) -> Self {
        self.resolver = Some(resolver);
        self
    }

    pub fn refresh_program(&self, server_id: &str) {
        let Some(server) = self
            .catalog
            .servers
            .iter()
            .find(|server| server.id == server_id)
        else {
            return;
        };
        let mut sessions = self.sessions.lock().unwrap();
        let launch = self.program(server);
        sessions.live.retain(|key, session| {
            if key.server_id != server_id || launch.as_ref() == Some(session.launch()) {
                return true;
            }
            session.stop();
            false
        });
    }

    pub async fn check_server(
        &self,
        id: &str,
        root: &Path,
        scope: &CancellationToken,
    ) -> Result<(), LspError> {
        let server = self
            .catalog
            .servers
            .iter()
            .find(|s| s.id == id)
            .ok_or(LspError::UnsupportedLanguage)?;
        let launch = self
            .program(server)
            .ok_or_else(|| LspError::ServerMissing(id.to_owned()))?;
        self.probe(id, &launch, root, scope).await
    }

    /// Check the initialize handshake in an empty directory before selecting a release.
    pub async fn probe(
        &self,
        server_id: &str,
        launch: &Launch,
        root: &Path,
        scope: &CancellationToken,
    ) -> Result<(), LspError> {
        let server = self
            .catalog
            .servers
            .iter()
            .find(|server| server.id == server_id)
            .ok_or(LspError::UnsupportedLanguage)?;
        let files = WorkspaceFiles::new(root, []).map_err(|_| LspError::InvalidPath)?;
        let token = scope.child_token();
        let _cancel_on_drop = token.clone().drop_guard();
        let session = Session::spawn(root, launch.clone(), server.clone(), files, token, false)?;
        let ready = session.wait_ready().await;
        session.stop();
        session.wait().await;
        if ready {
            Ok(())
        } else {
            Err(LspError::ServerUnavailable)
        }
    }

    /// Snapshot of currently live language server processes across workspaces.
    pub fn live_processes(&self) -> Vec<LiveLspProcess> {
        let mut sessions = self.sessions.lock().unwrap();
        sessions.live.retain(|_, session| !session.is_closed());
        sessions
            .live
            .iter()
            .map(|(key, session)| {
                let language = self.catalog.languages.for_server(&key.server_id).join(", ");
                LiveLspProcess {
                    workspace_id: key.workspace_id.clone(),
                    server_id: key.server_id.clone(),
                    language,
                    root: key.root.display().to_string(),
                    view: key.view.clone(),
                    pid: session.pid(),
                    busy: session.is_busy(),
                }
            })
            .collect()
    }

    /// Stop a single language server process identified by workspace, server ID, and optional view.
    pub fn stop_server(&self, workspace_id: &str, server_id: &str, view: Option<&str>) -> bool {
        let mut sessions = self.sessions.lock().unwrap();
        let mut stopped = false;
        sessions.live.retain(|key, session| {
            let matches = key.workspace_id == workspace_id
                && key.server_id == server_id
                && (view.is_none() || key.view.as_deref() == view);
            if matches {
                session.stop();
                stopped = true;
                false
            } else {
                true
            }
        });
        stopped
    }

    /// Stop all currently running language server processes.
    pub fn stop_all(&self) -> usize {
        let mut sessions = self.sessions.lock().unwrap();
        for (_, scope) in sessions.workspaces.drain() {
            scope.cancel();
        }
        sessions.starts.clear();
        let mut count = 0usize;
        for (_, session) in sessions.live.drain() {
            session.stop();
            count += 1;
        }
        count
    }

    /// Release a workspace's active projects after it is disabled or removed.
    pub fn stop_workspace(&self, workspace_id: &str) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(scope) = sessions.workspaces.remove(workspace_id) {
            scope.cancel();
        }
        sessions
            .starts
            .retain(|(key, _), _| key.workspace_id != workspace_id);
        sessions.live.retain(|key, session| {
            if key.workspace_id != workspace_id {
                return true;
            }
            session.stop();
            false
        });
    }

    pub async fn shutdown(&self) {
        self.shutdown.cancel();
        let sessions = std::mem::take(&mut self.sessions.lock().unwrap().live);
        futures::future::join_all(sessions.values().map(Session::wait)).await;
    }

    pub fn supports_path(&self, path: &Path) -> bool {
        self.catalog.languages.language(path).is_some()
    }

    pub async fn definition(
        &self,
        workspace_id: &str,
        files: &WorkspaceFiles,
        query: DefinitionQuery,
    ) -> Result<DefinitionResult, LspError> {
        let QueryResult::Locations(mut result) = self
            .query(
                workspace_id,
                files,
                FileQuery {
                    path: query.path,
                    expected_revision: query.expected_revision,
                },
                Query::Definition(Cursor {
                    line: query.line,
                    column: query.column,
                }),
            )
            .await?
        else {
            unreachable!("definition returns locations")
        };
        result.truncated = result.items.len() > DEFINITION_LIMIT;
        result.items.truncate(DEFINITION_LIMIT);
        Ok(result)
    }

    pub async fn status(
        &self,
        workspace_id: &str,
        files: &WorkspaceFiles,
        path: &str,
    ) -> Result<ServerStatus, LspError> {
        let (document, server, key) = self.resolve_project(workspace_id, files, path).await?;
        let launch = self.program(server);
        let session = self
            .sessions
            .lock()
            .unwrap()
            .live
            .get(&key)
            .filter(|session| !session.is_closed() && launch.as_ref() == Some(session.launch()))
            .cloned();
        let installed = launch.is_some();
        let capabilities = session.as_ref().and_then(Session::capabilities).cloned();
        let state = match session {
            Some(_) if capabilities.is_none() => "starting",
            Some(session) if session.is_busy() => "indexing",
            Some(_) => "ready",
            None if installed => "not_started",
            None => "server_missing",
        };
        Ok(ServerStatus {
            state,
            language: self
                .catalog
                .languages
                .language(&document.absolute)
                .ok_or(LspError::UnsupportedLanguage)?
                .id
                .clone(),
            server: server.id.clone(),
            installed,
            source: launch.as_ref().map(|launch| launch.source),
            version: launch.and_then(|launch| launch.version),
            capabilities,
        })
    }

    /// Capture before verifying workspace access. Revocation cancels even
    /// requests that are still resolving project files.
    pub fn workspace_scope(&self, workspace_id: &str) -> CancellationToken {
        self.sessions
            .lock()
            .unwrap()
            .workspaces
            .entry(workspace_id.to_owned())
            .or_insert_with(|| self.shutdown.child_token())
            .clone()
    }

    pub async fn query(
        &self,
        workspace_id: &str,
        files: &WorkspaceFiles,
        file: FileQuery,
        operation: Query,
    ) -> Result<QueryResult, LspError> {
        let scope = self.workspace_scope(workspace_id);
        self.query_editor(workspace_id, files, file, operation, None, &scope)
            .await
    }

    pub async fn query_editor(
        &self,
        workspace_id: &str,
        files: &WorkspaceFiles,
        file: FileQuery,
        operation: Query,
        draft: Option<DraftView>,
        scope: &CancellationToken,
    ) -> Result<QueryResult, LspError> {
        if self.shutdown.is_cancelled() || scope.is_cancelled() {
            return Err(LspError::Cancelled);
        }
        let (path, server, mut key) = self
            .resolve_project(workspace_id, files, &file.path)
            .await?;
        let overlays = if let Some(draft) = draft {
            let overlays = self.overlays(files, &key, &draft).await?;
            if !overlays.is_empty() {
                key.view = Some(draft.id);
            }
            overlays
        } else {
            Vec::new()
        };
        let document = match overlays.iter().find(|doc| doc.path.uri == path.uri) {
            Some(document) => document.clone(),
            None => Document::read(files, path).await?,
        };
        if file
            .expected_revision
            .is_some_and(|revision| revision != document.revision)
        {
            return Err(LspError::StaleRevision);
        }
        let position = operation.position(&document)?;
        let sort_locations = matches!(operation, Query::References(..));
        let mut session = self.session(&key, server, files, scope)?;
        let overlays = std::sync::Arc::<[Document]>::from(overlays);
        let mut response = session
            .query(&document, &overlays, operation.clone(), position)
            .await;
        if matches!(response, Err(LspError::ServerUnavailable)) && session.is_closed() {
            session = self.session(&key, server, files, scope)?;
            response = session
                .query(&document, &overlays, operation, position)
                .await;
        }
        let response = response?;
        let mut result = match response {
            RawResult::Locations(items) => QueryResult::Locations(
                locations::locations(files, &document, items, sort_locations, &overlays).await,
            ),
            RawResult::Hover(hover) => QueryResult::Hover(query::hover_result(&document, hover)),
            RawResult::Symbols(symbols) => {
                QueryResult::Symbols(locations::document_symbols(files, &document, symbols).await)
            }
            RawResult::SearchSymbols(symbols) => {
                QueryResult::Symbols(locations::workspace_symbols(files, &document, symbols).await)
            }
            RawResult::Diagnostics(report) => QueryResult::Diagnostics(
                diagnostics::result(
                    files,
                    &document,
                    session
                        .capabilities()
                        .cloned()
                        .expect("initialized session"),
                    report,
                    &overlays,
                )
                .await,
            ),
            RawResult::Completion(items) => {
                QueryResult::Completion(query::completion_result(&document, items))
            }
        };
        if !DocumentPath::resolve(files, &file.path)
            .await
            .is_ok_and(|path| path.uri == document.path.uri)
            || (!document.draft && !document.is_current(files).await)
        {
            return Err(LspError::StaleRevision);
        }
        if session.was_stopped() || self.program(server).as_ref() != Some(session.launch()) {
            return Err(LspError::Cancelled);
        }
        if session.is_closed() {
            return Err(LspError::ServerUnavailable);
        }
        if key.view.is_some() {
            match &mut result {
                QueryResult::Locations(result) => result.source = "draft",
                QueryResult::Hover(result) => result.source = "draft",
                QueryResult::Diagnostics(result) => result.source = "draft",
                QueryResult::Symbols(result) => result.source = "draft",
                QueryResult::Completion(_) => {}
            }
        }
        Ok(result)
    }

    async fn overlays(
        &self,
        files: &WorkspaceFiles,
        key: &SessionKey,
        draft: &DraftView,
    ) -> Result<Vec<Document>, LspError> {
        if draft.id.len() != 32
            || !draft.id.bytes().all(|byte| byte.is_ascii_hexdigit())
            || draft.documents.len() > 16
            || draft
                .documents
                .iter()
                .map(|doc| doc.text.len())
                .sum::<usize>()
                > 1024 * 1024
        {
            return Err(LspError::InvalidDraft);
        }
        let mut overlays: Vec<Document> = Vec::new();
        for entry in &draft.documents {
            let (path, _, project) = match self
                .resolve_project(&key.workspace_id, files, &entry.path)
                .await
            {
                Ok(project) => project,
                Err(LspError::UnsupportedLanguage | LspError::ProjectNotFound) => continue,
                Err(error) => return Err(error),
            };
            if &project != key {
                continue;
            }
            if overlays.iter().any(|doc| doc.path.uri == path.uri) {
                return Err(LspError::InvalidDraft);
            }
            overlays.push(Document::from_text(path, &entry.text, true)?);
        }
        Ok(overlays)
    }

    async fn resolve_project(
        &self,
        workspace_id: &str,
        files: &WorkspaceFiles,
        relative: &str,
    ) -> Result<(DocumentPath, &ServerConfig, SessionKey), LspError> {
        let path = DocumentPath::resolve(files, relative).await?;
        let server = self
            .server_for_path(&path.absolute)
            .ok_or(LspError::UnsupportedLanguage)?;
        let language = self
            .catalog
            .languages
            .language(&path.absolute)
            .ok_or(LspError::UnsupportedLanguage)?;
        let workspace_root = files.store().root();
        let root = match project_root(workspace_root, &path.absolute, &language.roots).await {
            Ok(root) => root,
            Err(LspError::ProjectNotFound) if language.workspace_root_fallback => {
                workspace_root.to_path_buf()
            }
            Err(error) => return Err(error),
        };
        let key = SessionKey {
            workspace_id: workspace_id.to_owned(),
            server_id: server.id.clone(),
            root,
            view: None,
        };
        Ok((path, server, key))
    }

    fn session(
        &self,
        key: &SessionKey,
        server: &ServerConfig,
        files: &WorkspaceFiles,
        scope: &CancellationToken,
    ) -> Result<Session, LspError> {
        let mut sessions = self.sessions.lock().unwrap();
        if self.shutdown.is_cancelled() || scope.is_cancelled() {
            return Err(LspError::Cancelled);
        }
        sessions.live.retain(|_, session| !session.is_closed());
        let launch = self
            .program(server)
            .ok_or_else(|| LspError::ServerMissing(server.id.clone()))?;
        if let Some(session) = sessions.live.get(key) {
            if session.launch() == &launch {
                return Ok(session.clone());
            }
            session.stop();
            sessions.live.remove(key);
        }
        let private = key.view.is_some();
        if private
            && sessions
                .live
                .keys()
                .filter(|key| key.view.is_some())
                .count()
                >= 32
        {
            return Err(LspError::ServerUnavailable);
        }
        sessions.starts.retain(|_, times| {
            times.retain(|time| time.elapsed() < Duration::from_secs(30));
            !times.is_empty()
        });
        let starts = sessions
            .starts
            .entry((key.clone(), launch.clone()))
            .or_default();
        if starts.len() >= 3 {
            return Err(LspError::ServerUnavailable);
        }
        starts.push(Instant::now());
        let session = Session::spawn(
            &key.root,
            launch,
            server.clone(),
            files.clone(),
            scope.child_token(),
            private,
        )?;
        sessions.live.insert(key.clone(), session.clone());
        Ok(session)
    }

    fn program(&self, server: &ServerConfig) -> Option<Launch> {
        let key = format!(
            "AUTONOMICS_LSP_{}_PATH",
            server.id.replace('-', "_").to_ascii_uppercase()
        );
        if let Some(path) = std::env::var_os(key).map(PathBuf::from)
            && path.is_absolute()
            && path.is_file()
        {
            return Some(Launch {
                program: path,
                prefix_args: Vec::new(),
                source: ProgramSource::Configured,
                version: None,
            });
        }
        if Path::new(&server.command).is_absolute() {
            let program = which::which_all_global(&server.command).ok()?.next()?;
            return Some(Launch {
                program,
                prefix_args: vec![],
                source: ProgramSource::Configured,
                version: None,
            });
        }
        if let Some(launch) = self
            .resolver
            .as_ref()
            .and_then(|resolve| resolve(&server.id))
        {
            return Some(launch);
        }
        // Resolve against the Gateway PATH before setting the child's directory.
        let program = which::which_all_global(&server.command)
            .ok()?
            .find(|path| path.is_absolute())?;
        Some(Launch {
            program,
            prefix_args: Vec::new(),
            source: ProgramSource::System,
            version: None,
        })
    }
}

async fn project_root(root: &Path, file: &Path, markers: &[String]) -> Result<PathBuf, LspError> {
    for directory in file
        .ancestors()
        .skip(1)
        .take_while(|dir| dir.starts_with(root))
    {
        for marker in markers {
            let marker = directory.join(marker);
            if let Ok(resolved) = tokio::fs::canonicalize(&marker).await
                && resolved.starts_with(root)
                && resolved.is_file()
            {
                return Ok(directory.to_path_buf());
            }
        }
    }
    Err(LspError::ProjectNotFound)
}
