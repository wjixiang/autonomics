<h1 align="center">
  <img src="apps/gui/public/icons/scifleet.svg" width="70" height="70" alt="" valign="middle"> SciFleet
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
  <a href="https://github.com/agentclientprotocol/codex-acp"><kbd><img src="docs/harnesses/codex.svg" alt="" width="16" align="absmiddle">&nbsp;Codex</kbd></a> &nbsp;
  <a href="https://github.com/agentclientprotocol/claude-agent-acp"><kbd><img src="docs/harnesses/claude-code.svg" alt="" width="16" align="absmiddle">&nbsp;Claude&nbsp;Code</kbd></a> &nbsp;
  <a href="https://github.com/google-gemini/gemini-cli"><kbd><img src="apps/gui/src/features/acp/agent-icons/gemini.png" alt="" width="16" align="absmiddle">&nbsp;Gemini&nbsp;CLI</kbd></a> &nbsp;
  <a href="https://opencode.ai/docs/cli/acp/"><kbd><img src="docs/harnesses/opencode.svg" alt="" width="22" align="absmiddle">&nbsp;OpenCode</kbd></a> &nbsp;
  <a href="https://github.com/github/copilot-cli"><kbd><img src="docs/harnesses/copilot.svg" alt="" width="16" align="absmiddle">&nbsp;GitHub&nbsp;Copilot</kbd></a> &nbsp;
  <a href="https://cursor.com/cli"><kbd><img src="apps/gui/src/features/acp/agent-icons/cursor.png" alt="" width="16" align="absmiddle">&nbsp;Cursor</kbd></a> &nbsp;
  <a href="#supported-harnesses"><kbd>All 37 harnesses →</kbd></a>
</p>

<h3 align="center">
  <a href="https://github.com/wjixiang/autonomics/releases">Download SciFleet</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="#literature-management">Literature</a> &nbsp;·&nbsp;
  <a href="#knowledge-management">Knowledge</a> &nbsp;·&nbsp;
  <a href="#agents">Connect agents</a>
</h3>

<p align="center">
  <img src="docs/demos/research-en.png" width="1160" alt="Leukemia remission study with a session list, Kaplan–Meier curves in Claude Code, a script review and results table in Codex, and the Git diff.">
</p>

## Features

<table>
<tr>
<td width="50%" valign="middle">

### Parallel agent sessions

Run two agents in one workspace. Ask Claude Code to plot the leukemia remission curves while Codex checks the week 6 records in the original CSV.

[Supported harnesses](#supported-harnesses) · [Connect an agent →](#agents)

</td>
<td width="50%">
  <a href="docs/demos/harness-en.gif"><picture><source srcset="docs/demos/previews/harness-en.webp" type="image/webp"><img src="docs/demos/harness-en.gif" alt="Selecting Codex in a workspace and asking it to count events and censorings in gehan.csv at week 6." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Send PDF highlights to an agent

Highlight the week 6 passage in the PDF. Hold the right mouse button and drag it into chat to ask who counts in the risk set. Expand the reference to verify the quote and page number.

[Study notes (PDF)](docs/demos/remission-en.pdf) · [Share a highlight →](docs/demos/pdf-context-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/pdf-context-en.gif"><picture><source srcset="docs/demos/previews/pdf-context-en.webp" type="image/webp"><img src="docs/demos/pdf-context-en.gif" alt="Highlighting the week 6 observations, right-dragging them into Codex and checking the reference to page 1." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Interactive figures in chat

Explore Kaplan–Meier curves directly in chat. Click a week to compare remission estimates and the number at risk in each group. Toggle censor marks to see when follow-up ended.

[Dataset](https://stat.ethz.ch/R-manual/R-devel/library/MASS/html/gehan.html) · [Figure source →](docs/demos/remission.tsx)

</td>
<td width="50%">
  <a href="docs/demos/remission-en.gif"><picture><source srcset="docs/demos/previews/remission-en.webp" type="image/webp"><img src="docs/demos/remission-en.gif" alt="Selecting weeks and toggling censor marks on the two remission curves." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Review code alongside results

Open the Git diff next to the results table. Check the two lines Codex changed in `km.py` to count events and determine who was at risk each week.

[Data (CSV)](https://vincentarelbundock.github.io/Rdatasets/csv/MASS/gehan.csv) · [Analysis script →](docs/demos/km.py)

</td>
<td width="50%">
  <a href="docs/demos/review-en.gif"><picture><source srcset="docs/demos/previews/review-en.webp" type="image/webp"><img src="docs/demos/review-en.gif" alt="Opening the Git diff for the Python analysis and checking both changes against the results table." width="100%"></picture></a>
</td>
</tr>
</table>

<details>
<summary>Reproduce the leukemia remission study</summary>

Who counts as being at risk when a remission ends and another participant’s follow-up stops in the same week? These recordings show Claude Code and Codex working with the 42 historical trial records in [MASS::gehan](https://stat.ethz.ch/R-manual/R-devel/library/MASS/html/gehan.html). Waiting times are shortened.

1. Save [gehan.csv](https://vincentarelbundock.github.io/Rdatasets/csv/MASS/gehan.csv) and the [corrected km.py](docs/demos/km.py) in one directory. Choose it in **External ACP → Workspaces → Open local folder**.
2. [Connect an agent](#agents) and click **+** next to the workspace to start two sessions. Ask one to count events and censorings by arm and the other to run `python3 km.py` to verify the medians. You can also run the script directly in a terminal.
3. The [interactive figure](docs/demos/remission.tsx) embeds weekly event and censor counts. Paste its source into a wiki TSX cell, save and run it to explore the curves.

- At week 6, the 6-MP arm had three events and one right-censored observation. All four were at risk at the start of that week.
- At week 12, the estimated probabilities of remaining in remission were 75.3% for 6-MP and 19.0% for control.
- Median remission times were 23 weeks for 6-MP and 8 weeks for control.

In the source data, `time` measures weeks in remission. A value of `cens = 1` means remission ended and `cens = 0` means right censoring. At week `t` the risk set includes all records with `time >= t`. These are descriptive estimates for each arm of [a matched-pair trial](https://pubmed.ncbi.nlm.nih.gov/21730077/). No between-group test is performed.

</details>

## Literature management

<table>
<tr>
<td width="50%" valign="middle">

### Search across literature databases

Search PubMed, OpenAlex, Crossref, Semantic Scholar or arXiv. Compare papers on leukemia remission and check which ones are already in your library before importing.

[PubMed search →](docs/demos/library/discover-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/library/discover-en.gif"><picture><source srcset="docs/demos/previews/discover-en.webp" type="image/webp"><img src="docs/demos/library/discover-en.gif" alt="Searching PubMed for leukemia and mercaptopurine, selecting two papers and previewing the import." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Zotero migration

Choose a Zotero export folder to bring over collections, notes and attachments. Review the matches against existing records before importing.

[Migration preview →](docs/demos/library/zotero-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/library/zotero-en.gif"><picture><source srcset="docs/demos/previews/zotero-en.webp" type="image/webp"><img src="docs/demos/library/zotero-en.gif" alt="Opening a Zotero export folder and reviewing the migration preview in the library." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Saved full-text searches

Search for `remission` in records, notes and indexed attachments. Save the query with a year filter and reopen it to find new papers that match.

[Save a search →](docs/demos/library/search-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/library/search-en.gif"><picture><source srcset="docs/demos/previews/search-en.webp" type="image/webp"><img src="docs/demos/library/search-en.gif" alt="Searching for remission, filtering by publication year and saving the search." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Citations in the wiki

Type `[@Gehan` as you write. Choose the 2011 trial review from the matching papers, then hover over the citation to check its authors, journal and DOI.

[Trial review](https://pubmed.ncbi.nlm.nih.gov/21730077/) · [Insert a citation →](docs/demos/library/wiki-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/library/wiki-en.gif"><picture><source srcset="docs/demos/previews/wiki-en.webp" type="image/webp"><img src="docs/demos/library/wiki-en.gif" alt="Choosing Gehan and Freireich’s 2011 paper from the wiki citation picker and inspecting its reference card." width="100%"></picture></a>
</td>
</tr>
</table>

<details>
<summary>Follow along with the same papers</summary>

1. Open the library menu in **Bibliography** and choose **Import file**. Preview the 11 records in the [leukemia and survival analysis bibliography](docs/demos/library/leukemia.bib) and import the papers you want. Try selective import with [three more methods papers](docs/demos/library/survival-import.bib).
2. Attach the [study notes](docs/demos/remission-en.pdf) to the [2011 trial review](https://pubmed.ncbi.nlm.nih.gov/21730077/) by Gehan and Freireich. The notes summarize the public dataset, including the week 6 observations and outcomes by arm.
3. Select the week 6 passage on page 1 and click the yellow swatch to [save the highlight](docs/zotero-annotations.md). Drag the highlight into chat with the right mouse button and ask “Does the censored case count in the week 6 risk set?” Expand **References sent with the message** to check the page number.
4. Type `[@` in a wiki entry, then search by author, title or citation key. After citing the paper, open **Export and cite** in the library to check the formatted references.

</details>

## Knowledge management

<table>
<tr>
<td width="50%" valign="middle">

### Maximize a canvas card

Hover over the follow-up diagram on the entry canvas and press `Ctrl+D` to maximize it. Check why the count drops from 21 to 17, then press `Esc` to return to the same view.

[Maximize and restore →](docs/demos/knowledge/zoom-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/zoom-en.gif"><picture><source srcset="docs/demos/previews/zoom-en.webp" type="image/webp"><img src="docs/demos/knowledge/zoom-en.gif" alt="Pressing Ctrl+D to maximize the follow-up diagram, then Esc to restore the nine-card canvas." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Freeform and tiled layouts

Drag a card and its connectors follow. Press `T` to tile the cards, resize the split or swap panes. Switch back to the canvas with every card and arrow in place.

[Change layouts](docs/demos/knowledge/canvas-en.gif) · [Swap and maximize panes →](docs/demos/knowledge/panes-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/canvas-en.gif"><picture><source srcset="docs/demos/previews/canvas-en.webp" type="image/webp"><img src="docs/demos/knowledge/canvas-en.gif" alt="Moving a question card, switching from BSP tiling to a main pane with a side column, and dragging the divider before returning to the canvas." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Shared cards

Find the weekly risk table with `Ctrl+K` and add a reference to the analysis checklist. The checklist and the methods notebook now use the same card, so you only edit the counts once.

[Reuse a card →](docs/demos/knowledge/shared-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/shared-en.gif"><picture><source srcset="docs/demos/previews/shared-en.webp" type="image/webp"><img src="docs/demos/knowledge/shared-en.gif" alt="Finding Weekly risk sets and adding a reference to the analysis checklist while retaining the reference in the methods notebook." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Local knowledge graph

Expand the local graph around Risk sets from one hop to two. Follow the links to see how censoring relates to the analysis script, then open the week 6 review.

[Explore the graph →](docs/demos/knowledge/graph-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/graph-en.gif"><picture><source srcset="docs/demos/previews/graph-en.webp" type="image/webp"><img src="docs/demos/knowledge/graph-en.gif" alt="Expanding the local graph around Risk sets to two hops and opening the week 6 review." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Excalidraw diagrams

Use one dot per participant to show how the risk set changes. Open the drawing inside the entry, connect the two weeks with an arrow and circle the remaining count.

[Drawing](docs/demos/knowledge/follow-up-en.excalidraw) · [Edit the diagram →](docs/demos/knowledge/drawing-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/drawing-en.gif"><picture><source srcset="docs/demos/previews/drawing-en.webp" type="image/webp"><img src="docs/demos/knowledge/drawing-en.gif" alt="Adding an arrow and circling 17 in the follow-up diagram, then saving it to the entry." width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Interactive TSX cards

Run a React card inside a wiki entry. Select any week from 6 to 10 and watch the dots and equation update to show how many participants remain at risk.

[Card source](docs/demos/knowledge/risk-sets.tsx) · [Step through the weeks →](docs/demos/knowledge/live-en.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/live-en.gif"><picture><source srcset="docs/demos/previews/live-en.webp" type="image/webp"><img src="docs/demos/knowledge/live-en.gif" alt="Selecting weeks 6 through 10 and checking the updated counts for the 6-MP arm." width="100%"></picture></a>
</td>
</tr>
</table>

<details>
<summary>Canvas shortcuts and layout controls</summary>

Click the canvas and finish editing any text first. On macOS, use `⌘` in place of `Ctrl`.

- **Zoom around the pointer** with `Ctrl` + scroll. Hold `Space` and drag to pan. Press `Ctrl+A` to fit all cards in view.
- **Switch layouts** with `T`. Drag a pane by its title bar to the center of another pane to swap them, or to an edge to split it. Double-click a divider for a 50/50 split.
- **Inspect one card** by hovering over it and pressing `Ctrl+D`. Press `Esc` to restore the previous view.

</details>

## Supported harnesses

SciFleet includes [37 launch presets](crates/acp/src/presets.rs) for the Agent Client Protocol (ACP). Select a harness for setup details.

<p>
  <a href="https://github.com/agentclientprotocol/claude-agent-acp"><kbd><img src="docs/harnesses/claude-code.svg" alt="" width="16" align="absmiddle">&nbsp;Claude&nbsp;Code</kbd></a> &nbsp;
  <a href="https://github.com/agentclientprotocol/codex-acp"><kbd><img src="docs/harnesses/codex.svg" alt="" width="16" align="absmiddle">&nbsp;Codex</kbd></a> &nbsp;
  <a href="https://github.com/google-gemini/gemini-cli"><kbd><img src="apps/gui/src/features/acp/agent-icons/gemini.png" alt="" width="16" align="absmiddle">&nbsp;Gemini&nbsp;CLI</kbd></a> &nbsp;
  <a href="https://opencode.ai/docs/cli/acp/"><kbd><img src="docs/harnesses/opencode.svg" alt="" width="22" align="absmiddle">&nbsp;OpenCode</kbd></a> &nbsp;
  <a href="https://opencode.ai/docs/migrate-v1/"><kbd><img src="docs/harnesses/opencode.svg" alt="" width="22" align="absmiddle">&nbsp;OpenCode&nbsp;2</kbd></a> &nbsp;
  <a href="https://github.com/xai-org/grok-build"><kbd><img src="docs/harnesses/grok.svg" alt="" width="16" align="absmiddle">&nbsp;Grok&nbsp;Build</kbd></a> &nbsp;
  <a href="https://cursor.com/cli"><kbd><img src="apps/gui/src/features/acp/agent-icons/cursor.png" alt="" width="16" align="absmiddle">&nbsp;Cursor</kbd></a> &nbsp;
  <a href="https://github.com/github/copilot-cli"><kbd><img src="docs/harnesses/copilot.svg" alt="" width="16" align="absmiddle">&nbsp;GitHub&nbsp;Copilot</kbd></a> &nbsp;
  <a href="https://antigravity.google/docs/getting-started?tab=cli"><kbd><img src="apps/gui/src/features/acp/agent-icons/antigravity.png" alt="" width="16" align="absmiddle">&nbsp;Google&nbsp;Antigravity</kbd></a> &nbsp;
  <a href="https://github.com/deepseek-ai/deepseek-harness"><kbd><img src="apps/gui/src/features/acp/agent-icons/dsh.png" alt="" width="16" align="absmiddle">&nbsp;DeepSeek&nbsp;Harness&nbsp;(dsh)</kbd></a> &nbsp;
  <a href="https://github.com/MoonshotAI/kimi-code"><kbd><img src="apps/gui/src/features/acp/agent-icons/kimi.png" alt="" width="16" align="absmiddle">&nbsp;Kimi&nbsp;Code</kbd></a> &nbsp;
  <a href="https://github.com/QwenLM/qwen-code"><kbd><img src="apps/gui/src/features/acp/agent-icons/qwen-code.png" alt="" width="16" align="absmiddle">&nbsp;Qwen&nbsp;Code</kbd></a> &nbsp;
  <a href="https://kiro.dev/docs/cli/"><kbd><img src="apps/gui/src/features/acp/agent-icons/kiro.png" alt="" width="16" align="absmiddle">&nbsp;Kiro&nbsp;CLI</kbd></a> &nbsp;
  <a href="https://docs.factory.com/droid-cli/quickstart"><kbd><img src="docs/harnesses/droid.svg" alt="" width="16" align="absmiddle">&nbsp;Factory&nbsp;Droid</kbd></a> &nbsp;
  <a href="https://devin.ai/cli"><kbd><img src="apps/gui/src/features/acp/agent-icons/devin.png" alt="" width="16" align="absmiddle">&nbsp;Devin&nbsp;CLI</kbd></a> &nbsp;
  <a href="https://docs.cline.bot/usage/cli-overview"><kbd><img src="apps/gui/src/features/acp/agent-icons/cline.png" alt="" width="16" align="absmiddle">&nbsp;Cline</kbd></a> &nbsp;
  <a href="https://github.com/aaif-goose/goose"><kbd><img src="apps/gui/src/features/acp/agent-icons/goose.png" alt="" width="16" align="absmiddle">&nbsp;Goose</kbd></a> &nbsp;
  <a href="https://docs.augmentcode.com/cli/overview"><kbd><img src="apps/gui/src/features/acp/agent-icons/aug.png" alt="" width="16" align="absmiddle">&nbsp;Auggie&nbsp;CLI</kbd></a> &nbsp;
  <a href="https://hermesagent.com/docs"><kbd><img src="apps/gui/src/features/acp/agent-icons/hermes.png" alt="" width="16" align="absmiddle">&nbsp;Hermes&nbsp;Agent</kbd></a> &nbsp;
  <a href="https://omp.sh"><kbd><img src="docs/harnesses/omp.svg" alt="" width="18" align="absmiddle">&nbsp;OMP&nbsp;(oh-my-pi)</kbd></a> &nbsp;
  <a href="https://github.com/svkozak/pi-acp"><kbd><img src="docs/harnesses/pi.svg" alt="" width="20" align="absmiddle">&nbsp;Pi&nbsp;ACP</kbd></a> &nbsp;
  <a href="https://github.com/tao12345666333/amp-acp"><kbd><img src="apps/gui/src/features/acp/agent-icons/amp.png" alt="" width="16" align="absmiddle">&nbsp;Amp</kbd></a> &nbsp;
  <a href="https://kilo.ai/docs/code-with-ai/platforms/cli"><kbd><img src="docs/harnesses/kilo.svg" alt="" width="16" align="absmiddle">&nbsp;Kilocode</kbd></a> &nbsp;
  <a href="https://mimo.xiaomi.com/coder"><kbd><img src="apps/gui/src/features/acp/agent-icons/mimo-code.png" alt="" width="16" align="absmiddle">&nbsp;MiMo&nbsp;Code</kbd></a> &nbsp;
  <a href="https://www.codebuddy.ai/docs/cli/quickstart"><kbd><img src="apps/gui/src/features/acp/agent-icons/codebuddy.png" alt="" width="16" align="absmiddle">&nbsp;CodeBuddy</kbd></a> &nbsp;
  <a href="https://docs.qoder.com/cli/overview"><kbd><img src="apps/gui/src/features/acp/agent-icons/qoder.png" alt="" width="16" align="absmiddle">&nbsp;Qoder&nbsp;CLI</kbd></a> &nbsp;
  <a href="https://docs.qoder.cn/cli/overview"><kbd><img src="apps/gui/src/features/acp/agent-icons/qoder-cn.png" alt="" width="16" align="absmiddle">&nbsp;Qoder&nbsp;CLI&nbsp;China</kbd></a> &nbsp;
  <a href="https://github.com/microsoft/FreeHand"><kbd><img src="docs/harnesses/freehand.svg" alt="" width="16" align="absmiddle">&nbsp;Freehand</kbd></a> &nbsp;
  <a href="https://github.com/mistralai/mistral-vibe"><kbd><img src="apps/gui/src/features/acp/agent-icons/mistral-vibe.png" alt="" width="16" align="absmiddle">&nbsp;Mistral&nbsp;Vibe</kbd></a> &nbsp;
  <a href="https://dev.meta.ai/docs/muse-code"><kbd><img src="apps/gui/src/features/acp/agent-icons/muse.png" alt="" width="16" align="absmiddle">&nbsp;Muse&nbsp;Code</kbd></a> &nbsp;
  <a href="https://agent.minimax.io"><kbd><img src="apps/gui/src/features/acp/agent-icons/minimax-code.png" alt="" width="16" align="absmiddle">&nbsp;MiniMax&nbsp;Code</kbd></a> &nbsp;
  <a href="https://github.com/autohandai/code-cli"><kbd><img src="apps/gui/src/features/acp/agent-icons/autohand.png" alt="" width="16" align="absmiddle">&nbsp;Autohand&nbsp;Code</kbd></a> &nbsp;
  <a href="https://commandcode.ai/docs/quickstart"><kbd><img src="apps/gui/src/features/acp/agent-icons/command-code.png" alt="" width="16" align="absmiddle">&nbsp;Command&nbsp;Code</kbd></a> &nbsp;
  <a href="https://docs.openclaw.ai/cli/acp"><kbd><img src="apps/gui/src/features/acp/agent-icons/openclaw.png" alt="" width="16" align="absmiddle">&nbsp;OpenClaw</kbd></a> &nbsp;
  <a href="https://docs.antigma.ai/"><kbd><img src="apps/gui/src/features/acp/agent-icons/ante.png" alt="" width="16" align="absmiddle">&nbsp;Ante</kbd></a> &nbsp;
  <a href="https://github.com/JetBrains/junie-acp-release"><kbd><img src="docs/harnesses/junie.svg" alt="" width="19" align="absmiddle">&nbsp;JetBrains&nbsp;Junie</kbd></a> &nbsp;
  <a href="https://github.com/natchster/glm-acp-agent"><kbd><img src="docs/harnesses/glm-acp-agent.svg" alt="" width="16" align="absmiddle">&nbsp;GLM&nbsp;Agent</kbd></a>
</p>

In **Settings → ACP Harnesses**, add more agents from the [ACP Registry](https://agentclientprotocol.com/registry) or use **Add custom** to enter an ACP command.

## Quick start

> **Upgrading from Autonomics** — Stop the old gateway with `autonomics serve stop` before installing SciFleet. New installations use `~/.scifleet`. If only `~/.autonomics` exists, SciFleet keeps using it, including symlinks to external storage. If both exist, SciFleet uses the new directory and leaves the old one untouched. Set `SCIFLEET_STATE_DIR` and `SCIFLEET_DATA_DIR` to override state and file storage separately. Update scripts to use `scifleet` and the `SCIFLEET_` environment prefix, then sign in again.

Choose the server install for a browser workbench, or the desktop install for an application that starts its bundled gateway when opened. Releases support Linux x86_64 on Ubuntu 24.04 or compatible distributions, Apple Silicon Macs, and Windows x64. [Release downloads](https://github.com/wjixiang/autonomics/releases)

Optional [local semantic search](docs/harrier.md) uses Harrier 0.6B. It prefers GPU acceleration and falls back to CPU. Install the model once, then enable each library separately.

### Server install

On Linux or macOS, run:

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash -s -- --server
export PATH="$HOME/.local/bin:$PATH"
scifleet serve
```

Open [the workbench](http://127.0.0.1:8765/) and sign in with the token from `~/.scifleet/gateway.token`. Use `scifleet serve status` to see the running gateway and `scifleet serve stop` to stop it.

### Desktop install

On Linux or macOS, run:

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash -s -- --desktop
```

Open **SciFleet** from the Linux applications menu or from `~/Applications` on macOS. On a graphical Linux session you can also run `"${XDG_DATA_HOME:-$HOME/.local/share}/scifleet/desktop/launch"`. The app starts a local gateway on first launch and reuses it on later launches. You can close the window while agent tasks continue in the gateway.

### Windows x64

If the Microsoft Visual C++ v14 runtime is missing, install the x64 redistributable first. [Microsoft download](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist/#latest-supported-redistributable-version)

Download the installer in PowerShell, then choose a mode:

```powershell
$installer = Join-Path $env:TEMP 'scifleet-install.ps1'
curl.exe -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.ps1 -o $installer
if ($LASTEXITCODE -ne 0) { throw 'Installer download failed.' }

# Desktop. Open SciFleet from the Start menu after installation.
powershell -NoProfile -ExecutionPolicy Bypass -File $installer -Mode Desktop

# Server. Start the gateway and open the workbench in your browser.
powershell -NoProfile -ExecutionPolicy Bypass -File $installer -Mode Server
& "$env:LOCALAPPDATA\SciFleet\bin\scifleet.exe" serve
```

On Windows, use the workbench for configuration and library access while the gateway is running. Stop the gateway first for CLI commands that open its databases, such as `scifleet config` and `scifleet bib`.

<details>
<summary>Build from source</summary>

Install Git, rustup, a C/C++ toolchain and Node.js 24 with npm. The repository pins [Rust 1.96.0](rust-toolchain.toml).

```bash
git clone https://github.com/wjixiang/autonomics.git scifleet
cd scifleet
npm ci --prefix apps/gui
npm --prefix apps/gui run build:gateway
cargo build --locked -p scifleet
export PATH="$PWD/target/debug:$PATH"
scifleet serve
```

Run `npm --prefix apps/gui run desktop` to open the same workspace in the [Electron app](apps/gui/README.md).

</details>

<details>
<summary>Update an installation</summary>

Repeat the same installer command with `--update` on Linux and macOS, or `-Update` on Windows. Keep the same mode and any custom `SCIFLEET_INSTALL_DIR`. The installers verify each release archive against `SHA256SUMS`. Set `SCIFLEET_VERSION` to install a specific release tag.

For a server update on Linux or macOS, run `scifleet serve restart` after active work finishes. The Windows server installer restarts a running gateway. A desktop update registers the new app for the next launch and leaves any active gateway running. Once that gateway stops, the desktop app starts the replacement from the new bundle.

</details>

## Agents

Each agent manages its own sign-in and usage.

1. Install and sign in to [your chosen agent](#supported-harnesses). In **Settings → ACP Harnesses**, select **Scan & import**, then follow the prompts to install or enable its adapter.
2. Go to **External ACP → Workspaces**. Choose **New research workspace** or **Open local folder**. Click **+** next to the workspace, select an adapter and send a task. See [how the sessions work together](#features).
3. To search the library and wiki, enable **Attach local ARE MCP** on a compatible adapter and set **Knowledge MCP access** to **Read-only**. Manage additional tools in **Settings → Skills** and **Settings → MCP Servers**.

Check which files, data and passages a session can access before using a remote model. Knowledge permissions apply only to those MCP tools. Agents may have other ways to access files.

### Automatic skill recommendations

On each regular ACP turn, ARE suggests up to three skills for the current task. Name a skill to prioritize it or say “don't use skills” to skip recommendations for that turn. Native skill commands go directly to the adapter. A **Read** status means the adapter reported a successful file read or native skill invocation during this turn. An unconfirmed status means the adapter supplied insufficient evidence.

Matching runs locally by default and combines skill names, BM25 and Chinese–English terminology. For broader cross-language matching, set `SCIFLEET_SKILL_EMBEDDING_MODEL=qwen3-embedding:0.6b` before starting the gateway. Enable this only with a trusted Ollama service and an installed local model. ARE then sends skill names, descriptions and the task text to `http://127.0.0.1:11434`. Default matching remains available while the index warms up, when the service is unavailable or when the catalog exceeds 256 skills.

### Run one analysis from the CLI

Run this in the folder containing `gehan.csv`. Replace `Codex` with the name or ID of an enabled adapter. The command streams one JSON event per line, writes run metadata to `run.json` and saves the final reply in `check.md`.

```bash
scifleet run --harness "Codex" --name "Review censoring" --json \
  --manifest run.json -o check.md \
  "Tabulate events (cens=1) and right-censored observations (cens=0) by treatment arm (treat)." \
  < gehan.csv
```

## Local gateway and API

The browser, desktop app and CLI share one gateway. It keeps active sessions running when you close a window and streams updates to reconnecting clients. Explore the HTTP API in the [local Swagger UI](http://127.0.0.1:8765/swagger-ui/) or read the [API guide in Chinese](docs/api-server_zh.md).

**Local access.** The gateway listens on `127.0.0.1` by default. Routes such as `/api/v1/state` require a bearer token or an authenticated browser session. The bibliography and wiki APIs accept local requests without credentials by default. Set `SCIFLEET_HTTP_API_TOKEN` before starting the gateway to require authentication on those routes too. Use that token to sign in.

<details>
<summary>Storage, configuration and a library query</summary>

| Setting | Default | Environment variable |
| --- | --- | --- |
| State directory | `~/.scifleet` | `SCIFLEET_STATE_DIR` |
| Bibliography | `bib.db` in the state directory | `SCIFLEET_BIB_DB` |
| Downloaded data | `~/.scifleet/data` | `SCIFLEET_DATA_DIR` |
| Gateway | `127.0.0.1:8765` | `SCIFLEET_HTTP_API_ADDR` |
| Browser sign-in and API token | `gateway.token` in the state directory | `SCIFLEET_HTTP_API_TOKEN` |

The state directory also holds `wiki.db`, `acp.db` and `config.db`. Run `scifleet config show --with-sources` to inspect effective settings. Supply credentials for external research services through the gateway's [environment variables](.env.example).

If port 8765 is busy, run `scifleet config set runtime.gateway.bind_addr 127.0.0.1:8877` before starting the gateway. Use the new port in the browser and API requests.

With the default settings, check gateway health and search your library for leukemia papers.

```bash
curl -fsS http://127.0.0.1:8765/api/health
curl -fsS -H "Authorization: Bearer $(cat "$HOME/.scifleet/gateway.token")" \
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
| Interfaces | [CLI](apps/scifleet/) · [React and Electron](apps/gui/) · [Headless runs](crates/headless/) · [Interactive figures](apps/agent-demo/) |
| Sessions and tools | [ACP](crates/acp/) · [Gateway](crates/gateway/) · [HTTP API](crates/api-server/) · [Tool authoring](docs/tool-authoring.md) |
| Research tools | [Runtime](crates/runtime/) · [Tool definitions](crates/research-tools/) · [Bibliography](crates/bib-base/) · [PDF extraction](tools/zotero-extractor/) · [Wiki](crates/wiki/) · [Data Lake](crates/data-lake/) |
| Design notes | [Gateway architecture](docs/design/gateway-architecture.md) · [Headless runs](docs/headless-run-design.md) · [Literature search roadmap in Chinese](docs/literature-search-roadmap_zh.md) |

## License and research use

The [workspace manifest](Cargo.toml) declares MIT for packages that inherit its license. Third-party code, datasets, model weights and external services have their own terms.

The [workbench](apps/gui/src/features/acp/acp-agent-icon.tsx) uses the JetBrains Junie and GLM Agent icons from the [ACP Registry](https://github.com/agentclientprotocol/registry) ([license](docs/harnesses/ACP-REGISTRY-LICENSE)). The other harness icons come from [Orca](https://github.com/stablyai/orca) ([license](apps/gui/src/features/acp/agent-icons/ORCA-LICENSE)). Trademarks belong to their respective owners.
