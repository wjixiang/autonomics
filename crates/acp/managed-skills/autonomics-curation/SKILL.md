---
name: autonomics-curation
description: Import selected literature into the Autonomics bibliography and update a specific Wiki card with verified citations via the daemon HTTP API (no MCP required). Use when the user asks to save evidence and edit a Wiki entry.
---

# Import evidence and update the Wiki (Daemon HTTP API)

Use the local Autonomics daemon HTTP API directly — do **not** require MCP tools. Keep citation verification sessions read-only; run writes only when the user explicitly requests saving evidence and editing the Wiki.

See [references/api-contract.md](references/api-contract.md) for base URL discovery, auth rules, and exact endpoint paths.

1. Confirm connectivity with `GET {base}/api/health`. Identify the user's target entry with `GET /api/v1/wiki/search?q=...` (or `GET /api/v1/wiki/entries?title=...`), then read `GET /api/v1/wiki/entries/{id}/cells`. Record the entry `id`, `title`, `mtime`, target `cell_id`, and exact paragraph to change. Resolve ambiguity about the target entry or which papers to save before writing.
2. Search externally by DOI, PMID, or title using a discovery session:
   - `GET /api/v1/bib/search/sources` to confirm available sources.
   - `POST /api/v1/bib/search/sessions` with `DiscoveryRequest`.
   - Poll `GET /api/v1/bib/search/sessions/{id}` and `/results`. Check title, authors, and identifiers; reuse existing local library records where possible (check via `POST /api/v1/bib/search/v2`).
   - Preview the selected candidates via `POST /api/v1/bib/search/sessions/{id}/import/preview` with `candidate_id` and `expected_fingerprint` from that session.
   - Import only the intended candidates via `POST /api/v1/bib/search/sessions/{id}/import`. Leave `fetch_fulltext: false` unless the user asks for it.
   - Alternatively, for a single known DOI/PMID/arXiv ID, use `POST /api/v1/bib/articles/import`.
3. Collect the returned citekeys for newly imported or reused records. Confirm them via `POST /api/v1/bib/citekeys/resolve` and inspect supporting evidence via `GET /api/v1/bib/articles/{id_or_citekey}`. Distinguish a claim supported by an abstract from one verified against full text. Keep unsupported claims separate and never insert unresolved citations.
4. Re-read `GET /api/v1/wiki/entries/{id}/cells` right before editing. Apply only the requested change:
   - Prefer `PUT /api/v1/wiki/cells/{cell_id}` for updating a single cell's body (or `PUT /api/v1/wiki/entries/{id}/cells` with the fresh `mtime`, preserving **all** other cells and edges unchanged).
   - Cite confirmed library records as `[@citekey]`.
   - Re-read `GET /api/v1/wiki/entries/{id}/cells` after writing to confirm the updated text, citation, and resulting `mtime`.
5. Report the imported or reused citekeys, the updated card and resulting `mtime`, and any unfinished step. If import succeeded but the Wiki edit returned `409 Conflict`, retain the import, re-read the card, and reconcile only the pending edit. If a write times out, read back the library or card before deciding whether to retry.

## Final response

Write the answer as Markdown outside code fences. Link an existing Wiki entry with `[[Exact entry title]]` using the title returned by Wiki. Place `[@citekey]` immediately after each supported claim, using only keys confirmed by the local bibliography. For multiple sources use `[@first; @second]`. Put unresolved keys in inline code under evidence gaps. List unimported candidates separately with their identifiers, without formatting them as library citations. Distinguish evidence from abstracts and evidence from full text actually inspected.

List imported and reused references, then link the updated Wiki entry and name the card and resulting `mtime`. Report updates as complete only after read-back. If the import succeeded but the edit is pending, report the two outcomes separately.
