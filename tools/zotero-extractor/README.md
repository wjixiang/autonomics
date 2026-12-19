# Zotero structured PDF extraction

The PDF extraction path is **Zotero SDT**.
Reading Mode requires SDT and reports conversion failures instead of showing
flattened fallback text as structured content.

## Rust backend

The default adapter delegates PDF parsing to vendored PDF.js, layout
segmentation to the Zotero ONNX models, and SDT assembly to Zotero's document
worker. The Rust host handles the subprocess, resource limits, cache, and
storage. The bundled reader uses SDT paths and UTF-16 text maps for selection
and annotation geometry.

The new backend uses PdfOxide for glyph boxes, page labels, and embedded
images and vector paths. Rust groups glyphs into lines and paragraphs, detects
headings, builds the SDT catalog and text maps, exports figure regions as PNG, and
resolves quotes against native sidecars. It uses SDT schema 1.2.0 with its own
processor version (10002) and preserves the PDF fingerprint and coordinate
conventions used by the reader.

Run the Rust executable with the same PDF/stdin and JSON/stdout protocol:

```sh
cargo run --locked -p bib-base --bin zotero-extractor < paper.pdf > result.json
```

Set `ZOTERO_EXTRACTOR_BACKEND=rust` when starting the server to use the Rust
backend for new PDF extractions. The server can read either version of a
cached sidecar. Existing sidecars are reused until re-extraction. Quotes for
Rust sidecars are resolved without a Node subprocess. The JavaScript path
continues to handle quotes for older sidecars.

The Rust backend clusters vector and raster marks in page coordinates. A
shared caption can join panels across columns or rows. Aligned panels without
a caption can also join when the intervening space contains no body text.
The PNG crop includes nearby panel labels and axis text. Caption matching relies on figure labels
and same-page geometry. Unlabelled disjoint panels, outlined captions, and
drawings whose boundaries are absent from the extracted paths can still be
missed or split. Multi-column body-text order and cross-page layout retain
the existing limitations. The JavaScript worker remains the default.

## Agent figure access

The Rust backend inserts `![PDF page 2](images/z-….png)` before the associated
caption. Without a recognized caption, it uses nearby text below the figure
or the end of the page. The SDT caption links back to the figure region. The server adds a page-indexed list to the Zotero worker's
plain-text projection. SDT paths and quote offsets stay tied to the original
text nodes. Failed image writes remove the corresponding generated links.

For previously extracted PDFs, `bib_get_article` also looks up the current
SDT cache. It returns stored, tool-sized images in `figure_refs`. Pass an
entry and the article ID to `bib_read_figure` to get an image block. The
`images/` prefix is a tool reference relative to the attachment.

## Setup

Use Node.js 22 or newer:

```sh
npm ci --prefix tools/zotero-extractor
```

The ONNX models, PDF.js sources, CMaps, font files and decoders are vendored.
Conversion runs locally on the CPU and does not download models or send PDF
content to Zotero.

Run the adapter directly:

```sh
node tools/zotero-extractor/extract.mjs < paper.pdf > result.json
```

Input is PDF bytes on stdin. Stdout is one JSON response with `text`,
`extractor: "zotero-sdt"`, the complete `structure`, and `images`. Paragraph
separators are preserved by Zotero's own `getFulltextFromStructuredText`.
Diagnostics and progress are written to stderr. No uploaded filename becomes a
shell command.

## Figure image export

After SDT assembly, every image block that is not `flowClass: "excluded"` is
rendered from its `anchor.pageRects` region through the vendored pdf.js at
scale 4 (clamped to 16 megapixels) and encoded as PNG via `@napi-rs/canvas`.
Figures are named `z-<sha256[:16]>.png` — content-addressed, so re-extraction
of the same PDF overwrites in place — and each rendered block carries the
resulting file name as a host-extension `imageRef` field on its structure
node. The Rust host persists them alongside extracted markdown figures and serves
them through the same route; golden-structure tests strip `imageRef` before
comparing. Payloads are base64 in `images: [{ name, data }]`, capped at 64
figures, 15 MiB each and 32 MiB total (the JSON stays well under the host's
128 MiB stdout bound). A failed render downgrades to a stderr warning and
leaves the block without an `imageRef`; `ZOTERO_EXTRACT_IMAGES=0` disables the
whole pass.

Rust enforces a 180-second subprocess timeout, cancels the child if the request
is dropped, bounds response/diagnostic sizes, and drains both pipes while
writing the input. Each Node process runs ONNX single-threaded; process-wide
bibliography extraction permits bound CPU concurrency.

## Packaging

Release builds run `node tools/zotero-extractor/package-runtime.mjs <output>`
on the target OS/architecture. The output contains the pinned sources/models,
production dependencies, a copy of Node and its license. Ship it next to the
server as `zotero-extractor/`; the release archive and installer already do this.
The packaged Node is used automatically, so release installations do not need a
separate system Node installation. `@napi-rs/canvas` includes a native component,
which is why packaging must run on the target platform.

`ZOTERO_EXTRACTOR_PATH` can point to `extract.mjs` elsewhere. `ZOTERO_NODE` can
point to a Node executable. Source-tree builds discover the checked-in adapter
automatically. Source inputs are pinned in [UPSTREAM.json](UPSTREAM.json); no
floating Git/network dependency is used at runtime.

## Development and verification

```sh
cargo test --locked -p bib-base --lib zotero_extract::native::tests
npm --prefix tools/zotero-extractor test
node tools/zotero-extractor/build-frontend.mjs
npm --prefix apps/gui run test:reading
npm --prefix apps/gui run test:pdf
cargo test -p bib-base --lib zotero_extract::tests -- --ignored
cargo test -p bib-base --lib structured_tests
cargo test -p api-server --test api bib_structured_fulltext
cargo test -p api-server --test api bib_zotero_migrates -- --ignored
```

The JavaScript tests compare five synthetic/CC-BY scientific PDF fixtures against the **entire SDT structure** to Zotero's semantic
golden fixtures, normalizing only creation date and processor version as in
upstream's test helper. Browser tests feed real extraction results through the
reader, check semantic blocks, appearance changes, PDF annotation mapping,
position restoration and failed-conversion recovery.

Rebuild the generated GUI module after changing the vendored reader version.
Review the processor/schema versions in Rust's cache validator when updating
upstream. See [THIRD_PARTY.md](THIRD_PARTY.md) for provenance and notices.
