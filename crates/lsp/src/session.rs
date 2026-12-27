use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_lsp::lsp_types::{self as lsp, notification as notif, request as req};
use async_lsp::{MainLoop, ServerSocket, router::Router};
use futures::{StreamExt, stream::FuturesUnordered};
use local_fs::workspace::WorkspaceFiles;
use serde_json::Value;
use tokio::process::{Child, Command};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio::time::{Instant, timeout};
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};
use tokio_util::sync::CancellationToken;

use crate::diagnostics::{DiagnosticCache, Report};
use crate::documents::DocumentPath;
use crate::{Capabilities, Document, IDLE_TIMEOUT, Launch, LspError, Query, ServerConfig};

const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(20);
const QUERY_TIMEOUT: Duration = Duration::from_secs(8);
const INDEXING_WAIT: Duration = Duration::from_secs(3);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_IN_FLIGHT: usize = 8;
const DIAGNOSTIC_LEASE: Duration = Duration::from_secs(12);
const MAX_OPEN_DOCUMENTS: usize = 32;

type Locations = Vec<(lsp::Url, lsp::Range)>;

pub(crate) enum RawResult {
    Locations(Locations),
    Hover(Option<lsp::Hover>),
    Symbols(Option<lsp::DocumentSymbolResponse>),
    SearchSymbols(Option<lsp::WorkspaceSymbolResponse>),
    Diagnostics(Option<Report>),
    Completion(Option<lsp::CompletionResponse>),
}

impl RawResult {
    fn is_empty(&self) -> bool {
        match self {
            Self::Locations(items) => items.is_empty(),
            Self::Hover(hover) => hover.is_none(),
            Self::Symbols(symbols) => match symbols {
                None => true,
                Some(lsp::DocumentSymbolResponse::Flat(items)) => items.is_empty(),
                Some(lsp::DocumentSymbolResponse::Nested(items)) => items.is_empty(),
            },
            Self::SearchSymbols(symbols) => match symbols {
                None => true,
                Some(lsp::WorkspaceSymbolResponse::Flat(items)) => items.is_empty(),
                Some(lsp::WorkspaceSymbolResponse::Nested(items)) => items.is_empty(),
            },
            Self::Completion(completion) => match completion {
                None => true,
                Some(lsp::CompletionResponse::Array(items)) => items.is_empty(),
                Some(lsp::CompletionResponse::List(list)) => list.items.is_empty(),
            },
            Self::Diagnostics(_) => false,
        }
    }
}

struct Request {
    document: Document,
    overlays: Arc<[Document]>,
    operation: Query,
    position: Option<lsp::Position>,
    reply: oneshot::Sender<Result<RawResult, LspError>>,
}

#[derive(Clone)]
pub(crate) struct Session {
    launch: Arc<Launch>,
    pid: Option<u32>,
    queries: mpsc::Sender<Request>,
    state: Arc<ServerState>,
    stop: CancellationToken,
    finished: CancellationToken,
}

impl Session {
    pub fn spawn(
        root: &Path,
        launch: Launch,
        config: ServerConfig,
        files: WorkspaceFiles,
        stop: CancellationToken,
        private: bool,
    ) -> Result<Self, LspError> {
        let root_uri = lsp::Url::from_directory_path(root).map_err(|()| LspError::InvalidPath)?;
        let workspace = lsp::WorkspaceFolder {
            uri: root_uri,
            name: root
                .file_name()
                .unwrap_or(root.as_os_str())
                .to_string_lossy()
                .into(),
        };
        let child = Command::new(&launch.program)
            .args(&launch.prefix_args)
            .args(&config.args)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| {
                tracing::warn!(server = config.id, %error, "language server launch failed");
                LspError::ServerUnavailable
            })?;
        let pid = child.id();
        let (tx, rx) = mpsc::channel(MAX_IN_FLIGHT);
        let finished = CancellationToken::new();
        let finished_guard = finished.clone().drop_guard();
        let token = stop.clone();
        let state = Arc::new(ServerState {
            private,
            files,
            capabilities: OnceLock::new(),
            ready: Notify::new(),
            active: Mutex::default(),
            diagnostics: DiagnosticCache::default(),
        });
        let server_state = state.clone();
        tokio::spawn(async move {
            let _finished = finished_guard;
            run(child, workspace, config, rx, token, server_state).await;
        });
        Ok(Self {
            launch: Arc::new(launch),
            pid,
            queries: tx,
            state,
            stop,
            finished,
        })
    }

    pub fn launch(&self) -> &Launch {
        &self.launch
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub async fn wait_ready(&self) -> bool {
        tokio::select! {
            _ = self.state.ready.notified() => !self.is_closed(),
            _ = self.wait() => false,
        }
    }

    pub fn stop(&self) {
        self.stop.cancel();
    }

    pub fn was_stopped(&self) -> bool {
        self.stop.is_cancelled()
    }

    pub fn is_closed(&self) -> bool {
        self.was_stopped() || self.queries.is_closed()
    }

    pub async fn wait(&self) {
        self.finished.cancelled().await;
    }

    pub fn capabilities(&self) -> Option<&Capabilities> {
        self.state.capabilities.get()
    }

    pub fn is_busy(&self) -> bool {
        self.state.is_busy()
    }

    pub async fn query(
        &self,
        document: &Document,
        overlays: &Arc<[Document]>,
        operation: Query,
        position: Option<lsp::Position>,
    ) -> Result<RawResult, LspError> {
        let (reply, response) = oneshot::channel();
        let query = async {
            self.queries
                .send(Request {
                    document: document.clone(),
                    overlays: overlays.clone(),
                    operation,
                    position,
                    reply,
                })
                .await
                .map_err(|_| LspError::ServerUnavailable)?;
            response.await.map_err(|_| LspError::ServerUnavailable)?
        };
        let result = tokio::select! {
            biased;
            _ = self.stop.cancelled() => return Err(LspError::Cancelled),
            result = timeout(INITIALIZE_TIMEOUT + QUERY_TIMEOUT, query) => {
                result.unwrap_or(Err(LspError::Timeout))
            }
        };
        if matches!(result, Err(LspError::ServerUnavailable)) {
            // The protocol socket can report EOF before the worker closes
            // its queue. Let the service acquire a new session after that.
            let _ = timeout(SHUTDOWN_TIMEOUT, self.queries.closed()).await;
        }
        result
    }
}

struct ServerState {
    private: bool,
    files: WorkspaceFiles,
    capabilities: OnceLock<Capabilities>,
    ready: Notify,
    active: Mutex<HashSet<lsp::NumberOrString>>,
    diagnostics: DiagnosticCache,
}

impl ServerState {
    fn is_busy(&self) -> bool {
        !self.active.lock().unwrap().is_empty()
    }
}

async fn run(
    mut child: Child,
    workspace: lsp::WorkspaceFolder,
    config: ServerConfig,
    mut queries: mpsc::Receiver<Request>,
    stop: CancellationToken,
    state: Arc<ServerState>,
) {
    let (engine, socket) = MainLoop::new_client(|_| {
        let mut router = Router::new(state.clone());
        let server_id = config.id.clone();
        let settings = config.configuration.clone();
        router
            .unhandled_notification(|_, notification| {
                // Logging and extension notifications do not affect queries.
                tracing::trace!(method = %notification.method, "unhandled language server notification");
                ControlFlow::Continue(())
            })
            .request::<req::WorkspaceConfiguration, _>(move |_, params| {
                let values = params
                    .items
                    .into_iter()
                    .map(|item| {
                        let section = item.section.as_deref().unwrap_or(&server_id);
                        if section == server_id {
                            return settings.clone();
                        }
                        let prefix = format!("{server_id}.");
                        section.strip_prefix(&prefix).unwrap_or(section).split('.')
                            .try_fold(&settings, |value, key| value.get(key))
                            .cloned()
                            .unwrap_or_default()
                    })
                    .collect::<Vec<Value>>();
                std::future::ready(Ok(values))
            })
            .request::<req::WorkDoneProgressCreate, _>(|_, _| std::future::ready(Ok(())))
            .request::<req::ApplyWorkspaceEdit, _>(|_, _| {
                std::future::ready(Ok(lsp::ApplyWorkspaceEditResponse {
                    applied: false,
                    failure_reason: Some(
                        "Autonomics language server queries are read-only.".into(),
                    ),
                    failed_change: None,
                }))
            })
            .request::<req::WorkspaceDiagnosticRefresh, _>(|state, _| {
                state.diagnostics.refresh();
                std::future::ready(Ok(()))
            })
            .notification::<notif::PublishDiagnostics>(|state, params| {
                state.diagnostics.publish(params);
                ControlFlow::Continue(())
            })
            .notification::<notif::Progress>(|state, params| {
                let mut active = state.active.lock().unwrap();
                match params.value {
                    lsp::ProgressParamsValue::WorkDone(lsp::WorkDoneProgress::Begin(_)) => {
                        active.insert(params.token);
                    }
                    lsp::ProgressParamsValue::WorkDone(lsp::WorkDoneProgress::End(_)) => {
                        active.remove(&params.token);
                    }
                    _ => {}
                }
                ControlFlow::Continue(())
            });
        router
    });
    let from_server = child.stdout.take().expect("piped LSP stdout").compat();
    let to_server = child.stdin.take().expect("piped LSP stdin").compat_write();
    let mut transport = tokio::spawn(engine.run_buffered(from_server, to_server));
    let initialized = tokio::select! {
        _ = stop.cancelled() => Err(LspError::Cancelled),
        result = timeout(INITIALIZE_TIMEOUT, initialize(&socket, workspace, &config)) => {
            result.unwrap_or(Err(LspError::Timeout))
        }
    };
    let ready = initialized.is_ok();
    match initialized {
        Ok(initialized) => {
            let _ = state.capabilities.set(initialized.capabilities.clone());
            state.ready.notify_one();
            serve_queries(
                &socket,
                &mut transport,
                &mut queries,
                &initialized,
                &config,
                &state,
                &stop,
            )
            .await;
        }
        Err(error) => {
            queries.close();
            while let Ok(query) = queries.try_recv() {
                let _ = query.reply.send(Err(error.clone()));
            }
        }
    }
    queries.close();
    if ready && !transport.is_finished() {
        let _ = timeout(SHUTDOWN_TIMEOUT, async {
            let _ = socket.request::<req::Shutdown>(()).await;
            let _ = socket.notify::<notif::Exit>(());
            child.wait().await
        })
        .await;
    }
    transport.abort();
    // kill() also reaps the child if graceful shutdown did not finish.
    let _ = child.kill().await;
}

#[derive(Clone, Copy)]
struct SyncOptions {
    open_close: bool,
    change: lsp::TextDocumentSyncKind,
    save_text: Option<bool>,
}

struct Initialized {
    sync: SyncOptions,
    capabilities: Capabilities,
    diagnostic_identifier: Option<String>,
}

// lsp-types 0.95 calls the workspace field "diagnostic", while LSP 3.17
// expects "diagnostics". Keep the rest of the handshake typed.
enum Initialize {}

impl req::Request for Initialize {
    type Params = Value;
    type Result = lsp::InitializeResult;
    const METHOD: &'static str = <req::Initialize as req::Request>::METHOD;
}

#[allow(deprecated)] // root_uri is also sent for servers using the older field.
async fn initialize(
    socket: &ServerSocket,
    workspace: lsp::WorkspaceFolder,
    config: &ServerConfig,
) -> Result<Initialized, LspError> {
    let mut params = serde_json::to_value(lsp::InitializeParams {
        process_id: Some(std::process::id()),
        root_uri: Some(workspace.uri.clone()),
        workspace_folders: Some(vec![workspace]),
        initialization_options: config
            .initialization_options
            .clone()
            .or_else(|| Some(config.configuration.clone())),
        capabilities: lsp::ClientCapabilities {
            general: Some(lsp::GeneralClientCapabilities {
                position_encodings: Some(vec![lsp::PositionEncodingKind::UTF16]),
                ..Default::default()
            }),
            text_document: Some(lsp::TextDocumentClientCapabilities {
                definition: Some(lsp::GotoCapability {
                    link_support: Some(true),
                    ..Default::default()
                }),
                references: Some(Default::default()),
                document_symbol: Some(lsp::DocumentSymbolClientCapabilities {
                    hierarchical_document_symbol_support: Some(true),
                    ..Default::default()
                }),
                hover: Some(lsp::HoverClientCapabilities {
                    content_format: Some(vec![
                        lsp::MarkupKind::Markdown,
                        lsp::MarkupKind::PlainText,
                    ]),
                    ..Default::default()
                }),
                completion: Some(lsp::CompletionClientCapabilities {
                    context_support: Some(true),
                    completion_item: Some(lsp::CompletionItemCapability {
                        snippet_support: Some(true),
                        insert_replace_support: Some(true),
                        ..Default::default()
                    }),
                    ..Default::default()
                }),
                publish_diagnostics: Some(lsp::PublishDiagnosticsClientCapabilities {
                    version_support: Some(true),
                    related_information: Some(true),
                    ..Default::default()
                }),
                diagnostic: Some(Default::default()),
                ..Default::default()
            }),
            window: Some(lsp::WindowClientCapabilities {
                work_done_progress: Some(true),
                ..Default::default()
            }),
            workspace: Some(lsp::WorkspaceClientCapabilities {
                configuration: Some(true),
                apply_edit: Some(false),
                symbol: Some(Default::default()),
                ..Default::default()
            }),
            ..Default::default()
        },
        ..Default::default()
    })
    .expect("initialize params serialize");
    params["capabilities"]["workspace"]["diagnostics"] =
        serde_json::json!({"refreshSupport": true});
    let response = socket
        .request::<Initialize>(params)
        .await
        .map_err(|error| {
            tracing::debug!(server = config.id, %error, "language server initialization failed");
            LspError::ServerUnavailable
        })?;
    let capabilities = response.capabilities;
    if capabilities
        .position_encoding
        .is_some_and(|encoding| encoding != lsp::PositionEncodingKind::UTF16)
    {
        return Err(LspError::UnsupportedCapability);
    }
    socket
        .notify::<notif::Initialized>(lsp::InitializedParams {})
        .map_err(|_| LspError::ServerUnavailable)?;
    let none = lsp::TextDocumentSyncKind::NONE;
    let sync = match capabilities.text_document_sync {
        Some(lsp::TextDocumentSyncCapability::Kind(change)) => SyncOptions {
            open_close: change != none,
            change,
            save_text: None,
        },
        Some(lsp::TextDocumentSyncCapability::Options(options)) => SyncOptions {
            open_close: options.open_close.unwrap_or(false),
            change: options.change.unwrap_or(none),
            save_text: match options.save {
                Some(lsp::TextDocumentSyncSaveOptions::Supported(true)) => Some(false),
                Some(lsp::TextDocumentSyncSaveOptions::SaveOptions(save)) => {
                    Some(save.include_text.unwrap_or(false))
                }
                _ => None,
            },
        },
        None => SyncOptions {
            open_close: false,
            change: none,
            save_text: None,
        },
    };
    let diagnostic_identifier = capabilities
        .diagnostic_provider
        .as_ref()
        .and_then(|capability| match capability {
            lsp::DiagnosticServerCapabilities::Options(options) => options.identifier.clone(),
            lsp::DiagnosticServerCapabilities::RegistrationOptions(options) => {
                options.diagnostic_options.identifier.clone()
            }
        });
    Ok(Initialized {
        sync,
        capabilities: Capabilities {
            definition: enabled(capabilities.definition_provider),
            references: enabled(capabilities.references_provider),
            symbols: enabled(capabilities.document_symbol_provider),
            search_symbols: enabled(capabilities.workspace_symbol_provider),
            hover: matches!(
                capabilities.hover_provider,
                Some(
                    lsp::HoverProviderCapability::Simple(true)
                        | lsp::HoverProviderCapability::Options(_)
                )
            ),
            completion: capabilities.completion_provider.is_some(),
            completion_triggers: capabilities
                .completion_provider
                .and_then(|options| options.trigger_characters)
                .unwrap_or_default()
                .into_iter()
                .filter(|trigger| trigger.chars().count() == 1)
                .take(32)
                .collect(),
            pull_diagnostics: capabilities.diagnostic_provider.is_some(),
        },
        diagnostic_identifier,
    })
}

fn enabled<T>(value: Option<lsp::OneOf<bool, T>>) -> bool {
    matches!(value, Some(lsp::OneOf::Left(true) | lsp::OneOf::Right(_)))
}

struct OpenDocument {
    snapshot: Document,
    users: usize,
    lease_until: Option<Instant>,
}

async fn serve_queries(
    socket: &ServerSocket,
    transport: &mut tokio::task::JoinHandle<async_lsp::Result<()>>,
    queries: &mut mpsc::Receiver<Request>,
    initialized: &Initialized,
    config: &ServerConfig,
    state: &ServerState,
    stop: &CancellationToken,
) {
    let mut pending = FuturesUnordered::new();
    let mut opened: HashMap<lsp::Url, OpenDocument> = HashMap::new();
    let mut latest = None;
    let mut version = 0;
    let mut timed_out = false;
    let mut last_scan = Instant::now();
    let (idle_timeout, concurrency) = if state.private {
        (Duration::from_secs(15), 1)
    } else {
        (IDLE_TIMEOUT, MAX_IN_FLIGHT)
    };
    let idle = tokio::time::sleep(idle_timeout);
    tokio::pin!(idle);
    let mut expire = tokio::time::interval(DIAGNOSTIC_LEASE / 2);
    expire.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        if timed_out && pending.is_empty() {
            // async-lsp owns outgoing IDs. Recycle the idle connection after a
            // timeout so an unanswered request cannot accumulate indefinitely.
            break;
        }
        tokio::select! {
            _ = stop.cancelled() => break,
            _ = &mut *transport => break,
            _ = &mut idle, if pending.is_empty() => break,
            _ = expire.tick() => {
                release_documents(socket, state, &mut opened, latest.as_ref(), initialized.sync.open_close);
            }
            Some((uri, did_time_out)) = pending.next() => {
                timed_out |= did_time_out;
                if let Some(doc) = opened.get_mut(&uri) {
                    doc.users -= 1;
                    if doc.users == 0 && latest.as_ref() != Some(&uri) && !doc.retained() {
                        opened.remove(&uri);
                        close_document(socket, state, uri, initialized.sync.open_close);
                    }
                }
                idle.as_mut().reset(Instant::now() + idle_timeout);
            }
            query = queries.recv(), if !timed_out && pending.len() < concurrency => {
                let Some(query) = query else { break; };
                if query.reply.is_closed() {
                    continue;
                }
                if !initialized.capabilities.supports(&query.operation) {
                    let _ = query.reply.send(Err(LspError::UnsupportedCapability));
                    continue;
                }
                let uri = &query.document.path.uri;
                let sync = initialized.sync;
                if pending.is_empty() && last_scan.elapsed() >= Duration::from_secs(1) {
                    last_scan = Instant::now();
                    if let Err(error) = refresh_saved_documents(socket, state, &mut opened, &mut version, sync, config, uri).await {
                        let _ = query.reply.send(Err(error));
                        continue;
                    }
                }
                if state.private
                    && let Err(error) = sync_overlays(socket, state, &mut opened, &mut version, sync, config, &query)
                {
                    let _ = query.reply.send(Err(error));
                    continue;
                }
                release_documents(socket, state, &mut opened, Some(uri), sync.open_close);
                if opened.len() >= MAX_OPEN_DOCUMENTS && !opened.contains_key(uri)
                    && let Some(old) = opened.iter()
                        .filter(|(_, doc)| doc.users == 0 && !doc.snapshot.draft)
                        .min_by_key(|(_, doc)| doc.lease_until)
                        .map(|(uri, _)| uri.clone())
                {
                    opened.remove(&old);
                    close_document(socket, state, old, sync.open_close);
                }
                if let Err(error) = sync_document(socket, state, &mut opened, &mut version, sync, config, &query.document)
                {
                    let _ = query.reply.send(Err(error));
                    continue;
                }
                if matches!(query.operation, Query::Diagnostics) {
                    opened.get_mut(uri).unwrap().lease_until = Some(Instant::now() + DIAGNOSTIC_LEASE);
                }
                latest = Some(uri.clone());
                let mut request = Box::pin(async move {
                    let uri = query.document.path.uri.clone();
                    let result = request(socket, initialized, state, &query).await;
                    let timed_out = matches!(result, Err(LspError::Timeout));
                    let _ = query.reply.send(result);
                    (uri, timed_out)
                });
                // Queue the request immediately after its document notifications.
                // Another query can then enqueue changes while this one waits.
                let first = futures::poll!(&mut request);
                pending.push(async move {
                    match first {
                        std::task::Poll::Ready(response) => response,
                        std::task::Poll::Pending => request.await,
                    }
                });
            }
        }
    }
}

fn sync_overlays(
    socket: &ServerSocket,
    state: &ServerState,
    opened: &mut HashMap<lsp::Url, OpenDocument>,
    version: &mut i32,
    sync: SyncOptions,
    config: &ServerConfig,
    query: &Request,
) -> Result<(), LspError> {
    if !sync.open_close {
        return Err(LspError::UnsupportedCapability);
    }
    let changed = opened.values().filter(|doc| doc.snapshot.draft).count() != query.overlays.len()
        || query.overlays.iter().any(|draft| {
            opened
                .get(&draft.path.uri)
                .is_none_or(|open| !open.snapshot.draft || open.snapshot.revision != draft.revision)
        });
    if changed {
        state.diagnostics.refresh();
        // Reopen unchanged documents at a new version. A different overlay
        // may make their previous diagnostics obsolete even at the same text.
        opened.retain(|uri, open| {
            let keep = open.snapshot.draft
                && query.overlays.iter().any(|draft| {
                    &draft.path.uri == uri && draft.revision != open.snapshot.revision
                });
            if !keep {
                close_document(socket, state, uri.clone(), sync.open_close);
            }
            keep
        });
    }
    for draft in &*query.overlays {
        if draft.path.uri != query.document.path.uri {
            sync_document(socket, state, opened, version, sync, config, draft)?;
            opened.get_mut(&draft.path.uri).unwrap().users -= 1;
        }
    }
    Ok(())
}

async fn refresh_saved_documents(
    socket: &ServerSocket,
    state: &ServerState,
    opened: &mut HashMap<lsp::Url, OpenDocument>,
    version: &mut i32,
    sync: SyncOptions,
    config: &ServerConfig,
    source: &lsp::Url,
) -> Result<(), LspError> {
    // An open buffer can mask disk changes even when the server watches the
    // project. Reconcile leased saved files when this connection is quiet.
    let snapshots = opened
        .iter()
        .filter(|(uri, doc)| *uri != source && !doc.snapshot.draft)
        .map(|(uri, doc)| (uri.clone(), doc.snapshot.clone()))
        .collect::<Vec<_>>();
    for (uri, old) in snapshots {
        let current = match DocumentPath::resolve(&state.files, &old.path.relative).await {
            Ok(path) if path.uri == uri => Document::read(&state.files, path).await.ok(),
            _ => None,
        };
        match current {
            Some(document) if document.revision != old.revision => {
                sync_document(socket, state, opened, version, sync, config, &document)?;
                opened.get_mut(&uri).unwrap().users -= 1;
            }
            Some(_) => {}
            None => {
                opened.remove(&uri);
                close_document(socket, state, uri, sync.open_close);
                state.diagnostics.refresh();
            }
        }
    }
    Ok(())
}

impl OpenDocument {
    fn retained(&self) -> bool {
        self.snapshot.draft || self.lease_until.is_some_and(|until| until > Instant::now())
    }
}

fn release_documents(
    socket: &ServerSocket,
    state: &ServerState,
    opened: &mut HashMap<lsp::Url, OpenDocument>,
    keep: Option<&lsp::Url>,
    open_close: bool,
) {
    opened.retain(|uri, doc| {
        if Some(uri) == keep || doc.users > 0 || doc.retained() {
            return true;
        }
        close_document(socket, state, uri.clone(), open_close);
        false
    });
}

fn close_document(socket: &ServerSocket, state: &ServerState, uri: lsp::Url, open_close: bool) {
    state.diagnostics.forget(&uri);
    if open_close {
        let _ = socket.notify::<notif::DidCloseTextDocument>(lsp::DidCloseTextDocumentParams {
            text_document: lsp::TextDocumentIdentifier { uri },
        });
    }
}

fn sync_document(
    socket: &ServerSocket,
    state: &ServerState,
    opened: &mut HashMap<lsp::Url, OpenDocument>,
    version: &mut i32,
    sync: SyncOptions,
    config: &ServerConfig,
    document: &Document,
) -> Result<(), LspError> {
    let uri = document.path.uri.clone();
    if sync.open_close
        && sync.change == lsp::TextDocumentSyncKind::NONE
        && let Some(open) = opened.get(&uri)
        && open.snapshot.revision != document.revision
    {
        if open.users > 0 {
            return Err(LspError::Indexing);
        }
        opened.remove(&uri);
        close_document(socket, state, uri.clone(), true);
    }
    if let Some(open) = opened.get_mut(&uri) {
        if open.snapshot.revision != document.revision {
            if sync.open_close {
                *version += 1;
                let range = match sync.change {
                    lsp::TextDocumentSyncKind::INCREMENTAL => {
                        let mut lines = open.snapshot.text.split('\n');
                        let count = lines.clone().count() as u32;
                        let end = lines.next_back().unwrap_or("").encode_utf16().count() as u32;
                        Some(lsp::Range::new(
                            lsp::Position::new(0, 0),
                            lsp::Position::new(count - 1, end),
                        ))
                    }
                    lsp::TextDocumentSyncKind::FULL => None,
                    _ => return Err(LspError::StaleRevision),
                };
                state.diagnostics.track(document, Some(*version));
                socket
                    .notify::<notif::DidChangeTextDocument>(lsp::DidChangeTextDocumentParams {
                        text_document: lsp::VersionedTextDocumentIdentifier {
                            uri: uri.clone(),
                            version: *version,
                        },
                        content_changes: vec![lsp::TextDocumentContentChangeEvent {
                            range,
                            range_length: None,
                            text: document.text.to_string(),
                        }],
                    })
                    .map_err(|_| LspError::ServerUnavailable)?;
            } else {
                state.diagnostics.track(document, None);
            }
            if !document.draft
                && let Some(include_text) = sync.save_text
            {
                socket
                    .notify::<notif::DidSaveTextDocument>(lsp::DidSaveTextDocumentParams {
                        text_document: lsp::TextDocumentIdentifier { uri },
                        text: include_text.then(|| document.text.to_string()),
                    })
                    .map_err(|_| LspError::ServerUnavailable)?;
            }
            state.diagnostics.refresh();
            open.snapshot = document.clone();
        }
        open.users += 1;
    } else {
        *version += 1;
        state
            .diagnostics
            .track(document, sync.open_close.then_some(*version));
        if sync.open_close {
            socket
                .notify::<notif::DidOpenTextDocument>(lsp::DidOpenTextDocumentParams {
                    text_document: lsp::TextDocumentItem {
                        uri: uri.clone(),
                        language_id: config
                            .languages
                            .language(&document.path.absolute)
                            .ok_or(LspError::UnsupportedLanguage)?
                            .id
                            .clone(),
                        version: *version,
                        text: document.text.to_string(),
                    },
                })
                .map_err(|_| LspError::ServerUnavailable)?;
        }
        opened.insert(
            uri,
            OpenDocument {
                snapshot: document.clone(),
                users: 1,
                lease_until: None,
            },
        );
    }
    Ok(())
}

async fn request(
    socket: &ServerSocket,
    initialized: &Initialized,
    state: &ServerState,
    query: &Request,
) -> Result<RawResult, LspError> {
    timeout(QUERY_TIMEOUT, async {
        let started = Instant::now();
        loop {
            let result = execute(socket, initialized, state, query).await;
            let indexing = matches!(result, Err(LspError::Indexing))
                || (result.as_ref().is_ok_and(RawResult::is_empty) && state.is_busy());
            if !indexing {
                return result;
            }
            if started.elapsed() >= INDEXING_WAIT {
                return Err(LspError::Indexing);
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    })
    .await
    .unwrap_or(Err(LspError::Timeout))
}

async fn execute(
    socket: &ServerSocket,
    initialized: &Initialized,
    state: &ServerState,
    request: &Request,
) -> Result<RawResult, LspError> {
    let text_document = lsp::TextDocumentIdentifier {
        uri: request.document.path.uri.clone(),
    };
    let at_position = || {
        lsp::TextDocumentPositionParams::new(
            text_document.clone(),
            request
                .position
                .expect("positional query validated against the saved file"),
        )
    };
    Ok(match &request.operation {
        Query::Definition(_) => {
            let result = socket
                .request::<req::GotoDefinition>(lsp::GotoDefinitionParams {
                    text_document_position_params: at_position(),
                    work_done_progress_params: Default::default(),
                    partial_result_params: Default::default(),
                })
                .await
                .map_err(rpc_error)?;
            use lsp::GotoDefinitionResponse::*;
            RawResult::Locations(match result {
                Some(Scalar(location)) => vec![(location.uri, location.range)],
                Some(Array(locations)) => locations.into_iter().map(|l| (l.uri, l.range)).collect(),
                Some(Link(links)) => links
                    .into_iter()
                    .map(|l| (l.target_uri, l.target_selection_range))
                    .collect(),
                None => Vec::new(),
            })
        }
        Query::References(_, include_declaration) => {
            let result = socket
                .request::<req::References>(lsp::ReferenceParams {
                    text_document_position: at_position(),
                    context: lsp::ReferenceContext {
                        include_declaration: *include_declaration,
                    },
                    work_done_progress_params: Default::default(),
                    partial_result_params: Default::default(),
                })
                .await
                .map_err(rpc_error)?;
            RawResult::Locations(
                result
                    .unwrap_or_default()
                    .into_iter()
                    .map(|location| (location.uri, location.range))
                    .collect(),
            )
        }
        Query::Hover(_) => RawResult::Hover(
            socket
                .request::<req::HoverRequest>(lsp::HoverParams {
                    text_document_position_params: at_position(),
                    work_done_progress_params: Default::default(),
                })
                .await
                .map_err(rpc_error)?,
        ),
        Query::Symbols => RawResult::Symbols(
            socket
                .request::<req::DocumentSymbolRequest>(lsp::DocumentSymbolParams {
                    text_document,
                    work_done_progress_params: Default::default(),
                    partial_result_params: Default::default(),
                })
                .await
                .map_err(rpc_error)?,
        ),
        Query::SearchSymbols(query) => RawResult::SearchSymbols(
            socket
                .request::<req::WorkspaceSymbolRequest>(lsp::WorkspaceSymbolParams {
                    query: query.clone(),
                    work_done_progress_params: Default::default(),
                    partial_result_params: Default::default(),
                })
                .await
                .map_err(rpc_error)?,
        ),
        Query::Completion(_, trigger) => RawResult::Completion(
            socket
                .request::<req::Completion>(lsp::CompletionParams {
                    text_document_position: at_position(),
                    context: Some(lsp::CompletionContext {
                        trigger_kind: if trigger.is_some() {
                            lsp::CompletionTriggerKind::TRIGGER_CHARACTER
                        } else {
                            lsp::CompletionTriggerKind::INVOKED
                        },
                        trigger_character: trigger.clone(),
                    }),
                    work_done_progress_params: Default::default(),
                    partial_result_params: Default::default(),
                })
                .await
                .map_err(rpc_error)?,
        ),
        Query::Diagnostics => {
            let document = &request.document;
            let pull = initialized.capabilities.pull_diagnostics;
            let cached = state.diagnostics.get(document, pull);
            if cached.is_some() || !pull {
                return Ok(RawResult::Diagnostics(cached));
            }
            let Some(stamp) = state.diagnostics.stamp(document) else {
                return Err(LspError::Indexing);
            };
            let response = socket
                .request::<req::DocumentDiagnosticRequest>(lsp::DocumentDiagnosticParams {
                    text_document,
                    identifier: initialized.diagnostic_identifier.clone(),
                    previous_result_id: None,
                    work_done_progress_params: Default::default(),
                    partial_result_params: Default::default(),
                })
                .await
                .map_err(rpc_error)?;
            let lsp::DocumentDiagnosticReportResult::Report(lsp::DocumentDiagnosticReport::Full(
                report,
            )) = response
            else {
                return Err(LspError::QueryFailed);
            };
            RawResult::Diagnostics(state.diagnostics.store_pull(
                document,
                stamp,
                report.full_document_diagnostic_report.items,
            ))
        }
    })
}

fn rpc_error(error: async_lsp::Error) -> LspError {
    match error {
        async_lsp::Error::Response(response)
            if matches!(
                response.code,
                async_lsp::ErrorCode::CONTENT_MODIFIED
                    | async_lsp::ErrorCode::SERVER_NOT_INITIALIZED
                    | async_lsp::ErrorCode::SERVER_CANCELLED
            ) =>
        {
            LspError::Indexing
        }
        async_lsp::Error::Response(response)
            if response.code == async_lsp::ErrorCode::METHOD_NOT_FOUND =>
        {
            LspError::UnsupportedCapability
        }
        async_lsp::Error::ServiceStopped => LspError::ServerUnavailable,
        _ => LspError::QueryFailed,
    }
}
