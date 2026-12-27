# Wiki API Endpoint Index

Generated from `autonomics-wiki` OpenAPI contract (`/api/v1/wiki/*`).
Scope: 32 paths, 42 operations, 71 schemas.

Follow `$ref` pointers in [openapi.json](openapi.json) under `components.schemas` for exact parameter, request, and response schemas. When the live gateway at `GET /api/v1/api-docs/openapi.json` differs from this snapshot, treat the live document as authoritative.

## wiki

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/wiki/health` | Health | — |

## wiki-artifacts

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/wiki/artifacts` | List artifacts | — |
| POST | `/api/v1/wiki/artifacts` | Create artifact | application/json → NewArtifact |

## wiki-attachments

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/wiki/entries/{id}/attachments` | List image attachments | — |
| POST | `/api/v1/wiki/entries/{id}/attachments` | Upload an image attachment (maximum 50 MiB) | multipart/form-data → AttachmentUpload |
| DELETE | `/api/v1/wiki/entries/{id}/attachments/{attachment_id}` | Detach an image or demo attachment | — |
| GET | `/api/v1/wiki/entries/{id}/attachments/{attachment_id}/demo` | Read the stored source of a Wiki TSX demo | — |
| GET | `/api/v1/wiki/entries/{id}/attachments/{attachment_id}/excalidraw` | Read the stored JSON scene of a Wiki Excalidraw drawing | — |
| GET | `/api/v1/wiki/entries/{id}/attachments/{attachment_id}/raw` | Get attachment bytes; demo sources and drawing scenes download as inert files | — |
| POST | `/api/v1/wiki/entries/{id}/demos` | Create a Wiki TSX demo attachment or save a new immutable revision | application/json → SaveDemoBody |
| POST | `/api/v1/wiki/entries/{id}/excalidraw` | Create a Wiki Excalidraw drawing attachment or save a new immutable revision | application/json → SaveExcalidrawBody |

## wiki-cells

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/wiki/cells` | Search or browse standalone cells | — |
| GET | `/api/v1/wiki/cells/{id}` | Read a standalone cell | — |
| PATCH | `/api/v1/wiki/cells/{id}` | Update the shared cell title | application/json → RenameCellBody |
| PUT | `/api/v1/wiki/cells/{id}` | Edit the shared cell body and refresh its referencing entries | application/json → CellBodyEdit |
| PUT | `/api/v1/wiki/entries/{entry}/cell-references/{cell}` | Append a reference to an existing cell | — |
| PATCH | `/api/v1/wiki/entries/{id}/canvas` | Incrementally update 2D canvas layouts and edges | application/json → PatchCanvasBody |
| GET | `/api/v1/wiki/entries/{id}/canvas/preview` | Render a static PNG of the saved canvas or a world-coordinate rectangle | — |
| GET | `/api/v1/wiki/entries/{id}/cells` | The cells and canvas edges of an entry | — |
| PUT | `/api/v1/wiki/entries/{id}/cells` | Replace every cell (and optionally every edge) of an entry | application/json → PutCellsBody |

## wiki-entries

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/wiki/entries` | List entries, or look one up by exact title | — |
| POST | `/api/v1/wiki/entries` | Create entry | application/json → CreateEntryBody |
| DELETE | `/api/v1/wiki/entries/{id}` | Move entry to the recycle bin | — |
| GET | `/api/v1/wiki/entries/{id}` | Get entry | — |
| PUT | `/api/v1/wiki/entries/{id}` | Update entry metadata (title, aliases, tags); renaming rewrites [[links]] in referencing entries | application/json → UpdateEntryBody |
| DELETE | `/api/v1/wiki/entries/{id}/purge` | Permanently delete a recycled entry | — |
| POST | `/api/v1/wiki/entries/{id}/restore` | Restore entry from the recycle bin | — |
| GET | `/api/v1/wiki/recycle` | List recycled entries | — |

## wiki-links

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| POST | `/api/v1/wiki/citations/impact` | Find Wiki entries citing any of the supplied keys | application/json → CitationImpactRequest |
| GET | `/api/v1/wiki/entries/{id}/links` | Outgoing and incoming wiki links | — |
| GET | `/api/v1/wiki/entries/{id}/mentions` | Entries naming this one without a link | — |
| GET | `/api/v1/wiki/graph` | Page through entries and their outgoing edges | — |

## wiki-search

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/wiki/search` | Search entries (BM25) | — |
| POST | `/api/v1/wiki/search` | Search entries with tag and mtime filters | application/json → SearchBody |
| GET | `/api/v1/wiki/search/semantic/v2` | Inspect local Wiki index coverage and binding | — |
| PUT | `/api/v1/wiki/search/semantic/v2` | Confirm a Wiki indexing plan | application/json → WikiSemanticCommit |
| POST | `/api/v1/wiki/search/semantic/v2/maintenance` | Maintain a local Wiki index | application/json → WikiSemanticMaintenance |
| POST | `/api/v1/wiki/search/semantic/v2/plan` | Preview a local Wiki index without running inference | application/json → WikiSemanticSelection |
| POST | `/api/v1/wiki/search/v2` | Search Wiki by keyword or hybrid rank with cell evidence | application/json → WikiSemanticSearch |

## wiki-versions

| Method | Path | Summary | Request Body |
| --- | --- | --- | --- |
| GET | `/api/v1/wiki/entries/{id}/versions` | List version snapshots | — |
| GET | `/api/v1/wiki/entries/{id}/versions/{version}` | Get a version snapshot | — |
| POST | `/api/v1/wiki/entries/{id}/versions/{version}/restore` | Roll back to a version (appends a new version; history is kept) | — |
