---
name: autonomics-evidence
description: Verify claims and citations in Autonomics Wiki against the local bibliography via the daemon HTTP API (no MCP required). Use when asked to check references, locate supporting evidence, or identify evidence gaps.
---

# Verify evidence (Daemon HTTP API)

Use the local Autonomics daemon HTTP API directly — do **not** require MCP tools. Keep this workflow strictly **read-only**: never call creating, importing, editing, deleting, or re-extraction endpoints.

See [references/api-contract.md](references/api-contract.md) for base URL discovery, auth rules, and exact endpoint paths.

1. Confirm the daemon is reachable via `GET {base}/api/health`.
2. Locate the exact Wiki entry with `GET /api/v1/wiki/search?q=...` (or `GET /api/v1/wiki/entries?title=...`), then read the entry with `GET /api/v1/wiki/entries/{id}` and its cards with `GET /api/v1/wiki/entries/{id}/cells`.
3. Extract every `[@citekey]` from the relevant card and resolve them in one read-only call: `POST /api/v1/bib/citekeys/resolve` with `{"citekeys": [...]}`. Report unresolved keys (`found: false`) explicitly.
4. For each resolved key, fetch its metadata, abstract, and full-text status via `GET /api/v1/bib/articles/{article_id_or_citekey}`. Inspect extracted full text only if available via `GET /api/v1/bib/articles/{id}/fulltext` (or `/attachments/{key}/fulltext`). A full-text file reference alone does not establish full-text verification.
5. Compare each cited claim with the evidence actually inspected. Report the card, the claim, the citation key, the evidence inspected, and any gap. Distinguish a missing citation, a citation that does not support the claim, and an article whose evidence could not be inspected. A similar title is insufficient to support a claim.
6. If the daemon is unreachable or authentication fails (`401`), report the address/error and which checks could not be completed. Do not start or modify the daemon.

## Final response

Write the answer as Markdown outside code fences. Link an existing Wiki entry with `[[Exact entry title]]` using the title returned by Wiki. Place `[@citekey]` immediately after each supported claim, using only keys confirmed by the local bibliography. For multiple sources use `[@first; @second]`. Put unresolved keys in inline code under evidence gaps. List unimported candidates separately with their identifiers, without formatting them as library citations. Distinguish evidence from abstracts and evidence from full text actually inspected.

Summarize the finding, the evidence inspected, and any gaps. Identify the relevant card or section and explain what the cited evidence supports.
