# Bibliography API Endpoint Index

Generated from `autonomics-bibliography` OpenAPI contract (`/api/v1/bib/*`).
Scope: 99 paths, 141 operations, 129 schemas.

Follow `$ref` pointers in [openapi.json](openapi.json) under `components.schemas` for exact parameter, request, and response schemas. When the live gateway at `GET /api/v1/api-docs/openapi.json` differs from this snapshot, treat the live document as authoritative.

## bibliography

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/bib/articles` | List articles | — |
| POST | `/api/v1/bib/articles` | Create article | application/json → CreateArticleRequest |
| POST | `/api/v1/bib/articles/import` | Import article | application/json → ImportArticleRequest |
| POST | `/api/v1/bib/articles/manual` | Create manual article | application/json → Article |
| GET | `/api/v1/bib/articles/trash` | List article trash | — |
| GET | `/api/v1/bib/articles/unfiled` | List unfiled articles | — |
| DELETE | `/api/v1/bib/articles/{id}` | Delete article | — |
| GET | `/api/v1/bib/articles/{id}` | Get article | — |
| PUT | `/api/v1/bib/articles/{id}` | Update article | application/json → UpdateArticleRequest |
| DELETE | `/api/v1/bib/articles/{id}/permanent` | Permanently delete article | — |
| POST | `/api/v1/bib/articles/{id}/restore` | Restore article | — |
| POST | `/api/v1/bib/citekeys/resolve` | Resolve stable citekeys to article metadata | application/json → ResolveCitekeysRequest |
| POST | `/api/v1/bib/collections/membership` | Preview or conditionally apply a collection change | application/json → object |
| GET | `/api/v1/bib/export` | Export | — |
| GET | `/api/v1/bib/health` | Health | — |
| POST | `/api/v1/bib/inbox` | Preview an identifier or archive a reviewed capture | application/json → object |
| GET | `/api/v1/bib/maintenance/snapshot-schedule` | Read automatic backup settings and latest result | — |
| PUT | `/api/v1/bib/maintenance/snapshot-schedule` | Configure interval and retention for automatic backups | application/json → ConfigureSnapshotSchedule |
| GET | `/api/v1/bib/maintenance/snapshots` | List online bibliography snapshots | — |
| POST | `/api/v1/bib/maintenance/snapshots` | Create a consistent online bibliography snapshot | — |
| POST | `/api/v1/bib/maintenance/snapshots/{id}/restore` | Restore to a new state directory | application/json → RestoreSnapshotRequest |
| POST | `/api/v1/bib/maintenance/snapshots/{id}/verify` | Verify backup contents against the manifest | — |
| GET | `/api/v1/bib/requests` | List requests | — |
| GET | `/api/v1/bib/research-notes` | List research notes with evidence snapshots | — |
| PUT | `/api/v1/bib/research-notes` | Save a research note at the expected revision | application/json → object |
| POST | `/api/v1/replica` | Library-scoped replica exchange (X-Library-Key) | application/json → object |
| POST | `/api/v1/replica/admin` | Provision or rekey an isolated replica library (Gateway administrator) | application/json → object |

## bibliography-annotations

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| DELETE | `/api/v1/bib/annotations/{id}` | Delete annotation | — |
| PATCH | `/api/v1/bib/annotations/{id}` | Update annotation | application/json → AnnotationUpdate |
| GET | `/api/v1/bib/articles/{id}/annotations` | List annotations | — |
| POST | `/api/v1/bib/articles/{id}/annotations` | Add annotation | application/json → AddAnnotationRequest |

## bibliography-attachments

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/bib/articles/{id}/attachments` | List attachments | — |
| POST | `/api/v1/bib/articles/{id}/attachments` | Upload attachment | multipart/form-data → AttachmentUpload |
| DELETE | `/api/v1/bib/articles/{id}/attachments/{key}` | Delete attachment by key | — |
| GET | `/api/v1/bib/articles/{id}/attachments/{key}` | Get attachment | — |
| GET | `/api/v1/bib/articles/{id}/attachments/{key}/annotations` | List attachment annotations | — |
| POST | `/api/v1/bib/articles/{id}/attachments/{key}/annotations` | Add attachment annotation | application/json → AddAnnotationRequest |
| GET | `/api/v1/bib/articles/{id}/attachments/{key}/fulltext` | Get attachment fulltext | — |
| POST | `/api/v1/bib/articles/{id}/attachments/{key}/fulltext/reextract` | Reextract attachment fulltext | — |
| GET | `/api/v1/bib/articles/{id}/attachments/{key}/fulltext/structured` | Get attachment structure | — |
| POST | `/api/v1/bib/articles/{id}/attachments/{key}/fulltext/structured` | Generate attachment structure | — |
| PUT | `/api/v1/bib/articles/{id}/attachments/{key}/preferred` | Set preferred attachment | — |
| GET | `/api/v1/bib/articles/{id}/attachments/{key}/raw` | Download attachment (binary file; supports HTTP Range where applicable) | — |
| HEAD | `/api/v1/bib/articles/{id}/attachments/{key}/raw` | Download attachment (binary file; supports HTTP Range where applicable) | — |
| DELETE | `/api/v1/bib/articles/{id}/fulltext` | Delete fulltext | — |
| GET | `/api/v1/bib/articles/{id}/fulltext` | Get fulltext | — |
| POST | `/api/v1/bib/articles/{id}/fulltext` | Upload fulltext | multipart/form-data → FulltextUpload |
| GET | `/api/v1/bib/articles/{id}/fulltext/images/{name}` | Download figure (binary file; supports HTTP Range where applicable) | — |
| GET | `/api/v1/bib/articles/{id}/fulltext/raw` | Download fulltext (binary file; supports HTTP Range where applicable) | — |
| HEAD | `/api/v1/bib/articles/{id}/fulltext/raw` | Download fulltext (binary file; supports HTTP Range where applicable) | — |
| POST | `/api/v1/bib/articles/{id}/fulltext/reextract` | Reextract fulltext | — |
| GET | `/api/v1/bib/articles/{id}/fulltext/structured` | Get structured fulltext | — |
| POST | `/api/v1/bib/articles/{id}/fulltext/structured` | Generate structured fulltext | — |
| GET | `/api/v1/bib/articles/{id}/migration-uploads/{key}` | List already staged attachment chunks | — |
| POST | `/api/v1/bib/articles/{id}/migration-uploads/{key}` | Verify and commit a staged attachment | application/json → CommitMigrationAttachment |
| PUT | `/api/v1/bib/articles/{id}/migration-uploads/{key}` | Stage one attachment chunk | application/octet-stream → string |
| POST | `/api/v1/bib/maintenance/attachments` | Inspect attachments, repair missing bytes by hash or rename display titles | application/json → object |

## bibliography-collections

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/bib/collections` | List collections | — |
| POST | `/api/v1/bib/collections` | Create collection | application/json → CreateCollectionRequest |
| GET | `/api/v1/bib/collections/changes` | Collection changes | — |
| GET | `/api/v1/bib/collections/top` | List top collections | — |
| GET | `/api/v1/bib/collections/trash` | List trashed collections | — |
| DELETE | `/api/v1/bib/collections/{id}` | Delete collection | — |
| GET | `/api/v1/bib/collections/{id}` | Get collection | — |
| PATCH | `/api/v1/bib/collections/{id}` | Update collection | application/json → CollectionPatch |
| GET | `/api/v1/bib/collections/{id}/articles` | List collection articles | — |
| POST | `/api/v1/bib/collections/{id}/articles` | Add to collection | application/json → AddToCollectionRequest |
| DELETE | `/api/v1/bib/collections/{id}/articles/{article_id}` | Remove from collection | — |
| GET | `/api/v1/bib/collections/{id}/collections` | List child collections | — |
| POST | `/api/v1/bib/collections/{id}/restore` | Restore collection | — |
| PUT | `/api/v1/bib/collections/{id}/status` | Update collection status | application/json → UpdateCollectionStatusRequest |

## bibliography-import-export

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| POST | `/api/v1/bib/citations/render` | Render | application/json → RenderInput |
| GET | `/api/v1/bib/duplicates` | Duplicates | — |
| POST | `/api/v1/bib/duplicates` | Mark a group as distinct or restore it for review | application/json → ReviewDuplicates |
| POST | `/api/v1/bib/duplicates/merge` | Merge | application/json → MergeInput |
| POST | `/api/v1/bib/import/commit` | Commit | application/json → ImportInput |
| POST | `/api/v1/bib/import/preview` | Preview | application/json → ImportInput |
| GET | `/api/v1/bib/import/zotero-migration` | Read the latest migration checkpoints | — |
| POST | `/api/v1/bib/import/zotero-migration` | Start or checkpoint a Zotero migration | application/json → MigrationCheckpoint |
| GET | `/api/v1/bib/import/zotero-notes` | Browse notes imported from a Zotero library | — |
| POST | `/api/v1/bib/import/zotero-notes` | Import a standalone Zotero note or an article child note | application/json → StandaloneNote |
| GET | `/api/v1/bib/import/zotero-notes/{key}` | Read an imported Zotero note as JSON | — |
| GET | `/api/v1/bib/import/zotero-notes/{key}/view` | Read the editable view of an imported note | — |
| PUT | `/api/v1/bib/import/zotero-notes/{key}/view` | Update a migrated note while retaining its original Zotero JSON | application/json → UpdateImportedNote |
| GET | `/api/v1/bib/import/zotero-reference` | Resolve a migrated note's source key within its Zotero library | — |
| GET | `/api/v1/bib/import/zotero-rollback` | Preview rollback of a recorded Zotero migration | — |
| POST | `/api/v1/bib/import/zotero-rollback` | Undo recorded writes from a Zotero migration | application/json → RollbackConfirmation |
| GET | `/api/v1/bib/import/zotero-source` | Read a verified original Zotero JSON chunk | — |
| POST | `/api/v1/bib/import/zotero-source` | Store or verify original Zotero JSON | application/json → WriteZoteroSource |
| POST | `/api/v1/bib/undo/merge/{id}/recover-copy` | Recover the pre-merge records into an isolated library | — |
| GET | `/api/v1/bib/undo/{kind}` | List reversible imports or merges | — |
| GET | `/api/v1/bib/undo/{kind}/{id}` | Check a reversible operation against current records | — |
| POST | `/api/v1/bib/undo/{kind}/{id}` | Undo a verified import batch or merge | application/json → ApplyLibraryUndo |

## bibliography-rss

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/bib/rss/feeds` | List feeds | — |
| POST | `/api/v1/bib/rss/feeds` | Create feed | application/json → FeedSpec |
| DELETE | `/api/v1/bib/rss/feeds/{id}` | Delete feed | — |
| GET | `/api/v1/bib/rss/feeds/{id}` | Read feed | — |
| POST | `/api/v1/bib/rss/feeds/{id}` | Check feed | — |
| PUT | `/api/v1/bib/rss/feeds/{id}` | Replace feed | application/json → Replace |
| POST | `/api/v1/bib/rss/feeds/{id}/enabled` | Set enabled | application/json → Enabled |
| GET | `/api/v1/bib/rss/items` | Items | — |
| DELETE | `/api/v1/bib/rss/items/{id}` | Delete item | — |
| GET | `/api/v1/bib/rss/items/{id}` | Read item | — |
| POST | `/api/v1/bib/rss/items/{id}` | Import item | application/json → Import |
| PUT | `/api/v1/bib/rss/items/{id}` | Set item read | application/json → Read |
| GET | `/api/v1/bib/rss/status` | Status | — |

## bibliography-search

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| POST | `/api/v1/bib/articles/{id}/search-evidence` | Search evidence | application/json → SearchEvidenceRequest |
| GET | `/api/v1/bib/saved-searches` | List saved searches | — |
| POST | `/api/v1/bib/saved-searches` | Create saved search | application/json → SaveSearchInput |
| DELETE | `/api/v1/bib/saved-searches/{id}` | Delete saved search | — |
| PUT | `/api/v1/bib/saved-searches/{id}` | Update saved search | application/json → SaveSearchInput |
| POST | `/api/v1/bib/search/cancel` | Cancel search request | application/json → CancelSearchInput |
| POST | `/api/v1/bib/search/export` | Export search | application/json → SearchExportInput |
| GET | `/api/v1/bib/search/external` | Search external | — |
| POST | `/api/v1/bib/search/parse` | Parse search query | application/json → ParseSearchInput |
| POST | `/api/v1/bib/search/rebuild` | Rebuild search index | — |
| GET | `/api/v1/bib/search/semantic` | Semantic search status | — |
| PUT | `/api/v1/bib/search/semantic` | Configure semantic search | application/json → SemanticConfig |
| POST | `/api/v1/bib/search/semantic/maintenance` | Semantic maintenance | application/json → SemanticMaintenanceRequest |
| POST | `/api/v1/bib/search/semantic/models` | Semantic models | application/json → SemanticModelDiscovery |
| GET | `/api/v1/bib/search/semantic/v2` | bib_managed_semantic_status | — |
| PUT | `/api/v1/bib/search/semantic/v2` | bib_managed_semantic_commit | application/json → Commit |
| POST | `/api/v1/bib/search/semantic/v2/maintenance` | bib_managed_semantic_maintenance | application/json → Maintenance |
| POST | `/api/v1/bib/search/semantic/v2/plan` | bib_managed_semantic_plan | application/json → Selection |
| GET | `/api/v1/bib/search/status` | Search index status | — |
| POST | `/api/v1/bib/search/v2` | Search local v2 | application/json → SearchRequestV2 |

## literature-discovery

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/bib/articles/{id}/discovery-provenance` | Read retained discovery provenance | — |
| GET | `/api/v1/bib/search/acquisitions/{id}` | Read background full-text acquisition status | — |
| POST | `/api/v1/bib/search/acquisitions/{id}/cancel` | Cancel queued full-text acquisition | — |
| POST | `/api/v1/bib/search/sessions` | Create a literature search session | application/json → DiscoveryRequest |
| DELETE | `/api/v1/bib/search/sessions/{id}` | Delete a discovery session | — |
| GET | `/api/v1/bib/search/sessions/{id}` | Read discovery session status | — |
| POST | `/api/v1/bib/search/sessions/{id}/cancel` | Cancel all sources or a selected source | application/json → CancelInput |
| GET | `/api/v1/bib/search/sessions/{id}/candidates/{candidate}` | Read a candidate and its source variants | — |
| GET | `/api/v1/bib/search/sessions/{id}/events` | Poll discovery events | — |
| POST | `/api/v1/bib/search/sessions/{id}/import` | Import selected candidates into the library | application/json → DiscoveryImportRequest |
| POST | `/api/v1/bib/search/sessions/{id}/import/preview` | Preview candidate matches in the target library | application/json → DiscoveryImportRequest |
| GET | `/api/v1/bib/search/sessions/{id}/results` | Read paginated merged search candidates | — |
| POST | `/api/v1/bib/search/sessions/{id}/sources/{source}/next` | Fetch the next page from one source | — |
| POST | `/api/v1/bib/search/sessions/{id}/sources/{source}/retry` | Retry a failed source | — |
| GET | `/api/v1/bib/search/sources` | List supported literature sources | — |
