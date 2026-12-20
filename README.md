# Autonomics

[English](README.md) · [简体中文](README_zh.md)

Autonomics is a biomedical research workspace for finding papers, managing a reference library, organizing notes in a wiki, and working with agents. Use it in your browser or through the Electron desktop app, or run individual agent tasks from the command line.

## What you can do

- **Discover literature.** Search sources such as PubMed, Europe PMC, arXiv, bioRxiv, OpenAlex, Crossref, and Semantic Scholar, then save papers to your bibliography.
- **Read and organize papers.** Import records by DOI, PMID, or arXiv ID. Organize them into collections, read and annotate PDFs, and export citations in BibTeX, RIS, Markdown, or CSL JSON.
- **Build a research wiki.** Keep notes and attachments in searchable entries with version history. Add a paper, a passage from the reader, or a knowledge entry as context for an agent session.
- **Run research tasks with agents.** Connect an external harness through the Agent Client Protocol (ACP). Autonomics provides session history, permission prompts, managed skills, and research tools through the Model Context Protocol (MCP). Available tools include clients for resources such as OpenGWAS, ChEMBL, STRING, KEGG, and RCSB PDB.

## Quick start

The current [release](https://github.com/wjixiang/autonomics/releases/latest) provides a CLI and gateway binary for Linux x86_64 and Apple Silicon macOS. The installer checks the archive against `SHA256SUMS` and installs the binary to `~/.local/bin` by default.

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh \
  | AUTONOMICS_REPO=wjixiang/autonomics bash
export PATH="$HOME/.local/bin:$PATH"
autonomics serve
```

Open [the local workbench](http://127.0.0.1:8765/). For the default local setup, sign in with the token stored in `~/.autonomics/gateway.token`. Use `autonomics serve status` to check the gateway.

To use an agent, install and authenticate an ACP-compatible harness, then add or enable it in **Settings → ACP Harnesses**. Open a session in the workbench, or use the configured harness name or ID from the CLI:

```bash
autonomics run --harness "Codex" "Summarize a paper from my research library." --json
```

Replace `Codex` with your configured harness name if it differs. The harness handles model access and authentication. The `--json` flag emits one event per line for scripts. See `autonomics run --help` for model selection, timeouts, and output options.

Set `AUTONOMICS_VERSION` to a release tag to pin the installer, or `AUTONOMICS_INSTALL_DIR` to choose another destination. See the [GUI guide](apps/gui/README.md) to run or package the desktop app.

## Gateway and local state

The resident gateway serves the web app and the versioned HTTP API. Desktop and web clients use HTTP and replayable server-sent events (SSE). Agent runs can continue when a frontend disconnects while the gateway remains running. The gateway connects to external harnesses over ACP and exposes research tools to their sessions over MCP.

| Setting | Default | Environment override |
| --- | --- | --- |
| Gateway address | `127.0.0.1:8765` | `AUTONOMICS_HTTP_API_ADDR` |
| State directory | `~/.autonomics` | `AUTONOMICS_STATE_DIR` |
| Downloaded research data | `~/.autonomics/data` | `AUTONOMICS_DATA_DIR` |
| Bibliography database | `bib.db` in the state directory | `AUTONOMICS_BIB_DB` |
| Gateway authentication token | `gateway.token` in the state directory | `AUTONOMICS_HTTP_API_TOKEN` |

The state directory also holds the ACP, wiki, and configuration databases and the optional VFS mount file `vfs.toml`. Set credentials for the scientific services you use in the gateway process environment using [`.env.example`](.env.example) as a reference. Manage installed harness skills in **Settings → Skills**.

The health endpoint is available at `/api/health`. Requests under `/api/v1` use a bearer token or an authenticated browser session. For example, with the default token file:

```bash
curl --fail --silent --show-error http://127.0.0.1:8765/api/health
curl --fail --silent --show-error \
  -H "Authorization: Bearer $(cat "$HOME/.autonomics/gateway.token")" \
  'http://127.0.0.1:8765/api/v1/bib/articles?query=gwas&limit=10'
```

See [Swagger UI](http://127.0.0.1:8765/swagger-ui/) and the [HTTP API guide](docs/api-server_zh.md) for session, event, bibliography, wiki, and VFS routes.

## Build from source

Install Rust via rustup using the toolchain pinned in [`rust-toolchain.toml`](rust-toolchain.toml), Node.js 24 with npm, and a C/C++ toolchain. From a fresh checkout:

```bash
git clone https://github.com/wjixiang/autonomics.git
cd autonomics
npm ci --prefix apps/gui
npm --prefix apps/gui run build:gateway
cargo build --locked -p autonomics
cargo run --locked -p autonomics -- serve
```

Run `build:gateway` before building the gateway on a clean checkout or after frontend changes. It type-checks the GUI and writes the web bundle to `crates/gateway/gui-dist/`, which the Rust build embeds. For frontend development, run `npm --prefix apps/gui run dev` to start Vite on port 1420.

Run repository checks from the root:

```bash
cargo fmt --all --check
cargo clippy --workspace --locked -- -D warnings
cargo test --locked -p bib-base
```

Replace `bib-base` with the crate you changed. Some ignored tests need external services, data, or credentials. For bibliography browser tests, run `npx playwright install chromium` and `npm run test:bib-search` from `apps/gui/`.

## Repository guide

| Path | Contents |
| --- | --- |
| [`apps/autonomics/`](apps/autonomics/) | CLI for the gateway, headless ACP runs, bibliography, and configuration |
| [`apps/gui/`](apps/gui/) | React web app and Electron desktop shell |
| [`crates/gateway/`](crates/gateway/) · [`crates/api-server/`](crates/api-server/) | Resident daemon, HTTP API, and event streaming |
| [`crates/runtime/`](crates/runtime/) · [`crates/research-tools/`](crates/research-tools/) | Shared research services and agent tool definitions |
| [`crates/bib-base/`](crates/bib-base/) · [`crates/wiki/`](crates/wiki/) | Bibliography, full text, and wiki storage |
| [`apps/bib-connector/`](apps/bib-connector/) · [`tools/zotero-extractor/`](tools/zotero-extractor/) | Browser capture and full-text extraction |

Read the [gateway architecture](docs/design/gateway-architecture.md), [headless run design](docs/headless-run-design.md), [tool authoring guide](docs/tool-authoring.md), and [literature search roadmap](docs/literature-search-roadmap_zh.md) for implementation details.

## License and research use

Autonomics packages that inherit the workspace metadata declare MIT in [`Cargo.toml`](Cargo.toml). Vendored code, datasets, model checkpoints, and external services are subject to their own terms. Check service-specific licensing and usage limits, including KEGG's terms, for your intended use. Autonomics is research software.
