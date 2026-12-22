use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_lsp::lsp_types::{self as lsp, notification as notif, request as req};
use async_lsp::{MainLoop, ServerSocket, router::Router};
use futures::{StreamExt, stream::FuturesUnordered};
use serde_json::Value;
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{Instant, timeout};
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};
use tokio_util::sync::CancellationToken;

use crate::{Document, IDLE_TIMEOUT, LspError, ServerConfig};

const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(20);
const QUERY_TIMEOUT: Duration = Duration::from_secs(8);
const INDEXING_WAIT: Duration = Duration::from_secs(3);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_IN_FLIGHT: usize = 8;

type Locations = Vec<(lsp::Url, lsp::Range)>;

struct Query {
    document: Document,
    position: lsp::Position,
    reply: oneshot::Sender<Result<Locations, LspError>>,
}

#[derive(Clone)]
pub(crate) struct Session {
    queries: mpsc::Sender<Query>,
    stop: CancellationToken,
    finished: CancellationToken,
}

impl Session {
    pub fn spawn(
        root: &Path,
        program: &Path,
        config: ServerConfig,
        stop: CancellationToken,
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
        let child = Command::new(program)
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
        let (tx, rx) = mpsc::channel(MAX_IN_FLIGHT);
        let finished = CancellationToken::new();
        let finished_guard = finished.clone().drop_guard();
        let token = stop.clone();
        tokio::spawn(async move {
            let _finished = finished_guard;
            run(child, workspace, config, rx, token).await;
        });
        Ok(Self {
            queries: tx,
            stop,
            finished,
        })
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

    pub async fn definition(
        &self,
        document: &Document,
        position: lsp::Position,
    ) -> Result<Locations, LspError> {
        let (reply, response) = oneshot::channel();
        let query = async {
            self.queries
                .send(Query {
                    document: document.clone(),
                    position,
                    reply,
                })
                .await
                .map_err(|_| LspError::ServerUnavailable)?;
            response.await.map_err(|_| LspError::ServerUnavailable)?
        };
        tokio::select! {
            _ = self.stop.cancelled() => Err(LspError::Cancelled),
            result = timeout(INITIALIZE_TIMEOUT + QUERY_TIMEOUT, query) => {
                result.unwrap_or(Err(LspError::Timeout))
            }
        }
    }
}

#[derive(Default)]
struct Progress(Mutex<HashSet<lsp::NumberOrString>>);

impl Progress {
    fn is_busy(&self) -> bool {
        !self.0.lock().unwrap().is_empty()
    }
}

async fn run(
    mut child: Child,
    workspace: lsp::WorkspaceFolder,
    config: ServerConfig,
    mut queries: mpsc::Receiver<Query>,
    stop: CancellationToken,
) {
    let progress = Arc::new(Progress::default());
    let (engine, socket) = MainLoop::new_client(|_| {
        let mut router = Router::new(progress.clone());
        let server_id = config.id.clone();
        let settings = config.configuration.clone();
        router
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
                        section
                            .strip_prefix(&prefix)
                            .and_then(|path| {
                                path.split('.')
                                    .try_fold(&settings, |value, key| value.get(key))
                            })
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
            .notification::<notif::Progress>(|progress, params| {
                let mut active = progress.0.lock().unwrap();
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
        Ok(sync) => {
            serve_queries(
                &socket,
                &mut transport,
                &mut queries,
                sync,
                &config,
                &progress,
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
}

#[allow(deprecated)] // root_uri is also sent for servers using the older field.
async fn initialize(
    socket: &ServerSocket,
    workspace: lsp::WorkspaceFolder,
    config: &ServerConfig,
) -> Result<SyncOptions, LspError> {
    let response = socket
        .request::<req::Initialize>(lsp::InitializeParams {
            process_id: Some(std::process::id()),
            root_uri: Some(workspace.uri.clone()),
            workspace_folders: Some(vec![workspace]),
            initialization_options: Some(config.configuration.clone()),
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
                    ..Default::default()
                }),
                window: Some(lsp::WindowClientCapabilities {
                    work_done_progress: Some(true),
                    ..Default::default()
                }),
                workspace: Some(lsp::WorkspaceClientCapabilities {
                    configuration: Some(true),
                    apply_edit: Some(false),
                    ..Default::default()
                }),
                ..Default::default()
            },
            ..Default::default()
        })
        .await
        .map_err(|error| {
            tracing::debug!(server = config.id, %error, "language server initialization failed");
            LspError::ServerUnavailable
        })?;
    let capabilities = response.capabilities;
    if capabilities
        .position_encoding
        .is_some_and(|encoding| encoding != lsp::PositionEncodingKind::UTF16)
        || !matches!(
            capabilities.definition_provider,
            Some(lsp::OneOf::Left(true) | lsp::OneOf::Right(_))
        )
    {
        return Err(LspError::UnsupportedCapability);
    }
    socket
        .notify::<notif::Initialized>(lsp::InitializedParams {})
        .map_err(|_| LspError::ServerUnavailable)?;
    let none = lsp::TextDocumentSyncKind::NONE;
    Ok(match capabilities.text_document_sync {
        Some(lsp::TextDocumentSyncCapability::Kind(change)) => SyncOptions {
            open_close: change != none,
            change,
        },
        Some(lsp::TextDocumentSyncCapability::Options(options)) => SyncOptions {
            open_close: options.open_close.unwrap_or(false),
            change: options.change.unwrap_or(none),
        },
        None => SyncOptions {
            open_close: false,
            change: none,
        },
    })
}

struct OpenDocument {
    snapshot: Document,
    users: usize,
}

async fn serve_queries(
    socket: &ServerSocket,
    transport: &mut tokio::task::JoinHandle<async_lsp::Result<()>>,
    queries: &mut mpsc::Receiver<Query>,
    sync: SyncOptions,
    config: &ServerConfig,
    progress: &Progress,
    stop: &CancellationToken,
) {
    let mut pending = FuturesUnordered::new();
    let mut opened: HashMap<lsp::Url, OpenDocument> = HashMap::new();
    let mut latest = None;
    let mut version = 0;
    let mut timed_out = false;
    let idle = tokio::time::sleep(IDLE_TIMEOUT);
    tokio::pin!(idle);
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
            Some((uri, did_time_out)) = pending.next() => {
                timed_out |= did_time_out;
                if let Some(doc) = opened.get_mut(&uri) {
                    doc.users -= 1;
                    if doc.users == 0 && latest.as_ref() != Some(&uri) {
                        opened.remove(&uri);
                        close_document(socket, uri);
                    }
                }
                idle.as_mut().reset(Instant::now() + IDLE_TIMEOUT);
            }
            query = queries.recv(), if !timed_out && pending.len() < MAX_IN_FLIGHT => {
                let Some(query) = query else { break; };
                if query.reply.is_closed() {
                    continue;
                }
                let uri = &query.document.path.uri;
                // Keep the last queried file open so follow-up queries can
                // reuse its index. Other unused files return to disk reads.
                opened.retain(|open_uri, doc| {
                    if open_uri == uri || doc.users > 0 {
                        return true;
                    }
                    close_document(socket, open_uri.clone());
                    false
                });
                if sync.open_close
                    && let Err(error) = sync_document(socket, &mut opened, &mut version, sync, config, &query.document)
                {
                    let _ = query.reply.send(Err(error));
                    continue;
                }
                latest = Some(uri.clone());
                let mut request = Box::pin(async move {
                    let uri = query.document.path.uri.clone();
                    let result = request_definition(socket, uri.clone(), query.position, progress).await;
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

fn close_document(socket: &ServerSocket, uri: lsp::Url) {
    let _ = socket.notify::<notif::DidCloseTextDocument>(lsp::DidCloseTextDocumentParams {
        text_document: lsp::TextDocumentIdentifier { uri },
    });
}

fn sync_document(
    socket: &ServerSocket,
    opened: &mut HashMap<lsp::Url, OpenDocument>,
    version: &mut i32,
    sync: SyncOptions,
    config: &ServerConfig,
    document: &Document,
) -> Result<(), LspError> {
    let uri = document.path.uri.clone();
    *version += 1;
    if let Some(open) = opened.get_mut(&uri) {
        if open.snapshot.revision != document.revision {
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
            socket
                .notify::<notif::DidChangeTextDocument>(lsp::DidChangeTextDocumentParams {
                    text_document: lsp::VersionedTextDocumentIdentifier {
                        uri,
                        version: *version,
                    },
                    content_changes: vec![lsp::TextDocumentContentChangeEvent {
                        range,
                        range_length: None,
                        text: document.text.to_string(),
                    }],
                })
                .map_err(|_| LspError::ServerUnavailable)?;
            open.snapshot = document.clone();
        }
        open.users += 1;
    } else {
        socket
            .notify::<notif::DidOpenTextDocument>(lsp::DidOpenTextDocumentParams {
                text_document: lsp::TextDocumentItem {
                    uri: uri.clone(),
                    language_id: config.language.clone(),
                    version: *version,
                    text: document.text.to_string(),
                },
            })
            .map_err(|_| LspError::ServerUnavailable)?;
        opened.insert(
            uri,
            OpenDocument {
                snapshot: document.clone(),
                users: 1,
            },
        );
    }
    Ok(())
}

async fn request_definition(
    socket: &ServerSocket,
    uri: lsp::Url,
    position: lsp::Position,
    progress: &Progress,
) -> Result<Locations, LspError> {
    let params = lsp::GotoDefinitionParams {
        text_document_position_params: lsp::TextDocumentPositionParams::new(
            lsp::TextDocumentIdentifier { uri },
            position,
        ),
        work_done_progress_params: Default::default(),
        partial_result_params: Default::default(),
    };
    timeout(QUERY_TIMEOUT, async {
        let started = Instant::now();
        loop {
            let response = socket.request::<req::GotoDefinition>(params.clone()).await;
            let locations = definition_locations(response);
            let indexing = matches!(locations, Err(LspError::Indexing))
                || (locations.as_ref().is_ok_and(Vec::is_empty) && progress.is_busy());
            if !indexing {
                return locations;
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

fn definition_locations(
    response: async_lsp::Result<Option<lsp::GotoDefinitionResponse>>,
) -> Result<Locations, LspError> {
    use lsp::GotoDefinitionResponse::*;
    match response {
        Ok(Some(Scalar(location))) => Ok(vec![(location.uri, location.range)]),
        Ok(Some(Array(locations))) => Ok(locations.into_iter().map(|l| (l.uri, l.range)).collect()),
        Ok(Some(Link(links))) => Ok(links
            .into_iter()
            .map(|l| (l.target_uri, l.target_selection_range))
            .collect()),
        Ok(None) => Ok(Vec::new()),
        Err(async_lsp::Error::Response(response))
            if response.code == async_lsp::ErrorCode::CONTENT_MODIFIED
                || response.code == async_lsp::ErrorCode::SERVER_NOT_INITIALIZED =>
        {
            Err(LspError::Indexing)
        }
        Err(async_lsp::Error::ServiceStopped) => Err(LspError::ServerUnavailable),
        Err(_) => Err(LspError::QueryFailed),
    }
}
