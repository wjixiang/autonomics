---
name: autonomics-wiki
description: Interact with the local Autonomics Wiki daemon HTTP API (/api/v1/wiki/*) to search, read, create, update, organize entries, cells, canvas layouts, versions, links, attachments, demos, and excalidraw drawings without MCP.
---

# Autonomics Wiki (Daemon HTTP API)

Use the local Autonomics daemon HTTP API directly. Do **not** use MCP tools for this skill.

First look up the needed operation in [references/endpoints.md](references/endpoints.md), then inspect exact request/response models in [references/openapi.json](references/openapi.json) under `components.schemas`.

## Optional local semantic search

Use keyword search by default. For a requested hybrid search, read `GET /api/v1/wiki/search/semantic/v2` for the active Wiki. Require an enabled, authorized, ready index. POST `{"mode":"hybrid","query":"…","fallback":"error"}` to `/api/v1/wiki/search/v2` with the original tags and time bounds. Use `fallback: "lexical"` only when keyword fallback is acceptable and disclose `effective_mode` and `reason`. Honor a 403 and never retry it through another provider.

Open the entry and verify the current source before quoting. Check `evidence.cell_id`, source hash and byte range when available. Repeat the search if the source changed. A search request does not authorize installing models, changing bindings, rebuilding indexes or sending text externally.

## Connection & Auth

Resolve the daemon base URL in this order:
1. User-specified base URL.
2. `AUTONOMICS_API_BASE_URL` (auto-injected into ACP sessions by the gateway) or `AUTONOMICS_HTTP_API_ADDR` (prefix `http://` if bare `host:port`).
3. `<state_dir>/gateway.addr` (`AUTONOMICS_STATE_DIR`, defaulting to `~/.autonomics` on Linux/macOS or `%LOCALAPPDATA%\Autonomics` on Windows).
4. Default loopback `http://127.0.0.1:8765`.

Verify connectivity before operating:
- `GET {base}/api/health` must return JSON with `"gateway": true`.
- `GET {base}/api/v1/api-docs/openapi.json` must return JSON (not frontend HTML). Treat the live OpenAPI document as authoritative if it differs from the snapshot.
- If the daemon is unreachable, report the address and error. Do not start or modify the daemon process unless asked.

Authentication:
- On loopback without `AUTONOMICS_HTTP_API_TOKEN`, `/api/v1/wiki/*` accepts unauthenticated requests.
- If `AUTONOMICS_HTTP_API_TOKEN` is set or a request returns `401`, read the token from `AUTONOMICS_HTTP_API_TOKEN` or `<state_dir>/gateway.token` and send it solely in `Authorization: Bearer <token>`.
- Never print, log, echo, commit, or write the token into files. Do not loop on `401`.
- Ensure loopback bypasses HTTP proxies (`NO_PROXY=127.0.0.1,localhost,::1` or `curl --noproxy '*'`).

## Workflows

### Search, Read Entries, Links & Graph
- Full-text search: `GET /api/v1/wiki/search?q=...&limit=10` or `POST /api/v1/wiki/search`.
- List entries or exact-title lookup: `GET /api/v1/wiki/entries` (with optional `title=<Exact Title>`, `tags=...`, `limit`, `offset`).
- Read full entry: `GET /api/v1/wiki/entries/{id}` (includes `mtime`, `title`, `tags`, `alias`, `content`).
- Read cells & canvas edges: `GET /api/v1/wiki/entries/{id}/cells` (preferred for card-level inspection and editing).
- Preview a saved canvas as PNG: `GET /api/v1/wiki/entries/{id}/canvas/preview`. Omit the crop for an overview, or append `?x=-100&y=0&region_width=800&region_height=500` in canvas pixels. Optional `width` and `height` control the PNG size (256–2048 each, default 1600×1000). Save the binary response and inspect it with an image viewer. The `X-Wiki-Preview` header includes bounds, scale and revision. The gateway needs Chromium on PATH or `AUTONOMICS_CHROMIUM` set to the executable. Interactive cells and drawings are static summaries.
- Search standalone/shared cells: `GET /api/v1/wiki/cells?q=...`, inspect one with `GET /api/v1/wiki/cells/{cell_id}`.
- Graph & backlinks: `GET /api/v1/wiki/entries/{id}/links`, `/mentions`, and `GET /api/v1/wiki/graph`.
- Versions & recycle bin: `GET /api/v1/wiki/entries/{id}/versions`, `/versions/{version}`, and `GET /api/v1/wiki/recycle`.

### Create & Update Entries and Cells
- Create entry: `POST /api/v1/wiki/entries` with `{"title", "content", "alias", "tags"}`.
- Update metadata (title/alias/tags; rename rewrites `[[links]]`): `PUT /api/v1/wiki/entries/{id}` with `expected_mtime`.
- Update a single shared cell body: `PUT /api/v1/wiki/cells/{cell_id}` (read the cell first and send the expected body/revision fields per `CellBodyEdit` in `references/openapi.json`).
- Replace entry cells/edges: `PUT /api/v1/wiki/entries/{id}/cells` with the `mtime` read from `GET .../cells`. **Always preserve all existing cells and edges you are not changing**, otherwise omitted cells/edges are removed.
- Incremental canvas layout/edge update: `PATCH /api/v1/wiki/entries/{id}/canvas` with `expected_mtime`.
- Rename cell: `PATCH /api/v1/wiki/cells/{cell_id}`. Reference an existing shared cell in another entry: `PUT /api/v1/wiki/entries/{entry}/cell-references/{cell}`.

### Attachments, Demos, Excalidraw & Artifacts
- List/upload image attachments: `GET` / multipart `POST /api/v1/wiki/entries/{id}/attachments` (download bytes at `/attachments/{attachment_id}/raw`).
- TSX demos: save immutable revision via `POST /api/v1/wiki/entries/{id}/demos` (`filename`, `source`, optional `previous_attachment_id`); read source via `GET /api/v1/wiki/entries/{id}/attachments/{attachment_id}/demo`.
- Excalidraw drawings: save via `POST /api/v1/wiki/entries/{id}/excalidraw`; read via `GET .../attachments/{attachment_id}/excalidraw`.
- Artifacts: `GET` / `POST /api/v1/wiki/artifacts`.

### Delete, Restore & Purge
- Soft delete moves an entry to the recycle bin: `DELETE /api/v1/wiki/entries/{id}`; restore with `POST /api/v1/wiki/entries/{id}/restore`.
- Permanent deletion (`DELETE /api/v1/wiki/entries/{id}/purge`) and detaching attachments (`DELETE /api/v1/wiki/entries/{id}/attachments/{attachment_id}`) require explicit user authorization.

## Safety & Error Handling
- When editing, always read the latest `mtime` and cells first; on `409 Conflict`, re-read and reconcile instead of forcing an overwrite.
- Always read back modified entries or cells after writes to confirm persistence and report the resulting `mtime` and cell/entry IDs.
- Use `[[Exact Entry Title]]` for internal Wiki links and `[@citekey]` only for citation keys verified against `/api/v1/bib/citekeys/resolve`.
- On write timeouts, read back the entry/cell before deciding whether to retry.
