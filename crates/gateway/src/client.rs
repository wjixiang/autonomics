//! The gateway client used by every Rust frontend (the TUI, `autonomics serve
//! stop`, the future headless gateway runner, the desktop shell).
//!
//! Two layers:
//! - [`GatewayClient`]: one method per REST endpoint;
//! - [`EventPump`]: the SSE consumer — connects with `Last-Event-ID`,
//!   auto-reconnects, dedups by seq, and surfaces `lag` as a frame the
//!   application answers by re-hydrating from [`GatewayClient::state`].

use std::time::Duration;

use eventsource_stream::Eventsource;
use futures::{Stream, StreamExt};
use serde::Deserialize;

use crate::proto::*;

/// One SSE frame, after wire parsing.
#[derive(Debug, Clone)]
#[allow(clippy::large_enum_variant)]
pub enum GatewayFrame {
    /// Raw SSE frames carry the seq; useful for dedup ordering.
    Sequenced { seq: u64, inner: FrameInner },
    /// The subscriber lagged — the application must re-hydrate
    /// (`GatewayClient::state`) before applying further frames.
    Lag { missed: u64, resume_seq: u64 },
    /// Connection to the daemon was lost (and will be retried). The
    /// application may show a disconnected indicator.
    Disconnected,
    /// Reconnected after a drop.
    Reconnected,
}

#[derive(Debug, Clone)]
#[allow(clippy::large_enum_variant)]
pub enum FrameInner {
    Acp(acp::AcpGatewayEvent),
    Wiki(wiki::service::WikiChange),
}

#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    #[error("transport error: {0}")]
    Transport(String),
    #[error("api error ({status}): {message}")]
    Api { status: u16, message: String },
    #[error("protocol error: {0}")]
    Protocol(String),
}

impl From<reqwest::Error> for ClientError {
    fn from(error: reqwest::Error) -> Self {
        use std::error::Error;
        let mut message = error.to_string();
        if error.is_timeout() {
            message.push_str(" (request timed out)");
        } else if error.is_connect() {
            message.push_str(" (connection failed)");
        }
        let mut source = error.source();
        while let Some(cause) = source {
            message.push_str(&format!("; caused by: {cause}"));
            source = cause.source();
        }
        ClientError::Transport(message)
    }
}

impl ClientError {
    /// HTTP status for `Api` errors (for callers that branch on it).
    pub fn status(&self) -> Option<u16> {
        match self {
            ClientError::Api { status, .. } => Some(*status),
            _ => None,
        }
    }
}

pub type Result<T> = std::result::Result<T, ClientError>;

/// Thin REST + SSE client. Clonable (shares one reqwest connection pool).
#[derive(Clone)]
pub struct GatewayClient {
    http: reqwest::Client,
    /// SSE responses are intentionally long-lived, so they must not use
    /// `http`'s overall request timeout.
    sse_http: reqwest::Client,
    base: String,
}

impl GatewayClient {
    pub fn new(addr: &str, token: Option<&str>) -> Result<Self> {
        let mut headers = reqwest::header::HeaderMap::new();
        if let Some(token) = token {
            let value = reqwest::header::HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|e| ClientError::Transport(format!("invalid token: {e}")))?;
            headers.insert(reqwest::header::AUTHORIZATION, value);
        }
        let build_client = |timeout: Option<Duration>| -> Result<reqwest::Client> {
            let mut builder = reqwest::Client::builder()
                .default_headers(headers.clone())
                .connect_timeout(Duration::from_secs(10));
            if let Some(timeout) = timeout {
                builder = builder.timeout(timeout);
            }
            builder.build().map_err(Into::into)
        };
        let http = build_client(Some(Duration::from_secs(30)))?;
        let sse_http = build_client(None)?;
        Ok(Self {
            http,
            sse_http,
            base: format!("http://{addr}/api/v1"),
        })
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    async fn request<T: serde::de::DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&impl serde::Serialize>,
    ) -> Result<T> {
        self.request_with_revision(method, path, body, None).await
    }

    async fn request_with_revision<T: serde::de::DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&impl serde::Serialize>,
        revision: Option<i64>,
    ) -> Result<T> {
        let mut builder = self.http.request(method, self.url(path));
        if let Some(rev) = revision {
            builder = builder.header(reqwest::header::IF_MATCH, format!("\"{rev}\""));
        }
        if let Some(body) = body {
            builder = builder.json(body);
        }
        // A cold probe verifies the complete model before the first inference.
        if (path.starts_with("/embedding/profiles/") && path.ends_with("/probe"))
            || path == "/embedding/runtime/unload"
            || path == "/acp/complete"
            || path == "/wiki/search/v2"
        {
            builder = builder.timeout(Duration::from_secs(185));
        }
        let response = builder.send().await?;
        let status = response.status();
        if !status.is_success() {
            let message = response
                .json::<serde_json::Value>()
                .await
                .ok()
                .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
                .unwrap_or_else(|| status.to_string());
            return Err(ClientError::Api {
                status: status.as_u16(),
                message,
            });
        }
        Ok(response.json::<T>().await?)
    }

    async fn get<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T> {
        self.request(reqwest::Method::GET, path, None::<&serde_json::Value>)
            .await
    }

    /// GET with URL query parameters. Kept beside [`Self::get`] so endpoint
    /// wrappers retain the same error handling and bearer-token behavior.
    async fn get_with_query<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, &str)],
    ) -> Result<T> {
        let response = self.http.get(self.url(path)).query(query).send().await?;
        let status = response.status();
        if !status.is_success() {
            let message = response
                .json::<serde_json::Value>()
                .await
                .ok()
                .and_then(|v| {
                    v.get("error")
                        .and_then(|error| error.as_str())
                        .map(String::from)
                })
                .unwrap_or_else(|| status.to_string());
            return Err(ClientError::Api {
                status: status.as_u16(),
                message,
            });
        }
        Ok(response.json::<T>().await?)
    }

    async fn send<T: serde::de::DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&impl serde::Serialize>,
    ) -> Result<T> {
        self.request(method, path, body).await
    }

    /// Fire-and-forget POST that only checks the status code.
    async fn fire(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&impl serde::Serialize>,
    ) -> Result<()> {
        let mut builder = self.http.request(method, self.url(path));
        if let Some(body) = body {
            builder = builder.json(body);
        }
        let response = builder.send().await?;
        let status = response.status();
        if !status.is_success() {
            let message = response
                .json::<serde_json::Value>()
                .await
                .ok()
                .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
                .unwrap_or_else(|| status.to_string());
            return Err(ClientError::Api {
                status: status.as_u16(),
                message,
            });
        }
        Ok(())
    }

    // ── daemon lifecycle ──

    pub async fn gateway_status(&self) -> Result<GatewayStatus> {
        self.get("/gateway/status").await
    }

    /// Probe variant: `Ok(None)` when the daemon is unreachable (connection
    /// refused / timeout / non-gateway responder).
    pub async fn gateway_status_opt(&self) -> Result<Option<GatewayStatus>> {
        match self
            .http
            .get(self.url("/gateway/status"))
            .timeout(Duration::from_secs(1))
            .send()
            .await
        {
            Ok(response) if response.status().is_success() => Ok(Some(response.json().await?)),
            Ok(_) => Ok(None),
            Err(error) if error.is_connect() || error.is_timeout() => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    // ── hydration ──

    pub async fn state(&self) -> Result<GatewaySnapshot> {
        self.get("/state").await
    }

    // ── model config ──

    pub async fn embedding_runtime(&self) -> Result<EmbeddingRuntimeStatus> {
        self.get("/embedding/runtime").await
    }
    pub async fn install_embedding(&self, pin: &ProfileRef) -> Result<InstallJob> {
        self.send(reqwest::Method::POST, "/embedding/installations", Some(pin))
            .await
    }
    pub async fn embedding_job(&self, id: &str) -> Result<InstallJob> {
        self.get(&format!("/embedding/jobs/{}", encode_segment(id)))
            .await
    }
    pub async fn cancel_embedding(&self, id: &str) -> Result<InstallJob> {
        self.send(
            reqwest::Method::POST,
            &format!("/embedding/jobs/{}/cancel", encode_segment(id)),
            None::<&()>,
        )
        .await
    }
    pub async fn probe_embedding(&self, pin: &ProfileRef) -> Result<EmbeddingProbe> {
        self.send(
            reqwest::Method::POST,
            &format!("/embedding/profiles/{}/probe", encode_segment(&pin.id)),
            Some(pin),
        )
        .await
    }
    pub async fn unload_embedding(&self) -> Result<EmbeddingRuntimeStatus> {
        self.send(
            reqwest::Method::POST,
            "/embedding/runtime/unload",
            None::<&()>,
        )
        .await
    }
    pub async fn remove_embedding(&self, pin: &ProfileRef) -> Result<EmbeddingRuntimeStatus> {
        self.send(
            reqwest::Method::DELETE,
            &format!("/embedding/installations/{}", encode_segment(&pin.id)),
            Some(pin),
        )
        .await
    }

    pub async fn embedding_catalog(&self) -> Result<EmbeddingCatalog> {
        self.get("/embedding/catalog").await
    }

    pub async fn embedding_profiles(&self) -> Result<EmbeddingProfiles> {
        self.get("/embedding/profiles").await
    }

    pub async fn register_embedding_profile(
        &self,
        input: &ProfileSettings,
    ) -> Result<EmbeddingProfile> {
        self.send(reqwest::Method::POST, "/embedding/profiles", Some(input))
            .await
    }

    pub async fn set_default_embedding_profile(&self, input: &ProfileRef) -> Result<ProfileRef> {
        self.send(
            reqwest::Method::PUT,
            "/embedding/profiles/default",
            Some(input),
        )
        .await
    }

    pub async fn embedding_config(&self) -> Result<EmbeddingConfigView> {
        self.get("/embedding-config").await
    }

    pub async fn save_embedding_config(
        &self,
        config: &EmbeddingConfigView,
    ) -> Result<EmbeddingConfigView> {
        self.send(
            reqwest::Method::PUT,
            "/embedding-config",
            Some(&SaveEmbeddingConfigRequest {
                config: config.clone(),
            }),
        )
        .await
    }

    // ── settings ──

    pub async fn settings(&self) -> Result<std::collections::HashMap<String, String>> {
        let map: SettingsMap = self.get("/settings").await?;
        Ok(map.settings)
    }

    pub async fn put_setting(&self, key: &str, value: &str) -> Result<()> {
        self.fire(
            reqwest::Method::PUT,
            "/settings",
            Some(&PutSettingRequest {
                key: key.to_string(),
                value: value.to_string(),
            }),
        )
        .await
    }

    // ── events ──

    /// Open the SSE stream. The returned response has its status checked
    /// (i.e. the server has accepted the subscription) but no frames
    /// consumed — the caller can then fetch `state()` for the snapshot
    /// and start consuming frames afterwards, applying only frames with
    /// `seq > snapshot.last_seq`.
    pub async fn connect_events(&self, last_event_id: u64) -> Result<reqwest::Response> {
        let response = self
            .sse_http
            .get(self.url("/events"))
            .header("last-event-id", last_event_id.to_string())
            .send()
            .await?;
        let status = response.status();
        if !status.is_success() {
            return Err(ClientError::Api {
                status: status.as_u16(),
                message: status.to_string(),
            });
        }
        Ok(response)
    }

    // ── bibliography ─────────────────────────────────────────────

    /// Fetch a bounded bibliography snapshot for the TUI popup. Collections
    /// and article search run daemon-side against the shared library.
    pub async fn bib_snapshot(&self, query: &str) -> Result<BibliographySnapshot> {
        #[derive(Deserialize)]
        struct Response {
            #[serde(default)]
            collections: Vec<bib_types::Collection>,
            articles: Vec<bib_types::Article>,
        }

        let response: Response = self
            .get_with_query("/bib/articles", &[("query", query), ("limit", "500")])
            .await?;
        Ok(BibliographySnapshot {
            collections: response.collections,
            articles: response.articles,
        })
    }

    /// Fetch one article's full-text row and annotations. Article IDs may
    /// contain `/` (DOI-style IDs), so they are encoded as a single segment.
    pub async fn bib_article_detail(&self, article_id: &str) -> Result<BibliographyArticleDetail> {
        self.get(&format!("/bib/articles/{}", encode_segment(article_id)))
            .await
    }

    // ── wiki ─────────────────────────────────────────────────────

    /// List live wiki entry summaries ordered by descending mtime.
    pub async fn wiki_list_entries(
        &self,
        limit: usize,
        offset: usize,
    ) -> Result<Vec<WikiEntrySummary>> {
        #[derive(Deserialize)]
        struct Response {
            #[serde(default)]
            entries: Vec<WikiEntrySummary>,
        }

        let limit_str = limit.clamp(1, 200).to_string();
        let offset_str = offset.to_string();
        let response: Response = self
            .get_with_query(
                "/wiki/entries",
                &[
                    ("limit", limit_str.as_str()),
                    ("offset", offset_str.as_str()),
                ],
            )
            .await?;
        Ok(response.entries)
    }

    /// Fetch a single wiki entry including its Markdown body.
    pub async fn wiki_get_entry(&self, entry_id: &str) -> Result<WikiEntryDetail> {
        self.get(&format!("/wiki/entries/{}", encode_segment(entry_id)))
            .await
    }

    /// Fetch resolved outgoing and incoming wiki links for an entry.
    pub async fn wiki_entry_links(&self, entry_id: &str) -> Result<WikiEntryLinks> {
        self.get(&format!("/wiki/entries/{}/links", encode_segment(entry_id)))
            .await
    }

    pub async fn wiki_search_v2(
        &self,
        request: &wiki::semantic::Search,
    ) -> Result<serde_json::Value> {
        self.send(reqwest::Method::POST, "/wiki/search/v2", Some(request))
            .await
    }
    pub async fn wiki_semantic_status(&self) -> Result<serde_json::Value> {
        self.get("/wiki/search/semantic/v2").await
    }
    pub async fn wiki_semantic_plan(
        &self,
        selection: &wiki::semantic::Selection,
    ) -> Result<serde_json::Value> {
        self.send(
            reqwest::Method::POST,
            "/wiki/search/semantic/v2/plan",
            Some(selection),
        )
        .await
    }
    pub async fn wiki_semantic_commit(&self, rev: i64, plan_id: &str) -> Result<serde_json::Value> {
        self.request_with_revision(
            reqwest::Method::PUT,
            "/wiki/search/semantic/v2",
            Some(&serde_json::json!({"plan_id":plan_id})),
            Some(rev),
        )
        .await
    }
    pub async fn wiki_semantic_maintenance(
        &self,
        rev: i64,
        action: &str,
    ) -> Result<serde_json::Value> {
        self.request_with_revision(
            reqwest::Method::POST,
            "/wiki/search/semantic/v2/maintenance",
            Some(&serde_json::json!({"action":action})),
            Some(rev),
        )
        .await
    }

    /// Run daemon-side BM25 search across wiki entries.
    pub async fn wiki_search(&self, query: &str, limit: usize) -> Result<Vec<WikiSearchHit>> {
        #[derive(Deserialize)]
        struct Response {
            #[serde(default)]
            results: Vec<WikiSearchHit>,
        }

        let limit_str = limit.clamp(1, 50).to_string();
        let response: Response = self
            .get_with_query(
                "/wiki/search",
                &[("q", query), ("limit", limit_str.as_str())],
            )
            .await?;
        Ok(response.results)
    }

    pub async fn acp_complete(
        &self,
        req: &acp::CompletionRequest,
    ) -> Result<acp::CompletionResponse> {
        self.request(reqwest::Method::POST, "/acp/complete", Some(req))
            .await
    }

    pub async fn acp_presets(&self) -> Result<Vec<acp::HarnessPreset>> {
        self.get("/acp/presets").await
    }

    pub async fn acp_harnesses(&self) -> Result<Vec<acp::HarnessConfig>> {
        self.get("/acp/harnesses").await
    }

    pub async fn acp_discover_harnesses(&self) -> Result<acp::DiscoverHarnessesResult> {
        self.request(
            reqwest::Method::POST,
            "/acp/harnesses/discover",
            None::<&serde_json::Value>,
        )
        .await
    }

    pub async fn acp_create_harness(
        &self,
        input: &acp::HarnessInput,
    ) -> Result<acp::HarnessConfig> {
        self.request(reqwest::Method::POST, "/acp/harnesses", Some(input))
            .await
    }

    pub async fn acp_update_harness(
        &self,
        id: &str,
        input: &acp::HarnessInput,
    ) -> Result<acp::HarnessConfig> {
        self.request(
            reqwest::Method::PUT,
            &format!("/acp/harnesses/{id}"),
            Some(input),
        )
        .await
    }

    pub async fn acp_delete_harness(&self, id: &str) -> Result<()> {
        let response = self
            .http
            .delete(self.url(&format!("/acp/harnesses/{id}")))
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(ClientError::Api {
                status: response.status().as_u16(),
                message: response.status().to_string(),
            });
        }
        Ok(())
    }

    pub async fn acp_probe_harness(&self, id: &str) -> Result<acp::ProbeResult> {
        self.request(
            reqwest::Method::POST,
            &format!("/acp/harnesses/{id}/probe"),
            None::<&serde_json::Value>,
        )
        .await
    }

    pub async fn acp_sessions(&self) -> Result<Vec<acp::SessionSummary>> {
        self.acp_sessions_with_archived(false).await
    }

    pub async fn acp_sessions_with_archived(
        &self,
        include_archived: bool,
    ) -> Result<Vec<acp::SessionSummary>> {
        let path = if include_archived {
            "/acp/sessions?include_archived=true"
        } else {
            "/acp/sessions"
        };
        self.get(path).await
    }

    pub async fn acp_update_session(
        &self,
        id: &str,
        req: &acp::UpdateSessionRequest,
    ) -> Result<acp::SessionSummary> {
        self.request(
            reqwest::Method::PATCH,
            &format!("/acp/sessions/{id}"),
            Some(req),
        )
        .await
    }

    pub async fn acp_create_session(
        &self,
        req: &acp::CreateSessionRequest,
    ) -> Result<acp::SessionDetail> {
        self.request(reqwest::Method::POST, "/acp/sessions", Some(req))
            .await
    }

    pub async fn acp_session(&self, id: &str) -> Result<acp::SessionDetail> {
        self.get(&format!("/acp/sessions/{id}")).await
    }

    pub async fn acp_start_session(&self, id: &str) -> Result<acp::SessionDetail> {
        self.request(
            reqwest::Method::POST,
            &format!("/acp/sessions/{id}/start"),
            None::<&serde_json::Value>,
        )
        .await
    }

    pub async fn acp_set_config_option(
        &self,
        id: &str,
        req: &acp::SetConfigOptionRequest,
    ) -> Result<Vec<acp::ConfigOption>> {
        self.send(
            reqwest::Method::PUT,
            &format!("/acp/sessions/{id}/config"),
            Some(req),
        )
        .await
    }

    pub async fn acp_set_model(
        &self,
        id: &str,
        req: &acp::SetModelRequest,
    ) -> Result<acp::SessionModelsState> {
        self.send(
            reqwest::Method::PUT,
            &format!("/acp/sessions/{id}/model"),
            Some(req),
        )
        .await
    }

    pub async fn acp_submit_prompt(&self, id: &str, text: &str) -> Result<(String, bool)> {
        #[derive(serde::Deserialize)]
        struct Receipt {
            turn_id: String,
            queued: bool,
        }
        let body = serde_json::json!({ "text": text });
        let receipt: Receipt = self
            .request(
                reqwest::Method::POST,
                &format!("/acp/sessions/{id}/prompt"),
                Some(&body),
            )
            .await?;
        Ok((receipt.turn_id, receipt.queued))
    }

    pub async fn acp_send_prompt(&self, id: &str, text: &str) -> Result<()> {
        self.acp_submit_prompt(id, text).await.map(|_| ())
    }

    pub async fn acp_cancel_turn(&self, id: &str) -> Result<()> {
        let response = self
            .http
            .post(self.url(&format!("/acp/sessions/{id}/cancel")))
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(ClientError::Api {
                status: response.status().as_u16(),
                message: response.status().to_string(),
            });
        }
        Ok(())
    }

    pub async fn acp_stop_session(&self, id: &str) -> Result<acp::SessionSummary> {
        self.request(
            reqwest::Method::POST,
            &format!("/acp/sessions/{id}/stop"),
            None::<&serde_json::Value>,
        )
        .await
    }

    pub async fn acp_delete_session(&self, id: &str) -> Result<()> {
        let response = self
            .http
            .delete(self.url(&format!("/acp/sessions/{id}")))
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(ClientError::Api {
                status: response.status().as_u16(),
                message: response.status().to_string(),
            });
        }
        Ok(())
    }

    pub async fn acp_respond_permission(
        &self,
        session_id: &str,
        request_id: &str,
        decision: &acp::PermissionDecision,
    ) -> Result<()> {
        let response = self
            .http
            .post(self.url(&format!(
                "/acp/sessions/{session_id}/permissions/{request_id}"
            )))
            .json(decision)
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(ClientError::Api {
                status: response.status().as_u16(),
                message: response.status().to_string(),
            });
        }
        Ok(())
    }
}

/// Percent-encode a path segment so agent paths containing `/` survive
/// URL routing (the encoded `%2F` does not split segments).
pub fn encode_segment(value: &str) -> String {
    const RESERVED: &percent_encoding::AsciiSet = &percent_encoding::CONTROLS
        .add(b'/')
        .add(b'%')
        .add(b' ')
        .add(b'#')
        .add(b'?');
    percent_encoding::utf8_percent_encode(value, RESERVED).to_string()
}

/// The payload of one sequenced SSE frame, parsed. Shared by
/// [`EventPump`] and by one-shot consumers that drive the stream inline
/// (the headless gateway runner).
#[derive(Debug, Clone)]
#[allow(clippy::large_enum_variant)]
pub enum ParsedFrame {
    Acp(acp::AcpGatewayEvent),
    Wiki(wiki::service::WikiChange),
    Lag { missed: u64, resume_seq: u64 },
}

/// Parse one raw SSE event into `(seq, payload)`. Returns `None` for
/// keepalive comments and unsequenced / unknown frames.
pub fn parse_frame(event: &eventsource_stream::Event) -> Option<(u64, ParsedFrame)> {
    let seq = event.id.parse::<u64>().ok()?;
    let parsed = match event.event.as_str() {
        "wiki" => ParsedFrame::Wiki(serde_json::from_str(&event.data).ok()?),
        "acp" => ParsedFrame::Acp(serde_json::from_str(&event.data).ok()?),
        "lag" => {
            let lag: LagFrame = serde_json::from_str(&event.data).ok()?;
            ParsedFrame::Lag {
                missed: lag.missed,
                resume_seq: lag.resume_seq,
            }
        }
        _ => return None,
    };
    Some((seq, parsed))
}

/// The SSE consumer task. Spawn via [`EventPump::spawn`]; it forwards
/// deduplicated [`GatewayFrame`]s into an unbounded channel until the
/// daemon connection drops permanently (channel closed / fatal error),
/// reconnecting with `Last-Event-ID` on transient failures.
pub struct EventPump;

impl EventPump {
    /// Spawn the pump on the current runtime. `client` is consumed.
    pub fn spawn(
        client: GatewayClient,
        mut last_seq: u64,
        tx: tokio::sync::mpsc::UnboundedSender<GatewayFrame>,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut announced_disconnect = false;
            'outer: loop {
                let response = match client.connect_events(last_seq).await {
                    Ok(response) => response,
                    Err(error) => {
                        tracing::warn!(error = %error, "gateway event stream connect failed");
                        if !announced_disconnect {
                            let _ = tx.send(GatewayFrame::Disconnected);
                            announced_disconnect = true;
                        }
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        continue 'outer;
                    }
                };
                if announced_disconnect {
                    let _ = tx.send(GatewayFrame::Reconnected);
                    announced_disconnect = false;
                }

                let mut stream = response.bytes_stream().eventsource();
                loop {
                    match stream.next().await {
                        Some(Ok(event)) => {
                            let Some((seq, parsed)) = parse_frame(&event) else {
                                continue; // keepalive comments / unsequenced frames
                            };
                            if seq <= last_seq {
                                continue; // replay duplicate
                            }
                            let inner = match parsed {
                                ParsedFrame::Lag { missed, resume_seq } => {
                                    if tx.send(GatewayFrame::Lag { missed, resume_seq }).is_err() {
                                        return; // consumer gone
                                    }
                                    continue;
                                }
                                ParsedFrame::Wiki(change) => FrameInner::Wiki(change),
                                ParsedFrame::Acp(ev) => FrameInner::Acp(ev),
                            };
                            last_seq = seq;
                            if tx.send(GatewayFrame::Sequenced { seq, inner }).is_err() {
                                return; // consumer gone
                            }
                        }
                        Some(Err(error)) => {
                            tracing::warn!(error = %error, "gateway event stream error; reconnecting");
                            break;
                        }
                        None => {
                            tracing::warn!("gateway event stream ended; reconnecting");
                            break;
                        }
                    }
                }
                // Stream broke — reconnect from the last applied seq.
                if !announced_disconnect {
                    let _ = tx.send(GatewayFrame::Disconnected);
                    announced_disconnect = true;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_paths_survive_segment_encoding() {
        assert_eq!(encode_segment("/root/worker"), "%2Froot%2Fworker");
        assert_eq!(encode_segment("plain"), "plain");
    }
}
