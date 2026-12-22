# Autonomics Curation — Daemon HTTP API Contract

## Base URL & Auth

Resolve `{base}` in order:
1. User-specified URL.
2. `AUTONOMICS_API_BASE_URL` (auto-injected into ACP sessions) or `AUTONOMICS_HTTP_API_ADDR`.
3. `<state_dir>/gateway.addr` (`AUTONOMICS_STATE_DIR`, default `~/.autonomics` or `%LOCALAPPDATA%\Autonomics`).
4. `http://127.0.0.1:8765`.

Use `--noproxy '*'` / `NO_PROXY=127.0.0.1,localhost,::1`. Send `Authorization: Bearer <token>` from `AUTONOMICS_HTTP_API_TOKEN` or `<state_dir>/gateway.token` when required (or on `401`). Never print or write the token.

## Workflow Endpoints

| Step | Method | Path | Notes |
| --- | --- | --- | --- |
| Health check | `GET` | `/api/health` | Confirm `"gateway": true`. |
| Find Wiki entry | `GET` | `/api/v1/wiki/search?q=<query>` | Locate entry ID and exact title. |
| Read Wiki cells | `GET` | `/api/v1/wiki/entries/{id}/cells` | Returns `mtime`, `cells`, and `edges`. |
| Local bib check | `POST` | `/api/v1/bib/search/v2` | Check if paper already exists locally. |
| Discovery sources | `GET` | `/api/v1/bib/search/sources` | List enabled external sources. |
| Start discovery | `POST` | `/api/v1/bib/search/sessions` | Body `DiscoveryRequest`. Returns `session`. |
| Poll discovery | `GET` | `/api/v1/bib/search/sessions/{id}` | Check per-source completion. |
| Read candidates | `GET` | `/api/v1/bib/search/sessions/{id}/results` | Paginated candidates with `candidate_id` & fingerprint. |
| Preview import | `POST` | `/api/v1/bib/search/sessions/{id}/import/preview` | Inspect matches before writing. |
| Commit import | `POST` | `/api/v1/bib/search/sessions/{id}/import` | Body `DiscoveryImportRequest`; default `fetch_fulltext: false`. |
| Direct ID import | `POST` | `/api/v1/bib/articles/import` | Import single DOI/PMID/arXiv record. |
| Resolve citekeys | `POST` | `/api/v1/bib/citekeys/resolve` | Verify returned citekeys in batch. |
| Read article | `GET` | `/api/v1/bib/articles/{id_or_citekey}` | Inspect abstract/metadata/full text status. |
| Edit cell body | `PUT` | `/api/v1/wiki/cells/{cell_id}` | Update a single cell body (`CellBodyEdit`). |
| Replace entry cells | `PUT` | `/api/v1/wiki/entries/{id}/cells` | Requires fresh `mtime`; preserve all untouched cells and edges. |

Check exact request schemas at `GET /api/v1/api-docs/openapi.json` whenever unsure about field names or conflict tokens.
