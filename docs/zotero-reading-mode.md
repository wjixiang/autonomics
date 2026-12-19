# Zotero Reading Mode and structured extraction

The GUI's **Read** button (Alt+R) switches between the original PDF and semantic
reflow. **Aa** opens the appearance panel. Font size, serif/sans font, line
height, word/letter spacing, narrow/normal/full width, and light/sepia/dark themes
are independent of PDF zoom. The reading position and appearance survive
reopening the document. Thumbnails and the page input navigate the source PDF's
pages in both modes; the outline in Reading Mode comes from the SDT catalog.

## Extraction and rendering

Autonomics extracts PDFs with the Rust backend and stores their text,
figure links, and glyph coordinates as SDT. The GUI uses the vendored Zotero
Reader renderer and position mapper for semantic reflow and selection.
The pinned Zotero document worker supplies reference data for compatibility
tests. Version pins and commands are in [the extractor package](../tools/zotero-extractor/README.md).

## Storage and migration

New PDF uploads and re-extraction use the Rust backend. When a PDF produces
no usable text, extraction is marked failed and the original remains
available for retry. HTML/TXT use their built-in extractors. The complete SDT
is stored separately from the searchable
text, under the attachment key:

```text
local://literature/{article}/attachments/{key}/extracted/fulltext.sdt.json
local://literature/{article}/attachments/{key}/extracted/fulltext.txt
```

The cache envelope contains the original VFS path/hash and processor version.
An attachment change or unsupported processor version invalidates it. Existing supported Zotero caches remain readable and their source maps resolve quotes in Rust. Deleting,
replacing or re-extracting an attachment removes the old semantic sidecar.
A successful fallback without SDT also removes any stale source map.

The first Reading Mode open upgrades an older PDF on demand. It does not clear
the old extracted text before conversion, so a failed conversion leaves the PDF
and existing text usable. A successful conversion stores both SDT and the
paragraph-preserving fulltext projection. Batch re-extraction of the library is
not triggered automatically.

API:

- `GET /api/v1/bib/articles/{id}/fulltext/structured`: read a valid cache, or 404.
- `POST /api/v1/bib/articles/{id}/fulltext/structured`: reuse a valid cache or
  generate SDT and upgrade the text projection.
- The same GET/POST routes exist under
  `/articles/{id}/attachments/{key}/fulltext/structured` for an explicit attachment.

Generation uses the normal extraction concurrency limit and coalesces repeated
requests. Stale results are rejected if the original file changes during work.
The desktop bridge allows conversion requests a longer deadline than ordinary
API calls. Closing a view during generation cannot create an orphan reading
view. Reopening reuses the attachment cache.

## Figures, annotations and limits

Figures, formulas and non-semantic table representations are lazy crops of the
original PDF, using SDT's source rectangles. Tables with semantic cells render
as HTML tables. Cross references stay inside the reading view; external links
are restricted to HTTP(S)/mail. Existing PDF highlights are mapped onto the
reflowed text and recalculated when layout changes.

Zotero's mapper represents a selection on one page or two adjacent pages. The
current annotation API stores one page per annotation, so a selection spanning
two pages is saved as two page-anchored highlights. Larger selections remain
copyable but cannot be highlighted through this API. Legacy highlights saved
only in display coordinates are still displayed in the PDF; they are not
invented as semantic Reading Mode positions.

Reading Mode requires a structured source map. PDFs that require OCR report
a conversion failure when no structured text can be extracted. Figure grouping
and caption association use page geometry and can vary on unusual layouts.

## Verification

- Full SDT equality against five unchanged upstream semantic golden fixtures:
  reference links/lists, cross-page notes/paragraphs, printed contents, real
  scientific figures/tables and cross-page column-width variation.
- Vendored source/model checksums; malformed-PDF failure.
- Rust extraction tests for text, source mapping, PNG output, and cached Zotero anchors.
- Rust storage/API tests for source/version invalidation and attachment cleanup.
- Chromium tests using real extraction output: semantic layout, appearance,
  exact source-map highlight coordinates, mode toggles, location restoration,
  conversion failure and retry.
- Existing PDF text-alignment tests across DPR 1/1.5/2 and all page rotations.
