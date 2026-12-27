use super::bib_transfer_parser::parse;
use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    routing::{get, post},
};
use bib_base::BibShared;
use bib_base::LiteratureFiles;
use bib_base::library_undo::UndoKind;
use bib_types::{Article, ExportFormat};
use local_fs::LocalFsError;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
type ResultJson = Result<Json<Value>, (StatusCode, Json<Value>)>;
fn bad(message: impl ToString) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({"error":message.to_string()})),
    )
}
fn internal(message: impl ToString) -> (StatusCode, Json<Value>) {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"error":message.to_string()})),
    )
}
pub(crate) fn router() -> Router<Arc<BibShared>> {
    Router::new()
        .route("/import/preview", post(preview))
        .route(
            "/import/zotero-migration",
            get(migration_journal).post(update_migration),
        )
        .route(
            "/import/zotero-source",
            get(zotero_source).post(write_zotero_source),
        )
        .route(
            "/import/zotero-rollback",
            get(preview_zotero_rollback).post(apply_zotero_rollback),
        )
        .route(
            "/import/zotero-notes",
            get(imported_notes).post(import_note),
        )
        .route("/import/zotero-reference", get(zotero_reference))
        .route("/import/zotero-notes/{key}", get(note_source))
        .route(
            "/import/zotero-notes/{key}/view",
            get(note_view).put(update_note_view),
        )
        .route("/import/commit", post(commit))
        .route("/citations/render", post(render))
        .route("/duplicates", get(duplicates).post(review_duplicates))
        .route("/duplicates/merge", post(merge))
        .route("/undo/{kind}", get(list_undo))
        .route("/undo/merge/{id}/recover-copy", post(recover_merge_copy))
        .route("/undo/{kind}/{id}", get(preview_undo).post(apply_undo))
}
#[derive(Deserialize, utoipa::ToSchema)]
struct ApplyLibraryUndo {
    revision: String,
}

fn undo_error(error: bib_base::Error) -> (StatusCode, Json<Value>) {
    let status = match error {
        bib_base::Error::NotFound(_) => StatusCode::NOT_FOUND,
        bib_base::Error::MetadataConflict(_) => StatusCode::CONFLICT,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, Json(json!({"error":error.to_string()})))
}

#[utoipa::path(method(get),path="/api/v1/bib/undo/{kind}",tag="bibliography-import-export",
    operation_id="bib_list_undo",summary="List reversible imports or merges",
    params(("kind"=UndoKind,Path)),
    responses((status=200,description="Recent operations",body=Value)))]
async fn list_undo(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Path(kind): axum::extract::Path<UndoKind>,
) -> ResultJson {
    let operations = shared.bib.undo_entries(kind).await.map_err(undo_error)?;
    Ok(Json(json!({"operations":operations})))
}

async fn check_import_citations(
    wiki: Option<&wiki::service::WikiHandle>,
    kind: UndoKind,
    preview: &bib_base::library_undo::UndoPreview,
) -> Result<(), (StatusCode, Json<Value>)> {
    if kind != UndoKind::ImportBatch {
        return Ok(());
    }
    if let Some(wiki) = wiki {
        for key in &preview.citation_keys {
            let entries = wiki.get_citing_entries(key).await.map_err(internal)?;
            if !entries.is_empty() {
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({
                        "error":"A record from this batch is cited in Wiki. Review those references before undoing the batch.",
                        "citekey":key,"entry_ids":entries
                    })),
                ));
            }
        }
    }
    Ok(())
}

#[utoipa::path(method(get),path="/api/v1/bib/undo/{kind}/{id}",tag="bibliography-import-export",
    operation_id="bib_preview_undo",summary="Check a reversible operation against current records",
    params(("kind"=UndoKind,Path),("id"=String,Path)),
    responses((status=200,description="Undo preview and revision",body=Value),(status=409,description="Records changed or are cited")))]
async fn preview_undo(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Path((kind, id)): axum::extract::Path<(UndoKind, String)>,
    wiki: Option<axum::Extension<Arc<wiki::service::WikiHandle>>>,
) -> ResultJson {
    let preview = shared
        .bib
        .preview_undo(kind, &id)
        .await
        .map_err(undo_error)?;
    check_import_citations(wiki.as_ref().map(|w| w.0.as_ref()), kind, &preview).await?;
    Ok(Json(json!(preview)))
}

#[utoipa::path(method(post),path="/api/v1/bib/undo/{kind}/{id}",tag="bibliography-import-export",
    operation_id="bib_apply_undo",summary="Undo a verified import batch or merge",
    params(("kind"=UndoKind,Path),("id"=String,Path)),request_body=ApplyLibraryUndo,
    responses((status=200,description="Undo applied",body=Value),(status=409,description="Records changed or are cited")))]
async fn apply_undo(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Path((kind, id)): axum::extract::Path<(UndoKind, String)>,
    wiki: Option<axum::Extension<Arc<wiki::service::WikiHandle>>>,
    Json(input): Json<ApplyLibraryUndo>,
) -> ResultJson {
    if kind == UndoKind::ImportBatch {
        let preview = shared
            .bib
            .preview_undo(kind, &id)
            .await
            .map_err(undo_error)?;
        check_import_citations(wiki.as_ref().map(|w| w.0.as_ref()), kind, &preview).await?;
    }
    let applied = shared
        .bib
        .apply_undo(kind, &id, &input.revision)
        .await
        .map_err(undo_error)?;
    Ok(Json(json!({"operation":applied})))
}

#[utoipa::path(method(post),path="/api/v1/bib/undo/merge/{id}/recover-copy",tag="bibliography-import-export",
    operation_id="bib_recover_merge_copy",summary="Recover the pre-merge records into an isolated library",
    params(("id"=String,Path)),
    responses((status=200,description="New isolated library directory",body=Value),(status=409,description="A later merge changed the link chain")))]
async fn recover_merge_copy(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> ResultJson {
    let copy = bib_base::snapshot::recover_merge_copy(&shared, &id)
        .await
        .map_err(undo_error)?;
    Ok(Json(json!(copy)))
}

use bib_base::migration_rollback::{MIGRATION_WRITE, MigrationFence, RollbackConfirmation};

#[derive(Deserialize, utoipa::IntoParams)]
struct RollbackSource {
    source_library: String,
}

async fn verify_rollback_citations(
    wiki: Option<&wiki::service::WikiHandle>,
    keys: &[String],
) -> Result<(), (StatusCode, Json<Value>)> {
    if let Some(wiki) = wiki {
        for key in keys {
            if !wiki
                .get_citing_entries(key)
                .await
                .map_err(internal)?
                .is_empty()
            {
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({
                        "error":"A migrated item is cited in Wiki. Review those references before undoing the migration.",
                        "citekey":key
                    })),
                ));
            }
        }
    }
    Ok(())
}

#[utoipa::path(method(get),path="/api/v1/bib/import/zotero-rollback",tag="bibliography-import-export",
    operation_id="bib_preview_zotero_rollback",summary="Preview rollback of a recorded Zotero migration",
    params(RollbackSource),
    responses((status=200,description="Verified rollback scope",body=Value),(status=409,description="Migration or related records changed")))]
async fn preview_zotero_rollback(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Query(source): axum::extract::Query<RollbackSource>,
    wiki: Option<axum::Extension<Arc<wiki::service::WikiHandle>>>,
) -> ResultJson {
    let _guard = shared.migration_requests.lock().await;
    let preview = shared
        .bib
        .rollback_zotero(source.source_library.trim(), None)
        .await
        .map_err(undo_error)?;
    verify_rollback_citations(
        wiki.as_ref().map(|w| w.0.as_ref()),
        &preview.created_citekeys,
    )
    .await?;
    Ok(Json(json!(preview)))
}

#[utoipa::path(method(post),path="/api/v1/bib/import/zotero-rollback",tag="bibliography-import-export",
    operation_id="bib_apply_zotero_rollback",summary="Undo recorded writes from a Zotero migration",
    params(RollbackSource),request_body=RollbackConfirmation,
    responses((status=200,description="Migration reverted",body=Value),(status=409,description="Migration or related records changed")))]
async fn apply_zotero_rollback(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Query(source): axum::extract::Query<RollbackSource>,
    wiki: Option<axum::Extension<Arc<wiki::service::WikiHandle>>>,
    Json(confirmation): Json<RollbackConfirmation>,
) -> ResultJson {
    let _guard = shared.migration_requests.lock().await;
    let source = source.source_library.trim();
    let preview = shared
        .bib
        .inspect_zotero_rollback(source)
        .await
        .map_err(undo_error)?;
    verify_rollback_citations(
        wiki.as_ref().map(|w| w.0.as_ref()),
        &preview.created_citekeys,
    )
    .await?;
    let completed = shared
        .bib
        .rollback_zotero(source, Some(confirmation))
        .await
        .map_err(undo_error)?;
    let mut cleanup_pending = false;
    if let Some(storage) = &shared.file_storage {
        let stage = bib_base::migration_rollback::staging_key(source, &completed.source_hash);
        if let Err(error) = storage.remove_migration_stage(&stage).await {
            tracing::warn!(%error, "Migration reverted but staged chunks could not be cleared");
            cleanup_pending = true;
        }
    }
    let mut result = json!(completed);
    result["cleanup_pending"] = json!(cleanup_pending);
    Ok(Json(result))
}

pub(crate) async fn fence_migration_requests(
    State(shared): State<Arc<BibShared>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Result<axum::response::Response, (StatusCode, Json<Value>)> {
    let job_update = request.method() == axum::http::Method::POST
        && request.uri().path().ends_with("/import/zotero-migration");
    let fence = request.headers().get("x-zotero-migration");
    if fence.is_some() && request.uri().path().ends_with("/import/zotero-rollback") {
        return Err(bad("Undo cannot be part of a running migration"));
    }

    if !job_update && fence.is_none() {
        return Ok(next.run(request).await);
    }
    let _guard = shared.migration_requests.lock().await;
    if let Some(header) = fence {
        let fence: MigrationFence = serde_json::from_slice(header.as_bytes()).map_err(bad)?;
        let current = shared
            .bib
            .zotero_migration_journal(&fence.source_library, i64::MAX)
            .await
            .map_err(internal)?;
        if !current.is_some_and(|job| {
            job.source_hash == fence.source_hash
                && job.generation == fence.generation
                && job.state == "running"
        }) {
            return Err((
                StatusCode::CONFLICT,
                Json(json!({
                    "error":"Migration changed in another window. Restart with the same source to reconcile existing objects."
                })),
            ));
        }
        return Ok(MIGRATION_WRITE.scope(fence, next.run(request)).await);
    }
    Ok(next.run(request).await)
}

#[derive(Deserialize, utoipa::IntoParams)]
struct MigrationJournalQuery {
    source_library: String,
    after: Option<i64>,
}

#[utoipa::path(method(get),path="/api/v1/bib/import/zotero-migration",tag="bibliography-import-export",
    operation_id="bib_get_zotero_migration",summary="Read the latest migration checkpoints",
    params(MigrationJournalQuery),
    responses((status=200,description="Durable migration progress",body=Value),
    (status=404,description="Unknown source library")))]
async fn migration_journal(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Query(input): axum::extract::Query<MigrationJournalQuery>,
) -> ResultJson {
    let journal = shared
        .bib
        .zotero_migration_journal(input.source_library.trim(), input.after.unwrap_or_default())
        .await
        .map_err(internal)?
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(json!({"error":"No saved migration for this source"})),
            )
        })?;
    Ok(Json(json!(journal)))
}

#[derive(Deserialize, utoipa::ToSchema)]
struct MigrationCheckpoint {
    source_library: String,
    source_hash: String,
    generation: Option<i64>,
    sequence: Option<i64>,
    state: Option<String>,
    payload: Option<Value>,
}

#[utoipa::path(method(post),path="/api/v1/bib/import/zotero-migration",tag="bibliography-import-export",
    operation_id="bib_checkpoint_zotero_migration", summary="Start or checkpoint a Zotero migration",
    request_body=MigrationCheckpoint,
    responses((status=200,description="Current generation and sequence",body=Value),
    (status=400,description="Invalid progress"),(status=409,description="Input or job changed")))]
async fn update_migration(
    State(shared): State<Arc<BibShared>>,
    Json(input): Json<MigrationCheckpoint>,
) -> ResultJson {
    use bib_base::zotero_migration::MigrationUpdate;
    let library = input.source_library.trim();
    if library.is_empty()
        || library.len() > 400
        || input.source_hash.len() != 64
        || !input
            .source_hash
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(bad("Invalid Zotero source identity"));
    }
    let update = match (input.generation, input.sequence, input.state, input.payload) {
        (None, None, None, None) => MigrationUpdate::Start,
        (Some(generation), Some(sequence), Some(state), Some(payload))
            if generation > 0
                && sequence >= 0
                && matches!(state.as_str(), "running" | "complete" | "paused" | "failed")
                && payload.to_string().len() <= 256 * 1024 =>
        {
            MigrationUpdate::Checkpoint {
                generation,
                sequence,
                state,
                payload,
            }
        }
        _ => return Err(bad("Invalid migration checkpoint")),
    };
    let position = shared
        .bib
        .update_zotero_migration(library.into(), input.source_hash, update)
        .await
        .map_err(|e| match e {
            bib_base::Error::MetadataConflict(message) => {
                (StatusCode::CONFLICT, Json(json!({"error":message})))
            }
            other => internal(other),
        })?;
    Ok(Json(json!(position)))
}

#[derive(Deserialize, utoipa::IntoParams)]
struct ZoteroSourceQuery {
    source_library: String,
    source_hash: String,
    index: i64,
}

fn valid_source(library: &str, hash: &str) -> bool {
    !library.is_empty()
        && library.len() <= 400
        && hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[utoipa::path(method(get),path="/api/v1/bib/import/zotero-source",tag="bibliography-import-export",
    operation_id="bib_get_zotero_source",summary="Read a verified original Zotero JSON chunk",
    params(ZoteroSourceQuery),
    responses((status=200,description="Original JSON fragment and next index",body=Value),(status=404,description="Archive incomplete or unknown")))]
async fn zotero_source(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Query(input): axum::extract::Query<ZoteroSourceQuery>,
) -> ResultJson {
    let library = input.source_library.trim();
    if !valid_source(library, &input.source_hash) || !(0..32769).contains(&input.index) {
        return Err(bad("Invalid source identity or chunk index"));
    }
    let chunk = shared
        .bib
        .zotero_source_chunk(library, &input.source_hash, input.index)
        .await
        .map_err(internal)?
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(json!({"error":"No verified source archive at this index"})),
            )
        })?;
    Ok(Json(json!(chunk)))
}

#[derive(Deserialize, utoipa::ToSchema)]
struct WriteZoteroSource {
    source_library: String,
    source_hash: String,
    generation: i64,
    index: Option<i64>,
    contents: Option<String>,
    count: Option<i64>,
}

#[utoipa::path(method(post),path="/api/v1/bib/import/zotero-source",tag="bibliography-import-export",
    operation_id="bib_write_zotero_source",summary="Store or verify original Zotero JSON",
    request_body=WriteZoteroSource,
    responses((status=200,description="Stored or verified",body=Value),(status=409,description="Source bytes or migration generation changed")))]
async fn write_zotero_source(
    State(shared): State<Arc<BibShared>>,
    Json(input): Json<WriteZoteroSource>,
) -> ResultJson {
    use bib_base::zotero_migration::SourceWrite;
    let library = input.source_library.trim();
    if !valid_source(library, &input.source_hash) || input.generation < 1 {
        return Err(bad("Invalid source identity or generation"));
    }
    let write = match (input.index, input.contents, input.count) {
        (Some(index), Some(contents), None)
            if (0..32769).contains(&index) && (1..=65536).contains(&contents.len()) =>
        {
            SourceWrite::Chunk { index, contents }
        }
        (None, None, Some(count)) if (1..=32769).contains(&count) => SourceWrite::Seal { count },
        _ => return Err(bad("Invalid source chunk or total count")),
    };
    shared
        .bib
        .write_zotero_source(library.into(), input.source_hash, input.generation, write)
        .await
        .map_err(undo_error)?;
    Ok(Json(json!({"stored":true})))
}

#[derive(Deserialize, utoipa::IntoParams)]
struct ZoteroReferenceQuery {
    source_library: String,
    source_key: String,
}

#[utoipa::path(method(get),path="/api/v1/bib/import/zotero-reference",tag="bibliography-import-export",
    operation_id="bib_resolve_zotero_reference",summary="Resolve a migrated note's source key within its Zotero library",
    params(ZoteroReferenceQuery),
    responses((status=200,description="Target article or note",body=Value),(status=404,description="Missing referenced object"),(status=409,description="Ambiguous source key")))]
async fn zotero_reference(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Query(input): axum::extract::Query<ZoteroReferenceQuery>,
) -> ResultJson {
    let target = shared
        .bib
        .resolve_zotero_reference(input.source_library.trim(), &input.source_key)
        .await
        .map_err(undo_error)?
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(json!({"error":"Referenced Zotero object was not imported from this source"})),
            )
        })?;
    Ok(Json(json!(target)))
}

#[derive(Deserialize, utoipa::IntoParams)]
struct ImportedNoteQuery {
    source_library: String,
    after: Option<String>,
}

#[utoipa::path(method(get),path="/api/v1/bib/import/zotero-notes",tag="bibliography-import-export",
    operation_id="bib_list_zotero_notes",summary="Browse notes imported from a Zotero library",
    params(ImportedNoteQuery),
    responses((status=200,description="Notes and cursor",body=Value)))]
async fn imported_notes(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Query(input): axum::extract::Query<ImportedNoteQuery>,
) -> ResultJson {
    let source = input.source_library.trim();
    if source.is_empty() || source.len() > 400 {
        return Err(bad("Invalid source library"));
    }
    let mut notes = shared
        .bib
        .imported_notes(source, input.after)
        .await
        .map_err(internal)?;
    let next = (notes.len() > 50).then(|| notes[49].key.clone());
    notes.truncate(50);
    Ok(Json(json!({"notes":notes,"next_after":next})))
}

#[derive(Deserialize, utoipa::ToSchema)]
struct StandaloneNote {
    source_library: String,
    source_key: String,
    plain: String,
    original: Value,
    article_id: Option<String>,
}
#[utoipa::path(method(post),path="/api/v1/bib/import/zotero-notes",tag="bibliography-import-export",
    operation_id="bib_import_zotero_note",summary="Import a standalone Zotero note or an article child note",
    request_body=StandaloneNote,
    responses((status=200,description="Imported or already present",body=Value),(status=400,description="Invalid note"),(status=409,description="Note changed")))]
async fn import_note(
    State(shared): State<Arc<BibShared>>,
    Json(input): Json<StandaloneNote>,
) -> ResultJson {
    let library = input.source_library.trim();
    let key = input.source_key.trim();
    if library.is_empty()
        || library.len() > 400
        || key.is_empty()
        || key.len() > 1024
        || input.original["itemType"] != "note"
        || !input.original["note"].is_string()
        || input.article_id.is_none()
            && ["parentItem", "parentKey"].iter().any(|field| {
                let v = &input.original[*field];
                !v.is_null() && v != false && v != ""
            })
        || input.original.to_string().len() + input.plain.len() > 8 * 1024 * 1024
    {
        return Err(bad(
            "Expected a Zotero note, a stable source identity, and an article ID for child notes",
        ));
    }
    let (key, created) = shared
        .bib
        .import_standalone_note(bib_base::zotero_model::StandaloneNoteInput {
            library: library.into(),
            key: key.into(),
            plain: input.plain,
            original: input.original,
            article_id: input.article_id,
        })
        .await
        .map_err(|error| match error {
            bib_base::Error::MetadataConflict(message) => {
                (StatusCode::CONFLICT, Json(json!({"error":message})))
            }
            other => internal(other),
        })?;
    Ok(Json(json!({"key":key,"created":created})))
}

#[utoipa::path(method(get),path="/api/v1/bib/import/zotero-notes/{key}",tag="bibliography-import-export",
    operation_id="bib_get_zotero_note",summary="Read an imported Zotero note as JSON",
    params(("key"=String,Path,description="Target note key")),
    responses((status=200,description="Original note data",body=Value),(status=404,description="Unknown note")))]
async fn note_source(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Path(key): axum::extract::Path<String>,
) -> ResultJson {
    let note = shared
        .bib
        .standalone_note_source(&key)
        .await
        .map_err(internal)?
        .ok_or_else(|| (StatusCode::NOT_FOUND, Json(json!({"error":"Unknown note"}))))?;
    Ok(Json(note))
}
#[derive(Deserialize, utoipa::ToSchema)]
struct UpdateImportedNote {
    html: String,
    plain: String,
    expected_revision: String,
}

#[utoipa::path(method(get),path="/api/v1/bib/import/zotero-notes/{key}/view",tag="bibliography-import-export",
    operation_id="bib_get_zotero_note_view",summary="Read the editable view of an imported note",
    params(("key"=String,Path)),responses((status=200,description="Note content and revision",body=Value)))]
async fn note_view(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Path(key): axum::extract::Path<String>,
) -> ResultJson {
    let view = shared
        .bib
        .imported_note_view(&key, None)
        .await
        .map_err(undo_error)?;
    Ok(Json(json!(view)))
}

#[utoipa::path(method(put),path="/api/v1/bib/import/zotero-notes/{key}/view",tag="bibliography-import-export",
    operation_id="bib_update_zotero_note_view",summary="Update a migrated note while retaining its original Zotero JSON",
    params(("key"=String,Path)),request_body=UpdateImportedNote,
    responses((status=200,description="Saved note and revision",body=Value),(status=409,description="Note changed after opening")))]
async fn update_note_view(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Path(key): axum::extract::Path<String>,
    Json(edit): Json<UpdateImportedNote>,
) -> ResultJson {
    if edit.html.len() + edit.plain.len() > 8 * 1024 * 1024 {
        return Err(bad("Note exceeds 8 MiB"));
    }
    let view = shared
        .bib
        .imported_note_view(
            &key,
            Some(bib_base::zotero_model::ImportedNoteEdit {
                html: edit.html,
                plain: edit.plain,
                expected_revision: edit.expected_revision,
            }),
        )
        .await
        .map_err(undo_error)?;
    Ok(Json(json!(view)))
}

#[derive(Deserialize, utoipa::ToSchema)]
struct ImportInput {
    format: String,
    contents: String,
    /// Stable name of the source library for keyed Zotero bundle retries.
    source_library: Option<String>,
    selected_indices: Option<Vec<usize>>,
    collection_id: Option<String>,
}
impl ImportInput {
    fn records(&self) -> Result<Vec<super::bib_transfer_parser::ImportedRecord>, String> {
        use sha2::{Digest, Sha256};
        let mut records = parse(&self.format, &self.contents)?;
        if let Some(source) = self.source_library.as_deref().map(str::trim) {
            if source.is_empty() || source.len() > 400 || self.format != "zotero_json" {
                return Err("Expected a non-empty source library for Zotero JSON".into());
            }
            for record in &mut records {
                let article = &mut record.article;
                if let Some(key) = article
                    .extra_fields
                    .get("zotero.key")
                    .filter(|key| !key.trim().is_empty())
                {
                    let identity = serde_json::to_vec(&(source, key)).map_err(|e| e.to_string())?;
                    article.id = format!("zotero-{:x}", Sha256::digest(identity));
                } else {
                    let identity =
                        serde_json::to_vec(&(source, &article.extra_fields["zotero.raw"]))
                            .map_err(|e| e.to_string())?;
                    article.id = format!("zotero-content-{:x}", Sha256::digest(identity));
                }
                article
                    .extra_fields
                    .insert("zotero.library".into(), source.to_owned());
            }
        }
        Ok(records)
    }
}
fn keys(article: &Article) -> Vec<String> {
    bib_base::library_merge::library_identity_keys(article)
}
#[utoipa::path(method(post), path = "/api/v1/bib/import/preview", tag = "bibliography-import-export",
    operation_id = "bib_bib_transfer_preview",
    summary = "Preview",
    request_body = ImportInput,
    responses((status = 200, description = "Preview", body = Value, content_type = "application/json"), (status = 400, description = "Invalid input"), (status = 401, description = "Authentication required when AUTONOMICS_HTTP_API_TOKEN is set"), (status = 404, description = "Record, attachment, collection or session not found"), (status = 409, description = "Revision, fingerprint or identity conflict")),
)]
async fn preview(
    State(shared): State<Arc<BibShared>>,
    Json(input): Json<ImportInput>,
) -> ResultJson {
    let records = input.records().map_err(bad)?;
    let existing = shared.bib.list_all_articles().await.map_err(internal)?;
    let mut by_key = HashMap::<String, HashSet<String>>::new();
    for article in &existing {
        for key in keys(article) {
            by_key.entry(key).or_default().insert(article.id.clone());
        }
    }
    let redirects = shared.bib.active_redirects().await.map_err(internal)?;
    let by_id: HashSet<_> = existing.iter().map(|a| a.id.as_str()).collect();
    let mut seen = HashMap::<String, usize>::new();
    let mut rows = Vec::new();
    for (index, record) in records.into_iter().enumerate() {
        let mut matches = HashSet::new();
        if let Some(target) = redirects.get(&record.article.id) {
            matches.insert(target.clone());
        }
        if by_id.contains(record.article.id.as_str()) {
            matches.insert(record.article.id.clone());
        }
        for key in keys(&record.article) {
            if let Some(ids) = by_key.get(&key) {
                matches.extend(ids.iter().cloned());
            }
        }
        if matches.len() > 1 {
            return Err(bad(format!(
                "Record {} has identifiers matching multiple existing records; resolve the conflict before importing",
                index + 1
            )));
        }
        let duplicate_id = matches.into_iter().next();
        let mut within = None;
        for key in keys(&record.article)
            .into_iter()
            .chain(std::iter::once(record.article.id.clone()))
        {
            if let Some(previous) = seen.get(&key) {
                within = Some(*previous);
            } else {
                seen.insert(key, index);
            }
        }
        rows.push(json!({"index":index,"article":record.article,"warnings":record.warnings,"duplicate_id":duplicate_id,"duplicate_in_file":within}));
    }
    Ok(Json(json!({"records":rows,"total":rows.len()})))
}
#[utoipa::path(method(post), path = "/api/v1/bib/import/commit", tag = "bibliography-import-export",
    operation_id = "bib_bib_transfer_commit",
    summary = "Commit",
    request_body = ImportInput,
    responses((status = 200, description = "Commit", body = Value, content_type = "application/json"), (status = 400, description = "Invalid input"), (status = 401, description = "Authentication required when AUTONOMICS_HTTP_API_TOKEN is set"), (status = 404, description = "Record, attachment, collection or session not found"), (status = 409, description = "Revision, fingerprint or identity conflict")),
)]
async fn commit(
    State(shared): State<Arc<BibShared>>,
    Json(input): Json<ImportInput>,
) -> ResultJson {
    let records = input.records().map_err(bad)?;
    let indices = input
        .selected_indices
        .ok_or_else(|| bad("Preview and select records before importing"))?;
    if indices.is_empty() || indices.iter().any(|i| *i >= records.len()) {
        return Err(bad("Invalid or empty record selection"));
    }
    let mut seen = HashSet::new();
    let articles = indices
        .into_iter()
        .filter(|i| seen.insert(*i))
        .map(|i| records[i].article.clone())
        .collect();
    let outcome = shared
        .bib
        .import_library_records(articles, input.collection_id)
        .await
        .map_err(|error| match error {
            bib_base::Error::MetadataConflict(_) => undo_error(error),
            _ => bad(error),
        })?;
    Ok(Json(json!(outcome)))
}
#[derive(Deserialize, utoipa::ToSchema)]
struct RenderInput {
    article_ids: Vec<String>,
    format: String,
}
#[utoipa::path(method(post), path = "/api/v1/bib/citations/render", tag = "bibliography-import-export",
    operation_id = "bib_bib_transfer_render",
    summary = "Render",
    request_body = RenderInput,
    responses((status = 200, description = "Render", body = Value, content_type = "application/json"), (status = 400, description = "Invalid input"), (status = 401, description = "Authentication required when AUTONOMICS_HTTP_API_TOKEN is set"), (status = 404, description = "Record, attachment, collection or session not found"), (status = 409, description = "Revision, fingerprint or identity conflict")),
)]
async fn render(
    State(shared): State<Arc<BibShared>>,
    Json(input): Json<RenderInput>,
) -> ResultJson {
    if input.article_ids.is_empty() || input.article_ids.len() > 2000 {
        return Err(bad("Select 1–2000 records"));
    }
    let format = match input.format.as_str() {
        "bibtex" => ExportFormat::Bibtex,
        "ris" => ExportFormat::Ris,
        "csl_json" => ExportFormat::CslJson,
        "markdown" => ExportFormat::Markdown,
        _ => return Err(bad("Unknown export format")),
    };
    let mut articles = Vec::new();
    let mut seen = HashSet::new();
    for id in input.article_ids {
        if seen.insert(id.clone()) {
            articles.push(
                shared
                    .bib
                    .get_article(&id)
                    .await
                    .map_err(internal)?
                    .ok_or_else(|| bad(format!("Article {id} is unavailable")))?,
            );
        }
    }
    let items: Vec<_> = articles.iter().map(bib_base::to_csl_json).collect();
    let output = bib_base::render_all(&articles, format);
    Ok(Json(json!({"export":output,"items":items})))
}
#[derive(Deserialize, utoipa::ToSchema)]
struct ReviewDuplicates {
    ids: Vec<String>,
    dismissed: bool,
    link: Option<bib_base::library_merge::DuplicateLink>,
}
#[utoipa::path(method(post),path="/api/v1/bib/duplicates",tag="bibliography-import-export",
    operation_id="bib_review_duplicates",summary="Mark a group as distinct or restore it for review",
    request_body=ReviewDuplicates,
    responses((status=200,description="Decision saved",body=Value),(status=400,description="Invalid group"),(status=409,description="Group changed")))]
async fn review_duplicates(
    State(shared): State<Arc<BibShared>>,
    Json(decision): Json<ReviewDuplicates>,
) -> ResultJson {
    if let Some(link) = decision.link {
        shared
            .bib
            .link_duplicate_group(link)
            .await
            .map_err(|error| match error {
                bib_base::Error::SearchConflict(message) => {
                    undo_error(bib_base::Error::MetadataConflict(message))
                }
                other => undo_error(other),
            })?;
        return Ok(Json(json!({"ok":true})));
    }
    shared
        .bib
        .set_duplicate_decision(decision.ids, decision.dismissed)
        .await
        .map_err(|error| match error {
            bib_base::Error::SearchConflict(message) => {
                (StatusCode::CONFLICT, Json(json!({"error":message})))
            }
            bib_base::Error::Unknown(message) => bad(message),
            other => internal(other),
        })?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Deserialize, utoipa::IntoParams)]
struct DuplicatePage {
    #[serde(default)]
    dismissed: bool,
    cursor: Option<String>,
}
#[utoipa::path(method(get), path = "/api/v1/bib/duplicates", tag = "bibliography-import-export",
    operation_id = "bib_bib_transfer_duplicates",
    summary = "Duplicates",
    params(DuplicatePage),
    responses((status = 200, description = "Duplicates", body = Value, content_type = "application/json"), (status = 400, description = "Invalid input"), (status = 401, description = "Authentication required when AUTONOMICS_HTTP_API_TOKEN is set"), (status = 404, description = "Record, attachment, collection or session not found"), (status = 409, description = "Revision, fingerprint or identity conflict")),
)]
async fn duplicates(
    State(shared): State<Arc<BibShared>>,
    axum::extract::Query(page): axum::extract::Query<DuplicatePage>,
) -> ResultJson {
    let groups = shared
        .bib
        .duplicate_groups(page.dismissed)
        .await
        .map_err(internal)?;
    let total = groups.len();
    use sha2::{Digest, Sha256};
    let fingerprint = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&groups).map_err(internal)?)
    );
    let offset = if let Some(cursor) = page.cursor {
        let (version, start) = cursor
            .split_once(':')
            .ok_or_else(|| bad("Invalid cursor"))?;
        if version != fingerprint {
            return Err((
                StatusCode::CONFLICT,
                Json(json!({"error":"Duplicate groups changed. Refresh before continuing."})),
            ));
        }
        start.parse::<usize>().map_err(bad)?
    } else {
        0
    };
    if offset > total {
        return Err(bad("Invalid offset"));
    }
    let end = (offset + 200).min(total);
    let next = (end < total).then(|| format!("{fingerprint}:{end}"));
    let mut page_groups = Vec::new();
    for (reason, ids) in &groups[offset..end] {
        let mut articles = Vec::new();
        let mut revisions = HashMap::new();
        for id in ids {
            let article = shared
                .bib
                .get_article(id)
                .await
                .map_err(internal)?
                .ok_or_else(|| {
                    (
                        StatusCode::CONFLICT,
                        Json(json!({"error":"Candidate changed"})),
                    )
                })?;
            revisions.insert(article.id.clone(), bib_base::article_revision(&article));
            articles.push(article);
        }
        let suggestion = bib_base::library_merge::suggested_duplicate_link(&articles);
        page_groups.push(json!({"reason":reason,"articles":articles,"revisions":revisions,"suggested_link":suggestion}));
    }
    let groups = page_groups;
    Ok(Json(
        json!({"groups":groups,"total":total,"truncated":next.is_some(),"next_cursor":next}),
    ))
}
#[derive(Deserialize, utoipa::ToSchema)]
struct MergeInput {
    target_id: String,
    source_ids: Vec<String>,
    expected_revisions: HashMap<String, String>,
    metadata: Option<Article>,
}
#[utoipa::path(method(post), path = "/api/v1/bib/duplicates/merge", tag = "bibliography-import-export",
    operation_id = "bib_bib_transfer_merge",
    summary = "Merge",
    request_body = MergeInput,
    responses((status = 200, description = "Merge", body = Value, content_type = "application/json"), (status = 400, description = "Invalid input"), (status = 401, description = "Authentication required when AUTONOMICS_HTTP_API_TOKEN is set"), (status = 404, description = "Record, attachment, collection or session not found"), (status = 409, description = "Revision, fingerprint or identity conflict")),
)]
async fn merge(State(shared): State<Arc<BibShared>>, Json(input): Json<MergeInput>) -> ResultJson {
    if input.source_ids.is_empty()
        || input.source_ids.len() > 100
        || input.source_ids.contains(&input.target_id)
    {
        return Err(bad("Invalid merge selection"));
    }
    let asset_revisions = shared
        .bib
        .library_merge_asset_revisions(input.source_ids.clone())
        .await
        .map_err(internal)?;
    preserve_merge_assets(&shared, &input).await?;
    let article = shared
        .bib
        .merge_library_articles_checked(
            input.target_id,
            input.source_ids,
            input.expected_revisions,
            input.metadata,
            Some(asset_revisions),
        )
        .await
        .map_err(|e| {
            let status = if matches!(
                e,
                bib_base::Error::SearchConflict(_) | bib_base::Error::MetadataConflict(_)
            ) {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, Json(json!({"error":e.to_string()})))
        })?;
    Ok(Json(json!({"article":article})))
}

// Derived files are addressed by article+attachment rather than stored raw-file URI.
// Copy before committing ownership; source objects remain intact if validation fails.
async fn preserve_merge_assets(
    shared: &BibShared,
    input: &MergeInput,
) -> Result<(), (StatusCode, Json<Value>)> {
    if input.source_ids.is_empty()
        || input.source_ids.len() > 100
        || input.source_ids.contains(&input.target_id)
    {
        return Err(bad("Invalid merge selection"));
    }
    for id in std::iter::once(&input.target_id).chain(input.source_ids.iter()) {
        let article = shared
            .bib
            .get_article(id)
            .await
            .map_err(internal)?
            .ok_or_else(|| bad("Record unavailable"))?;
        if input.expected_revisions.get(id) != Some(&bib_base::article_revision(&article)) {
            return Err((
                StatusCode::CONFLICT,
                Json(json!({"error":"Records changed; reload duplicate review"})),
            ));
        }
    }
    let Some(storage) = shared.file_storage.as_ref() else {
        return Ok(());
    };
    for source in &input.source_ids {
        let preferred = shared
            .bib
            .zotero_attachment(source)
            .await
            .map_err(internal)?
            .map(|attachment| attachment.key);
        for attachment in shared
            .bib
            .zotero_attachments(source)
            .await
            .map_err(internal)?
        {
            let key = &attachment.key;
            let is_preferred = preferred.as_deref() == Some(key.as_str());
            let fulltext = shared
                .bib
                .get_attachment_fulltext(source, key)
                .await
                .map_err(internal)?;
            if fulltext.as_ref().is_some_and(|f| {
                f.extract_status == Some(bib_types::ExtractStatus::Running)
                    || (f.extract_status == Some(bib_types::ExtractStatus::Pending)
                        && attachment.vfs_path.is_some()
                        && attachment.link_mode != 3)
            }) {
                return Err(bad(
                    "Wait for attachment extraction to finish before merging",
                ));
            }
            let mut names = HashSet::new();
            let structure = bib_base::stored_files::structured_object_path(source, Some(key));
            let destination =
                bib_base::stored_files::structured_object_path(&input.target_id, Some(key));
            let mut structure_bytes =
                copy_optional_asset(storage, &structure, &destination).await?;
            if structure_bytes.is_none() && is_preferred {
                structure_bytes = copy_optional_asset(
                    storage,
                    &bib_base::stored_files::structured_object_path(source, None),
                    &destination,
                )
                .await?;
            }
            if let Some(bytes) = structure_bytes {
                if let Ok(cache) = serde_json::from_slice::<Value>(&bytes) {
                    if let Some(structure) = cache.get("structure") {
                        names.extend(bib_base::zotero_extract::scan_structure_image_refs(
                            structure,
                        ));
                    }
                }
            }
            for format in [
                bib_types::TextFormat::Plain,
                bib_types::TextFormat::Markdown,
            ] {
                let from = bib_base::extracted_attachment_object_path(source, key, format);
                let to = bib_base::extracted_attachment_object_path(&input.target_id, key, format);
                let mut extracted = copy_optional_asset(storage, &from, &to).await?;
                if extracted.is_none() && is_preferred {
                    extracted = copy_optional_asset(
                        storage,
                        &bib_base::extracted_object_path(source, format),
                        &to,
                    )
                    .await?;
                }
                if let Some(bytes) = extracted {
                    names.extend(bib_base::scan_image_refs(&String::from_utf8_lossy(&bytes)));
                }
            }
            if let Some(fulltext) = fulltext {
                names.extend(bib_base::scan_image_refs(
                    fulltext.text_content.as_deref().unwrap_or_default(),
                ));
            }
            for name in names {
                let from = bib_base::attachment_figure_object_path(source, key, &name);
                let to = bib_base::attachment_figure_object_path(&input.target_id, key, &name);
                if copy_optional_asset(storage, &from, &to).await?.is_none() && is_preferred {
                    copy_optional_asset(storage, &bib_base::figure_object_path(source, &name), &to)
                        .await?;
                }
            }
        }
    }
    Ok(())
}
async fn copy_optional_asset(
    storage: &LiteratureFiles,
    from: &str,
    to: &str,
) -> Result<Option<Vec<u8>>, (StatusCode, Json<Value>)> {
    let from =
        bib_base::literature_address(from).ok_or_else(|| bad("Invalid source asset path"))?;
    let to =
        bib_base::literature_address(to).ok_or_else(|| bad("Invalid destination asset path"))?;
    match bib_base::read_full(storage, &from).await {
        Ok(bytes) => {
            match storage.write_bytes_if_absent(&to, bytes.clone()).await {
                Ok(()) => {}
                Err(LocalFsError::AlreadyExists(_)) => {
                    let existing = bib_base::read_full(storage, &to).await.map_err(internal)?;
                    if existing != bytes {
                        return Err((
                            StatusCode::CONFLICT,
                            Json(
                                json!({"error":"A destination attachment asset already exists with different contents; merge cancelled"}),
                            ),
                        ));
                    }
                }
                Err(error) => return Err(internal(error)),
            }
            Ok(Some(bytes))
        }
        Err(error) if error.is_not_found() => Ok(None),
        Err(error) => Err(internal(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn merge_copies_derived_assets_and_keeps_original_attachment_bytes() {
        let storage = Arc::new(LiteratureFiles::new_temp());
        let shared = Arc::new(
            BibShared::open_in_memory()
                .await
                .unwrap()
                .with_file_storage(storage.clone()),
        );
        let target = Article::new("target", "Target");
        let source = Article::new("source", "Source");
        shared
            .bib
            .upsert_articles(&[target.clone(), source.clone()])
            .await
            .unwrap();
        let raw = "local://literature/source/original.txt";
        storage
            .write_bytes(
                &bib_base::literature_address(raw).unwrap(),
                b"original bytes".to_vec(),
            )
            .await
            .unwrap();
        let attachment = shared
            .bib
            .create_zotero_attachment(
                bib_base::NewAttachment {
                    article_id: source.id.clone(),
                    title: None,
                    filename: Some("original.txt".into()),
                    content_type: Some("text/plain".into()),
                    file_format: bib_types::FileFormat::Txt,
                    link_mode: 0,
                    path: None,
                    source_url: None,
                    vfs_path: Some(raw.into()),
                    storage_hash: None,
                    file_size: Some(14),
                },
                true,
            )
            .await
            .unwrap();
        let text_path = bib_base::extracted_attachment_object_path(
            &source.id,
            &attachment.key,
            bib_types::TextFormat::Markdown,
        );
        storage
            .write_bytes(
                &bib_base::literature_address(&text_path).unwrap(),
                b"![figure](images/plot.png)".to_vec(),
            )
            .await
            .unwrap();
        shared
            .bib
            .record_attachment_extraction_success(
                &attachment.key,
                "![figure](images/plot.png)",
                bib_types::TextFormat::Markdown,
                "fixture",
                &text_path,
            )
            .await
            .unwrap();
        let figure =
            bib_base::attachment_figure_object_path(&source.id, &attachment.key, "plot.png");
        storage
            .write_bytes(
                &bib_base::literature_address(&figure).unwrap(),
                b"image bytes".to_vec(),
            )
            .await
            .unwrap();
        let input = MergeInput {
            metadata: None,
            target_id: target.id.clone(),
            source_ids: vec![source.id.clone()],
            // The upsert assigns the citekey, so the revision must come from
            // the database record, not the in-memory draft.
            expected_revisions: HashMap::from([
                (
                    target.id.clone(),
                    bib_base::article_revision(
                        &shared.bib.get_article(&target.id).await.unwrap().unwrap(),
                    ),
                ),
                (
                    source.id.clone(),
                    bib_base::article_revision(
                        &shared.bib.get_article(&source.id).await.unwrap().unwrap(),
                    ),
                ),
            ]),
        };
        let _ = merge(State(shared.clone()), Json(input)).await.unwrap();
        let attachment = shared
            .bib
            .zotero_attachments(&target.id)
            .await
            .unwrap()
            .remove(0);
        assert_eq!(attachment.vfs_path.as_deref(), Some(raw));
        assert_eq!(
            bib_base::read_full(&storage, &bib_base::literature_address(raw).unwrap())
                .await
                .unwrap(),
            b"original bytes"
        );
        let moved =
            bib_base::attachment_figure_object_path(&target.id, &attachment.key, "plot.png");
        assert_eq!(
            bib_base::read_full(&storage, &bib_base::literature_address(&moved).unwrap())
                .await
                .unwrap(),
            b"image bytes"
        );
        assert!(shared.bib.get_article(&source.id).await.unwrap().is_none());

        use axum::{
            body::{Body, to_bytes},
            http::Request,
        };
        use tower::ServiceExt;
        let operations = shared.bib.undo_entries(UndoKind::Merge).await.unwrap();
        let path = format!("/undo/merge/{}", operations[0].id);
        let app = crate::bib::router(shared.as_ref().clone());
        let preview = app
            .clone()
            .oneshot(Request::get(&path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(preview.status(), StatusCode::OK);
        let preview: Value =
            serde_json::from_slice(&to_bytes(preview.into_body(), 1 << 20).await.unwrap()).unwrap();
        let applied = app
            .oneshot(
                Request::post(&path)
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({"revision":preview["revision"]}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(applied.status(), StatusCode::OK);
        let restored = shared.bib.zotero_attachments(&source.id).await.unwrap();
        assert_eq!(restored[0].key, attachment.key);
        assert_eq!(restored[0].vfs_path.as_deref(), Some(raw));
        assert!(
            shared
                .bib
                .zotero_attachments(&target.id)
                .await
                .unwrap()
                .is_empty()
        );
        for (address, bytes) in [
            (raw, &b"original bytes"[..]),
            (text_path.as_str(), &b"![figure](images/plot.png)"[..]),
            (figure.as_str(), &b"image bytes"[..]),
        ] {
            assert_eq!(
                bib_base::read_full(&storage, &bib_base::literature_address(address).unwrap())
                    .await
                    .unwrap(),
                bytes
            );
        }
    }
    #[tokio::test]
    async fn merge_asset_collision_never_overwrites_existing_destination() {
        let storage = LiteratureFiles::new_temp();
        storage
            .write_bytes("/literature/source/asset.txt", b"source".to_vec())
            .await
            .unwrap();
        storage
            .write_bytes("/literature/target/asset.txt", b"unrelated target".to_vec())
            .await
            .unwrap();
        let error = copy_optional_asset(
            &storage,
            "local://literature/source/asset.txt",
            "local://literature/target/asset.txt",
        )
        .await
        .unwrap_err();
        assert_eq!(error.0, StatusCode::CONFLICT);
        assert_eq!(
            bib_base::read_full(&storage, "/literature/target/asset.txt")
                .await
                .unwrap(),
            b"unrelated target"
        );
        let (first, second) = tokio::join!(
            storage.write_bytes_if_absent("/literature/new.txt", b"first".to_vec()),
            storage.write_bytes_if_absent("/literature/new.txt", b"second".to_vec())
        );
        assert_ne!(first.is_ok(), second.is_ok());
        let actual = bib_base::read_full(&storage, "/literature/new.txt")
            .await
            .unwrap();
        assert!(actual == b"first" || actual == b"second");
    }

    #[tokio::test]
    async fn standalone_note_round_trips_without_creating_article() {
        let shared = Arc::new(BibShared::open_in_memory().await.unwrap());
        let make = |text: &str| StandaloneNote {
            source_library: "library".into(),
            source_key: "N".into(),
            plain: "note".into(),
            original: json!({"itemType":"note","note":text}),
            article_id: None,
        };
        let html = "<p><em>note</em> <a href='zotero://select/items/K'>source</a></p>";
        let Json(first) = import_note(State(shared.clone()), Json(make(html)))
            .await
            .unwrap();
        assert_eq!(first["created"], true);
        let Json(second) = import_note(State(shared.clone()), Json(make(html)))
            .await
            .unwrap();
        assert_eq!(second["created"], false);
        assert_eq!(first["key"], second["key"]);
        assert_eq!(
            import_note(State(shared.clone()), Json(make("changed")))
                .await
                .unwrap_err()
                .0,
            StatusCode::CONFLICT
        );
        let Json(source) = note_source(
            State(shared.clone()),
            axum::extract::Path(first["key"].as_str().unwrap().into()),
        )
        .await
        .unwrap();
        assert_eq!(source, make(html).original);
        assert!(shared.bib.list_all_articles().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn imported_note_edits_preserve_its_original_and_check_the_revision() {
        let shared = Arc::new(BibShared::open_in_memory().await.unwrap());
        let original = json!({"itemType":"note","note":"<p><b>Original</b></p>"});
        let Json(imported) = import_note(
            State(shared.clone()),
            Json(StandaloneNote {
                source_library: "test".into(),
                source_key: "NOTE".into(),
                plain: "Original".into(),
                original: original.clone(),
                article_id: None,
            }),
        )
        .await
        .unwrap();
        let key = imported["key"].as_str().unwrap().to_owned();
        let Json(view) = note_view(State(shared.clone()), axum::extract::Path(key.clone()))
            .await
            .unwrap();
        let payload = || UpdateImportedNote {
            html: "<em>Edited</em>".into(),
            plain: "Edited".into(),
            expected_revision: view["revision"].as_str().unwrap().into(),
        };
        let Json(edited) = update_note_view(
            State(shared.clone()),
            axum::extract::Path(key.clone()),
            Json(payload()),
        )
        .await
        .unwrap();
        assert_eq!(edited["html"], "<em>Edited</em>");
        assert_eq!(
            update_note_view(
                State(shared.clone()),
                axum::extract::Path(key.clone()),
                Json(payload())
            )
            .await
            .unwrap_err()
            .0,
            StatusCode::CONFLICT
        );
        let Json(raw) = note_source(State(shared), axum::extract::Path(key))
            .await
            .unwrap();
        assert_eq!(raw, original);
    }

    #[tokio::test]
    async fn zotero_key_scope_survives_edits_and_old_client_updates() {
        let input = |source: &str, title: &str| {
            ImportInput {
            format:"zotero_json".into(),
            source_library:Some(source.into()), selected_indices:Some(vec![0]),collection_id:None,
            contents:json!([{"title":title,"key":"K1","date":"1997-05-09","creators":[{"creatorType":"translator","name":"译者"}],"notes":[{"note":"<b>来源</b>"}]}]).to_string(),
        }
        };
        let shared = Arc::new(BibShared::open_in_memory().await.unwrap());
        let Json(first) = commit(State(shared.clone()), Json(input("one", "Book")))
            .await
            .unwrap();
        let id = first["imported_ids"][0].as_str().unwrap();
        let mut article = shared.bib.get_article(id).await.unwrap().unwrap();
        let revision = bib_base::article_revision(&article);
        article.extra_fields.clear();
        article.title = "Edited".into();
        let edited = shared
            .bib
            .update_article_checked(article, Some(revision))
            .await
            .unwrap();
        assert!(edited.extra_fields["zotero.raw"].contains("<b>来源</b>"));
        assert!(edited.extra_fields["zotero.creators"].contains("译者"));
        let origins: Value =
            serde_json::from_str(&edited.extra_fields[bib_types::FIELD_PROVENANCE_KEY]).unwrap();
        assert_eq!(origins["title"]["source"], "manual");
        assert_eq!(origins["title"]["manual"], true);
        assert_eq!(origins["year"]["source"], "zotero");

        let Json(retry) = preview(State(shared.clone()), Json(input("one", "Changed")))
            .await
            .unwrap();
        assert_eq!(retry["records"][0]["duplicate_id"], id);
        let Json(second) = preview(State(shared), Json(input("two", "Book")))
            .await
            .unwrap();
        assert!(second["records"][0]["duplicate_id"].is_null());
    }

    #[tokio::test]
    async fn duplicates_cursor_visits_every_group_and_detects_changes() {
        let shared = Arc::new(BibShared::open_in_memory().await.unwrap());
        let articles = (0..402)
            .map(|i| Article::new(format!("a{i}"), format!("Duplicate title {}", i / 2)))
            .collect::<Vec<_>>();
        shared.bib.upsert_articles(&articles).await.unwrap();
        let page = |cursor| {
            duplicates(
                State(shared.clone()),
                axum::extract::Query(DuplicatePage {
                    cursor,
                    dismissed: false,
                }),
            )
        };
        let Json(first) = page(None).await.unwrap();
        let cursor = first["next_cursor"].as_str().unwrap().to_owned();
        assert_eq!(first["groups"].as_array().unwrap().len(), 200);
        let Json(last) = page(Some(cursor.clone())).await.unwrap();
        assert_eq!(last["groups"].as_array().unwrap().len(), 1);
        assert!(last["next_cursor"].is_null());
        assert!(
            !first["groups"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["reason"] == last["groups"][0]["reason"])
        );
        let ids = vec!["a0".to_owned(), "a1".to_owned()];
        shared
            .bib
            .set_duplicate_decision(ids.clone(), true)
            .await
            .unwrap();
        assert_eq!(shared.bib.duplicate_groups(true).await.unwrap()[0].1, ids);
        assert_eq!(shared.bib.duplicate_groups(false).await.unwrap().len(), 200);
        shared.bib.set_duplicate_decision(ids, false).await.unwrap();
        assert_eq!(shared.bib.duplicate_groups(false).await.unwrap().len(), 201);
        shared.bib.set_article_trash("a1", true).await.unwrap();
        assert_eq!(
            page(Some(cursor)).await.unwrap_err().0,
            StatusCode::CONFLICT
        );
    }

    #[tokio::test]
    async fn migration_archive_and_rollback_preserve_preexisting_objects() {
        use axum::{
            body::{Body, to_bytes},
            http::Request,
        };
        use sha2::{Digest, Sha256};
        use tower::ServiceExt;
        let shared = BibShared::open_in_memory()
            .await
            .unwrap()
            .with_file_storage(Arc::new(LiteratureFiles::new_temp()));
        let original_note = "<p><em>旧注释</em> zotero://select/library/items/OLD</p>";
        let raw = json!({"items":[
            {"key":"new","itemType":"book","title":"New"},
            {"key":"note","itemType":"note","note":original_note},
            {"key":"annotation","itemType":"annotation","annotationType":"unknown","annotationPosition":{"pageIndex":2}},
        ]}).to_string();
        let hash = format!("{:x}", Sha256::digest(raw.as_bytes()));
        let source = json!({"source_library":"synthetic","source_hash":hash});
        let mut kept = Article::new("keep", "User article");
        kept.identifiers
            .push(bib_types::Identifier::doi("10.1/existing"));
        shared.bib.upsert_article(&kept).await.unwrap();
        let app = crate::bib::router(shared.clone());
        let send = |method: &'static str, path: &str, body: Value, generation: Option<i64>| {
            let mut request = Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json");
            if let Some(generation) = generation {
                request = request.header(
                    "x-zotero-migration",
                    json!({
                        "generation":generation,"source_library":"synthetic","source_hash":hash,
                    })
                    .to_string(),
                );
            }
            let request = request.body(Body::from(body.to_string())).unwrap();
            let app = app.clone();
            async move {
                let response = app.oneshot(request).await.unwrap();
                let status = response.status();
                let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
                let value: Value = serde_json::from_slice(&bytes).unwrap();
                (status, value)
            }
        };
        let journal = "/import/zotero-migration";
        let archive = "/import/zotero-source";
        let rollback = "/import/zotero-rollback?source_library=synthetic";
        let (status, started) = send("POST", journal, source.clone(), None).await;
        assert_eq!(status, StatusCode::OK, "{started}");
        let old = started["generation"].as_i64().unwrap();
        let (_, resumed) = send("POST", journal, source.clone(), None).await;
        let current = resumed["generation"].as_i64().unwrap();
        assert!(current > old);
        let (status, _) = send("POST", "/collections", json!({"name":"Stale"}), Some(old)).await;
        assert_eq!(status, StatusCode::CONFLICT);

        let (_, sealed) = send(
            "POST",
            archive,
            json!({
                "source_library":"synthetic","source_hash":hash,"generation":current,"count":1
            }),
            None,
        )
        .await;
        assert!(sealed.get("error").is_some(), "{sealed}");
        let (status, _) = send("POST", archive, json!({
            "source_library":"synthetic","source_hash":hash,"generation":current,"index":0,"contents":raw
        }), None).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = send(
            "POST",
            archive,
            json!({
                "source_library":"synthetic","source_hash":hash,"generation":current,"count":1
            }),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (_, exported) = send(
            "GET",
            &format!("{archive}?source_library=synthetic&source_hash={hash}&index=0"),
            Value::Null,
            None,
        )
        .await;
        assert_eq!(exported["contents"], raw);

        let (status, batch) = send("POST", "/import/commit", json!({
            "format":"zotero_json","source_library":"synthetic","selected_indices":[0,1],
            "contents":r#"[{"key":"new","title":"Added"},{"key":"reuse","title":"Duplicate","DOI":"10.1/existing"}]"#
        }), Some(current)).await;
        assert_eq!(status, StatusCode::OK, "{batch}");
        let imported = batch["imported_ids"][0].as_str().unwrap();
        assert_eq!(batch["skipped_ids"], json!(["keep"]));
        let (status, collection) = send(
            "POST",
            "/collections",
            json!({"name":"New collection"}),
            Some(current),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{collection}");
        let collection = collection["collection"]["id"].as_str().unwrap();
        let membership = format!("/collections/{collection}/articles");
        let (status, _) = send(
            "POST",
            &membership,
            json!({"article_id":"keep"}),
            Some(current),
        )
        .await;
        assert!(status.is_success());
        let chunk_key = format!("zt-{}", "a".repeat(64));
        let chunk_digest = "b".repeat(64);
        let chunk = Request::put(format!(
            "/articles/keep/migration-uploads/{chunk_key}?digest={chunk_digest}&index=0"
        ))
        .header(
            "x-zotero-migration",
            json!({"source_library":"synthetic","source_hash":hash,"generation":current})
                .to_string(),
        )
        .body(Body::from("unfinished bytes"))
        .unwrap();
        let response = app.clone().oneshot(chunk).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let stage = bib_base::migration_rollback::staging_key("synthetic", &hash);
        let stage_dir = shared
            .file_storage
            .as_ref()
            .unwrap()
            .root()
            .join(".migration/jobs")
            .join(stage);
        assert!(stage_dir.is_dir());
        let (status, standalone) = send(
            "POST",
            "/import/zotero-notes",
            json!({
                "source_library":"synthetic","source_key":"note","plain":"旧注释",
                "original":{"itemType":"note","note":original_note},
            }),
            Some(current),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, target) = send(
            "GET",
            "/import/zotero-reference?source_library=synthetic&source_key=note",
            Value::Null,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{target}");
        assert_eq!(target["id"], standalone["key"]);
        let (status, child) = send("POST","/import/zotero-notes",json!({
            "source_library":"synthetic","source_key":"child","article_id":"keep","plain":"Child text",
            "original":{"itemType":"note","parentItem":"reuse","note":"<p><em>Child text</em></p>"}
        }),Some(current)).await;
        assert_eq!(status, StatusCode::OK, "{child}");
        let (_, listed) = send(
            "GET",
            "/import/zotero-notes?source_library=synthetic",
            Value::Null,
            None,
        )
        .await;
        assert_eq!(listed["notes"].as_array().unwrap().len(), 2);
        let artifact = MIGRATION_WRITE
            .scope(
                MigrationFence {
                    source_library: "synthetic".into(),
                    source_hash: hash.clone(),
                    generation: current,
                },
                bib_base::managed_fulltext::store_migrated_attachment(
                    &shared,
                    bib_base::managed_fulltext::MigratedAttachment {
                        article_id: "keep".into(),
                        key: "zt-fixture".into(),
                        filename: "data.bin".into(),
                        title: None,
                        content_type: "application/octet-stream".into(),
                        format: bib_types::FileFormat::Other,
                        preferred: false,
                    },
                    b"exact bytes".to_vec(),
                ),
            )
            .await
            .unwrap();
        let (status, _) = send(
            "POST",
            "/articles/keep/annotations",
            json!({"content":"Migrated note"}),
            Some(current),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        let (status, _) = send(
            "POST",
            journal,
            json!({
                "source_library":"synthetic","source_hash":hash,"generation":current,"sequence":0,
                "state":"paused","payload":{"mappings":[{"type":"article","key":"reuse","status":"reused","target":"keep"}]}
            }),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, target) = send(
            "GET",
            "/import/zotero-reference?source_library=synthetic&source_key=reuse",
            Value::Null,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{target}");
        assert_eq!(target["id"], "keep");
        let unrelated_note = shared
            .bib
            .add_annotation(
                imported,
                bib_types::AnnotationKind::Comment,
                "User added this after import",
                None,
                None,
                None,
                None,
            )
            .await
            .unwrap();
        let (status, conflict) = send("GET", rollback, Value::Null, None).await;
        assert_eq!(status, StatusCode::CONFLICT, "{conflict}");
        assert!(
            shared
                .bib
                .get_collection(collection)
                .await
                .unwrap()
                .is_some()
        );
        assert_eq!(
            shared.bib.list_annotations(imported, None).await.unwrap()[0].id,
            unrelated_note.id
        );
        assert!(stage_dir.is_dir());
        shared
            .bib
            .delete_annotation(&unrelated_note.id)
            .await
            .unwrap();
        let mut user_edit = shared.bib.get_article("keep").await.unwrap().unwrap();
        user_edit.title = "User changed title".into();
        shared
            .bib
            .update_article_checked(user_edit, None)
            .await
            .unwrap();
        let (status, preview) = send("GET", rollback, Value::Null, None).await;
        assert_eq!(status, StatusCode::OK, "{preview}");
        assert!(shared.bib.get_article(imported).await.unwrap().is_some());
        let (status, outcome) = send("POST", rollback, preview, None).await;
        assert_eq!(status, StatusCode::OK, "{outcome}");
        assert_eq!(outcome["cleanup_pending"], false);
        assert!(!stage_dir.exists());
        assert!(shared.bib.get_article(imported).await.unwrap().is_none());
        assert_eq!(
            shared.bib.get_article("keep").await.unwrap().unwrap().title,
            "User changed title"
        );
        assert!(
            shared
                .bib
                .get_collection(collection)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            shared
                .bib
                .list_annotations("keep", None)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            shared
                .bib
                .zotero_attachments("keep")
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            shared
                .bib
                .standalone_note_source(standalone["key"].as_str().unwrap())
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            bib_base::read_full(
                shared.file_storage.as_ref().unwrap(),
                &bib_base::literature_address(artifact.vfs_path.as_deref().unwrap()).unwrap()
            )
            .await
            .unwrap(),
            b"exact bytes"
        );
    }

    #[tokio::test]
    async fn undo_import_http_rejects_cited_records_and_restores_no_reused_objects() {
        use axum::{
            Extension,
            body::{Body, to_bytes},
            http::Request,
        };
        use tower::ServiceExt;
        let shared = BibShared::open_in_memory().await.unwrap();
        let storage = wiki::storage::turso_wiki_storage::TursoWikiStorage::open_in_memory()
            .await
            .unwrap();
        let wiki = Arc::new(wiki::service::start(Arc::new(storage)));
        let mut retained = Article::new("keep", "Kept");
        retained
            .identifiers
            .push(bib_types::Identifier::doi("10.1/keep"));
        shared.bib.upsert_article(&retained).await.unwrap();
        let app = crate::bib::router(shared.clone()).layer(Extension(wiki.clone()));
        let request = |method: &str, path: &str, body: Value| {
            Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap()
        };
        let imported=app.clone().oneshot(request("POST","/import/commit",json!({
            "format":"zotero_json","source_library":"synthetic","selected_indices":[0,1],
            "contents":r#"[{"key":"new","title":"Added"},{"key":"reuse","title":"Duplicate","DOI":"10.1/keep"}]"#
        }))).await.unwrap();
        assert_eq!(imported.status(), StatusCode::OK);
        let result: Value =
            serde_json::from_slice(&to_bytes(imported.into_body(), 1 << 20).await.unwrap())
                .unwrap();
        assert_eq!(result["skipped_ids"], json!(["keep"]));
        let imported_id = result["imported_ids"][0].as_str().unwrap();
        let article = shared.bib.get_article(imported_id).await.unwrap().unwrap();
        let path = format!("/undo/import_batch/{}", result["undo_id"].as_str().unwrap());
        let response = app
            .clone()
            .oneshot(request("GET", &path, Value::Null))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let preview: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap())
                .unwrap();
        let citation_id = uuid::Uuid::new_v4();
        wiki.create_entry(wiki::storage::types::KnowledgeEntryData {
            id: citation_id.to_string(),
            title: "Synthetic Review".into(),
            alias: vec![],
            tags: vec![],
            content: format!("Review [@{}].", article.citekey.unwrap()),
            ctime: 1,
            mtime: 1,
        })
        .await
        .unwrap();
        let body = json!({"revision":preview["revision"]});
        let blocked = app
            .clone()
            .oneshot(request("POST", &path, body.clone()))
            .await
            .unwrap();
        assert_eq!(blocked.status(), StatusCode::CONFLICT);
        assert!(shared.bib.get_article(imported_id).await.unwrap().is_some());
        wiki.delete_entry(citation_id).await.unwrap();
        let applied = app.oneshot(request("POST", &path, body)).await.unwrap();
        assert_eq!(applied.status(), StatusCode::OK);
        assert!(shared.bib.get_article(imported_id).await.unwrap().is_none());
        assert_eq!(
            shared.bib.get_article("keep").await.unwrap().unwrap().title,
            "Kept"
        );
    }

    #[tokio::test]
    async fn preview_and_commit_never_replace_existing_metadata() {
        let shared = Arc::new(BibShared::open_in_memory().await.unwrap());
        let mut existing = Article::new("existing", "User edited title");
        existing
            .identifiers
            .push(bib_types::Identifier::doi("10.1234/a"));
        shared.bib.upsert_article(&existing).await.unwrap();
        let contents = "@article{x,title={Imported title},doi={10.1234/a}}";
        let request = || ImportInput {
            format: "bibtex".into(),
            source_library: None,
            contents: contents.into(),
            selected_indices: Some(vec![0]),
            collection_id: None,
        };
        let Json(result) = preview(State(shared.clone()), Json(request()))
            .await
            .unwrap();
        assert_eq!(result["records"][0]["duplicate_id"], "existing");
        let Json(result) = commit(State(shared.clone()), Json(request()))
            .await
            .unwrap();
        assert_eq!(result["skipped_ids"], json!(["existing"]));
        assert_eq!(
            shared
                .bib
                .get_article("existing")
                .await
                .unwrap()
                .unwrap()
                .title,
            "User edited title"
        );
    }
}
