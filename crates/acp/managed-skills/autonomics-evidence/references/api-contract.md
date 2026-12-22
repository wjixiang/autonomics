# Autonomics Evidence — Daemon HTTP API Contract

## Base URL & Auth

Resolve `{base}` in order:
1. User-specified URL.
2. `AUTONOMICS_API_BASE_URL` (auto-injected into ACP sessions) or `AUTONOMICS_HTTP_API_ADDR`.
3. `<state_dir>/gateway.addr` (`AUTONOMICS_STATE_DIR`, default `~/.autonomics` or `%LOCALAPPDATA%\Autonomics`).
4. `http://127.0.0.1:8765`.

Use `--noproxy '*'` / `NO_PROXY=127.0.0.1,localhost,::1`. Read-only `/api/v1/wiki/*` and `/api/v1/bib/*` routes work without a token on loopback unless `AUTONOMICS_HTTP_API_TOKEN` is set. When required (or on `401`), send `Authorization: Bearer <token>` from `AUTONOMICS_HTTP_API_TOKEN` or `<state_dir>/gateway.token`. Never print or write the token.

## Allowed Read-Only Endpoints

| Step | Method | Path | Purpose |
| --- | --- | --- | --- |
| Health check | `GET` | `/api/health` | Confirm gateway is running (`"gateway": true`). |
| Live schema | `GET` | `/api/v1/api-docs/openapi.json` | Confirm exact fields when needed. |
| Find Wiki entry | `GET` | `/api/v1/wiki/search?q=<query>&limit=10` | Search Wiki entries by text. |
| Exact title lookup | `GET` | `/api/v1/wiki/entries?title=<exact>` | Look up a single entry by exact title. |
| Read Wiki entry | `GET` | `/api/v1/wiki/entries/{id}` | Full entry metadata, `mtime`, and body. |
| Read Wiki cards | `GET` | `/api/v1/wiki/entries/{id}/cells` | Individual cells and canvas edges. |
| Resolve citekeys | `POST` | `/api/v1/bib/citekeys/resolve` | Body `{"citekeys": ["k1", "k2"]}` (max 200). Returns `{total, found, missing, results}`. |
| Read article | `GET` | `/api/v1/bib/articles/{id_or_citekey}` | Metadata, abstract, attachments, annotations, paginated full text (`?offset=&limit=`). |
| Read full text | `GET` | `/api/v1/bib/articles/{id}/fulltext` | Paginated extracted text (`?offset=0&limit=100000`). |
| Attachment text | `GET` | `/api/v1/bib/articles/{id}/attachments/{key}/fulltext` | Extracted text for a specific attachment. |
| Local bib search | `POST` | `/api/v1/bib/search/v2` | Read-only local library search (`{"query": "...", "page_size": 20}`). |

## Prohibited in Read-Only Verification

Do **not** call any create/import/update/delete/merge/reextract/structured-generation endpoint.
