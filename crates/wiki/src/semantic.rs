//! Opt-in, local semantic retrieval. The storage actor only journals changes.
//! Inference and vector reads use independent connections and never hold its lock.
use crate::{
    service::WikiHandle,
    storage::error::{Error, Result},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use text_embedding::{
    EmbeddingGrant, EmbeddingInput, EmbeddingResolver, LibraryKind, ProfileRef, Purpose,
    TextEmbedder,
};
use tokio::sync::{broadcast, watch};
use turso::{
    Connection, params,
    transaction::{Transaction, TransactionBehavior},
};
mod chunks;
mod entry;
mod query;
mod worker;
pub use entry::{EntryIndex, IndexedChunk};
pub use query::{Evidence, Fallback, Hit, Mode, Page, Search};

pub(crate) const SCHEMA:&str="
CREATE TABLE IF NOT EXISTS wiki_sem_state(id INTEGER PRIMARY KEY, seq INTEGER NOT NULL, revision INTEGER NOT NULL);
INSERT OR IGNORE INTO wiki_sem_state VALUES(1,0,0);
CREATE TABLE IF NOT EXISTS wiki_sem_generations(gen TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS wiki_sem_dirty(
 gen TEXT NOT NULL, entry TEXT NOT NULL, seq INTEGER NOT NULL, claim TEXT, expires INTEGER,
 PRIMARY KEY(gen,entry));
CREATE INDEX IF NOT EXISTS wiki_sem_work ON wiki_sem_dirty(gen,seq);
CREATE TABLE IF NOT EXISTS wiki_sem_vectors(
 space TEXT NOT NULL, hash TEXT NOT NULL, data BLOB NOT NULL, checksum TEXT NOT NULL,
 PRIMARY KEY(space,hash));
CREATE TABLE IF NOT EXISTS wiki_sem_chunks(
 gen TEXT NOT NULL, entry TEXT NOT NULL, cell TEXT NOT NULL, pos INTEGER NOT NULL,
 start INTEGER NOT NULL,end_byte INTEGER NOT NULL, source TEXT NOT NULL,
 space TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(gen,entry,cell,start));
CREATE INDEX IF NOT EXISTS wiki_sem_refs ON wiki_sem_chunks(space,hash);
CREATE INDEX IF NOT EXISTS wiki_sem_entry ON wiki_sem_chunks(entry);
";

pub(crate) async fn dirty(c: &Connection, id: &str) -> Result<()> {
    c.execute("UPDATE wiki_sem_state SET seq=seq+1 WHERE id=1", ())
        .await?;
    c.execute(
        "INSERT OR REPLACE INTO wiki_sem_dirty(gen,entry,seq)
        SELECT gen,?1,seq FROM wiki_sem_generations CROSS JOIN wiki_sem_state WHERE id=1",
        params![id],
    )
    .await?;
    Ok(())
}
pub(crate) async fn forget(c: &Connection, id: &str) -> Result<()> {
    dirty(c, id).await?;
    c.execute("DELETE FROM wiki_sem_dirty WHERE entry=?1", params![id])
        .await?;
    c.execute("DELETE FROM wiki_sem_chunks WHERE entry=?1", params![id])
        .await?;
    collect(c).await
}
async fn collect(c: &Connection) -> Result<()> {
    c.execute("DELETE FROM wiki_sem_vectors WHERE NOT EXISTS
        (SELECT 1 FROM wiki_sem_chunks x WHERE x.space=wiki_sem_vectors.space AND x.hash=wiki_sem_vectors.hash)",()).await?;
    Ok(())
}
fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn unavailable(e: impl ToString) -> Error {
    Error::Unknown(e.to_string())
}
fn invalid(e: &str) -> Error {
    Error::InvalidCellBody(e.into())
}
fn denied() -> Error {
    unavailable("authorization_required")
}
#[derive(Clone)]
pub struct Source {
    db: turso::Database,
    scope: String,
}
impl Source {
    pub(crate) fn new(db: turso::Database, path: &str) -> Self {
        let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.into());
        Self {
            db,
            scope: format!("wiki.{}", hash(path.as_os_str().as_encoded_bytes())),
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticSelection))]
pub struct Selection {
    pub profile: ProfileRef,
    #[serde(default = "yes")]
    pub include_md: bool,
    #[serde(default = "yes")]
    pub include_notes: bool,
}
fn yes() -> bool {
    true
}
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticSlot))]
pub struct Slot {
    pub generation: String,
    pub selection: Selection,
    pub space_id: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct Binding {
    library: String,
    revision: i64,
    enabled: bool,
    paused: bool,
    active: Option<Slot>,
    target: Option<Slot>,
    rollback: Option<Slot>,
}
impl Binding {
    fn key(&self) -> Result<String> {
        Ok(hash(serde_json::to_vec(self)?))
    }
    fn slots(&self) -> impl Iterator<Item = &Slot> {
        self.active.iter().chain(&self.target).chain(&self.rollback)
    }
    fn slot(&self) -> Result<&Slot> {
        self.target
            .as_ref()
            .or(self.active.as_ref())
            .ok_or(Error::Stale)
    }
}
#[derive(Clone, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticPlan))]
pub struct Plan {
    pub plan_id: String,
    pub revision: i64,
    pub source_seq: i64,
    pub expires_at_ms: i64,
    pub target: Slot,
    pub entries: i64,
    pub estimated_chunks: i64,
    pub vector_bytes: i64,
    #[serde(skip)]
    previous: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticCommit))]
pub struct Commit {
    pub plan_id: String,
}
#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticAction))]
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
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticMaintenance))]
pub struct Maintenance {
    pub action: Action,
}
#[derive(Serialize, Default)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticStatus))]
pub struct Status {
    pub revision: i64,
    pub source_seq: i64,
    pub phase: &'static str,
    pub authorized: bool,
    pub enabled: bool,
    pub active: Option<Slot>,
    pub target: Option<Slot>,
    pub rollback: Option<Slot>,
    pub pending_entries: i64,
    pub indexed_chunks: i64,
    pub total_entries: i64,
    pub last_error: Option<String>,
}
struct Host {
    source: Source,
    resolver: Arc<dyn EmbeddingResolver>,
    plan: Mutex<Option<Plan>>,
    error: Mutex<Option<(i64, String)>>,
    write: tokio::sync::Mutex<()>,
}
pub(crate) struct Managed {
    host: Arc<Host>,
    cancel: watch::Sender<()>,
}

async fn state(c: &Connection) -> Result<(i64, i64)> {
    let mut rows = c
        .query("SELECT seq,revision FROM wiki_sem_state WHERE id=1", ())
        .await?;
    let row = rows.next().await?.ok_or(Error::Stale)?;
    Ok((row.get(0)?, row.get(1)?))
}
async fn read(c: &Connection) -> Result<Option<Binding>> {
    let mut rows=c.query("SELECT fields_json,revision,enabled,library_id,authorization_generation,
        active_generation,target_generation,profile_id,profile_version FROM semantic_binding_v2 WHERE singleton=1",()).await?;
    let Some(row) = rows.next().await? else {
        return Ok(None);
    };
    let b: Binding = serde_json::from_str(&row.get::<String>(0)?)?;
    let profile = &b.slot()?.selection.profile;
    if b.revision != row.get::<i64>(1)?
        || i64::from(b.enabled) != row.get::<i64>(2)?
        || b.library != row.get::<String>(3)?
        || b.revision != row.get::<i64>(4)?
        || b.active.as_ref().map(|s| &s.generation) != row.get::<Option<String>>(5)?.as_ref()
        || b.target.as_ref().map(|s| &s.generation) != row.get::<Option<String>>(6)?.as_ref()
        || profile.id != row.get::<String>(7)?
        || profile.version != row.get::<String>(8)?
    {
        return Err(Error::Stale);
    }
    Ok(Some(b))
}
async fn count(c: &Connection, sql: &str, generation: &str) -> Result<i64> {
    let mut rows = c.query(sql, params![generation]).await?;
    Ok(rows.next().await?.ok_or(Error::Stale)?.get(0)?)
}
async fn pending(c: &Connection, s: &Slot) -> Result<i64> {
    count(
        c,
        "SELECT count(*) FROM wiki_sem_dirty WHERE gen=?1",
        &s.generation,
    )
    .await
}
impl Host {
    async fn conn(&self) -> Result<Connection> {
        let c = self.source.db.connect()?;
        c.pragma_update("busy_timeout", 5000).await?;
        Ok(c)
    }
    fn check(&self, b: &Binding) -> Result<()> {
        let allowed = self
            .resolver
            .approvals(&self.source.scope)
            .map_err(unavailable)?;
        if !allowed.contains(&b.key()?) {
            return Err(denied());
        }
        Ok(())
    }
    async fn current(&self, c: &Connection, b: &Binding) -> Result<()> {
        if !b.enabled
            || state(c).await?.1 != b.revision
            || read(c).await?.ok_or(Error::Stale)?.key()? != b.key()?
        {
            return Err(Error::Stale);
        }
        self.check(b)
    }
    async fn provider(
        &self,
        b: &Binding,
        s: &Slot,
        purpose: Purpose,
    ) -> Result<Arc<dyn TextEmbedder>> {
        let grant = EmbeddingGrant {
            kind: LibraryKind::Wiki,
            library_id: b.library.clone(),
            profile: s.selection.profile.clone(),
            authorization_generation: b.revision as u64,
            allow_index: purpose == Purpose::Index,
            allow_query: purpose == Purpose::Query,
        };
        let p = self
            .resolver
            .resolve(&grant, purpose)
            .await
            .map_err(|e| match e {
                text_embedding::ResolveError::Denied => denied(),
                text_embedding::ResolveError::ModelMissing => unavailable("model_missing"),
                _ => unavailable(e),
            })?;
        if p.dimensions != 1024 || p.max_input_tokens != 512 || p.provider.signature() != s.space_id
        {
            return Err(unavailable("model_identity_mismatch"));
        }
        Ok(p.provider)
    }
    fn last_error(&self, revision: i64) -> Option<String> {
        self.error
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(v, _)| *v == revision)
            .map(|(_, e)| e.clone())
    }
    fn phase(
        &self,
        b: &Binding,
        authorized: bool,
        pending: bool,
    ) -> (&'static str, Option<String>) {
        let last_error = self.last_error(b.revision);
        let phase = if !authorized {
            "confirmation_required"
        } else if !b.enabled {
            "disabled"
        } else if b.paused {
            "paused"
        } else if last_error.is_some() {
            "failed"
        } else if b.target.is_some() {
            "indexing"
        } else if pending {
            "catching_up"
        } else {
            "ready"
        };
        (phase, last_error)
    }
    async fn status(&self) -> Result<Status> {
        let c = self.conn().await?;
        let tx = Transaction::new_unchecked(&c, TransactionBehavior::Deferred).await?;
        let (source_seq, revision) = state(&c).await?;
        let mut out = Status {
            source_seq,
            revision,
            phase: "unbound",
            ..Default::default()
        };
        if let Some(b) = read(&c).await? {
            out.authorized = self.check(&b).is_ok() && b.revision == revision;
            out.enabled = b.enabled;
            let slot = b.slot()?;
            out.pending_entries = pending(&c, slot).await?;
            out.indexed_chunks = count(
                &c,
                "SELECT count(*) FROM wiki_sem_chunks WHERE gen=?1",
                &slot.generation,
            )
            .await?;
            let mut rows = c
                .query("SELECT count(*) FROM entries WHERE deleted_at IS NULL", ())
                .await?;
            out.total_entries = rows.next().await?.ok_or(Error::Stale)?.get(0)?;
            drop(rows);
            (out.phase, out.last_error) = self.phase(&b, out.authorized, out.pending_entries > 0);
            out.active = b.active;
            out.target = b.target;
            out.rollback = b.rollback;
        }
        tx.commit().await?;
        Ok(out)
    }
}
mod control;
