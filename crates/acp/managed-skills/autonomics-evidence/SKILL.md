---
name: autonomics-evidence
description: Verify claims and citations in Autonomics Wiki against the local bibliography. Use when asked to check references, locate supporting evidence, or identify evidence gaps.
---

# Verify evidence

1. Locate the exact Wiki entry with `wiki_search` if needed, then read the relevant card using `wiki_get`.
2. Resolve its citation keys with `bib_resolve_citekeys`. Report unresolved keys explicitly.
3. Use `bib_get_article` to compare the cited claim with the available abstract and metadata. A full-text file reference alone does not establish full-text verification.
4. Report the card, the claim, the citation key, the evidence you actually inspected, and any gap. Distinguish a missing citation, a citation that does not support the claim, and an article whose evidence you could not inspect. A similar title is insufficient to support a claim.
5. If a required tool is unavailable, report the missing tool and which checks could not be completed. Keep the workflow read-only and use the local bibliography.

## Final response

Write the answer as Markdown outside code fences. Link an existing Wiki entry with `[[Exact entry title]]` using the title returned by Wiki. Place `[@citekey]` immediately after each supported claim, using only keys confirmed by the local bibliography. For multiple sources use `[@first; @second]`. Put unresolved keys in inline code under evidence gaps. List unimported candidates separately with their identifiers, without formatting them as library citations. Distinguish evidence from abstracts and evidence from full text actually inspected.

Summarize the finding, the evidence inspected and any gaps. Identify the relevant card or section and explain what the cited evidence supports.
