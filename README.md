<h1 align="center">
  <img src="apps/gui/public/icons/autonomics.svg" width="70" height="70" alt="" valign="middle"> Autonomics ARE
</h1>

<p align="center">
  <a href="https://github.com/wjixiang/autonomics/releases"><img src="https://img.shields.io/github/v/release/wjixiang/autonomics?include_prereleases&amp;color=1675be" alt="GitHub release"></a>
  <a href="Cargo.toml"><img src="https://img.shields.io/badge/license-MIT-1778b5" alt="MIT"></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-1675be" alt="macOS, Windows, Linux"></a>
</p>

<p align="center"><sub><a href="README_zh.md">简体中文</a> · Agentic Research Environment</sub></p>

<h2 align="center">A multi-agent workspace for research</h2>

<p align="center">
  Bring your own agents to write code, analyze data and check each other’s work.<br>Review the raw data, code changes, interactive figures and papers side by side.
</p>

<p align="center">
  <img src="docs/harnesses/codex.svg" alt="" width="21" height="21" align="absmiddle">&nbsp;Codex&emsp;
  <img src="docs/harnesses/claude-code.svg" alt="" width="21" height="21" align="absmiddle">&nbsp;Claude&nbsp;Code&emsp;
  <img src="apps/gui/src/features/acp/agent-icons/gemini.png" alt="" width="22" height="22" align="absmiddle">&nbsp;Gemini&nbsp;CLI&emsp;
  <img src="docs/harnesses/opencode.svg" alt="" width="29" height="29" align="absmiddle">&nbsp;OpenCode&emsp;
  <img src="docs/harnesses/copilot.svg" alt="" width="22" height="22" align="absmiddle">&nbsp;GitHub&nbsp;Copilot&emsp;
  <img src="apps/gui/src/features/acp/agent-icons/cursor.png" alt="" width="21" height="21" align="absmiddle">&nbsp;Cursor
</p>

<h3 align="center">
  <a href="https://github.com/wjixiang/autonomics/releases">Download Autonomics ARE</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="#agents">Connect agents</a>
</h3>

<p align="center">
  <img src="docs/demos/research-en.png" width="1160" alt="Leukemia remission study with a session list, Kaplan–Meier curves in Claude Code, a script review and results table in Codex, and the Git diff.">
</p>

## Studying leukemia remission

Who counts as being at risk when a remission ends and another participant’s follow-up stops in the same week? These recordings show Claude Code and Codex working with the 42 historical trial records in [MASS::gehan](https://stat.ethz.ch/R-manual/R-devel/library/MASS/html/gehan.html). Waiting times are shortened.

<table>
<tr>
<td width="43%" valign="middle">

### Ask a question about the raw data

Choose Codex or Claude Code from the **+** menu in a workspace. One session can check the records while another reviews the analysis script.

In week 6, the 6-MP arm had three events and one right-censored observation. All four belong in the risk set at the start of that week.

</td>
<td width="57%" valign="middle">
  <a href="docs/demos/harness-en.gif"><img src="docs/demos/harness-en.gif" width="680" alt="Selecting Codex in a workspace and asking it to count events and censorings in gehan.csv at week 6."></a>
</td>
</tr>
<tr>
<td width="43%" valign="middle">

### Inspect the curves week by week

Move across the Kaplan–Meier curves in the Claude Code session to see the estimated probability of remaining in remission and the number at risk. Click to pin a week or toggle the censor marks.

At week 12 the estimates are 75.3% for 6-MP and 19.0% for control.

</td>
<td width="57%" valign="middle">
  <a href="docs/demos/remission-en.gif"><img src="docs/demos/remission-en.gif" width="680" alt="Selecting weeks and toggling censor marks on the two remission curves."></a>
</td>
</tr>
<tr>
<td width="43%" valign="middle">

### Check the code behind the result

Open **Git changes** next to the Codex session and expand `km.py`. Two lines show how the script changed its event coding and which observations it counted at risk.

The corrected medians are 23 weeks for 6-MP and 8 weeks for control.

</td>
<td width="57%" valign="middle">
  <a href="docs/demos/review-en.gif"><img src="docs/demos/review-en.gif" width="680" alt="Opening the Git diff for the Python analysis and checking both changes against the results table."></a>
</td>
</tr>
</table>

<details>
<summary>Reproduce the analysis</summary>

1. Save [gehan.csv](https://vincentarelbundock.github.io/Rdatasets/csv/MASS/gehan.csv) and the [corrected km.py](docs/demos/km.py) in one directory. Choose it in **External ACP → Workspaces → Open local folder**.
2. [Connect an agent](#agents) and click **+** next to the workspace to start two sessions. Ask one to count events and censorings by arm and the other to run `python3 km.py` to verify the medians. You can also run the script directly in a terminal.
3. The [interactive figure](docs/demos/remission.tsx) embeds weekly event and censor counts. Paste its source into a wiki TSX cell, save and run it to explore the curves.

In the source data, `time` measures weeks in remission. A value of `cens = 1` means remission ended and `cens = 0` means right censoring. At week `t` the risk set includes all records with `time >= t`. These are descriptive estimates for each arm of [a matched-pair trial](https://pubmed.ncbi.nlm.nih.gov/21730077/). No between-group test is performed.

</details>

## More research workflows

- **Compare methods.** Open an existing project or create a research workspace with `inputs/`, `work/` and `outputs/`. Use separate Git worktrees when two implementations need to change the same code.
- **Split a view or hand off work.** Drag a session tab to the right edge. Use `/fork` to explore an alternative or **Hand off from here** to pass context to another agent.
- **Track data and compute.** Inspect versions, replicas and lineage in **Data Lake**. With SSH and a [remote executor](apps/autonomics-executor/) configured, grant a session access to a remote workspace to submit jobs, read logs or cancel a run.
- **Check the evidence.** Search PubMed, OpenAlex or arXiv in **Discover**. Share a [desktop browser tab](apps/gui/README.md#use-the-browser-with-an-agent) or right-drag a PDF highlight into a session with its page number. Type `[@` in a wiki entry to cite a source alongside your findings.

## Quick start

Install a [release](https://github.com/wjixiang/autonomics/releases) or build from source below. Once the gateway starts, open [the workbench](http://127.0.0.1:8765/), sign in with the token from `~/.autonomics/gateway.token` and [connect an agent](#agents).

### Linux and macOS

Prebuilt binaries support Ubuntu 24.04 or a compatible Linux x86_64 system and Apple Silicon Macs.

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
autonomics serve
```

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

<details>
<summary>Update a prebuilt installation on Linux or macOS</summary>

Run the installer with `--update` to install the latest published release over the existing binary. Use the same `AUTONOMICS_INSTALL_DIR` you used at installation. On Linux, use Ubuntu 24.04 or a compatible distribution.

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash -s -- --update
```

Set `AUTONOMICS_VERSION` on the `bash` side of the pipe to install a specific release tag. After updating a running workbench, finish active tasks and run `autonomics serve restart` on versions that support the gateway. The installer only writes to the installation directory.

</details>

## Agents

Autonomics ARE connects to your own agents through the Agent Client Protocol (ACP). Each agent manages model sign-in and usage.

1. Install and sign in to an agent from the [ACP presets](crates/acp/src/presets.rs). In **Settings → ACP Harnesses**, follow the setup instructions for its adapter and enable it.
2. Go to **External ACP → Workspaces**. Choose **New research workspace** or **Open local folder**. Click **+** next to the workspace, select an adapter and send a task. Start with the [remission study](#studying-leukemia-remission).
3. To search the library and wiki, enable **Attach local ARE MCP** on a compatible adapter and set **Knowledge MCP access** to **Read-only**. Manage additional tools in **Settings → Skills** and **Settings → MCP Servers**.

Check which files, data and passages a session can access before using a remote model. Knowledge permissions apply only to those MCP tools. Agents may have other ways to access files.

### Run one analysis from the CLI

Run this in the folder containing `gehan.csv`. Replace `Codex` with the name or ID of an enabled adapter. The command streams one JSON event per line, writes run metadata to `run.json` and saves the final reply in `check.md`.

```bash
autonomics run --harness "Codex" --name "Review censoring" --json \
  --manifest run.json -o check.md \
  "Tabulate events (cens=1) and right-censored observations (cens=0) by treatment arm (treat)." \
  < gehan.csv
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

With the default settings, check gateway health and search your library for leukemia papers.

```bash
curl -fsS http://127.0.0.1:8765/api/health
curl -fsS -H "Authorization: Bearer $(cat "$HOME/.autonomics/gateway.token")" \
  'http://127.0.0.1:8765/api/v1/bib/articles?query=leukemia&limit=5'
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
| Interfaces | [CLI](apps/autonomics/) · [React and Electron](apps/gui/) · [Headless runs](crates/headless/) · [Interactive figures](apps/agent-demo/) |
| Sessions and tools | [ACP](crates/acp/) · [Gateway](crates/gateway/) · [HTTP API](crates/api-server/) · [Tool authoring](docs/tool-authoring.md) |
| Research tools | [Runtime](crates/runtime/) · [Tool definitions](crates/research-tools/) · [Bibliography](crates/bib-base/) · [PDF extraction](tools/zotero-extractor/) · [Wiki](crates/wiki/) |
| Data clients | [OpenGWAS](crates/opengwas/) · [ChEMBL](crates/chembl/) · [STRING](crates/string-sdk/) · [KEGG](crates/kegg/) · [RCSB PDB](crates/rcsb/) |
| Design notes | [Gateway architecture](docs/design/gateway-architecture.md) · [Headless runs](docs/headless-run-design.md) · [Literature search roadmap in Chinese](docs/literature-search-roadmap_zh.md) |

## License and research use

The [workspace manifest](Cargo.toml) declares MIT for packages that inherit its license. Third-party code, datasets, model weights and external services such as KEGG have their own terms.

The [workbench icons](apps/gui/src/features/acp/acp-agent-icon.tsx) for external agents come from [Orca](https://github.com/stablyai/orca). See the [included license](apps/gui/src/features/acp/agent-icons/ORCA-LICENSE). Trademarks belong to their respective owners.
