---
name: wiki-demo
description: Create or revise interactive React TSX demos in Autonomics Wiki via the daemon HTTP API (no MCP required). Use for requests to add a wiki-demo, create an interactive demonstration on a Wiki canvas, or update an existing demo card.
---

# Create a Wiki demo (Daemon HTTP API)

Use the local Autonomics daemon HTTP API directly — do **not** require MCP tools.

See [references/api-contract.md](references/api-contract.md) for base URL discovery, auth rules, and exact endpoint paths.

1. Confirm connectivity with `GET {base}/api/health`. Identify the destination entry with `GET /api/v1/wiki/search?q=...` (or `GET /api/v1/wiki/entries?title=...`), then read `GET /api/v1/wiki/entries/{id}/cells`. Record `id`, `title`, `mtime`, existing `cells` and `edges`, and the target `cell_id` if revising. Ask for the destination if it remains ambiguous. If revising an existing demo, read its source via `GET /api/v1/wiki/entries/{id}/attachments/{attachment_id}/demo`.
2. Write one self-contained `.tsx` module up to 256 KiB with a default-exported React component. Use only the hosted imports `react`, `@autonomics/agent-demo`, `d3`, and `animejs`. Keep data and subcomponents in the module and use the runtime's bundled styles for SDK components. Choose controls that expose the relationship the demo illustrates (e.g., bind an SDK `Slider` to React state driving a `Plot` or `Readout`, and use `useDemo` when named steps or playback help).
3. Save the immutable demo attachment via `POST /api/v1/wiki/entries/{id}/demos` with `{"filename", "source", "previous_attachment_id"?}`. Pass the current attachment UUID as `previous_attachment_id` when revising to preserve history. If the user explicitly wants a chat-only demo reference, include the returned `markdown` verbatim as its own block in the reply and skip the canvas write.
4. Place the demo on the canvas:
   - For a **new** demo card: call `PUT /api/v1/wiki/entries/{id}/cells` with the fresh `mtime`, **all existing cells and edges preserved**, plus a new cell `{ "kind": "demo", "body": <demo cell body from returned attachment/markdown> }` (check `CellBodyIn` in `/api/v1/api-docs/openapi.json` for exact `demo` body fields).
   - For **revising** an existing demo card: call `PUT /api/v1/wiki/cells/{cell_id}` (or `PUT /api/v1/wiki/entries/{id}/cells` keeping every other cell and edge intact) to point to the newly created attachment.
   - On `409 Conflict`, re-read `GET .../cells`, verify the intended placement or target attachment, and retry using the already saved attachment (do not re-upload unnecessarily).
5. Re-read `GET /api/v1/wiki/entries/{id}/cells` to confirm the canvas write, then report the entry, attachment ID, cell ID, resulting `mtime`, and what the demo does. If the attachment was saved but placement failed, report both outcomes separately. If you can render the demo in the viewer, verify it loads and its main interaction updates the expected output.
