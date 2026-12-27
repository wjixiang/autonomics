use bib_base::{BibBase, NewAttachment, article_revision};
use bib_types::{AddedBy, AnnotationKind, Article, ArticleRole, Collection, Identifier};
use std::collections::HashMap;

#[tokio::test]
async fn import_is_atomic_idempotent_and_never_overwrites() {
    let bib = BibBase::open_in_memory().await.unwrap();
    let mut a = Article::new("import-a", "Original");
    a.identifiers.push(Identifier::doi("10.1234/a"));
    let first = bib
        .import_library_records(vec![a.clone()], None)
        .await
        .unwrap();
    assert_eq!(first.imported_ids, vec!["import-a"]);
    let mut changed = a.clone();
    changed.title = "Should not overwrite".into();
    changed.id = "different-id".into();
    let second = bib
        .import_library_records(vec![changed], None)
        .await
        .unwrap();
    assert_eq!(second.skipped_ids, vec!["import-a"]);
    assert_eq!(
        bib.get_article("import-a").await.unwrap().unwrap().title,
        "Original"
    );
    assert!(
        bib.import_library_records(vec![Article::new("new", "New")], Some("missing".into()))
            .await
            .is_err()
    );
    assert!(bib.get_article("new").await.unwrap().is_none());
}
#[tokio::test]
async fn merge_preserves_attachment_keys_notes_membership_and_checks_revision() {
    let bib = BibBase::open_in_memory().await.unwrap();
    let mut target = Article::new("target", "Keep title");
    target.keywords = vec!["one".into()];
    let mut source = Article::new("source", "Other title");
    source.keywords = vec!["two".into()];
    source.abstract_text = Some("Selected source abstract".into());
    source
        .extra_fields
        .insert("publisher".into(), "Source Publisher".into());
    bib.upsert_articles(&[target.clone(), source.clone()])
        .await
        .unwrap();
    let collection = Collection::new("c", "Collection");
    bib.upsert_collection(&collection).await.unwrap();
    bib.add_to_collection("c", "source", ArticleRole::Referenced, AddedBy::User, None)
        .await
        .unwrap();
    let attachment = bib
        .create_zotero_attachment(
            NewAttachment {
                article_id: "source".into(),
                link_mode: 0,
                content_type: Some("text/plain".into()),
                path: Some("storage:notes.txt".into()),
                title: Some("Notes file".into()),
                source_url: None,
                filename: Some("notes.txt".into()),
                file_format: bib_types::FileFormat::Txt,
                vfs_path: Some("vfs:///bib/source/notes.txt".into()),
                storage_hash: None,
                file_size: Some(12),
            },
            true,
        )
        .await
        .unwrap();
    bib.record_attachment_extraction_failure(&attachment.key, "fixture has no extractor")
        .await
        .unwrap();
    let note = bib
        .add_annotation(
            "source",
            AnnotationKind::Comment,
            "Preserve note",
            None,
            None,
            None,
            Some(&attachment.key),
        )
        .await
        .unwrap();
    // The upsert assigns the citekey, so revisions must come from the
    // database records rather than the in-memory drafts.
    let mut expected = HashMap::from([
        (
            "target".into(),
            article_revision(&bib.get_article("target").await.unwrap().unwrap()),
        ),
        ("source".into(), "stale".into()),
    ]);
    assert!(
        bib.merge_library_articles("target".into(), vec!["source".into()], expected.clone())
            .await
            .is_err()
    );
    assert!(bib.get_article("source").await.unwrap().is_some());
    expected.insert(
        "source".into(),
        article_revision(&bib.get_article("source").await.unwrap().unwrap()),
    );
    let mut chosen = target.clone();
    chosen.abstract_text = source.abstract_text.clone();
    let merged = bib
        .merge_library_articles_with_metadata(
            "target".into(),
            vec!["source".into()],
            expected,
            Some(chosen),
        )
        .await
        .unwrap();
    assert_eq!(merged.title, "Keep title");
    assert_eq!(
        merged.abstract_text.as_deref(),
        Some("Selected source abstract")
    );
    assert_eq!(
        merged.extra_fields.get("publisher").map(String::as_str),
        Some("Source Publisher")
    );
    assert_eq!(merged.keywords, vec!["one", "two"]);
    assert!(bib.get_article("source").await.unwrap().is_none());
    assert_eq!(
        bib.zotero_attachments("target").await.unwrap()[0].key,
        attachment.key
    );
    assert_eq!(
        bib.list_annotations("target", None).await.unwrap()[0].id,
        note.id
    );
    let collection = bib.get_collection("c").await.unwrap().unwrap();
    assert!(collection.article_ids.contains(&"target".into()));
    assert!(!collection.article_ids.contains(&"source".into()));
}

#[tokio::test]
async fn imports_preserve_case_sensitive_other_ids_and_reject_ambiguous_identity() {
    let bib = BibBase::open_in_memory().await.unwrap();
    let mut upper = Article::new("upper", "Upper path");
    upper.identifiers.push(Identifier::new(
        bib_types::IdKind::Other,
        "https://example.org/Paper",
    ));
    let mut lower = Article::new("lower", "Lower path");
    lower.identifiers.push(Identifier::new(
        bib_types::IdKind::Other,
        "https://example.org/paper",
    ));
    let result = bib
        .import_library_records(vec![upper, lower], None)
        .await
        .unwrap();
    assert_eq!(result.imported_ids.len(), 2);
    let mut a = Article::new("doi-owner", "DOI owner");
    a.identifiers
        .push(Identifier::doi("https://doi.org/10.1234/ABC"));
    let mut b = Article::new("pmid-owner", "PMID owner");
    b.identifiers.push(Identifier::pmid("12345"));
    bib.upsert_articles(&[a, b]).await.unwrap();
    let mut incoming = Article::new("incoming", "Conflicting identities");
    incoming.identifiers = vec![Identifier::doi("10.1234/abc"), Identifier::pmid("12345")];
    assert!(
        bib.import_library_records(vec![incoming], None)
            .await
            .is_err()
    );
    assert!(bib.get_article("incoming").await.unwrap().is_none());
}

#[tokio::test]
async fn merge_override_cannot_replace_identity_and_attachment_changes_abort() {
    let bib = BibBase::open_in_memory().await.unwrap();
    let mut target = Article::new("target", "Target");
    target.identifiers.push(Identifier::doi("10.1234/target"));
    let source = Article::new("source", "Source");
    let mut third = Article::new("third", "Third");
    third.identifiers.push(Identifier::doi("10.1234/third"));
    bib.upsert_articles(&[target.clone(), source.clone(), third.clone()])
        .await
        .unwrap();
    let expected = HashMap::from([
        (
            "target".into(),
            article_revision(&bib.get_article("target").await.unwrap().unwrap()),
        ),
        (
            "source".into(),
            article_revision(&bib.get_article("source").await.unwrap().unwrap()),
        ),
    ]);
    let assets = bib
        .library_merge_asset_revisions(vec!["source".into()])
        .await
        .unwrap();
    let attachment = bib
        .create_zotero_attachment(
            NewAttachment {
                article_id: "source".into(),
                title: None,
                filename: None,
                content_type: None,
                file_format: bib_types::FileFormat::Txt,
                link_mode: 3,
                path: None,
                source_url: Some("https://example.org".into()),
                vfs_path: None,
                storage_hash: None,
                file_size: None,
            },
            false,
        )
        .await
        .unwrap();
    bib.record_attachment_extraction_failure(&attachment.key, "linked fixture")
        .await
        .unwrap();
    let mut metadata = third;
    metadata.title = "Selected title".into();
    metadata.year = Some(0);
    assert!(
        bib.merge_library_articles_checked(
            "target".into(),
            vec!["source".into()],
            expected.clone(),
            Some(metadata.clone()),
            Some(assets.clone())
        )
        .await
        .is_err()
    );
    metadata.year = Some(2024);
    assert!(
        bib.merge_library_articles_checked(
            "target".into(),
            vec!["source".into()],
            expected.clone(),
            Some(metadata.clone()),
            Some(assets)
        )
        .await
        .is_err()
    );
    assert!(bib.get_article("source").await.unwrap().is_some());
    let merged = bib
        .merge_library_articles_with_metadata(
            "target".into(),
            vec!["source".into()],
            expected,
            Some(metadata),
        )
        .await
        .unwrap();
    assert_eq!(merged.id, "target");
    assert_eq!(merged.title, "Selected title");
    assert_eq!(merged.doi(), Some("10.1234/target"));
}

#[tokio::test]
async fn historical_links_follow_chained_merges_without_reusing_retired_keys() {
    let bib = BibBase::open_in_memory().await.unwrap();
    for id in ["a", "b", "c"] {
        let mut article = Article::new(id, id);
        article.citekey = Some(format!("Smith2020{id}"));
        bib.upsert_articles(&[article]).await.unwrap();
    }
    for (source, target) in [("a", "b"), ("b", "c")] {
        let mut expected = HashMap::new();
        for id in [source, target] {
            expected.insert(
                id.into(),
                article_revision(&bib.get_article(id).await.unwrap().unwrap()),
            );
        }
        bib.merge_library_articles(target.into(), vec![source.into()], expected)
            .await
            .unwrap();
        assert_eq!(
            bib.find_by_citekey("Smith2020a").await.unwrap().unwrap().id,
            target
        );
    }
    assert!(bib.get_article("a").await.unwrap().is_none());
    let retried = bib
        .import_library_records(vec![Article::new("a", "a")], None)
        .await
        .unwrap();
    assert_eq!(retried.skipped_ids, vec!["c"]);
    assert_eq!(bib.active_redirects().await.unwrap()["b"], "c");
    assert_eq!(
        bib.citation_aliases("c").await.unwrap(),
        vec!["Smith2020a", "Smith2020b"]
    );
    assert_eq!(
        bib.find_by_citekeys(&["Smith2020a".into(), "Smith2020b".into()])
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        bib.resolve_article_link("a").await.unwrap().unwrap().id,
        "c"
    );
    bib.set_article_trash("c", true).await.unwrap();
    assert!(bib.find_by_citekey("Smith2020a").await.unwrap().is_none());
    assert!(bib.resolve_article_link("a").await.unwrap().is_none());
    bib.set_article_trash("c", false).await.unwrap();
    let mut imposter = Article::new("x", "Other");
    imposter.citekey = Some("Smith2020a".into());
    assert!(bib.upsert_articles(&[imposter]).await.is_err());
    bib.set_article_trash("c", true).await.unwrap();
    bib.erase_trashed_article("c").await.unwrap();
    bib.upsert_article(&Article::new("c", "Unrelated"))
        .await
        .unwrap();
    assert!(bib.find_by_citekey("Smith2020a").await.unwrap().is_none());
    assert!(bib.resolve_article_link("a").await.unwrap().is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn offline_snapshot_restores_turso_and_historical_links_to_a_new_directory() {
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("state");
    std::fs::create_dir_all(state.join("literature")).unwrap();
    std::fs::write(state.join("literature/file.pdf"), b"fixture").unwrap();
    let path = state.join("bib.db");
    {
        let bib = BibBase::open(path.to_str().unwrap()).await.unwrap();
        let mut source = Article::new("source", "Original");
        source.citekey = Some("OldKey".into());
        bib.upsert_articles(&[source, Article::new("target", "Target")])
            .await
            .unwrap();
        let file = bib
            .create_zotero_attachment(
                NewAttachment {
                    article_id: "source".into(),
                    link_mode: 0,
                    content_type: Some("application/pdf".into()),
                    path: Some("storage:file.pdf".into()),
                    title: Some("Original".into()),
                    source_url: None,
                    filename: Some("file.pdf".into()),
                    file_format: bib_types::FileFormat::Pdf,
                    vfs_path: Some("local://literature/file.pdf".into()),
                    storage_hash: Some(format!(
                        "{:x}",
                        <sha2::Sha256 as sha2::Digest>::digest(b"fixture")
                    )),
                    file_size: Some(7),
                },
                true,
            )
            .await
            .unwrap();
        bib.record_attachment_extraction_failure(&file.key, "fixture")
            .await
            .unwrap();
        bib.add_annotation_with_metadata(
            "source",
            AnnotationKind::Highlight,
            "quote",
            Some(1),
            None,
            None,
            Some(&file.key),
            Some("note".into()),
            vec!["source-key".into()],
        )
        .await
        .unwrap();
        let mut versions = HashMap::new();
        for id in ["source", "target"] {
            versions.insert(
                id.into(),
                article_revision(&bib.get_article(id).await.unwrap().unwrap()),
            );
        }
        bib.merge_library_articles("target".into(), vec!["source".into()], versions)
            .await
            .unwrap();
    }
    let run = |action: &str, src: &str, dst: &str| {
        std::process::Command::new("python3")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../scripts/bib_snapshot.py"
            ))
            .arg(action)
            .arg(root.path().join(src))
            .arg(root.path().join(dst))
            .output()
            .unwrap()
    };
    for (action, src, dst) in [("backup", "state", "copy"), ("restore", "copy", "new")] {
        let result = run(action, src, dst);
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    let restored = BibBase::open(root.path().join("new/bib.db").to_str().unwrap())
        .await
        .unwrap();
    assert_eq!(
        restored
            .find_by_citekey("OldKey")
            .await
            .unwrap()
            .unwrap()
            .id,
        "target"
    );
    assert_eq!(
        std::fs::read(root.path().join("new/literature/file.pdf")).unwrap(),
        b"fixture"
    );
    let result = restored
        .search_v2(bib_types::SearchRequestV2 {
            query: "Target".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(result.hits.iter().any(|hit| hit.article_id == "target"));
    let file = restored
        .zotero_attachments("target")
        .await
        .unwrap()
        .remove(0);
    let notes = restored
        .list_annotations("target", Some(&file.key))
        .await
        .unwrap();
    assert_eq!(notes[0].tags, vec!["source-key"]);
    assert_eq!(notes[0].comment, "note");
    assert_eq!(notes[0].page, Some(1));
    std::fs::write(root.path().join("copy/literature/file.pdf"), b"bad").unwrap();
    assert!(!run("restore", "copy", "damaged").status.success());
    assert!(!root.path().join("damaged").exists());
}

#[tokio::test]
async fn zotero_migration_progress_survives_reopen_and_rejects_changed_source() {
    use bib_base::zotero_migration::MigrationUpdate;
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("bib.db");
    let path = path.to_str().unwrap();
    let library = "test export";
    let original = "1".repeat(64);
    let changed = "2".repeat(64);
    let bib = BibBase::open(path).await.unwrap();
    let started = bib
        .update_zotero_migration(library.into(), original.clone(), MigrationUpdate::Start)
        .await
        .unwrap();
    let checkpoint = |generation, sequence, state: &str| MigrationUpdate::Checkpoint {
        generation,
        sequence,
        state: state.into(),
        payload: serde_json::json!({"mappings":[{"key":"A","target":"id-a"}]}),
    };
    bib.update_zotero_migration(
        library.into(),
        original.clone(),
        checkpoint(started.generation, 0, "paused"),
    )
    .await
    .unwrap();
    drop(bib);
    let bib = BibBase::open(path).await.unwrap();
    assert!(matches!(
        bib.update_zotero_migration(library.into(), changed.clone(), MigrationUpdate::Start)
            .await,
        Err(bib_base::Error::MetadataConflict(_))
    ));
    let journal = bib
        .zotero_migration_journal(library, 0)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(journal.state, "paused");
    assert_eq!(journal.checkpoints[0]["mappings"][0]["target"], "id-a");
    let resumed = bib
        .update_zotero_migration(library.into(), original.clone(), MigrationUpdate::Start)
        .await
        .unwrap();
    assert_eq!(resumed.generation, started.generation + 1);
    assert!(
        bib.update_zotero_migration(
            library.into(),
            original.clone(),
            checkpoint(started.generation, 1, "running")
        )
        .await
        .is_err()
    );
    bib.update_zotero_migration(
        library.into(),
        original,
        checkpoint(resumed.generation, 0, "complete"),
    )
    .await
    .unwrap();
    assert!(
        bib.update_zotero_migration(library.into(), changed, MigrationUpdate::Start)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn duplicate_index_backfills_and_tracks_edits_and_trash() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("bib.db");
    let path = path.to_str().unwrap();
    {
        let bib = BibBase::open(path).await.unwrap();
        bib.upsert_articles(&[
            Article::new("a", "A shared title"),
            Article::new("b", "A Shared Title!"),
        ])
        .await
        .unwrap();
    }
    {
        // Mimic a library without the duplicate index when upgraded.
        let db = turso::Builder::new_local(path).build().await.unwrap();
        let conn = db.connect().unwrap();
        conn.execute_batch("DELETE FROM duplicateKeys; DELETE FROM duplicateIndexVersion;")
            .await
            .unwrap();
    }
    let bib = BibBase::open(path).await.unwrap();
    assert_eq!(
        bib.duplicate_groups(false).await.unwrap()[0].1,
        vec!["a", "b"]
    );
    bib.set_article_trash("a", true).await.unwrap();
    assert!(bib.duplicate_groups(false).await.unwrap().is_empty());
    bib.set_article_trash("a", false).await.unwrap();
    assert_eq!(bib.duplicate_groups(false).await.unwrap().len(), 1);
    let mut article = bib.get_article("b").await.unwrap().unwrap();
    article.title = "Unique title".into();
    bib.update_article_checked(article, None).await.unwrap();
    assert!(bib.duplicate_groups(false).await.unwrap().is_empty());
}

#[tokio::test]
async fn zotero_batch_undo_keeps_reused_records_and_rejects_new_edits() {
    use bib_base::library_undo::UndoKind;
    let bib = BibBase::open_in_memory().await.unwrap();
    let mut existing = Article::new("existing", "Keep this title");
    existing
        .identifiers
        .push(Identifier::doi("10.1234/existing"));
    bib.upsert_article(&existing).await.unwrap();
    let mut reuse = existing.clone();
    reuse.id = "source-other".into();
    reuse.source = bib_types::ArticleSource::Zotero;
    let mut one = Article::new("first", "Synthetic paper");
    one.source = bib_types::ArticleSource::Zotero;
    let mut two = Article::new("second", "Another synthetic paper");
    two.source = bib_types::ArticleSource::Zotero;
    let result = bib
        .import_library_records(vec![reuse, one, two], None)
        .await
        .unwrap();
    assert_eq!(result.skipped_ids, vec!["existing"]);
    let operation = result.undo_id.unwrap();
    let preview = bib
        .preview_undo(UndoKind::ImportBatch, &operation)
        .await
        .unwrap();
    assert_eq!(preview.operation.article_ids, vec!["first", "second"]);
    assert!(
        bib.apply_undo(UndoKind::ImportBatch, &operation, "stale")
            .await
            .is_err()
    );
    bib.apply_undo(UndoKind::ImportBatch, &operation, &preview.revision)
        .await
        .unwrap();
    assert!(bib.get_article("first").await.unwrap().is_none());
    assert!(bib.get_article("second").await.unwrap().is_none());
    assert_eq!(
        bib.get_article("existing").await.unwrap().unwrap().title,
        "Keep this title"
    );
    assert_eq!(bib.list_article_trash(10, 0).await.unwrap().1, 2);
    let mut retry = Article::new("first", "Synthetic paper");
    retry.source = bib_types::ArticleSource::Zotero;
    assert!(matches!(
        bib.import_library_records(vec![retry.clone()], None).await,
        Err(bib_base::Error::MetadataConflict(_))
    ));
    bib.set_article_trash("first", false).await.unwrap();
    let result = bib.import_library_records(vec![retry], None).await.unwrap();
    assert_eq!(result.skipped_ids, vec!["first"]);
    assert!(
        bib.apply_undo(UndoKind::ImportBatch, &operation, &preview.revision)
            .await
            .is_err()
    );

    let mut edited = Article::new("edited", "Original");
    edited.source = bib_types::ArticleSource::Zotero;
    let batch = bib
        .import_library_records(vec![edited.clone()], None)
        .await
        .unwrap()
        .undo_id
        .unwrap();
    let preview = bib
        .preview_undo(UndoKind::ImportBatch, &batch)
        .await
        .unwrap();
    edited.title = "Changed later".into();
    bib.update_article_checked(edited, None).await.unwrap();
    assert!(
        bib.apply_undo(UndoKind::ImportBatch, &batch, &preview.revision)
            .await
            .is_err()
    );
    assert_eq!(
        bib.get_article("edited").await.unwrap().unwrap().title,
        "Changed later"
    );

    let mut article = Article::new("with-note", "Synthetic with a later note");
    article.source = bib_types::ArticleSource::Zotero;
    let operation = bib
        .import_library_records(vec![article], None)
        .await
        .unwrap()
        .undo_id
        .unwrap();
    let preview = bib
        .preview_undo(UndoKind::ImportBatch, &operation)
        .await
        .unwrap();
    let note = bib
        .add_annotation(
            "with-note",
            AnnotationKind::Comment,
            "Keep this",
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert!(matches!(
        bib.apply_undo(UndoKind::ImportBatch, &operation, &preview.revision)
            .await,
        Err(bib_base::Error::MetadataConflict(_))
    ));
    assert_eq!(
        bib.list_annotations("with-note", None).await.unwrap()[0].id,
        note.id
    );
}

#[tokio::test]
async fn undo_merge_restores_original_item_keys_attachments_notes_and_membership() {
    use bib_base::library_undo::UndoKind;
    let bib = BibBase::open_in_memory().await.unwrap();
    let mut a = Article::new("a", "Keep");
    a.citekey = Some("Keep2024".into());
    let mut b = Article::new("b", "Restore");
    b.citekey = Some("Restore2024".into());
    bib.upsert_articles(&[a, b]).await.unwrap();
    bib.upsert_collection(&Collection::new("c", "Source collection"))
        .await
        .unwrap();
    bib.add_to_collection(
        "c",
        "b",
        ArticleRole::Referenced,
        AddedBy::User,
        Some("original membership"),
    )
    .await
    .unwrap();
    let attachment = bib
        .create_zotero_attachment(
            NewAttachment {
                article_id: "b".into(),
                link_mode: 0,
                content_type: Some("text/plain".into()),
                path: None,
                title: None,
                source_url: None,
                filename: Some("original.txt".into()),
                file_format: bib_types::FileFormat::Txt,
                vfs_path: Some("local://literature/b/original.txt".into()),
                storage_hash: None,
                file_size: Some(12),
            },
            true,
        )
        .await
        .unwrap();
    bib.record_attachment_extraction_failure(&attachment.key, "fixture")
        .await
        .unwrap();
    let saved = bib
        .add_annotation(
            "b",
            AnnotationKind::Comment,
            "Source note",
            None,
            None,
            None,
            Some(&attachment.key),
        )
        .await
        .unwrap();
    let mut expected = HashMap::new();
    for id in ["a", "b"] {
        expected.insert(
            id.into(),
            article_revision(&bib.get_article(id).await.unwrap().unwrap()),
        );
    }
    let mut merged = bib.get_article("a").await.unwrap().unwrap();
    merged.title = "Selected merged title".into();
    bib.merge_library_articles_with_metadata("a".into(), vec!["b".into()], expected, Some(merged))
        .await
        .unwrap();
    let operation = bib.undo_entries(UndoKind::Merge).await.unwrap().remove(0);
    let preview = bib
        .preview_undo(UndoKind::Merge, &operation.id)
        .await
        .unwrap();
    assert!(
        bib.apply_undo(UndoKind::Merge, &operation.id, "stale")
            .await
            .is_err()
    );
    bib.apply_undo(UndoKind::Merge, &operation.id, &preview.revision)
        .await
        .unwrap();
    assert_eq!(bib.get_article("a").await.unwrap().unwrap().title, "Keep");
    assert_eq!(
        bib.find_by_citekey("Restore2024")
            .await
            .unwrap()
            .unwrap()
            .id,
        "b"
    );
    assert_eq!(
        bib.zotero_attachment("b").await.unwrap().unwrap(),
        attachment
    );
    assert_eq!(
        bib.list_annotations("b", None).await.unwrap()[0].id,
        saved.id
    );
    assert!(bib.zotero_attachments("a").await.unwrap().is_empty());
    assert!(bib.resolve_article_link("b").await.unwrap().is_some());
    assert!(bib.citation_aliases("a").await.unwrap().is_empty());
    let records = bib.list_collection_articles("c", None, None).await.unwrap();
    assert_eq!(records[0].article_id, "b");

    let mut expected = HashMap::new();
    for id in ["a", "b"] {
        expected.insert(
            id.into(),
            article_revision(&bib.get_article(id).await.unwrap().unwrap()),
        );
    }
    bib.merge_library_articles("a".into(), vec!["b".into()], expected)
        .await
        .unwrap();
    let operation = bib.undo_entries(UndoKind::Merge).await.unwrap().remove(0);
    let preview = bib
        .preview_undo(UndoKind::Merge, &operation.id)
        .await
        .unwrap();
    let mut article = bib.get_article("a").await.unwrap().unwrap();
    article.title = "Changed after preview".into();
    bib.update_article_checked(article, None).await.unwrap();
    assert!(matches!(
        bib.apply_undo(UndoKind::Merge, &operation.id, &preview.revision)
            .await,
        Err(bib_base::Error::MetadataConflict(_))
    ));
    assert_eq!(
        bib.get_article("a").await.unwrap().unwrap().title,
        "Changed after preview"
    );
    assert!(bib.get_article("b").await.unwrap().is_none());
}

#[tokio::test]
async fn chained_merge_undo_requires_reversing_the_latest_merge_first() {
    use bib_base::library_undo::UndoKind;
    let bib = BibBase::open_in_memory().await.unwrap();
    for id in ["first", "second", "third"] {
        let mut article = Article::new(id, id);
        article.citekey = Some(format!("{id}2026"));
        bib.upsert_article(&article).await.unwrap();
    }
    let mut history = Vec::new();
    for (source, target) in [("first", "second"), ("second", "third")] {
        let mut expected = HashMap::new();
        for id in [source, target] {
            expected.insert(
                id.into(),
                article_revision(&bib.get_article(id).await.unwrap().unwrap()),
            );
        }
        bib.merge_library_articles(target.into(), vec![source.into()], expected)
            .await
            .unwrap();
        let operation = bib
            .undo_entries(UndoKind::Merge)
            .await
            .unwrap()
            .into_iter()
            .find(|entry| entry.article_ids[0] == target)
            .unwrap();
        history.push(
            bib.preview_undo(UndoKind::Merge, &operation.id)
                .await
                .unwrap(),
        );
    }
    assert!(
        bib.apply_undo(
            UndoKind::Merge,
            &history[0].operation.id,
            &history[0].revision
        )
        .await
        .is_err()
    );
    let latest = history.pop().unwrap();
    bib.apply_undo(UndoKind::Merge, &latest.operation.id, &latest.revision)
        .await
        .unwrap();
    assert_eq!(
        bib.find_by_citekey("first2026").await.unwrap().unwrap().id,
        "second"
    );
    let earlier = history.pop().unwrap();
    bib.apply_undo(UndoKind::Merge, &earlier.operation.id, &earlier.revision)
        .await
        .unwrap();
    for id in ["first", "second", "third"] {
        assert_eq!(
            bib.find_by_citekey(&format!("{id}2026"))
                .await
                .unwrap()
                .unwrap()
                .id,
            id
        );
    }
}

#[tokio::test]
async fn notice_and_preprint_candidates_can_be_linked_as_distinct_records() {
    use bib_base::library_merge::suggested_duplicate_link;
    let bib = BibBase::open_in_memory().await.unwrap();
    let article = Article::new("published", "The synthetic experimental report");
    let correction = Article::new(
        "correction",
        "Correction to: The synthetic experimental report",
    );
    bib.upsert_articles(&[article.clone(), correction.clone()])
        .await
        .unwrap();
    let groups = bib.duplicate_groups(false).await.unwrap();
    assert!(
        groups
            .iter()
            .any(|(_, group)| group == &["correction", "published"])
    );
    let link = suggested_duplicate_link(&[article.clone(), correction.clone()]).unwrap();
    assert_eq!(link.relation, "corrects");
    bib.link_duplicate_group(link).await.unwrap();
    assert!(bib.duplicate_groups(false).await.unwrap().is_empty());
    assert!(bib.get_article("correction").await.unwrap().is_some());
    assert!(bib.get_article("published").await.unwrap().is_some());
    let mut preprint = Article::new("preprint", "The synthetic experimental report");
    preprint.pub_types.push("Preprint".into());
    assert_eq!(
        suggested_duplicate_link(&[article, preprint])
            .unwrap()
            .relation,
        "preprint_of"
    );
}
