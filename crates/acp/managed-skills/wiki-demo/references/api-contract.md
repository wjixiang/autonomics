# Wiki Demo — Daemon HTTP API Contract

## Base URL & Auth

Resolve `{base}` in order:
1. User-specified URL.
2. `AUTONOMICS_API_BASE_URL` (auto-injected into ACP sessions) or `AUTONOMICS_HTTP_API_ADDR`.
3. `<state_dir>/gateway.addr` (`AUTONOMICS_STATE_DIR`, default `~/.autonomics` or `%LOCALAPPDATA%\Autonomics`).
4. `http://127.0.0.1:8765`.

Use `--noproxy '*'` / `NO_PROXY=127.0.0.1,localhost,::1`. Send `Authorization: Bearer <token>` from `AUTONOMICS_HTTP_API_TOKEN` or `<state_dir>/gateway.token` when required (or on `401`). Never print or write the token.

## Endpoints

| Step | Method | Path | Notes |
| --- | --- | --- | --- |
| Health check | `GET` | `/api/health` | Confirm `"gateway": true`. |
| Find Wiki entry | `GET` | `/api/v1/wiki/search?q=<query>` | Locate entry ID and exact title. |
| Read cells & edges | `GET` | `/api/v1/wiki/entries/{id}/cells` | Returns `mtime`, `cells`, and `edges`. |
| Read demo source | `GET` | `/api/v1/wiki/entries/{id}/attachments/{attachment_id}/demo` | Returns `{attachment, source, markdown}`. |
| Save TSX demo | `POST` | `/api/v1/wiki/entries/{id}/demos` | Body `{"filename": "demo.tsx", "source": "...", "previous_attachment_id": null}`. Returns `201 {attachment, markdown}`. |
| Update cell body | `PUT` | `/api/v1/wiki/cells/{cell_id}` | Update an existing cell's body (`CellBodyEdit`). |
| Replace entry cells | `PUT` | `/api/v1/wiki/entries/{id}/cells` | Requires fresh `mtime`; preserve all untouched cells and edges. |
| OpenAPI contract | `GET` | `/api/v1/api-docs/openapi.json` | Check exact `SaveDemoBody`, `CellBodyIn`, and `CellBodyEdit` schemas. |
