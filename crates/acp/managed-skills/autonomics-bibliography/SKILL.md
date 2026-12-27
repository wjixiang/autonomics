---
name: autonomics-bibliography
description: Interact with the local Autonomics Bibliography daemon HTTP API (/api/v1/bib/*) to search, read, import, organize, annotate, export, and manage articles, collections, full text, attachments, discovery sessions, and RSS feeds without MCP.
---

# Autonomics Bibliography (Daemon HTTP API)

Use the local Autonomics daemon HTTP API directly. Do **not** use MCP tools for this skill.

First look up the needed task in [references/endpoints.md](references/endpoints.md), then inspect the exact request/response model in [references/openapi.json](references/openapi.json) under `components.schemas`.

## Connection & Auth

Resolve the daemon base URL in this order:
1. User-specified base URL.
2. `AUTONOMICS_API_BASE_URL` (auto-injected into ACP sessions by the gateway) or `AUTONOMICS_HTTP_API_ADDR` (prefix `http://` if bare `host:port`).
3. `<state_dir>/gateway.addr` (`AUTONOMICS_STATE_DIR`, defaulting to `~/.autonomics` on Linux/macOS or `%LOCALAPPDATA%\Autonomics` on Windows).
4. Default loopback `http://127.0.0.1:8765`.

Verify connectivity before operating:
- `GET {base}/api/health` must return JSON with `"gateway": true`.
- `GET {base}/api/v1/api-docs/openapi.json` must return JSON (not frontend HTML). If the live schema differs from the bundled snapshot, follow the live schema.
- Note: port `1420` is usually the Vite dev server proxy; direct backend traffic normally runs on `127.0.0.1:8765` (Swagger UI at `/swagger-ui/`).
- If the daemon is unreachable, report the address and error. Do not start or modify the daemon process unless asked.

Authentication:
- On loopback without `AUTONOMICS_HTTP_API_TOKEN`, `/api/v1/bib/*` accepts unauthenticated requests.
- If `AUTONOMICS_HTTP_API_TOKEN` is set or a request returns `401`, read the token from `AUTONOMICS_HTTP_API_TOKEN` or `<state_dir>/gateway.token` and send it solely in `Authorization: Bearer <token>`.
- Never print, log, echo, commit, or write the token into files. Do not loop on `401`.
- Ensure loopback bypasses HTTP proxies (`NO_PROXY=127.0.0.1,localhost,::1` or `curl --noproxy '*'`).

## Workflows

### Local Query & Citekey Lookup
- Browse articles: `GET /api/v1/bib/articles?query=...&limit=...&offset=...`
- Single record (by internal ID **or** stable citekey): `GET /api/v1/bib/articles/{id_or_citekey}` (supports `offset`/`limit` full-text pagination).
- Batch citekey resolution (read-only): `POST /api/v1/bib/citekeys/resolve` with `{"citekeys": ["key1", "key2"]}` (max 200). Unresolved keys come back with `found: false`.
- Advanced local search: `POST /api/v1/bib/search/v2` with `SearchRequestV2` (`query` or `expression`, never both; default lexical mode, opt into `mode: "hybrid"` only when semantic recall is requested). Keep query parameters identical when paging with `cursor`.

### Managed local recall

For explicitly requested managed hybrid retrieval, check `GET /api/v1/bib/search/semantic/v2` in the active library. Require an enabled, authorized, ready binding. Send the topic as `semantic_query` with `mode: "hybrid"` to the local v2 search above. Preserve hard conditions, scope and filters. Verify the returned article and `retrieval.hits[article_id].semantic_evidence` against the source before citing. Candidate totals do not establish exhaustive recall.

If unavailable, explain the status. Run a separate lexical query only when acceptable and label the results. Never use a search request as authorization to install, migrate, enable full text, change endpoints or send content to external discovery.

### External Discovery & Import
1. `GET /api/v1/bib/search/sources` to list supported sources and authentication status.
2. `POST /api/v1/bib/search/sessions` with `DiscoveryRequest`.
3. Poll `GET /api/v1/bib/search/sessions/{id}`, `/events`, and `/results`. Use `/sources/{source}/next` to page and `/retry` only for failed sources. Preserve `session_id`, `candidate_id`, and provenance.
4. Do not silently relax identifiers, filters, or exclusions; set `allow_approximate: true` only with user approval.
5. Preview before importing: `POST /api/v1/bib/search/sessions/{id}/import/preview`. Only after user approval (or an explicit curation request), call `POST /api/v1/bib/search/sessions/{id}/import` with the exact `candidate_id` and `expected_fingerprint`. Leave `fetch_fulltext: false` unless asked.
6. Track background full-text jobs separately via `GET /api/v1/bib/search/acquisitions/{id}`. Do not report metadata import as full-text retrieval.

### Create, Update, Transfer & Duplicates
- Direct identifier import: `POST /api/v1/bib/articles/import`.
- Manual record creation: `POST /api/v1/bib/articles` or `/articles/manual`.
- Updates: fetch the current article and `revision` first; pass `expected_revision` on `PUT /api/v1/bib/articles/{id}` to avoid overwriting concurrent edits.
- File import: `POST /api/v1/bib/import/preview` → inspect → `POST /api/v1/bib/import/commit`.
- Export & citation rendering: `GET /api/v1/bib/export`, `POST /api/v1/bib/search/export`, `POST /api/v1/bib/citations/render`.
- For a Zotero bundle, keep `source_library` stable across preview, commit and retries. Standalone notes use `POST /api/v1/bib/import/zotero-notes`. Read back their original JSON with `GET /api/v1/bib/import/zotero-notes/{key}`.
- The maintenance API can create an online bibliography snapshot, verify a snapshot, and restore it into a new server-managed directory. Verification returns the manifest digest expected by restore.
- For an interrupted migration, read `GET /api/v1/bib/import/zotero-migration` with the same source library label. Pass `next_after` as `after` while its value is present. Reconcile against current objects before retrying. Attachment chunk endpoints are for the migration client, which verifies the complete original before committing it.
- Inspect `GET /api/v1/bib/duplicates` and follow `next_cursor` as `cursor`. Refresh on 409. Use `dismissed=true` for distinct groups. Only with explicit authorization, post the exact group IDs and a `dismissed` boolean to the same path to mark or restore them, or merge via `POST /api/v1/bib/duplicates/merge`.

### Collections, Attachments, Full Text, Annotations & RSS
- Manage collections, hierarchy, members, trash, and restore under `/api/v1/bib/collections/*`.
- Upload attachments via multipart `POST /api/v1/bib/articles/{id}/attachments` (field `file`, optional `title`, `preferred`).
- Read extracted text with `GET .../fulltext` or `GET .../attachments/{key}/fulltext`; download original bytes via `.../raw`.
- Re-extraction (`POST .../reextract`) and structured generation (`POST .../structured`) mutate state; use `GET` when only reading.
- Respect the distinction between soft delete (`DELETE /articles/{id}`), restore (`/restore`), and permanent deletion (`/permanent`).

## Safety & Error Handling
- Read-only requests (`GET`, `POST /citekeys/resolve`, `POST /search/v2`, `POST /search/parse`, `POST /articles/{id}/search-evidence`) never mutate library records.
- `400`: inspect schema & parameters. `404`: check ID/citekey/status. `409`: re-read object and reconcile revision/fingerprint/identity; never force-overwrite. `413`: check upload size. `429`: honor backoff and avoid creating extra sessions.
- On write timeouts, read back the library state before deciding whether to retry.
- After writes, verify by reading back the article/collection/job state and report actual IDs, citekeys, counts, and any incomplete steps.
