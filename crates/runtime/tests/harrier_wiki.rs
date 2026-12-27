use autonomics_config::ConfigStore;
use runtime::embedding_runtime::*;
use std::{
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use wiki::{
    cells::CellInput,
    semantic::{Commit, Selection},
    service::start,
    storage::{turso_wiki_storage::TursoWikiStorage, types::KnowledgeEntryData},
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
async fn harrier_wiki() {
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
    let wiki = start(Arc::new(
        TursoWikiStorage::open(tmp.path().join("wiki.db").to_str().unwrap())
            .await
            .unwrap(),
    ))
    .with_embedding_resolver(manager.clone());
    let mut ids = vec![];
    for (title, content) in [
        (
            "Lab notebook",
            "Single cell RNA sequencing measures gene expression in individual immune cells.",
        ),
        (
            "Stars",
            "Stellar evolution in distant galaxies and the formation of black holes.",
        ),
    ] {
        let id = uuid::Uuid::new_v4().to_string();
        ids.push(id.clone());
        wiki.create_entry_with_cells(
            KnowledgeEntryData {
                id,
                title: title.into(),
                content: String::new(),
                tags: vec![],
                alias: vec![],
                ctime: 1,
                mtime: 1,
            },
            vec![CellInput {
                id: None,
                kind: "md".into(),
                content: content.repeat(36),
                stored: false,
                layout: Default::default(),
            }],
        )
        .await
        .unwrap();
    }
    let plan = wiki
        .plan_semantic(Selection {
            profile: manager.profiles().unwrap().default_profile,
            include_md: true,
            include_notes: true,
        })
        .await
        .unwrap();
    wiki.commit_semantic(
        plan.revision,
        Commit {
            plan_id: plan.plan_id,
        },
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(240), async {
        loop {
            let s = wiki.semantic_status().await.unwrap();
            if s.phase == "ready" {
                assert!(s.indexed_chunks > 4);
                break;
            }
            assert_ne!(s.phase, "failed", "{:?}", s.last_error);
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    })
    .await
    .unwrap();
    let page = wiki
        .search_v2(
            serde_json::from_value(
                serde_json::json!({"mode":"hybrid","query":"如何测量单个免疫细胞的基因表达？"}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(page.hits[0].entry_id, ids[0]);
    assert!(page.hits[0].evidence.as_ref().unwrap().cell_id.is_some());
}
