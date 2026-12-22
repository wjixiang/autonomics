//! The shared, saved-file LSP client behind workbench and ACP queries.

mod documents;
mod session;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use local_fs::workspace::WorkspaceFiles;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use documents::{Document, DocumentPath};
use session::Session;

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
    #[error("Line and column must address the saved file in one-based UTF-16 coordinates.")]
    InvalidPosition,
    #[error("No language server is configured for this file.")]
    UnsupportedLanguage,
    #[error("No project root was found inside this workspace.")]
    ProjectNotFound,
    #[error("Install {0} on the Gateway host and make it available on PATH.")]
    ServerMissing(String),
    #[error("The language server could not start or has disconnected.")]
    ServerUnavailable,
    #[error("The server does not provide UTF-16 go-to-definition support.")]
    UnsupportedCapability,
    #[error("The language server is still loading this project. Try again shortly.")]
    Indexing,
    #[error("The language server request timed out.")]
    Timeout,
    #[error("The language server could not resolve the definition.")]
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

#[derive(Deserialize)]
struct Catalog {
    servers: Vec<ServerConfig>,
}

#[derive(Debug, Clone, Deserialize)]
struct ServerConfig {
    id: String,
    language: String,
    extensions: Vec<String>,
    roots: Vec<String>,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    configuration: serde_json::Value,
}

#[derive(PartialEq, Eq, Hash)]
struct SessionKey {
    workspace_id: String,
    root: PathBuf,
    server_id: String,
}

/// One instance is shared by the two Gateway entry points. Each session
/// receives only files read from disk through the same workspace scope.
pub struct LspService {
    catalog: Catalog,
    sessions: Mutex<HashMap<SessionKey, Session>>,
    shutdown: CancellationToken,
}

impl LspService {
    pub fn new(shutdown: CancellationToken) -> Self {
        Self::from_catalog(include_str!("../languages.toml"), shutdown)
            .expect("built-in LSP catalog is valid")
    }

    /// The catalog is application configuration, supplied by the caller.
    pub fn from_catalog(toml: &str, shutdown: CancellationToken) -> Result<Self, toml::de::Error> {
        Ok(Self {
            catalog: toml::from_str(toml)?,
            sessions: Mutex::default(),
            shutdown,
        })
    }

    /// Release a workspace's active projects after it is disabled or removed.
    pub fn stop_workspace(&self, workspace_id: &str) {
        self.sessions.lock().unwrap().retain(|key, session| {
            if key.workspace_id != workspace_id {
                return true;
            }
            session.stop();
            false
        });
    }

    pub async fn shutdown(&self) {
        self.shutdown.cancel();
        let sessions = std::mem::take(&mut *self.sessions.lock().unwrap());
        futures::future::join_all(sessions.values().map(Session::wait)).await;
    }

    pub fn supports_path(&self, path: &Path) -> bool {
        self.server_for_path(path).is_some()
    }

    fn server_for_path(&self, path: &Path) -> Option<&ServerConfig> {
        let extension = path.extension()?;
        self.catalog.servers.iter().find(|server| {
            server
                .extensions
                .iter()
                .any(|candidate| extension.eq_ignore_ascii_case(candidate))
        })
    }

    pub async fn definition(
        &self,
        workspace_id: &str,
        files: &WorkspaceFiles,
        query: DefinitionQuery,
    ) -> Result<DefinitionResult, LspError> {
        if self.shutdown.is_cancelled() {
            return Err(LspError::Cancelled);
        }
        let path = DocumentPath::resolve(files, &query.path).await?;
        let server = self
            .server_for_path(&path.absolute)
            .ok_or(LspError::UnsupportedLanguage)?;
        let project_root =
            project_root(files.store().root(), &path.absolute, &server.roots).await?;
        let document = Document::read(files, path).await?;
        if query
            .expected_revision
            .is_some_and(|revision| revision != document.revision)
        {
            return Err(LspError::StaleRevision);
        }
        let position = document.position(query.line, query.column)?;
        let session = self.session(workspace_id, project_root, server)?;
        let locations = session.definition(&document, position).await?;
        let mut result = DefinitionResult {
            state: "ready",
            source: "saved",
            revision: document.revision.clone(),
            items: Vec::new(),
            truncated: false,
            outside_workspace: false,
        };
        let mut seen = std::collections::HashSet::new();
        for (uri, range) in locations {
            let Ok(path) = DocumentPath::from_uri(files, &uri).await else {
                result.outside_workspace = true;
                continue;
            };
            if !seen.insert((path.absolute.clone(), range)) {
                continue;
            }
            if result.items.len() == DEFINITION_LIMIT {
                result.truncated = true;
                break;
            }
            if let Ok(target) = Document::read(files, path).await
                && let Some(definition) = target.definition(files, range)
            {
                result.items.push(definition);
            }
        }
        if !document.is_current(files).await {
            return Err(LspError::StaleRevision);
        }
        if session.was_stopped() {
            return Err(LspError::Cancelled);
        }
        Ok(result)
    }

    fn session(
        &self,
        workspace_id: &str,
        root: PathBuf,
        server: &ServerConfig,
    ) -> Result<Session, LspError> {
        let mut sessions = self.sessions.lock().unwrap();
        if self.shutdown.is_cancelled() {
            return Err(LspError::Cancelled);
        }
        sessions.retain(|_, session| !session.is_closed());
        let key = SessionKey {
            workspace_id: workspace_id.to_owned(),
            server_id: server.id.clone(),
            root,
        };
        if let Some(session) = sessions.get(&key) {
            return Ok(session.clone());
        }
        // Resolve against Gateway's absolute PATH entries before setting the
        // child's current directory to the project. Preserve rustup's argv[0].
        let program = which::which_all_global(&server.command)
            .ok()
            .and_then(|mut candidates| candidates.find(|path| path.is_absolute()))
            .ok_or_else(|| LspError::ServerMissing(server.id.clone()))?;
        let session = Session::spawn(
            &key.root,
            &program,
            server.clone(),
            self.shutdown.child_token(),
        )?;
        sessions.insert(key, session.clone());
        Ok(session)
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
