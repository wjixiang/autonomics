---
name: autonomics-curation
description: Import selected literature into the Autonomics bibliography and update a specific Wiki card with verified citations. Use when the user asks to save evidence and edit a Wiki entry.
---

# Import evidence and update the Wiki

Use the Autonomics Research MCP server. This workflow requires curate access and both library and Wiki writes enabled. If writes are unavailable, report the missing access and offer a draft with the evidence already available. Keep citation verification sessions read-only.

1. Identify the user's target entry and Markdown or note card with `wiki_get`. Use `wiki_search` if the exact title or ID is unknown. Read the card, its revision, and the paragraph to change. Resolve ambiguity about the target or which papers to save before writing.
2. Search by known DOI, PMID, or title with `literature_search`. Check title, authors and identifiers. Reuse existing library records where possible. For a new record, keep the response’s `session_id` and the candidate’s `import_candidate_id` and `import_fingerprint` from that same result. Pass them as `session_id` and `candidates` to `literature_import` with `dry_run: true`. Import only the intended candidates after reviewing the preview. Leave `fetch_fulltext` off unless the user requests it.
3. Use the returned citekeys for newly imported or already-present records. Confirm the keys with `bib_resolve_citekeys` and review the supporting evidence with `bib_get_article`. Distinguish a claim supported by an abstract from one verified against full text. Keep unsupported claims separate and avoid adding unresolved citations.
4. Re-read the target card with `wiki_get`. Apply only the requested change with `wiki_edit`, passing the exact entry identifier, `cell_id`, the current `expected_revision`, and a unique `old_string` and its `new_string`. Cite library records as `[@citekey]`. Keep `replace_all` off. Re-read the card to confirm the change and citation.
5. Report the imported or reused citekeys, the updated card and its revision, and any unfinished step. If an import succeeds and the edit conflicts, retain the import, re-read the card and reconcile the pending change. If a write times out, read back the library or card before deciding whether to retry.
