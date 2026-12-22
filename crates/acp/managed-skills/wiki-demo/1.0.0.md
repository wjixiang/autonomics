---
name: wiki-demo
description: Create or revise interactive React TSX demos in Autonomics Wiki. Use for requests to add a wiki-demo, create an interactive demonstration on a Wiki canvas, or update an existing demo card.
---

# Create a Wiki demo

1. Identify the destination entry from the current context or use `wiki_search` if needed. Call `wiki_get` with its exact title or UUID to read the canvas, record its revision, and identify the target cell if revising. Ask for the destination if it remains ambiguous. If an existing demo supplies the starting point, read its source with `wiki_get_demo`, following `next_offset` until it is null.
2. Write one self-contained `.tsx` module up to 256 KiB with a default-exported React component. Use only the hosted imports `react`, `@autonomics/agent-demo`, `d3`, and `animejs`. Keep data and subcomponents in the module and use the runtime's bundled styles for SDK components. Choose controls that expose the relationship the demo illustrates. For example, bind an SDK `Slider` to React state and use that state to drive a `Plot` or `Readout`. Use `useDemo` when named steps or playback help explain the concept.
3. Call `wiki_attach_demo` with the entry, filename, and source. For a revision, provide the current attachment UUID as `previous_attachment_id` to preserve history. If the user explicitly wants a chat-only demo reference, include the returned `markdown` verbatim as its own block in the reply and skip the canvas write.
4. To place the demo on the canvas, call `wiki_write_cell` with the same entry, the revision as `expected_revision`, and the returned `cell_body` as `body`. Use `operation: "insert"` and `kind: "demo"` for a new card. Use `operation: "update"` and the existing `cell_id` for a revision. On a revision conflict, re-read the entry and confirm the intended placement or that the target still points to the attachment you revised. Reuse the saved attachment for the retry.
5. Confirm the canvas write from the returned result and report the entry and what the demo does. If the attachment was saved but placement failed, report the saved attachment and the placement failure. If you can render the demo in the viewer, verify that it loads and its main interaction changes the expected output. Report which checks you performed.
