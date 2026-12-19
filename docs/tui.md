# Bibliography TUI

[English](tui.md) | [中文](tui_zh.md)

Open the local bibliography in a terminal to browse collections, search
articles, and read article details and notes.

```bash
autonomics bib tui
autonomics bib --db /path/to/bib.db tui
```

Use the desktop or web workbench for ACP conversations. Use
`autonomics run --harness <HARNESS>` for headless ACP execution.

## `bib` subcommand

Local bibliography library management. All subcommands default to the runtime
bibliography database (`AUTONOMICS_BIB_DB` → `~/.autonomics/bib.db`, the same
path the daemon uses); pass `--db <PATH>` to override.

```
autonomics bib [OPTIONS] <ACTION>

Actions:
  tui       Browse the library in the terminal
  upload    Upload a PDF (or other document) as the full text for an article
  requests  List articles that have been marked as needing full-text upload
  info      Show the current full-text status for a specific article
  list      List all articles in the library
  export    Export articles in a citation format (BibTeX, RIS, Markdown)
```

### `upload` — upload full text

```bash
autonomics bib upload \
  --pdf <PATH> \
  --article-id <ID> \
  [--collection-id <CID>]
```

Reads the file, detects the format from the extension (`pdf` / `html` / `txt`),
stores the original bytes in the runtime bibliography VFS using a SHA-256
content-addressed path, and schedules text extraction. PDFs use Zotero SDT;
HTML/TXT use `SimpleExtractor`. Extraction failure does not reject the upload; the original
remains downloadable and the text column is left empty. If `--collection-id` is given, the article's
`fetch_status` in that collection is updated to `fulltext_available`.

### `requests` — pending full-text requests

```bash
autonomics bib requests [--collection-id <CID>]
```

Lists all articles with `fetch_status = fulltext_requested`. Output includes
article ID, title, DOI, year, collection, and note.

### `info` — article detail

```bash
autonomics bib info --article-id <ID>
```

Prints the article's bibliographic metadata (title, journal, year, DOI) and —
if a full text has been uploaded — its format, source, file path, byte size, and
a 200-character text preview.

### `list` — search / list the library

```bash
autonomics bib list [--query <KEYWORDS>] [--limit <N>]
```

`--query` matches title + abstract. Default limit 50 (max 500).

### `export` — citation export

```bash
autonomics bib export \
  --format <bibtex|ris|markdown|csl_json> \
  [--collection-id <CID>] \
  [--output <PATH>] \
  [--limit <N>]
```

Export a collection or the entire library. Without `--output`, the rendered
citations are written to stdout.
