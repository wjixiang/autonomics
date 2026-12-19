# Zotero structured PDF extraction

The PDF extraction path is **Zotero SDT**.
Reading Mode requires SDT and reports conversion failures instead of showing
flattened fallback text as structured content.

## Rust backend

Autonomics extracts PDFs in Rust and emits SDT 1.2.0 with processor version
10002. The extractor uses PdfOxide for glyph and page geometry, vector paths,
and raster images. Rust serves new extractions and resolves PDF quotes for
both current and legacy SDT caches. Existing caches are reused until
re-extraction. Release packages include extraction in the Autonomics binary.

The standalone executable reads PDF bytes from stdin and writes one JSON
object with `text`, `extractor`, `structure`, and base64 image payloads.

```sh
cargo run --locked -p bib-base --bin zotero-extractor < paper.pdf > result.json
```

The Rust backend clusters vector and raster marks in page coordinates. A
shared caption can join panels across columns or rows. Aligned panels without
a caption can also join when the intervening space contains no body text.
The PNG crop includes nearby panel labels and axis text. Caption matching
relies on figure labels and same-page geometry. Unlabelled disjoint panels, outlined captions, and
drawings whose boundaries are absent from the extracted paths can still be
missed or split. Multi-column body-text order and cross-page layout retain
the existing limitations.

## Agent figure access

The Rust backend inserts `![PDF page 2](images/z-….png)` before the associated
caption. Without a recognized caption, it uses nearby text below the figure
or the end of the page. The SDT caption links back to the figure region.
SDT paths and quote offsets stay tied to the original text nodes. Failed image writes remove the corresponding generated links.

For previously extracted PDFs, `bib_get_article` also looks up the current
SDT cache. It returns stored, tool-sized images in `figure_refs`. Pass an
entry and the article ID to `bib_read_figure` to get an image block. The
`images/` prefix is a tool reference relative to the attachment.

## Upstream reference implementation

The vendored Node extractor remains available for SDT comparison and the
reader compatibility tests.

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

### Reference figure image export

After SDT assembly, every image block that is not `flowClass: "excluded"` is
rendered from its `anchor.pageRects` region through the vendored pdf.js at
scale 4 (clamped to 16 megapixels) and encoded as PNG via `@napi-rs/canvas`.
Figures are named `z-<sha256[:16]>.png` — content-addressed, so re-extraction
of the same PDF overwrites in place — and each rendered block carries the
resulting file name as a host-extension `imageRef` field on its structure
node. The Rust host persists them alongside extracted markdown figures and serves
them through the same route; golden-structure tests strip `imageRef` before
comparing. Payloads are base64 in `images: [{ name, data }]`, capped at 64
figures, 15 MiB each and 32 MiB total. A failed render logs a warning and
leaves the block without an `imageRef`; `ZOTERO_EXTRACT_IMAGES=0` disables the
whole pass.

The Rust backend also recognizes `ZOTERO_EXTRACT_IMAGES=0` to omit PNG
payloads. Its page and image budgets limit rendering resource use. A blocking
worker keeps its concurrency permit if a client disconnects.

## Development and verification

```sh
cargo test --locked -p bib-base --lib zotero_extract::
npm --prefix tools/zotero-extractor test
node tools/zotero-extractor/build-frontend.mjs
npm --prefix apps/gui run test:reading
npm --prefix apps/gui run test:pdf
cargo test -p bib-base --lib structured_tests
cargo test -p api-server --test api bib_structured_fulltext
cargo test -p api-server --test api bib_zotero_migrates
```

The JavaScript tests compare five synthetic/CC-BY scientific PDF fixtures against the **entire SDT structure** to Zotero's semantic
golden fixtures, normalizing only creation date and processor version as in
upstream's test helper. Browser tests feed real extraction results through the
reader, check semantic blocks, appearance changes, PDF annotation mapping,
position restoration and failed-conversion recovery.

Rebuild the generated GUI module after changing the vendored reader version.
Review the processor/schema versions in Rust's cache validator when updating
upstream. See [THIRD_PARTY.md](THIRD_PARTY.md) for provenance and notices.
