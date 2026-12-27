use autonomics_config::ConfigStore;
use bib_base::{
    Article, BibBase, SearchMode, SearchRequestV2,
    semantic_service::bound::{Commit, Selection},
};
use runtime::embedding_runtime::*;
use std::{
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};

async fn finished(host: &NativeRuntime) -> InstallJob {
    tokio::time::timeout(Duration::from_secs(240), async {
        loop {
            let j = host.status().job.unwrap();
            if j.finished() {
                return j;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "needs the PR1 Q8 package and compiled native sidecar"]
async fn harrier_search() {
    let assets = PathBuf::from(std::env::var_os("HARRIER_TEST_DIR").unwrap())
        .canonicalize()
        .unwrap();
    let tmp = tempfile::tempdir_in(&assets).unwrap();
    let inbox = tmp.path().join("inbox");
    std::fs::create_dir(&inbox).unwrap();
    for f in ["tokenizer.json", "harrier-q8_0.gguf"] {
        std::fs::hard_link(assets.join("package").join(f), inbox.join(f)).unwrap();
    }
    let exe = assets.join("worker").join(format!(
        "autonomics-embed-worker{}",
        std::env::consts::EXE_SUFFIX
    ));
    let manager = Arc::new(
        EmbeddingManager::new(Arc::new(ConfigStore::open_in_memory().unwrap()))
            .with_native(NativeRuntime::new(tmp.path().to_owned(), exe, None)),
    );
    let host = manager.native().unwrap();
    assert!(!manager.catalog().presets[0].installed);
    let now = Instant::now();
    host.install().unwrap();
    let result = finished(host).await;
    println!("installation {:?} {:?}", result, now.elapsed());
    assert_eq!(result.phase, "ready");
    assert_eq!(result.bytes, result.total);
    let b = BibBase::open_with_embedding_resolver(
        tmp.path().join("bib.db").to_str().unwrap(),
        manager.clone(),
    )
    .await
    .unwrap();
    let mut a = Article::new("rna", "Single-cell RNA sequencing");
    a.abstract_text = Some(
        "Single-cell transcriptomics identifies gene expression in individual immune cells. "
            .repeat(50),
    );
    b.upsert_article(&a).await.unwrap();
    b.upsert_article(&Article::new(
        "stars",
        "Stellar evolution and black holes in distant galaxies",
    ))
    .await
    .unwrap();
    let p = b
        .plan_semantic_v2(Selection {
            profile: manager.profiles().unwrap().default_profile,
            include_annotations: false,
            include_fulltext: false,
            keep_legacy: false,
        })
        .await
        .unwrap();
    b.commit_semantic_v2(p.revision, Commit { plan_id: p.plan_id })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(240), async {
        loop {
            let s = b.semantic_v2_status().await.unwrap();
            if s.phase == "ready" {
                assert!(s.indexed_chunks > 2);
                break;
            }
            assert_eq!(s.phase, "indexing", "{:?}", s.last_error);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let page = b
        .search_v2(SearchRequestV2 {
            mode: SearchMode::Hybrid,
            semantic_query: Some("如何测量单个免疫细胞的基因表达？".into()),
            include_articles: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(page.hits[0].article_id, "rna");
    assert!(
        page.retrieval.unwrap().hits["rna"]
            .semantic_evidence
            .is_some()
    );
}
