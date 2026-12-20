<h1 align="center">
  <img src="apps/gui/public/icons/autonomics.svg" width="104" height="104" alt="Autonomics logo"><br>
  Autonomics
</h1>

<p align="center">
  A local workspace for biomedical research.<br>
  Search papers, annotate PDFs, discuss passages with an agent and cite sources in your wiki.
</p>
<p align="center">
  <a href="README_zh.md">简体中文</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#demo">Demo</a> ·
  <a href="#agents">Agents</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/demos/workbench-en-dark.png">
    <img src="docs/demos/workbench-en-light.png" width="1152" alt="A highlighted passage in the PDF reader beside an agent session comparing weekday and weekend activity peaks. The message includes the passage from page 1.">
  </picture>
  <br>
  <a href="docs/demos/walkthrough-en.gif">Watch the 22-second demo</a> ·
  <em>Recorded on <code>main</code> with simulated data and a scripted reply.</em>
</p>

## Quick start

Install the prebuilt workbench on Ubuntu 24.04 or a compatible Linux x86_64 system, or on an Apple Silicon Mac.

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
autonomics serve
```

Open [the workbench](http://127.0.0.1:8765/) and sign in with the token from `~/.autonomics/gateway.token`. You can import papers, annotate PDFs and write wiki entries without an agent.

The gateway runs in the background. Use `autonomics serve status` to check its address and `autonomics serve stop` to shut it down. The [installer](scripts/install.sh) checks the release archive against `SHA256SUMS` and defaults to `~/.local/bin`. Set `AUTONOMICS_INSTALL_DIR` to use another directory.

### Windows x64

In PowerShell, run the following for the first Windows release, v0.1.19, or any later release. Windows 10 and 11 x64 are supported. If the Microsoft Visual C++ v14 runtime is missing, install the x64 redistributable first. [Microsoft download](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist/#latest-supported-redistributable-version)

```powershell
$installer = Join-Path $env:TEMP 'autonomics-install.ps1'
curl.exe -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.ps1 -o $installer
if ($LASTEXITCODE -ne 0) { throw 'Installer download failed.' }
powershell -NoProfile -ExecutionPolicy Bypass -File $installer
& "$env:LOCALAPPDATA\Autonomics\bin\autonomics.exe" serve
```

To update, run the script again with `-Update`. It restarts a running gateway after replacing the executable. The default install directory is `%LOCALAPPDATA%\Autonomics\bin`.

Use the workbench for configuration and library access while the gateway is running. Stop the gateway before running CLI commands that open its databases, such as `autonomics config` and `autonomics bib`.

<details>
<summary>Build from source</summary>

Install Git, rustup, a C/C++ toolchain and Node.js 24 with npm. The repository pins [Rust 1.96.0](rust-toolchain.toml).

```bash
git clone https://github.com/wjixiang/autonomics.git
cd autonomics
npm ci --prefix apps/gui
npm --prefix apps/gui run build:gateway
cargo build --locked -p autonomics
export PATH="$PWD/target/debug:$PATH"
autonomics serve
```

Run `npm --prefix apps/gui run desktop` to open the same workspace in the [Electron app](apps/gui/README.md).

</details>

## Update a prebuilt installation

Run the installer with `--update` to install the latest published release over the existing binary. Use the same `AUTONOMICS_INSTALL_DIR` you used at installation. On Linux, use Ubuntu 24.04 or a compatible distribution.

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash -s -- --update
```

Set `AUTONOMICS_VERSION` on the `bash` side of the pipe to install a specific release tag. After updating a running workbench, finish active tasks and run `autonomics serve restart` on versions that support the gateway. The installer only writes to the installation directory.

## Demo

**Does a later peak mean more activity over the whole day?** Try it with *Daily activity rhythms*, a fictional paper included in [docs/demos](docs/demos/).

<details>
<summary>Watch how to share a highlight and follow a wiki citation back to the PDF (22 seconds)</summary>

![A right-button drag adds the highlighted sentences to a draft. The user opens the reference to check the quoted passage, then follows a numbered citation from the wiki to the paper.](docs/demos/walkthrough-en.gif)

</details>

1. **Import the record.** Open **Bibliography → … → Import file** and select [daily-activity.bib](docs/demos/daily-activity.bib). Click **Preview import**, then **Import 1 selected**.
2. **Mark the evidence.** Select *Daily activity rhythms*, use **Upload attachment** to add [daily-activity.pdf](docs/demos/daily-activity.pdf), then click **Read PDF**. Choose **Highlight text** and drag across the two sentences above Figure 1.
3. **Ask an agent (optional).** Open an [ACP session](#agents) beside the PDF. Hold the **right mouse button** and drag the highlight into the conversation. Ask the question above. Expand the reference under your message to check the quoted passage and page number.
4. **Cite the paper.** Create an entry in **Knowledge base**. Write your conclusion in a Markdown cell, type `[@daily` and choose the paper. Press **Shift+Enter** to save. Hover over the citation number to preview the source or click it to reopen the library record.

**Check your reading.** Both peaks reach 90 units, at 09:00 on weekdays and 11:00 on weekends. The excerpt alone cannot establish the daily totals. In *How the data were made*, the authors explain that they shifted the same 24 hourly values by two hours, so the totals match.

## Working with your own papers

| Task | Where to start |
| --- | --- |
| Find papers | Search PubMed, OpenAlex, arXiv, Crossref and Semantic Scholar in **Discover**. Review candidate records before importing them. |
| Bring in a library | Import by DOI, PMID or arXiv ID, load BibTeX, RIS or Zotero JSON, or capture a page with the [browser connector](apps/bib-connector/). |
| Review evidence | Organize collections, save searches, and search attachment text and annotations. Use **Ctrl+K** to find papers, wiki entries and open tabs. |
| Write and share | Connect wiki entries with `[[links]]`, revisit earlier versions, and use **Export and cite** to copy formatted citations or export BibTeX, RIS, Markdown or CSL JSON. |

## Agents

Autonomics connects to external agents through the Agent Client Protocol (ACP). The agent handles model access. Autonomics saves session history and displays permission requests.

1. Install and sign in to a [supported agent](crates/acp/src/presets.rs), then enable its adapter in **Settings → ACP Harnesses**.
2. Open **External ACP → New ACP session** and choose the adapter. Drag the session tab to the right edge of the PDF reader to split the view.
3. If the agent needs to search the library or wiki, enable **Attach local ARE MCP** for a compatible adapter and choose **Knowledge MCP access**. Start with **Read-only** for queries.

Manage skills in **Settings → Skills** and additional Model Context Protocol (MCP) servers in **Settings → MCP Servers**. Check which passages and files you share with the agent, especially when it uses a remote model.

For a single command-line task, replace `Codex` with the name or ID of an enabled adapter. The prompt supplies the data directly. With `--json`, each output line contains one event.

```bash
autonomics run --harness "Codex" --json \
  "Activity peaks at 90 units at 09:00 on weekdays and 11:00 on weekends. Compare the peaks."
```

## Local gateway and API

The browser, desktop app and CLI share one gateway. It keeps active sessions running when you close a window and streams updates to reconnecting clients. Explore the HTTP API in the [local Swagger UI](http://127.0.0.1:8765/swagger-ui/) or read the [API guide in Chinese](docs/api-server_zh.md).

**Local access.** The gateway listens on `127.0.0.1` by default. Routes such as `/api/v1/state` require a bearer token or an authenticated browser session. The bibliography and wiki APIs accept local requests without credentials by default. Set `AUTONOMICS_HTTP_API_TOKEN` before starting the gateway to require authentication on those routes too. Use that token to sign in.

<details>
<summary>Storage, configuration and a library query</summary>

| Setting | Default | Environment variable |
| --- | --- | --- |
| State directory | `~/.autonomics` | `AUTONOMICS_STATE_DIR` |
| Bibliography | `bib.db` in the state directory | `AUTONOMICS_BIB_DB` |
| Downloaded data | `~/.autonomics/data` | `AUTONOMICS_DATA_DIR` |
| Gateway | `127.0.0.1:8765` | `AUTONOMICS_HTTP_API_ADDR` |
| Browser sign-in and API token | `gateway.token` in the state directory | `AUTONOMICS_HTTP_API_TOKEN` |

The state directory also holds `wiki.db`, `acp.db` and `config.db`. Run `autonomics config show --with-sources` to inspect effective settings. Supply credentials for external research services through the gateway's [environment variables](.env.example).

If port 8765 is busy, run `autonomics config set runtime.gateway.bind_addr 127.0.0.1:8877` before starting the gateway. Use the new port in the browser and API requests.

With the default settings, check gateway health and find the demo article.

```bash
curl -fsS http://127.0.0.1:8765/api/health
curl -fsS -H "Authorization: Bearer $(cat "$HOME/.autonomics/gateway.token")" \
  'http://127.0.0.1:8765/api/v1/bib/articles?query=activity&limit=5'
```

</details>

## Development

The Rust gateway embeds the web client. Run `npm --prefix apps/gui run build:gateway` after frontend changes and rebuild the binary. For live development, start the gateway and run `npm --prefix apps/gui run dev` to open Vite on port 1420.

```bash
cargo fmt --all --check
cargo clippy --workspace --locked -- -D warnings
cargo test --locked -p bib-base
```

Replace `bib-base` with the crate you changed. Run bibliography browser tests from `apps/gui/` with `npx playwright install chromium` followed by `npm run test:bib-search`.

| Area | Source and guides |
| --- | --- |
| Interfaces | [CLI](apps/autonomics/) · [React and Electron](apps/gui/) · [Headless runs](crates/headless/) |
| Sessions and tools | [ACP](crates/acp/) · [Gateway](crates/gateway/) · [HTTP API](crates/api-server/) · [Tool authoring](docs/tool-authoring.md) |
| Research tools | [Runtime](crates/runtime/) · [Tool definitions](crates/research-tools/) · [Bibliography](crates/bib-base/) · [PDF extraction](tools/zotero-extractor/) · [Wiki](crates/wiki/) |
| Data clients | [OpenGWAS](crates/opengwas/) · [ChEMBL](crates/chembl/) · [STRING](crates/string-sdk/) · [KEGG](crates/kegg/) · [RCSB PDB](crates/rcsb/) |
| Design notes | [Gateway architecture](docs/design/gateway-architecture.md) · [Headless runs](docs/headless-run-design.md) · [Literature search roadmap in Chinese](docs/literature-search-roadmap_zh.md) |

## License and research use

The [workspace manifest](Cargo.toml) declares MIT for packages that inherit its license. Third-party code, datasets, model weights and external services such as KEGG have their own terms.
