use async_trait::async_trait;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use text_embedding::*;
use uuid::Uuid;
use wiki::{
    cells::{CellBodyEdit, CellInput},
    semantic::*,
    service::{WikiHandle, start},
    storage::{turso_wiki_storage::TursoWikiStorage, types::KnowledgeEntryData},
};

#[derive(Default)]
struct Driver {
    approvals: Mutex<HashMap<String, Vec<String>>>,
    docs: Arc<AtomicUsize>,
    queries: Arc<AtomicUsize>,
    blocked: Arc<tokio::sync::Notify>,
    pause: Arc<std::sync::atomic::AtomicBool>,
}
struct Model(Arc<DriverData>);
struct DriverData {
    calls: Arc<AtomicUsize>,
    wait: Arc<tokio::sync::Notify>,
    pause: Arc<std::sync::atomic::AtomicBool>,
    purpose: Purpose,
}
#[async_trait]
impl TextEmbedder for Model {
    fn signature(&self) -> String {
        "test-space".into()
    }
    async fn embed(&self, input: &EmbeddingInput) -> provider::error::Result<EmbeddingOutput> {
        assert!(input.text.len() < 512);
        if self.0.purpose == Purpose::Query {
            assert!(input.text.starts_with("Instruct: Given a question,"));
        }
        self.0.calls.fetch_add(1, Ordering::SeqCst);
        if self.0.pause.load(Ordering::SeqCst) {
            self.0.wait.notified().await;
        }
        let mut vector = vec![0.; 1024];
        vector[usize::from(input.text.contains("marker"))] = 1.;
        Ok(EmbeddingOutput::new(self.signature(), vector))
    }
}
#[async_trait]
impl EmbeddingResolver for Driver {
    fn describe(
        &self,
        _: &ProfileRef,
    ) -> std::result::Result<(String, usize, usize), ResolveError> {
        Ok(("test-space".into(), 1024, 512))
    }
    fn approvals(&self, scope: &str) -> std::result::Result<Vec<String>, ResolveError> {
        Ok(self
            .approvals
            .lock()
            .unwrap()
            .get(scope)
            .cloned()
            .unwrap_or_default())
    }
    fn set_approvals(
        &self,
        scope: &str,
        values: &[String],
    ) -> std::result::Result<(), ResolveError> {
        self.approvals
            .lock()
            .unwrap()
            .insert(scope.into(), values.to_vec());
        Ok(())
    }
    async fn resolve(
        &self,
        grant: &EmbeddingGrant,
        purpose: Purpose,
    ) -> std::result::Result<ResolvedEmbedding, ResolveError> {
        grant.check(LibraryKind::Wiki, purpose)?;
        Ok(ResolvedEmbedding {
            provider: Arc::new(Model(Arc::new(DriverData {
                calls: if purpose == Purpose::Index {
                    self.docs.clone()
                } else {
                    self.queries.clone()
                },
                wait: self.blocked.clone(),
                pause: self.pause.clone(),
                purpose,
            }))),
            dimensions: 1024,
            max_input_tokens: 512,
        })
    }
}
fn selection() -> Selection {
    Selection {
        profile: ProfileRef {
            id: "local".into(),
            version: "v1".into(),
        },
        include_md: true,
        include_notes: true,
    }
}
fn search() -> Search {
    serde_json::from_value(serde_json::json!({"query":"marker","mode":"hybrid"})).unwrap()
}
fn entry(id: Uuid, title: &str) -> KnowledgeEntryData {
    KnowledgeEntryData {
        id: id.to_string(),
        title: title.into(),
        content: String::new(),
        tags: vec!["science".into(), title.into()],
        alias: vec![],
        ctime: 1,
        mtime: 2,
    }
}
fn cell(kind: &str, body: &str) -> CellInput {
    CellInput {
        id: None,
        kind: kind.into(),
        content: body.into(),
        stored: false,
        layout: Default::default(),
    }
}
async fn open(path: &str, d: Arc<Driver>) -> WikiHandle {
    start(Arc::new(TursoWikiStorage::open(path).await.unwrap())).with_embedding_resolver(d)
}
async fn ready(h: &WikiHandle) -> Status {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let s = h.semantic_status().await.unwrap();
            if s.phase == "ready" {
                return s;
            }
            assert!(s.phase != "failed", "{:?}", s.last_error);
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap()
}
async fn enable(h: &WikiHandle) -> Status {
    let p = h.plan_semantic(selection()).await.unwrap();
    h.commit_semantic(p.revision, Commit { plan_id: p.plan_id })
        .await
        .unwrap()
}
#[tokio::test]
async fn shared_cell_recycle_filter_restart_and_purge() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("wiki.db");
    let path = path.to_str().unwrap();
    let d = Arc::new(Driver::default());
    let h = open(path, d.clone()).await;
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    h.create_entry_with_cells(entry(a, "Alpha"), vec![cell("md", "中文 marker")])
        .await
        .unwrap();
    let shared = h.list_cells(a).await.unwrap()[0].id.clone();
    let plan = h.plan_semantic(selection()).await.unwrap();
    h.create_entry(entry(b, "Beta")).await.unwrap();
    h.reference_cell(b, shared.clone()).await.unwrap();
    assert!(
        h.commit_semantic(
            plan.revision,
            Commit {
                plan_id: plan.plan_id
            }
        )
        .await
        .is_err()
    );
    assert_eq!(d.docs.load(Ordering::SeqCst), 0);
    enable(&h).await;
    let s = ready(&h).await;
    assert_eq!(s.indexed_chunks, 4);
    let mut req = search();
    req.tags = vec!["science".into(), "Beta".into()];
    let page = h.search_v2(req).await.unwrap();
    assert_eq!(page.hits.len(), 1);
    assert_eq!(page.hits[0].entry_id, b.to_string());
    assert_eq!(
        page.hits[0].evidence.as_ref().unwrap().cell_id.as_ref(),
        Some(&shared)
    );
    let mut req = search();
    req.until = Some(0);
    assert!(h.search_v2(req).await.unwrap().hits.is_empty());
    h.edit_cell_body(
        shared,
        CellBodyEdit {
            kind: "md".into(),
            expected_body: "中文 marker".into(),
            body: "edited marker".into(),
        },
    )
    .await
    .unwrap();
    ready(&h).await;
    let page = h.search_v2(search()).await.unwrap();
    assert_eq!(page.hits.len(), 2);
    assert!(
        page.hits
            .iter()
            .all(|x| x.evidence.as_ref().unwrap().snippet == "edited marker")
    );
    h.delete_entry(a).await.unwrap();
    ready(&h).await;
    assert_eq!(h.search_v2(search()).await.unwrap().hits.len(), 1);
    h.restore_entry(a).await.unwrap();
    ready(&h).await;
    assert_eq!(h.search_v2(search()).await.unwrap().hits.len(), 2);
    h.delete_entry(a).await.unwrap();
    h.purge_entry(a).await.unwrap();
    ready(&h).await;
    let calls = d.docs.load(Ordering::SeqCst);
    drop(h);
    let h = open(path, d.clone()).await;
    let s = ready(&h).await;
    assert_eq!(h.search_v2(search()).await.unwrap().hits.len(), 1);
    assert_eq!(calls, d.docs.load(Ordering::SeqCst));
    h.maintain_semantic(s.revision, Action::Rebuild)
        .await
        .unwrap();
    let rebuilt = ready(&h).await;
    assert_ne!(
        rebuilt.active.as_ref().unwrap().generation,
        s.active.as_ref().unwrap().generation
    );
    assert_eq!(calls, d.docs.load(Ordering::SeqCst));
    h.maintain_semantic(rebuilt.revision, Action::Rollback)
        .await
        .unwrap();
    let back = ready(&h).await;
    assert_eq!(
        back.active.unwrap().generation,
        s.active.unwrap().generation
    );
    let off = h
        .maintain_semantic(back.revision, Action::Disable)
        .await
        .unwrap();
    assert!(h.search_v2(search()).await.is_err());
    assert_eq!(
        h.maintain_semantic(off.revision, Action::Purge)
            .await
            .unwrap()
            .phase,
        "unbound"
    );
    assert!(h.get_entry(b).await.is_ok());
}
#[tokio::test]
async fn lexical_available_while_building_and_cancelled() {
    let tmp = tempfile::tempdir().unwrap();
    let d = Arc::new(Driver::default());
    let h = open(tmp.path().join("wiki.db").to_str().unwrap(), d.clone()).await;
    let mut e = entry(Uuid::new_v4(), "Alpha");
    e.content = "marker".into();
    h.create_entry(e).await.unwrap();
    d.pause.store(true, Ordering::SeqCst);
    let building = enable(&h).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while d.docs.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let mut req = search();
    req.fallback = Fallback::Lexical;
    assert!(h.search_v2(req).await.unwrap().effective_mode == Mode::Lexical);
    let paused = h
        .maintain_semantic(building.revision, Action::Pause)
        .await
        .unwrap();
    assert_eq!(paused.phase, "paused");
    d.pause.store(false, Ordering::SeqCst);
    h.maintain_semantic(paused.revision, Action::Resume)
        .await
        .unwrap();
    ready(&h).await;
    assert_eq!(
        h.search_v2(search()).await.unwrap().hits[0]
            .evidence
            .as_ref()
            .unwrap()
            .snippet,
        "marker"
    );
    let other = open(tmp.path().join("other.db").to_str().unwrap(), d.clone()).await;
    assert_eq!(other.semantic_status().await.unwrap().phase, "unbound");
    d.approvals.lock().unwrap().clear();
    let mut req = search();
    req.fallback = Fallback::Lexical;
    assert!(h.search_v2(req).await.is_err());
    assert_eq!(
        h.semantic_status().await.unwrap().phase,
        "confirmation_required"
    );
}

#[tokio::test]
async fn reorder_reuses_vectors_and_scope_removal_hides_notes() {
    let tmp = tempfile::tempdir().unwrap();
    let d = Arc::new(Driver::default());
    let h = open(tmp.path().join("wiki.db").to_str().unwrap(), d.clone()).await;
    let id = Uuid::new_v4();
    h.create_entry_with_cells(
        entry(id, "Alpha"),
        vec![cell("md", "plain"), cell("note", "marker")],
    )
    .await
    .unwrap();
    enable(&h).await;
    let first = ready(&h).await;
    assert_eq!(first.indexed_chunks, 3);
    let cells = h.list_cells(id).await.unwrap();
    let calls = d.docs.load(Ordering::SeqCst);
    let inputs = cells
        .iter()
        .rev()
        .map(|c| CellInput {
            id: Some(c.id.clone()),
            kind: c.kind.clone(),
            content: c.content.clone(),
            stored: false,
            layout: Default::default(),
        })
        .collect();
    let mtime = h.get_entry(id).await.unwrap().mtime;
    h.set_cells(id, inputs, mtime).await.unwrap();
    ready(&h).await;
    assert_eq!(d.docs.load(Ordering::SeqCst), calls);
    let page = h.search_v2(search()).await.unwrap();
    let ev = page.hits[0].evidence.as_ref().unwrap();
    assert_eq!(ev.cell_id.as_ref(), Some(&cells[1].id));
    assert_eq!(ev.position, h.list_cells(id).await.unwrap()[0].position);
    let p = h
        .plan_semantic(Selection {
            include_notes: false,
            ..selection()
        })
        .await
        .unwrap();
    h.commit_semantic(p.revision, Commit { plan_id: p.plan_id })
        .await
        .unwrap();
    let narrowed = ready(&h).await;
    assert_eq!(narrowed.indexed_chunks, 2);
    assert_ne!(
        h.search_v2(search()).await.unwrap().hits[0]
            .evidence
            .as_ref()
            .unwrap()
            .snippet,
        "marker"
    );
}

#[tokio::test]
async fn concurrent_edit_invalidates_the_old_batch() {
    let tmp = tempfile::tempdir().unwrap();
    let d = Arc::new(Driver::default());
    let h = open(tmp.path().join("wiki.db").to_str().unwrap(), d.clone()).await;
    let id = Uuid::new_v4();
    h.create_entry_with_cells(entry(id, "Alpha"), vec![cell("md", "old marker")])
        .await
        .unwrap();
    let shared = h.list_cells(id).await.unwrap()[0].id.clone();
    d.pause.store(true, Ordering::SeqCst);
    enable(&h).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while d.docs.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    h.edit_cell_body(
        shared,
        CellBodyEdit {
            kind: "md".into(),
            expected_body: "old marker".into(),
            body: "fresh marker".into(),
        },
    )
    .await
    .unwrap();
    d.pause.store(false, Ordering::SeqCst);
    d.blocked.notify_one();
    ready(&h).await;
    assert_eq!(
        h.search_v2(search()).await.unwrap().hits[0]
            .evidence
            .as_ref()
            .unwrap()
            .snippet,
        "fresh marker"
    );
}

#[tokio::test]
async fn inspect_and_requeue_one_entry() {
    let tmp = tempfile::tempdir().unwrap();
    let d = Arc::new(Driver::default());
    let h = open(tmp.path().join("wiki.db").to_str().unwrap(), d.clone()).await;
    let id = Uuid::new_v4();
    let other = Uuid::new_v4();
    h.create_entry_with_cells(
        entry(id, "甲"),
        vec![cell("md", "中文 marker"), cell("note", "批注")],
    )
    .await
    .unwrap();
    h.create_entry(entry(other, "乙")).await.unwrap();
    assert_eq!(h.entry_index(id).await.unwrap().phase, "unbound");
    assert!(h.reindex_entry(id, 0).await.is_err());
    enable(&h).await;
    let s = ready(&h).await;
    let view = h.entry_index(id).await.unwrap();
    assert_eq!(view.chunks.len(), 3);
    assert!(view.chunks.iter().all(|x| x.valid_vector));
    assert_eq!(view.chunks[0].text.as_deref(), Some("甲"));
    assert_eq!(view.chunks[1].text.as_deref(), Some("中文 marker"));
    assert_eq!(view.chunks[2].text.as_deref(), Some("批注"));
    assert!(h.reindex_entry(id, s.revision - 1).await.is_err());
    assert!(h.reindex_entry(Uuid::new_v4(), s.revision).await.is_err());
    h.reindex_entry(id, s.revision).await.unwrap();
    assert!(!h.entry_index(other).await.unwrap().pending);
    ready(&h).await;
    assert_eq!(h.entry_index(id).await.unwrap().chunks.len(), 3);
    d.approvals.lock().unwrap().clear();
    assert!(h.entry_index(id).await.unwrap().chunks.is_empty());
    assert!(h.reindex_entry(id, s.revision).await.is_err());
}
