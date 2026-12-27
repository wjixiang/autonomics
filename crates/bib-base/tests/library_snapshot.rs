use bib_base::{BibBase, BibHttpOptions, BibShared, LiteratureFiles, NewAttachment, snapshot};
use bib_types::{Article, FileFormat, SearchRequestV2};
use std::{path::Path, sync::Arc};

async fn library(root: &Path) -> BibShared {
    let store = Arc::new(LiteratureFiles::new(root.join("literature")));
    let library = BibShared::open_with_storage(
        root.join("bib.db"),
        BibHttpOptions::default(),
        Some(store.clone()),
    )
    .await
    .unwrap();
    library
        .bib
        .upsert_article(&Article::new("paper", "Original synthetic report"))
        .await
        .unwrap();
    store
        .write_bytes(
            "local://literature/paper/report.txt",
            b"synthetic text".to_vec(),
        )
        .await
        .unwrap();
    let (_, checksum) = store
        .sha256("local://literature/paper/report.txt")
        .await
        .unwrap();
    library
        .bib
        .create_zotero_attachment(
            NewAttachment {
                article_id: "paper".into(),
                link_mode: 0,
                content_type: Some("text/plain".into()),
                path: Some("storage:report.txt".into()),
                title: Some("Source".into()),
                source_url: None,
                filename: Some("report.txt".into()),
                file_format: FileFormat::Txt,
                vfs_path: Some("local://literature/paper/report.txt".into()),
                storage_hash: Some(checksum),
                file_size: Some(14),
            },
            true,
        )
        .await
        .unwrap();
    library
}

#[tokio::test]
async fn online_snapshot_restores_verified_bytes_and_rebuilds_search() {
    let root = tempfile::tempdir().unwrap();
    let library = library(root.path()).await;
    let active = library.clone();
    let (backup, _) = tokio::join!(snapshot::create(&library), async move {
        for index in 0..10 {
            active
                .bib
                .upsert_article(&Article::new(
                    format!("item-{index}"),
                    "Concurrent addition",
                ))
                .await
                .unwrap();
            tokio::task::yield_now().await;
        }
    });
    let backup = backup.unwrap();
    assert!((1..=11).contains(&backup.articles));
    let verified = snapshot::verify(&library, backup.id).await.unwrap();
    assert_eq!(verified.manifest_sha256, backup.manifest_sha256);
    let restored = snapshot::restore(&library, backup.id, &verified.manifest_sha256)
        .await
        .unwrap();
    let opened = BibBase::open(restored.directory.join("bib.db").to_str().unwrap())
        .await
        .unwrap();
    assert_eq!(
        opened.list_all_articles().await.unwrap().len() as i64,
        backup.articles
    );
    assert_eq!(library.bib.list_all_articles().await.unwrap().len(), 11);
    let hits = opened
        .search_v2(SearchRequestV2 {
            query: "synthetic report".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(hits.hits.iter().any(|hit| hit.article_id == "paper"));
    let attachment = opened.zotero_attachments("paper").await.unwrap().remove(0);
    let restored_store = LiteratureFiles::new(restored.directory.join("literature"));
    let (size, digest) = restored_store
        .sha256(attachment.vfs_path.as_deref().unwrap())
        .await
        .unwrap();
    assert_eq!(size, 14);
    assert_eq!(Some(digest), attachment.storage_hash);

    assert!(
        snapshot::restore(&library, backup.id, &"0".repeat(64))
            .await
            .is_err()
    );
    std::fs::write(
        backup.directory.join("literature/paper/report.txt"),
        b"damaged",
    )
    .unwrap();
    assert!(snapshot::verify(&library, backup.id).await.is_err());
    assert!(
        snapshot::restore(&library, backup.id, &verified.manifest_sha256)
            .await
            .is_err()
    );
    assert_eq!(
        std::fs::read_dir(root.path().join("bibliography-restores"))
            .unwrap()
            .count(),
        1
    );
}

#[tokio::test]
async fn incomplete_snapshot_preserves_previous_backup_and_active_library() {
    let root = tempfile::tempdir().unwrap();
    let library = library(root.path()).await;
    let healthy = snapshot::create(&library).await.unwrap();
    let store = library.file_storage.as_ref().unwrap();
    store
        .delete("local://literature/paper/report.txt")
        .await
        .unwrap();
    assert!(!store.root().join("paper/report.txt").exists());
    assert_eq!(
        library.bib.zotero_attachments("paper").await.unwrap().len(),
        1
    );
    assert!(snapshot::create(&library).await.is_err());
    assert_eq!(
        snapshot::list(&library).await.unwrap().snapshots[0].id,
        healthy.id
    );
    assert_eq!(
        std::fs::read_dir(root.path().join("bibliography-backups"))
            .unwrap()
            .count(),
        1
    );
    let malformed = root
        .path()
        .join("bibliography-backups")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&malformed).unwrap();
    std::fs::write(malformed.join("manifest.json"), b"malformed").unwrap();
    let catalog = snapshot::list(&library).await.unwrap();
    assert_eq!(catalog.unavailable, 1);
    assert_eq!(catalog.snapshots[0].id, healthy.id);
    let restored = snapshot::restore(&library, healthy.id, &healthy.manifest_sha256)
        .await
        .unwrap();
    assert!(
        restored
            .directory
            .join("literature/paper/report.txt")
            .is_file()
    );
    assert!(library.bib.get_article("paper").await.unwrap().is_some());
}

#[cfg(unix)]
#[tokio::test]
async fn snapshot_accepts_a_state_directory_with_apostrophe() {
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("researcher's library");
    std::fs::create_dir(&state).unwrap();
    let library = library(&state).await;
    let backup = snapshot::create(&library).await.unwrap();
    assert!(backup.directory.starts_with(&state));
}

#[tokio::test]
async fn online_backup_waits_for_streamed_file_to_finish() {
    let root = tempfile::tempdir().unwrap();
    let library = library(root.path()).await;
    let files = library.file_storage.as_ref().unwrap();
    let mut writer = files
        .atomic_writer("local://literature/paper/report.txt")
        .await
        .unwrap();
    writer.write(&b"synthetic "[..]).await.unwrap();
    let lib = library.clone();
    let mut backup = tokio::spawn(async move { snapshot::create(&lib).await });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(50), &mut backup)
            .await
            .is_err()
    );
    writer.write(&b"text"[..]).await.unwrap();
    writer.commit().await.unwrap();
    let snapshot = backup.await.unwrap().unwrap();
    assert_eq!(
        std::fs::read(snapshot.directory.join("literature/paper/report.txt")).unwrap(),
        b"synthetic text"
    );
}

#[tokio::test]
async fn automatic_backup_retains_manual_copies_and_does_not_prune_after_failure() {
    let root = tempfile::tempdir().unwrap();
    let library = library(root.path()).await;
    let manual = snapshot::create(&library).await.unwrap();
    assert!(
        snapshot::run_due_schedule(&library)
            .await
            .unwrap()
            .is_none()
    );
    snapshot::configure_schedule(&library, Some(1), 1)
        .await
        .unwrap();
    let first = snapshot::run_due_schedule(&library).await.unwrap().unwrap();
    assert!(
        snapshot::run_due_schedule(&library)
            .await
            .unwrap()
            .is_none()
    );
    snapshot::configure_schedule(&library, Some(2), 1)
        .await
        .unwrap();
    let second = snapshot::run_due_schedule(&library).await.unwrap().unwrap();
    assert!(!first.directory.exists());
    assert!(second.directory.is_dir());
    assert!(manual.directory.is_dir());

    library
        .file_storage
        .as_ref()
        .unwrap()
        .delete("local://literature/paper/report.txt")
        .await
        .unwrap();
    snapshot::configure_schedule(&library, Some(3), 1)
        .await
        .unwrap();
    assert!(snapshot::run_due_schedule(&library).await.is_err());
    let status = snapshot::schedule(&library).await.unwrap();
    assert!(status.error.is_some());
    assert!(status.last_success.is_some());
    assert!(second.directory.is_dir());
    assert!(manual.directory.is_dir());
}

#[tokio::test]
#[ignore = "capacity qualification for 10,000 and 100,000 synthetic articles"]
async fn synthetic_snapshot_capacity() {
    for count in [10_000, 100_000] {
        let root = tempfile::tempdir().unwrap();
        let library = library(root.path()).await;
        let database = root.path().join("bib.db");
        let seed = turso::Builder::new_local(database.to_str().unwrap())
            .build()
            .await
            .unwrap();
        let conn = seed.connect().unwrap();
        let sequence = "WITH digits(i) AS (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)),
             seq(i) AS (SELECT 1 + a.i + 10*b.i + 100*c.i + 1000*d.i + 10000*e.i
                FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e)";
        conn.execute_batch(&format!(
            "{sequence}
             INSERT INTO articles(id,citekey,title,source)
                SELECT 'bench-'||i,'bench-'||i,'Synthetic report '||i,'manual' FROM seq WHERE i<={count};
             {sequence}
             INSERT INTO items(itemTypeID,dateAdded,dateModified,clientDateModified,key)
                SELECT (SELECT itemTypeID FROM itemTypes WHERE typeName='journalArticle'),
                    CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'bench-'||i FROM seq WHERE i<={count};
             INSERT INTO articleItems(article_id,itemID)
                SELECT key,itemID FROM items WHERE key LIKE 'bench-%';"
        )).await.unwrap();
        drop(conn);
        drop(seed);
        let start = std::time::Instant::now();
        let backup = snapshot::create(&library).await.unwrap();
        let backup_time = start.elapsed();
        let start = std::time::Instant::now();
        let restored = snapshot::restore(&library, backup.id, &backup.manifest_sha256)
            .await
            .unwrap();
        let restore_time = start.elapsed();
        let opened = BibBase::open(restored.directory.join("bib.db").to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(backup.articles, count + 1);
        assert_eq!(opened.article_count().await.unwrap(), count + 1);
        assert_eq!(
            opened
                .get_article(&format!("bench-{count}"))
                .await
                .unwrap()
                .unwrap()
                .title,
            format!("Synthetic report {count}")
        );
        assert_eq!(opened.zotero_attachments("paper").await.unwrap().len(), 1);
        eprintln!(
            "{count} synthetic articles: backup {backup_time:?}, restore {restore_time:?}, {} bytes",
            backup.bytes,
        );
    }
}

#[tokio::test]
async fn conflicted_merge_recovers_to_an_independent_copy() {
    let root = tempfile::tempdir().unwrap();
    let library = library(root.path()).await;
    library
        .bib
        .upsert_article(&Article::new("source", "Original source"))
        .await
        .unwrap();
    let mut expected = std::collections::HashMap::new();
    for id in ["paper", "source"] {
        let article = library.bib.get_article(id).await.unwrap().unwrap();
        expected.insert(id.to_owned(), bib_base::article_revision(&article));
    }
    library
        .bib
        .merge_library_articles("paper".into(), vec!["source".into()], expected)
        .await
        .unwrap();
    let mut edited = library.bib.get_article("paper").await.unwrap().unwrap();
    edited.title = "Post-merge edit".into();
    library
        .bib
        .update_article_checked(edited, None)
        .await
        .unwrap();
    let kind = bib_base::library_undo::UndoKind::Merge;
    let operation = library.bib.undo_entries(kind).await.unwrap().remove(0);
    assert!(library.bib.preview_undo(kind, &operation.id).await.is_err());
    let recovered = snapshot::recover_merge_copy(&library, &operation.id)
        .await
        .unwrap();
    let copy = BibBase::open(recovered.directory.join("bib.db").to_str().unwrap())
        .await
        .unwrap();
    assert_eq!(
        copy.get_article("source").await.unwrap().unwrap().title,
        "Original source"
    );
    assert_eq!(
        copy.get_article("paper").await.unwrap().unwrap().title,
        "Original synthetic report"
    );
    assert_eq!(
        library
            .bib
            .get_article("paper")
            .await
            .unwrap()
            .unwrap()
            .title,
        "Post-merge edit"
    );
    assert!(library.bib.get_article("source").await.unwrap().is_none());
}
