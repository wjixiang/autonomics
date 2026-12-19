# autonomics / agentik

[English](README.md) | [中文](README_zh.md)

Autonomics is a biomedical research workspace for literature, bibliography, Wiki, manuscripts and research files. Its desktop and web interfaces and headless CLI run tasks through external ACP harnesses. Autonomics manages the research data, skills, tool access and session history.

The root Cargo workspace is an active research codebase: APIs and configuration paths may still change.

## System Contract

The system spans four planes:

- **ACP sessions** use the external harness for models, conversations and permission requests.
- **Research data** includes literature, bibliography, the Wiki, manuscripts and tracked files.
- **Interfaces** include the desktop and web GUI, headless CLI and versioned HTTP API.

## System Architecture

The resident gateway keeps ACP sessions available when a frontend disconnects. It serves REST and SSE with replay, holds the state directory lock, and exposes research tools to ACP sessions through MCP. Start it with `autonomics serve` and configure an external harness in Settings.

```text
Desktop / web GUI ─┐
Headless CLI ──────┴─ REST/SSE ── Gateway ─── ACP ── External harness and model
                                     │                       │
                                     ├─ Wiki, bibliography   │
                                     └─ Managed skills, MCP ◄─┘
```

Previous built-in conversations are available in the read-only conversation archive, including older Wiki conversation cards.

## Managed skills

Use Settings → Skills to install bundled skills or take over scanned external skills. Harnesses share the managed copy through symbolic links.

## Capability Map

| Area | Main crates | What it provides |
| --- | --- | --- |
| ACP sessions | `acp`, `gateway`, `headless` | External harnesses, session events, permission requests, MCP and managed skills. |
| Knowledge | `wiki`, `manuscript-core`, `manuscript-engine` | Cell-based wiki with search, attachments, and agent tools; LaTeX manuscripts with citations resolved from the literature library. |
| Literature | `arxiv`, `openalex`, `crossref`, `semantic-scholar`, `europepmc`, `bib-types`, `bib-base` | Unified literature search and discovery (PubMed, arXiv, bioRxiv, OpenAlex, Crossref, Semantic Scholar, Europe PMC), a bibliography library, full-text storage and extraction, and BibTeX/RIS/Markdown/CSL export. |
| Data infrastructure | `vfs`, `resource-downloader`, `text-embedding` | OpenDAL-backed VFS, allowlisted downloads, and local text embeddings. |
| Scientific data clients | `eutils`, `opengwas`, `gwascatalog-sdk`, `opentargets`, `chembl`, `string-sdk`, `kegg`, `rcsb` | SDKs and agent tools for PubMed/Entrez/GEO, OpenGWAS, GWAS Catalog, Open Targets, ChEMBL, STRING, KEGG, and RCSB PDB. |
| Interfaces | `apps/autonomics`, `gateway`, `api-server`, `headless`, `apps/gui`, `acp` | Resident gateway daemon, streaming terminal chat, headless CLI execution, the `/api/v1` HTTP API, the desktop/web GUI, and an ACP endpoint for external editors. |

## Workspace Layout

```text
autonomics/
├── apps/
│   ├── autonomics/               Terminal application and CLI subcommands
│   ├── gui/                      Desktop shell and web interface
│   ├── bib-connector/            Browser connector for the bibliography
│   └── vscode-bridge/            Editor bridge for ACP clients
├── crates/
│   ├── agentik-*/                LLM SDK, types, proc macros, runtime, networking
│   ├── gateway/, headless/       Resident daemon and headless CLI execution
│   ├── api-server/               Versioned HTTP API
│   ├── runtime/                  RuntimeHost and shared agent infrastructure
│   ├── vfs/                      OpenDAL-backed virtual file system and vbash tools
│   ├── bib-*, wiki/              Literature library and wiki
│   ├── manuscript-*
│   ├── text-embedding/           Local embedding providers
│   └── ...                       Scientific API SDKs and supporting crates
├── tools/                        Zotero full-text extractor and its test fixtures
├── docs/                         Design documents and topic guides
├── infra/                        Local object-storage test environment (Garage)
└── scripts/                      Install and bibliography benchmark scripts
```

Per-user state lives under `~/.autonomics`: the SQLite/Turso databases for agents, bibliography, and wiki, the gateway token, and `vfs.toml`.

## Getting Started

### Install a prebuilt binary

Install the platform binary without rebuilding:

```bash
curl --fail --location https://raw.githubusercontent.com/auto-nomics/autonomics/main/scripts/install.sh | bash
```

The script downloads the matching Linux or macOS binary, verifies `SHA256SUMS`, and installs it to `~/.local/bin`. Override the destination with `AUTONOMICS_INSTALL_DIR`, pin a release with `AUTONOMICS_VERSION=v0.1.0`, or use `AUTONOMICS_REPO=owner/repo` for a fork.

### Build and run

Requirements:

- Rust 1.96, as pinned by `rust-toolchain.toml`; the checked-in `Cargo.lock` is used for reproducible builds.
- A C/C++ compiler for native dependencies.
- Optional: XeLaTeX for manuscript compilation.
- For the desktop/web GUI: Node.js 24 (see `apps/gui`).

```bash
git clone --recurse-submodules <repository-url>
cd autonomics
cargo run -p autonomics
```

The first full workspace build is large. If the default target directory is unsuitable, set `CARGO_TARGET_DIR=/path/to/target`.

The binary is `autonomics`; with no subcommand it prints a getting-started guide:

```bash
autonomics                         # probe + readiness guide (no side effects)
autonomics serve          # start the detached gateway daemon
autonomics serve status | stop | restart  # inspect / stop / restart the daemon
autonomics run --harness "Codex" "..." --json
autonomics bib list
```

With Cargo, pass the subcommand after `--`; for example:

```bash
cargo run -p autonomics -- run --harness "Codex" "Summarize recent GWAS meta-analyses of BMI." --json
```

### Configure the runtime

Configure and authenticate models through the external harness. When a harness advertises multiple models, choose one in the ACP session or use its model ID with `autonomics run --model`. The embedding provider for research search has its own Settings page.

Scientific API credentials must be present in the process environment. Export the variables in your shell or service definition. Use [`.env.example`](.env.example) as the template, and provide only the credentials for services you use. Common examples include:

- `OPENGWAS_TOKEN`
- `OPENALEX_API_KEY`
- `EUTILS_API_KEY`
- `PROTOCOLS_IO_ACCESS_TOKEN`
- `EMBASE_API_KEY`, `EMBASE_INSTTOKEN`, and related Embase tokens
- `UMLS_API_KEY`

By default, state is stored under `~/.autonomics`, downloaded files under `~/.autonomics/data`, and VFS mounts are read from `$AUTONOMICS_STATE_DIR/vfs.toml`. Use `AUTONOMICS_STATE_DIR`, `AUTONOMICS_DATA_DIR`, and `AUTONOMICS_BIB_DB` to relocate state.

### Use the local HTTP API

The gateway daemon serves the GUI, a Swagger UI, and the `/api/v1` API on `127.0.0.1:8765` by default. Override the address with `AUTONOMICS_HTTP_API_ADDR`. The `/api/v1` routes require a credential: either the bearer token (read from `~/.autonomics/gateway.token`, or `AUTONOMICS_HTTP_API_TOKEN` when set) or a browser session cookie. A browser gets the cookie by posting the token once to `/api/session` — the token itself is never embedded in the page, in a JS global, or in the console. If the server is exposed beyond loopback, set `AUTONOMICS_HTTP_API_TOKEN` to a fixed value so the token survives daemon restarts.

```bash
curl http://127.0.0.1:8765/api/health
curl 'http://127.0.0.1:8765/api/v1/bib/articles?query=gwas&limit=10'
```

The API also exposes ACP sessions (`/api/v1/acp/sessions`), the SSE event stream (`/api/v1/events`), the wiki (`/api/v1/wiki…`), and the VFS (`/api/v1/vfs…`). The frontend development workflow is documented in [docs/api-server_zh.md](docs/api-server_zh.md).

## Development

```bash
# Compile all test targets without running tests.
cargo test --workspace --no-run

# Focused test loops.
cargo test -p agentik-core
cargo test -p runtime
cargo test -p gateway
cargo test -p api-server
cargo test -p bib-base
cargo test -p wiki
cargo test -p vfs

# Formatting and lint.
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
```

Some tests call live public APIs or require credentials. External-resource tests are marked `#[ignore]`; run them explicitly with `cargo test -- --ignored` only when the dependency is available.

## Documentation

Many topic guides have Chinese editions (`*_zh.md`) alongside the English originals.

### Platform and infrastructure

- [SDK guide](docs/sdk.md): messages, streaming, provider adapters, tools, files, batches, and usage.
- [Agent runtime](docs/agent-runtime.md): agent loop, context, memory, lifecycle, and orchestration.
- [Tool authoring](docs/tool-authoring.md): typed `ToolFunction` inputs and generated schemas.
- [Gateway architecture](docs/design/gateway-architecture.md): the resident daemon, wire protocol, and multi-frontend design (Chinese).
- [Headless run design](docs/headless-run-design.md): `autonomics run`, the `RunEvent` contract, and exit codes (Chinese).
- [Model strategy groups](docs/design/model-strategy-groups.md): ordered and weighted model selection (Chinese).
- [Knowledge-centric entries](docs/design/knowledge-centric-entries_zh.md) and [wiki as information index](docs/design/wiki-information-index_zh.md) (Chinese).
- [Local infrastructure](infra/README.md): the Garage object-storage test stack.

### Literature, bibliography, and knowledge

- [Literature search roadmap](docs/literature-search-roadmap_zh.md) and the P1–P5 design notes `docs/literature-search-*` (Chinese).
- [Zotero alignment](docs/zotero-alignment.md), [annotations](docs/zotero-annotations.md), [collections](docs/zotero-collections.md), [reading mode](docs/zotero-reading-mode.md).
- [PMC full-text storage](docs/pmc-fulltext-storage.md).
- [Manuscript workspace](docs/engineering/manuscript-workspace.md) (Chinese).

### Research workflow

- [TUI guide](docs/tui.md)
- [API Server (HTTP API)](docs/api-server_zh.md) (Chinese)

## Scope and Boundaries

- External API behavior, rate limits, credentials, dataset availability, and service terms remain the responsibility of the caller.
- Agents act through the tools the runtime exposes and never hold git, registry, or host-filesystem credentials.
- KEGG is available for academic use; nonacademic use requires an appropriate KEGG license.
- Dataset and model checkpoints carry their own terms; review them before use in production or commercial work.
- This system is research software and is not a certified clinical or regulatory decision system.

## License

The workspace metadata declares the MIT license for Autonomics packages that inherit it; no standalone top-level license file is currently checked in. Vendored third-party software retains its upstream license. Dataset and model checkpoints carry their own terms.

## Central resource downloads

Agents can download allowlisted HTTP(S) files with the `resource_download` tool. The shared downloader is configured by `state_dir/resource-downloader.toml`; when that file is absent it is deny-by-default. The policy supports host/subdomain and path-prefix rules, destination confinement, byte limits, redirect revalidation, SHA-256 verification, and background progress. Host-managed S3/OSS profiles can also be declared in the same manifest and referenced without exposing credentials to agents.
