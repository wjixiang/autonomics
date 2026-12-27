use async_trait::async_trait;
use bib_base::{
    Article, BibBase, SearchMode, SearchRequestV2,
    semantic_service::{SemanticConfig, bound::*},
};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use text_embedding::*;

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
            assert!(
                input
                    .text
                    .starts_with("Instruct: Given a scientific claim,")
            );
        }
        self.0.calls.fetch_add(1, Ordering::SeqCst);
        if self.0.pause.load(Ordering::SeqCst) {
            self.0.wait.notified().await;
        }
        let mut vector = vec![0.; 1024];
        vector[0] = 1.;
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
        grant.check(LibraryKind::Bibliography, purpose)?;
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
        include_annotations: false,
        include_fulltext: false,
        keep_legacy: false,
    }
}
fn query() -> SearchRequestV2 {
    SearchRequestV2 {
        mode: SearchMode::Hybrid,
        semantic_query: Some("xylophone".into()),
        page_size: 1,
        include_articles: true,
        ..Default::default()
    }
}
async fn ready(b: &BibBase) -> Status {
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let s = b.semantic_v2_status().await.unwrap();
            if s.phase == "ready" {
                return s;
            }
            if s.phase == "failed" || s.phase == "confirmation_required" {
                panic!("{} {:?}", s.phase, s.last_error);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap()
}
async fn action(b: &BibBase, rev: u64, action: Action) -> Status {
    b.maintain_semantic_v2(
        rev,
        Maintenance {
            action,
            confirm_legacy_origin: None,
        },
    )
    .await
    .unwrap()
}
async fn activate(b: &BibBase) -> Status {
    let p = b.plan_semantic_v2(selection()).await.unwrap();
    b.commit_semantic_v2(p.revision, Commit { plan_id: p.plan_id })
        .await
        .unwrap();
    ready(b).await
}
#[tokio::test]
async fn managed_cutover_preserves_evidence_and_fences_old_cursors() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("bib.db").to_str().unwrap().to_owned();
    let driver = Arc::new(Driver::default());
    let b = BibBase::open_with_embedding_resolver(&path, driver.clone())
        .await
        .unwrap();
    let mut a = Article::new("a", "A");
    a.abstract_text = Some("单细胞研究。".repeat(130));
    b.upsert_article(&a).await.unwrap();
    let p = b.plan_semantic_v2(selection()).await.unwrap();
    assert_eq!(driver.docs.load(Ordering::SeqCst), 0);
    b.upsert_article(&Article::new("b", "B")).await.unwrap();
    assert!(
        b.commit_semantic_v2(0, Commit { plan_id: p.plan_id })
            .await
            .is_err()
    );
    let first = activate(&b).await;
    assert!(first.indexed_chunks > 2);
    assert!(!b.semantic_search_status().unwrap().config.enabled);
    assert!(
        b.configure_semantic_search(SemanticConfig::default())
            .await
            .is_err()
    );
    let page = b.search_v2(query()).await.unwrap();
    assert_eq!(page.total, 2);
    let hit = &page.hits[0];
    let evidence = page.retrieval.as_ref().unwrap().hits[&hit.article_id]
        .semantic_evidence
        .as_ref()
        .unwrap();
    assert!(!evidence.snippet.is_empty());
    let mut old = query();
    old.cursor = Some(page.next_cursor.unwrap());
    let next = activate(&b).await;
    assert_ne!(first.generation, next.generation);
    assert!(b.search_v2(old).await.is_err());
    action(&b, next.revision, Action::Rollback).await;
    let roll = ready(&b).await;
    assert_eq!(roll.active.unwrap().id, first.active.unwrap().id);
    let prior = driver.docs.load(Ordering::SeqCst);
    drop(b);
    let other = BibBase::open_with_embedding_resolver(&path, Arc::new(Driver::default()))
        .await
        .unwrap();
    assert_eq!(
        other.semantic_v2_status().await.unwrap().phase,
        "confirmation_required"
    );
    assert!(other.search_v2(query()).await.is_err());
    drop(other);
    let b = BibBase::open_with_embedding_resolver(&path, driver.clone())
        .await
        .unwrap();
    let restored = ready(&b).await;
    assert_eq!(prior, driver.docs.load(Ordering::SeqCst));
    let stop = action(&b, restored.revision, Action::Disable).await;
    assert!(b.search_v2(query()).await.is_err());
    assert_eq!(
        action(&b, stop.revision, Action::Purge).await.phase,
        "unbound"
    );
    b.configure_semantic_search(SemanticConfig::default())
        .await
        .unwrap();
}

async fn wait_for_call(calls: &AtomicUsize) {
    tokio::time::timeout(Duration::from_secs(60), async {
        while calls.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn interruption_edit_and_revocation() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("bib.db");
    let driver = Arc::new(Driver::default());
    driver.pause.store(true, Ordering::SeqCst);
    let b = BibBase::open_with_embedding_resolver(path.to_str().unwrap(), driver.clone())
        .await
        .unwrap();
    b.upsert_article(&Article::new("a", "Initial"))
        .await
        .unwrap();
    let plan = b.plan_semantic_v2(selection()).await.unwrap();
    let build = b
        .commit_semantic_v2(
            plan.revision,
            Commit {
                plan_id: plan.plan_id,
            },
        )
        .await
        .unwrap();
    wait_for_call(&driver.docs).await;
    let paused = action(&b, build.revision, Action::Pause).await;
    assert_eq!(paused.phase, "paused");
    assert!(
        b.maintain_semantic_v2(
            build.revision,
            Maintenance {
                action: Action::Resume,
                confirm_legacy_origin: None
            }
        )
        .await
        .is_err()
    );
    let stopped = action(&b, paused.revision, Action::CancelBuild).await;
    assert!(!stopped.enabled);
    driver.docs.store(0, Ordering::SeqCst);
    action(&b, stopped.revision, Action::Resume).await;
    wait_for_call(&driver.docs).await;
    b.upsert_article(&Article::new("b", "Concurrent edit"))
        .await
        .unwrap();
    driver.pause.store(false, Ordering::SeqCst);
    driver.blocked.notify_one();
    let built = ready(&b).await;
    assert_eq!(built.indexed_chunks, 2);
    driver.pause.store(true, Ordering::SeqCst);
    let pending = b.search_v2(query());
    tokio::pin!(pending);
    tokio::select! {
        _=wait_for_call(&driver.queries)=>{},
        _=&mut pending=>panic!("query did not wait"),
    }
    action(&b, built.revision, Action::Disable).await;
    assert!(
        tokio::time::timeout(Duration::from_secs(5), pending)
            .await
            .unwrap()
            .is_err()
    );
}

#[tokio::test]
async fn migration_requires_confirmation_to_restore_ollama() {
    let tmp = tempfile::tempdir().unwrap();
    let driver = Arc::new(Driver::default());
    let b = BibBase::open_with_embedding_resolver(
        tmp.path().join("bib.db").to_str().unwrap(),
        driver.clone(),
    )
    .await
    .unwrap();
    b.upsert_article(&Article::new("a", "A")).await.unwrap();
    let legacy = SemanticConfig {
        enabled: true,
        origin: "http://127.0.0.1:1".into(),
        model_digest: "a".repeat(64),
        ..Default::default()
    };
    b.configure_semantic_search(legacy.clone()).await.unwrap();
    let plan = b.plan_semantic_v2(selection()).await.unwrap();
    assert_eq!(plan.legacy_origin.as_ref(), Some(&legacy.origin));
    assert_eq!(driver.docs.load(Ordering::SeqCst), 0);
    b.commit_semantic_v2(
        plan.revision,
        Commit {
            plan_id: plan.plan_id,
        },
    )
    .await
    .unwrap();
    assert!(!b.semantic_search_status().unwrap().config.enabled);
    let built = ready(&b).await;
    let rollback = |origin| Maintenance {
        action: Action::Rollback,
        confirm_legacy_origin: origin,
    };
    assert!(
        b.maintain_semantic_v2(built.revision, rollback(None))
            .await
            .is_err()
    );
    let previous = b
        .maintain_semantic_v2(built.revision, rollback(Some(legacy.origin.clone())))
        .await
        .unwrap();
    assert_eq!(previous.phase, "unbound");
    assert_eq!(b.semantic_search_status().unwrap().config, legacy);
}

// Use the test executable as a disposable host. The parent kills it while a
// candidate is embedding, or immediately after the new head becomes visible.
#[tokio::test]
async fn recover_after_process_kill() {
    const ROOT: &str = "BIB_MANAGED_TEST_CHILD";
    if let Some(dir) = std::env::var_os(ROOT) {
        let root = std::path::PathBuf::from(dir);
        let driver = Arc::new(Driver::default());
        let b = BibBase::open_with_embedding_resolver(
            root.join("bib.db").to_str().unwrap(),
            driver.clone(),
        )
        .await
        .unwrap();
        b.upsert_article(&Article::new("a", "Survives restart"))
            .await
            .unwrap();
        let initial = activate(&b).await;
        driver.docs.store(0, Ordering::SeqCst);
        driver.pause.store(true, Ordering::SeqCst);
        let candidate = action(&b, initial.revision, Action::Rebuild).await;
        let target = candidate.target.unwrap().id;
        wait_for_call(&driver.docs).await;
        if std::env::var_os("BIB_MANAGED_AFTER").is_some() {
            driver.pause.store(false, Ordering::SeqCst);
            driver.blocked.notify_one();
            ready(&b).await;
        }
        std::fs::write(
            root.join("approvals"),
            serde_json::to_vec(&*driver.approvals.lock().unwrap()).unwrap(),
        )
        .unwrap();
        std::fs::write(root.join("target"), target).unwrap();
        std::future::pending::<()>().await;
    }
    for after in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", "recover_after_process_kill", "--nocapture"])
            .env(ROOT, root);
        if after {
            cmd.env("BIB_MANAGED_AFTER", "1");
        }
        let mut child = cmd.spawn().unwrap();
        let started = std::time::Instant::now();
        while !root.join("target").exists() {
            assert!(child.try_wait().unwrap().is_none());
            if started.elapsed() > Duration::from_secs(90) {
                child.kill().unwrap();
                child.wait().unwrap();
                panic!("child did not reach checkpoint");
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        child.kill().unwrap();
        child.wait().unwrap();
        let driver = Arc::new(Driver::default());
        *driver.approvals.lock().unwrap() =
            serde_json::from_slice(&std::fs::read(root.join("approvals")).unwrap()).unwrap();
        let b = BibBase::open_with_embedding_resolver(
            root.join("bib.db").to_str().unwrap(),
            driver.clone(),
        )
        .await
        .unwrap();
        let status = ready(&b).await;
        assert_eq!(
            status.active.unwrap().id,
            std::fs::read_to_string(root.join("target")).unwrap()
        );
        assert!(status.rollback.is_some());
        assert_eq!(b.search_v2(query()).await.unwrap().total, 1);
        if after {
            assert_eq!(driver.docs.load(Ordering::SeqCst), 0);
        }
    }
}
