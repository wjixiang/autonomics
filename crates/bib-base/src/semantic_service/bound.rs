//! Versioned local bibliography bindings. A copied database supplies data,
//! never authority: the host also pins the exact descriptor to the library path.
use super::*;
use crate::semantic_index::source_version;
use sha2::{Digest, Sha256};
use std::{path::PathBuf, sync::Mutex};
use text_embedding::{EmbeddingGrant, EmbeddingResolver, LibraryKind, ProfileRef, Purpose};
use turso::transaction::{Transaction, TransactionBehavior};
use utoipa::ToSchema;

mod control;
mod worker;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub profile: ProfileRef,
    #[serde(default)]
    pub include_annotations: bool,
    #[serde(default)]
    pub include_fulltext: bool,
    /// Explicitly permit the current v1 endpoint during the build only.
    #[serde(default)]
    pub keep_legacy: bool,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Slot {
    pub id: String,
    pub selection: Selection,
    pub space_id: String,
    pub dimensions: usize,
    pub max_input_tokens: usize,
}
impl Slot {
    fn profile(&self) -> SemanticProfile {
        SemanticProfile {
            dimensions: self.dimensions,
            include_annotations: self.selection.include_annotations,
            include_fulltext: self.selection.include_fulltext,
            chunk_chars: Some(8192),
            ..Default::default()
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Binding {
    library: String,
    revision: u64,
    enabled: bool,
    paused: bool,
    legacy_generation: String,
    legacy: Option<SemanticConfig>,
    active: Option<Slot>,
    target: Option<Slot>,
    rollback: Option<Slot>,
}
impl Binding {
    fn fingerprint(&self) -> Result<String> {
        digest(self)
    }
    fn grant(&self, slot: &Slot, purpose: Purpose) -> EmbeddingGrant {
        EmbeddingGrant {
            kind: LibraryKind::Bibliography,
            library_id: self.library.clone(),
            profile: slot.selection.profile.clone(),
            authorization_generation: self.revision,
            allow_query: purpose == Purpose::Query,
            allow_index: purpose == Purpose::Index,
        }
    }
    fn keep_legacy(&self) -> bool {
        self.enabled
            && self.active.is_none()
            && self
                .target
                .as_ref()
                .is_some_and(|t| t.selection.keep_legacy)
    }
}

#[derive(Clone, Serialize)]
pub struct Plan {
    pub plan_id: String,
    pub expires_at_ms: i64,
    pub revision: u64,
    pub source_revision: u64,
    pub documents: u64,
    pub estimated_chunks: u64,
    pub vector_bytes: u64,
    pub available_bytes: u64,
    pub legacy_origin: Option<String>,
    pub target: Slot,
    #[serde(skip)]
    original: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Commit {
    pub plan_id: String,
}

#[derive(Clone, Copy, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Pause,
    Resume,
    Retry,
    Rebuild,
    CancelBuild,
    Rollback,
    Disable,
    Purge,
}
#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Maintenance {
    pub action: Action,
    /// Required for rollback to any Ollama endpoint, including loopback.
    pub confirm_legacy_origin: Option<String>,
}

#[derive(Clone, Serialize, Default)]
pub struct Status {
    pub revision: u64,
    pub enabled: bool,
    pub phase: String,
    pub authorized: bool,
    pub active: Option<Slot>,
    pub target: Option<Slot>,
    pub rollback: Option<Slot>,
    pub rollback_origin: Option<String>,
    pub using_legacy: bool,
    pub indexed_chunks: usize,
    pub indexed_revision: Option<u64>,
    pub generation: Option<String>,
    pub progress: Option<SemanticProgress>,
    pub last_error: Option<String>,
}
#[derive(Default)]
struct Runtime {
    ready: Option<(String, Arc<SemanticSnapshot>)>,
    progress: Option<SemanticProgress>,
    error: Option<String>,
}

pub(crate) struct Bound {
    host: Arc<Host>,
    changes: watch::Sender<u64>,
}
struct Host {
    scope: String,
    root: PathBuf,
    db: turso::Database,
    resolver: Arc<dyn EmbeddingResolver>,
    controls: mpsc::Sender<Control>,
    plan: Mutex<Option<Plan>>,
    runtime: Mutex<Runtime>,
    serial: tokio::sync::Mutex<()>,
}

fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn digest(value: &impl Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(value)?)))
}
fn stale() -> Error {
    Error::SearchConflict("semantic binding or source changed; refresh /search/semantic/v2".into())
}
fn unavailable(reason: impl ToString) -> Error {
    Error::SemanticUnavailable(reason.to_string())
}
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl SemanticService {
    pub(crate) fn attach(&self, resolver: Arc<dyn EmbeddingResolver>) {
        let Some((db, path)) = &self.storage else {
            return;
        };
        self.bound.get_or_init(|| {
            let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.into());
            let scope = format!(
                "bib.{:x}",
                Sha256::digest(path.as_os_str().as_encoded_bytes())
            );
            let mut root = path.into_os_string();
            root.push(".semantic-v2");
            let host = Arc::new(Host {
                scope,
                root: root.into(),
                db: db.clone(),
                resolver,
                controls: self.controls.clone(),
                plan: Mutex::default(),
                runtime: Mutex::default(),
                serial: tokio::sync::Mutex::default(),
            });
            let (changes, rx) = watch::channel(0);
            tokio::spawn(worker::run(host.clone(), rx));
            Bound { host, changes }
        });
    }
}
impl crate::BibBase {
    fn managed(&self) -> Result<&Bound> {
        self.semantic
            .as_ref()
            .ok_or_else(|| invalid("semantic search requires the Tantivy engine"))?
            .bound
            .get()
            .ok_or_else(|| {
                unavailable("requires a persistent library and a host embedding resolver")
            })
    }
    pub async fn semantic_v2_status(&self) -> Result<Status> {
        self.managed()?.host.status().await
    }
    pub async fn plan_semantic_v2(&self, input: Selection) -> Result<Plan> {
        self.managed()?.host.plan(input).await
    }
    pub async fn commit_semantic_v2(&self, expected: u64, input: Commit) -> Result<Status> {
        self.managed()?
            .change(expected, control::Change::Commit(input))
            .await
    }
    pub async fn maintain_semantic_v2(&self, expected: u64, input: Maintenance) -> Result<Status> {
        self.managed()?
            .change(expected, control::Change::Maintain(input))
            .await
    }
}

async fn read(c: &Connection) -> Result<Option<Binding>> {
    let mut rows = match c
        .query(
            "SELECT fields_json, library_id, enabled, revision, authorization_generation,
                active_generation, target_generation, profile_id, profile_version
         FROM semantic_binding_v2 WHERE singleton=1",
            (),
        )
        .await
    {
        Ok(rows) => rows,
        Err(error) => {
            // v1 can be running during an upgrade. Only a genuinely absent
            // table means unbound. Never discard a malformed binding.
            let mut schema = c
                .query(
                    "SELECT 1 FROM sqlite_master WHERE name='semantic_binding_v2'",
                    (),
                )
                .await?;
            if schema.next().await?.is_none() {
                return Ok(None);
            }
            return Err(error.into());
        }
    };
    let Some(row) = rows.next().await? else {
        return Ok(None);
    };
    let b: Binding = serde_json::from_str(&row.get::<String>(0)?)
        .map_err(|_| unavailable("invalid managed binding"))?;
    let slot = b
        .target
        .as_ref()
        .or(b.active.as_ref())
        .or(b.rollback.as_ref())
        .ok_or_else(stale)?;
    if b.library != row.get::<String>(1)?
        || i64::from(b.enabled) != row.get::<i64>(2)?
        || b.revision as i64 != row.get::<i64>(3)?
        || b.revision as i64 != row.get::<i64>(4)?
        || b.active.as_ref().map(|s| s.id.clone()) != row.get::<Option<String>>(5)?
        || b.target.as_ref().map(|s| s.id.clone()) != row.get::<Option<String>>(6)?
        || slot.selection.profile.id != row.get::<String>(7)?
        || slot.selection.profile.version != row.get::<String>(8)?
    {
        return Err(stale());
    }
    Ok(Some(b))
}
pub(super) async fn ensure_unbound(c: &Connection) -> Result<()> {
    if read(c).await?.is_some() {
        return Err(Error::SearchConflict(
            "managed binding exists; use /search/semantic/v2".into(),
        ));
    }
    Ok(())
}
pub(super) async fn effective(
    c: &Connection,
    bound: Option<&Bound>,
) -> Result<Option<VersionedConfig>> {
    let mut config = read_configuration(c).await?;
    if let Some(v) = config.as_mut()
        && v.config.enabled
        && let Some(b) = read(c).await?
    {
        let allowed = b.keep_legacy()
            && b.legacy_generation == v.generation
            && b.legacy.as_ref() == Some(&v.config)
            && bound.is_some_and(|handle| handle.host.trusted(&b).unwrap_or(false));
        if !allowed {
            v.config.enabled = false;
            v.maintenance = None;
        }
    }
    Ok(config)
}
impl Host {
    async fn conn(&self) -> Result<Connection> {
        let c = self.db.connect()?;
        c.pragma_update("busy_timeout", 5000).await?;
        Ok(c)
    }
    fn trusted(&self, b: &Binding) -> Result<bool> {
        Ok(self
            .resolver
            .approvals(&self.scope)
            .map_err(unavailable)?
            .contains(&b.fingerprint()?))
    }
    async fn check(&self, c: &Connection, b: &Binding) -> Result<()> {
        if !self.trusted(b)? {
            return Err(unavailable("confirm this library on the current host"));
        }
        let v = read_configuration(c).await?.ok_or_else(stale)?;
        if v.generation != b.legacy_generation
            || v.config.enabled != b.keep_legacy()
            || (v.config.enabled && b.legacy.as_ref() != Some(&v.config))
        {
            return Err(stale());
        }
        Ok(())
    }
    async fn reload(&self) -> Result<()> {
        let (send, rx) = oneshot::channel();
        self.controls
            .send(Control::Reload(send))
            .await
            .map_err(|_| Error::ActorStopped)?;
        rx.await.map_err(|_| Error::ActorStopped)
    }
    async fn status(&self) -> Result<Status> {
        let c = self.conn().await?;
        let Some(b) = read(&c).await? else {
            return Ok(Status {
                phase: "unbound".into(),
                ..Default::default()
            });
        };
        let checked = self.check(&c, &b).await;
        let source = source_version(&c).await?;
        let fingerprint = b.fingerprint()?;
        let live = self.runtime.lock().unwrap();
        let ready = live
            .ready
            .as_ref()
            .filter(|(key, _)| key == &fingerprint && checked.is_ok() && b.enabled);
        let phase = if !b.enabled {
            "disabled"
        } else if checked.is_err() {
            "confirmation_required"
        } else if b.paused {
            "paused"
        } else if live.error.is_some() {
            "failed"
        } else if b.target.is_some()
            || ready.is_none_or(|(_, s)| s.revision != source.0 || s.token != source.1)
        {
            "indexing"
        } else {
            "ready"
        };
        Ok(Status {
            revision: b.revision,
            enabled: b.enabled,
            phase: phase.into(),
            authorized: checked.is_ok(),
            using_legacy: b.keep_legacy() && checked.is_ok(),
            active: b.active,
            target: b.target,
            rollback: b.rollback,
            rollback_origin: b.legacy.map(|v| v.origin),
            indexed_chunks: ready.map_or(0, |(_, s)| s.chunks.len()),
            indexed_revision: ready.map(|(_, s)| s.revision),
            generation: ready.map(|(_, s)| s.generation.clone()),
            progress: live.progress.clone(),
            last_error: checked
                .err()
                .map(|e| e.to_string())
                .or_else(|| live.error.clone()),
        })
    }
}
