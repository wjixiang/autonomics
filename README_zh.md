<h1 align="center">
  <img src="apps/gui/public/icons/scifleet.svg" width="70" height="70" alt="" valign="middle"> SciFleet
</h1>

<p align="center">
  <a href="https://github.com/wjixiang/autonomics/releases"><img src="https://img.shields.io/github/v/release/wjixiang/autonomics?include_prereleases&amp;color=1675be" alt="GitHub release"></a>
  <a href="Cargo.toml"><img src="https://img.shields.io/badge/license-MIT-1778b5" alt="MIT"></a>
  <a href="#快速开始"><img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-1675be" alt="macOS, Windows, Linux"></a>
</p>

<p align="center"><sub><a href="README.md">English</a> · Agentic Research Environment</sub></p>

<h2 align="center">让多个智能体在同一个研究项目中协作</h2>

<p align="center">
  用你自己的智能体并行分析数据、编写代码、交叉复核。<br>把原始数据、脚本改动、交互图表和论文证据放在一起审阅。
</p>

<p align="center">
  <a href="https://github.com/agentclientprotocol/codex-acp"><kbd><img src="docs/harnesses/codex.svg" alt="" width="16" align="absmiddle">&nbsp;Codex</kbd></a> &nbsp;
  <a href="https://github.com/agentclientprotocol/claude-agent-acp"><kbd><img src="docs/harnesses/claude-code.svg" alt="" width="16" align="absmiddle">&nbsp;Claude&nbsp;Code</kbd></a> &nbsp;
  <a href="https://github.com/google-gemini/gemini-cli"><kbd><img src="apps/gui/src/features/acp/agent-icons/gemini.png" alt="" width="16" align="absmiddle">&nbsp;Gemini&nbsp;CLI</kbd></a> &nbsp;
  <a href="https://opencode.ai/docs/cli/acp/"><kbd><img src="docs/harnesses/opencode.svg" alt="" width="22" align="absmiddle">&nbsp;OpenCode</kbd></a> &nbsp;
  <a href="https://github.com/github/copilot-cli"><kbd><img src="docs/harnesses/copilot.svg" alt="" width="16" align="absmiddle">&nbsp;GitHub&nbsp;Copilot</kbd></a> &nbsp;
  <a href="https://cursor.com/cli"><kbd><img src="apps/gui/src/features/acp/agent-icons/cursor.png" alt="" width="16" align="absmiddle">&nbsp;Cursor</kbd></a> &nbsp;
  <a href="#支持的-harness"><kbd>全部 37 个预设 →</kbd></a>
</p>

<h3 align="center">
  <a href="https://github.com/wjixiang/autonomics/releases">下载 SciFleet</a> &nbsp;·&nbsp;
  <a href="#快速开始">快速开始</a> &nbsp;·&nbsp;
  <a href="#文献管理">文献管理</a> &nbsp;·&nbsp;
  <a href="#知识管理">知识管理</a> &nbsp;·&nbsp;
  <a href="#接入智能体">接入智能体</a>
</h3>

<p align="center">
  <img src="docs/demos/research-zh.png" width="1160" alt="白血病缓解时间研究工作区，左侧为会话列表，Claude Code 展示 Kaplan–Meier 曲线，Codex 复核脚本与分组统计，右侧显示 Git 差异。">
</p>

## 功能

<table>
<tr>
<td width="50%" valign="middle">

### 多智能体并行工作

在同一个工作区里，让 Claude Code 绘制白血病缓解曲线，同时让 Codex 核对原始数据中第 6 周的事件和删失记录。

[支持的 Harness](#支持的-harness) · [接入智能体 →](#接入智能体)

</td>
<td width="50%">
  <a href="docs/demos/harness-zh.gif"><picture><source srcset="docs/demos/previews/harness-zh.webp" type="image/webp"><img src="docs/demos/harness-zh.gif" alt="从工作区选择 Codex，读取 gehan.csv 并核对第 6 周的事件与删失。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 将 PDF 标注拖入会话

在 PDF 中高亮第 6 周的记录，按住右键将选段拖入会话，问智能体「这例删失要计入当周的风险集吗？」展开引用即可核对原文和页码。

[研究笔记（PDF）](docs/demos/remission-zh.pdf) · [将标注拖入会话 →](docs/demos/pdf-context-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/pdf-context-zh.gif"><picture><source srcset="docs/demos/previews/pdf-context-zh.webp" type="image/webp"><img src="docs/demos/pdf-context-zh.gif" alt="在 PDF 中高亮第 6 周的记录，按住右键拖入 Codex 会话，发送问题并展开第 1 页的引用。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 会话中的交互图表

在会话中直接查看 Kaplan–Meier 曲线。点击曲线锁定某一周，对比两组的缓解概率和周初风险集人数。打开删失标记，还能看到随访在哪一周中止。

[原始数据](https://stat.ethz.ch/R-manual/R-devel/library/MASS/html/gehan.html) · [图表源码 →](docs/demos/remission.tsx)

</td>
<td width="50%">
  <a href="docs/demos/remission-zh.gif"><picture><source srcset="docs/demos/previews/remission-zh.webp" type="image/webp"><img src="docs/demos/remission-zh.gif" alt="在两条 Kaplan–Meier 阶梯曲线上选择随访周数，切换删失标记并对照风险集人数。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 对照结果审阅 Git 改动

把 Git 差异和结果表并排打开。检查 Codex 在 `km.py` 中改动的两行代码，核对事件的判定和每周风险集的计算。

[数据 (CSV)](https://vincentarelbundock.github.io/Rdatasets/csv/MASS/gehan.csv) · [分析脚本 →](docs/demos/km.py)

</td>
<td width="50%">
  <a href="docs/demos/review-zh.gif"><picture><source srcset="docs/demos/previews/review-zh.webp" type="image/webp"><img src="docs/demos/review-zh.gif" alt="从工作区文件切到 Git 改动，展开两处 Python 修改并对照统计表。" width="100%"></picture></a>
</td>
</tr>
</table>

<details>
<summary>复算白血病缓解时间</summary>

同一周既有人结束缓解，又有人停止随访，哪些人应该计入周初的风险集？我们用 [MASS::gehan](https://stat.ethz.ch/R-manual/R-devel/library/MASS/html/gehan.html) 中的 42 例白血病试验记录，让 Claude Code 和 Codex 分别核对数据和分析脚本。录屏中缩短了等待时间。

1. 把 [gehan.csv](https://vincentarelbundock.github.io/Rdatasets/csv/MASS/gehan.csv) 和[修正后的 km.py](docs/demos/km.py) 保存在同一目录。在 **外部 ACP → 工作区 → 打开本地文件夹** 中选择该目录。
2. [接入智能体](#接入智能体)，点击工作区旁的 **+** 新建两个会话。请一个按组统计事件和删失，另一个运行 `python3 km.py` 核对中位数。也可以直接在终端运行这个脚本。
3. 录屏中的[交互图表](docs/demos/remission.tsx)按周汇总了事件数和删失数。把源码粘贴到 Wiki 的 TSX 单元格，保存并运行即可操作图表。

- 第 6 周，6-MP 组有 3 例缓解结束、1 例右删失。这 4 例在周初都应计入风险集。
- 第 12 周，6-MP 组和对照组仍处于缓解状态的估计概率分别为 75.3% 和 19.0%。
- 两组的中位缓解时间分别为 23 周和 8 周。

原始数据中的 `time` 表示缓解持续的周数。`cens = 1` 表示缓解结束，`cens = 0` 表示右删失。在第 `t` 周计算事件比例时，分母包含所有 `time >= t` 的记录。这里按组描述[这项配对试验](https://pubmed.ncbi.nlm.nih.gov/21730077/)的缓解时间，未做组间推断。

</details>

## 文献管理

<table>
<tr>
<td width="50%" valign="middle">

### 跨库检索

从 PubMed、OpenAlex、Crossref、Semantic Scholar 或 arXiv 查找白血病缓解相关论文。对照题录，导入前先确认哪些已经在库中。

[检索 PubMed →](docs/demos/library/discover-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/library/discover-zh.gif"><picture><source srcset="docs/demos/previews/discover-zh.webp" type="image/webp"><img src="docs/demos/library/discover-zh.gif" alt="在 PubMed 中检索白血病缓解和巯嘌呤相关论文，选择两条记录并预览入库。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 迁移 Zotero 文献库

选择 Zotero 导出目录，连同分类、笔记和附件一起迁移。先预览目录内容，核对与已有文献匹配的条目，再决定是否导入。

[查看迁移预览 →](docs/demos/library/zotero-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/library/zotero-zh.gif"><picture><source srcset="docs/demos/previews/zotero-zh.webp" type="image/webp"><img src="docs/demos/library/zotero-zh.gif" alt="打开 Zotero 导出目录，在文献库中检查迁移预览。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 保存全文检索条件

在题录、笔记和已索引的附件中搜索 `remission`，按发表年份筛选。保存检索条件后，再次打开就能看到新入库的匹配文献。

[保存检索条件 →](docs/demos/library/search-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/library/search-zh.gif"><picture><source srcset="docs/demos/previews/search-zh.webp" type="image/webp"><img src="docs/demos/library/search-zh.gif" alt="检索 remission，按发表年份筛选并保存检索条件。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 在 Wiki 中引用文献

写研究笔记时输入 `[@Gehan`，从候选文献中选出 2011 年的试验回顾。将指针悬停在引文上，即可核对作者、期刊和 DOI。

[试验回顾](https://pubmed.ncbi.nlm.nih.gov/21730077/) · [插入引文 →](docs/demos/library/wiki-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/library/wiki-zh.gif"><picture><source srcset="docs/demos/previews/wiki-zh.webp" type="image/webp"><img src="docs/demos/library/wiki-zh.gif" alt="输入作者姓名，选中 Gehan 和 Freireich 的论文，悬停查看引文卡片。" width="100%"></picture></a>
</td>
</tr>
</table>

<details>
<summary>用同一组文献复现这套工作流</summary>

1. 在 **文献与证据** 中打开文献库菜单，选择 **导入文件**。先预览[白血病与生存分析书目](docs/demos/library/leukemia.bib)中的 11 条记录，再导入需要的条目。可以用[另外 3 篇方法论文](docs/demos/library/survival-import.bib)练习选择性导入。
2. 在 Gehan 和 Freireich 2011 年的[试验回顾](https://pubmed.ncbi.nlm.nih.gov/21730077/)下添加[研究笔记 PDF](docs/demos/remission-zh.pdf)作为附件。这份笔记依据公开数据整理，包含第 6 周的观察记录和两组的汇总表。
3. 在第 1 页选中第 6 周的记录，点击黄色色块[保存高亮](docs/zotero-annotations.md)。按住右键将高亮拖入会话，提问“这 1 例删失应计入第 6 周的风险集吗？”发送后展开 **随消息发送的引用** 核对页码。
4. 在 Wiki 中输入 `[@`，再输入作者、标题或引用键。选中论文后，回到文献库的 **导出并引用**，核对参考文献表。

</details>

## 知识管理

<table>
<tr>
<td width="50%" valign="middle">

### 在词条 Canvas 中最大化卡片

把指针移到随访图上，按 `Ctrl+D` 最大化卡片，核对随访人数为什么从 21 人降到 17 人。按 `Esc` 即可恢复画布原来的位置和缩放比例。

[最大化与还原 →](docs/demos/knowledge/zoom-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/zoom-zh.gif"><picture><source srcset="docs/demos/previews/zoom-zh.webp" type="image/webp"><img src="docs/demos/knowledge/zoom-zh.gif" alt="悬停在随访图上按 Ctrl+D 最大化卡片，按 Esc 还原九张卡片的画布视图。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 自由排布与平铺布局

拖动卡片，连线随之移动。按 `T` 切到平铺模式，从四格切换到主副栏，调整分屏比例或交换窗格。回到自由画布时，卡片位置和连线都保留。

[切换布局](docs/demos/knowledge/canvas-zh.gif) · [交换与放大窗格 →](docs/demos/knowledge/panes-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/canvas-zh.gif"><picture><source srcset="docs/demos/previews/canvas-zh.webp" type="image/webp"><img src="docs/demos/knowledge/canvas-zh.gif" alt="移动问题卡片，从 BSP 四格平铺切换到主副栏，调整分屏比例，再回到自由画布。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 跨词条共享卡片

按 `Ctrl+K` 搜索「每周风险集」，把它引用到「分析核对清单」。清单和方法笔记共用同一张卡片，修正人数只需改一次。

[引用已有卡片 →](docs/demos/knowledge/shared-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/shared-zh.gif"><picture><source srcset="docs/demos/previews/shared-zh.webp" type="image/webp"><img src="docs/demos/knowledge/shared-zh.gif" alt="搜索每周风险集卡片，添加到分析核对清单，查看同时引用它的两个词条。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 沿双向链接探索知识图谱

从「风险集」词条出发，将局部图谱从一层扩展到两层，查看右删失与分析脚本的关联。点击节点，打开第 6 周的复核记录。

[展开图谱 →](docs/demos/knowledge/graph-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/graph-zh.gif"><picture><source srcset="docs/demos/previews/graph-zh.webp" type="image/webp"><img src="docs/demos/knowledge/graph-zh.gif" alt="将风险集的局部图谱扩展到两层，点击节点打开第 6 周复核。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Excalidraw 绘图

用一个圆点代表一名参与者。在词条里打开随访图，用箭头连接第 6 周和第 7 周，圈出下一周仍在随访的 17 人，保存回原词条。

[绘图源文件](docs/demos/knowledge/follow-up-zh.excalidraw) · [编辑随访图 →](docs/demos/knowledge/drawing-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/drawing-zh.gif"><picture><source srcset="docs/demos/previews/drawing-zh.webp" type="image/webp"><img src="docs/demos/knowledge/drawing-zh.gif" alt="用 Excalidraw 添加箭头、圈出 17，并将修改保存到词条。" width="100%"></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 可交互的 TSX 卡片

在词条里运行 React 卡片，切换第 6 至 10 周的随访记录。圆点和算式同步更新，显示扣除事件和删失后，下一周还有多少人在随访。

[卡片源码](docs/demos/knowledge/risk-sets.tsx) · [逐周核对 →](docs/demos/knowledge/live-zh.gif)

</td>
<td width="50%">
  <a href="docs/demos/knowledge/live-zh.gif"><picture><source srcset="docs/demos/previews/live-zh.webp" type="image/webp"><img src="docs/demos/knowledge/live-zh.gif" alt="切换第 6 至 10 周，观察 6-MP 组的在随访人数、事件、删失和计算结果。" width="100%"></picture></a>
</td>
</tr>
</table>

<details>
<summary>词条 Canvas 快捷键与布局操作</summary>

先结束文字编辑，点击画布空白处。macOS 上用 `⌘` 代替 `Ctrl`。

- **缩放和平移**　按住 `Ctrl` 滚动滚轮，以指针为中心缩放。按住空格键拖动画布，按 `Ctrl+A` 适配全图。
- **切换布局**　按 `T` 切换自由画布和平铺模式。把标题栏拖到另一窗格中央可交换位置，拖到边缘可拆分窗格。双击分隔线恢复等分。
- **单独查看卡片**　把指针移到卡片上，按 `Ctrl+D` 最大化，再按 `Esc` 还原。

</details>

## 支持的 Harness

SciFleet 通过 Agent Client Protocol（ACP）接入智能体，内置 [37 个启动预设](crates/acp/src/presets.rs)。点击名称查看接入说明。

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

要接入其他智能体，可在 **设置 → ACP Harness** 中从 [ACP Registry](https://agentclientprotocol.com/registry) 选择，或点击 **添加自定义**，填写兼容 ACP 的启动命令。

## 快速开始

> **从 Autonomics 升级**　先用旧版命令 `autonomics serve stop` 停止网关，再安装 SciFleet。新安装默认使用 `~/.scifleet`。如果只有 `~/.autonomics`，SciFleet 会沿用原目录，包括指向数据盘的符号链接。两个目录都存在时优先使用新目录，不会自动合并。可通过 `SCIFLEET_STATE_DIR` 和 `SCIFLEET_DATA_DIR` 分别指定状态目录和文件存储目录。请将脚本中的命令改为 `scifleet`，环境变量前缀改为 `SCIFLEET_`，并重新登录工作台。

在服务器上安装网关后，可用浏览器访问工作台。在有图形界面的电脑上，可安装桌面版，打开应用时会启动内置网关。预编译版支持 Ubuntu 24.04 或兼容的 Linux x86_64 发行版、搭载 Apple 芯片的 Mac 和 Windows x64。 [发布包下载](https://github.com/wjixiang/autonomics/releases)

[本地语义检索指南](docs/harrier_zh.md)介绍如何安装可选的 Harrier 0.6B 模型，分别为文献库和 Wiki 建立索引，以及如何停用和恢复。

### 服务器安装

[服务器部署和回滚](docs/deployment_zh.md)介绍独立更新工作台、systemd 托管和受控升级。

在 Linux 或 macOS 上运行：

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash -s -- --server
export PATH="$HOME/.local/bin:$PATH"
scifleet serve
```

打开[本地工作台](http://127.0.0.1:8765/)，使用 `~/.scifleet/gateway.token` 中的令牌登录。执行 `scifleet serve status` 可查看网关地址，执行 `scifleet serve stop` 可停止网关。

### 桌面端安装

在 Linux 或 macOS 上运行：

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash -s -- --desktop
```

在 Linux 应用菜单或 macOS 的 `~/Applications` 中打开 **SciFleet**。Linux 图形会话也可运行 `"${XDG_DATA_HOME:-$HOME/.local/share}/scifleet/desktop/launch"` 打开应用。桌面应用会自动启动网关，已有本地网关时会直接连接。关闭窗口后，网关会继续运行当前的智能体任务。

### Windows x64

如果系统缺少 Microsoft Visual C++ v14 运行库，请先安装 x64 版本。 [Microsoft 下载](https://learn.microsoft.com/zh-cn/cpp/windows/latest-supported-vc-redist#latest-supported-redistributable-version)

在 PowerShell 中下载安装器，再选择一种安装模式：

```powershell
$installer = Join-Path $env:TEMP 'scifleet-install.ps1'
curl.exe -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.ps1 -o $installer
if ($LASTEXITCODE -ne 0) { throw '安装脚本下载失败。' }

# 桌面版。装好后从开始菜单打开 SciFleet。
powershell -NoProfile -ExecutionPolicy Bypass -File $installer -Mode Desktop

# 服务器版。装好后启动网关，再用浏览器访问工作台。
powershell -NoProfile -ExecutionPolicy Bypass -File $installer -Mode Server
& "$env:LOCALAPPDATA\SciFleet\bin\scifleet.exe" serve
```

Windows 网关运行时可在工作台中修改设置和访问文献库。运行 `scifleet config`、`scifleet bib` 等直接访问数据库的命令前，请先停止网关。

<details>
<summary>从源码构建</summary>

请先安装 Git、rustup、C/C++ 编译工具链，以及带 npm 的 Node.js 24。仓库指定了 [Rust 1.96.0](rust-toolchain.toml)。

```bash
git clone https://github.com/wjixiang/autonomics.git scifleet
cd scifleet
npm ci --prefix apps/gui
npm --prefix apps/gui run build:gateway
cargo build --locked -p scifleet
export PATH="$PWD/target/debug:$PATH"
scifleet serve
```

运行 `npm --prefix apps/gui run desktop` 即可在 [Electron 桌面端](apps/gui/README.md)打开同一个工作台。

</details>

<details>
<summary>更新已安装的版本</summary>

保留安装时的模式和自定义 `SCIFLEET_INSTALL_DIR`，重新运行命令。Linux 和 macOS 加 `--update`，Windows 加 `-Update`。安装器使用 `SHA256SUMS` 校验发布包。通过 `SCIFLEET_VERSION` 可指定发布标签。

Linux 和 macOS 的服务器版更新后，请等当前任务结束，再执行 `scifleet serve restart`。Windows 服务器版的安装器会重启运行中的网关。桌面版更新后，下次打开会使用新应用，正在运行的网关会继续服务。该网关停止后，再次打开桌面应用会启动新包内的网关。

</details>

## 接入智能体

模型登录和用量由各智能体管理。

1. 安装并登录[所选智能体](#支持的-harness)。在 **设置 → ACP Harness** 中点击 **扫描并导入**，按提示安装或启用相应的适配器。
2. 打开 **外部 ACP → 工作区**，选择 **新建研究工作区** 或 **打开本地文件夹**。点击工作区旁的 **+**，选择适配器，发送第一条任务。可从[白血病缓解时间分析](#功能)开始。
3. 按需为兼容的适配器启用 **自动挂载本地 ARE MCP**。检索文献库和 Wiki 时，可将 **知识库 MCP 权限** 设为 **只读**。在 **设置 → Skills 技能** 和 **设置 → MCP 服务** 中管理其他技能和工具。

连接远程模型前，请检查会话可以访问的文件、数据与原文片段。知识库权限只控制相应的 MCP 工具，不限制智能体通过其他途径访问文件。

### 自动推荐技能

普通 ACP 会话每轮按当前任务推荐最多 3 个技能。可以在请求中点名技能，也可以写“本轮不要使用技能”跳过推荐。原生技能命令仍由适配器处理。聊天记录中的“已读取”表示本轮收到成功读取技能文件或调用对应原生技能的记录。“未确认读取”表示适配器没有提供足够信息。

默认匹配在本地完成，结合技能名称、BM25 和中英文术语。要增强跨语言匹配，可在启动网关前设置环境变量 `SCIFLEET_SKILL_EMBEDDING_MODEL=qwen3-embedding:0.6b`。仅在信任本机 Ollama 服务且已安装相应本地模型时启用。启用后，ARE 将技能名称、描述和待匹配的请求正文发送至 `http://127.0.0.1:11434`。首次建立索引、服务不可用或技能数超过 256 时，仍使用默认匹配。

### 在命令行运行单次分析

在 `gehan.csv` 所在目录中执行以下命令，用已启用的适配器名称或 ID 替换 `Codex`。运行过程以 JSON 行输出，`run.json` 保存运行信息，`check.md` 保存最后一条回复。

```bash
scifleet run --harness "Codex" --name "Review censoring" --json \
  --manifest run.json -o check.md \
  "按 treat 分组，统计事件（cens=1）和右删失（cens=0）的人数。用表格作答。" \
  < gehan.csv
```

## 本地网关与 API

浏览器、桌面端和 CLI 共用同一个网关。关闭窗口后，会话任务仍可在网关中继续运行，客户端重新连接时可接收事件更新。可在[本地 Swagger UI](http://127.0.0.1:8765/swagger-ui/) 查看 HTTP 接口，或阅读 [API 指南](docs/api-server_zh.md)。

**本地访问权限**。网关默认监听 `127.0.0.1`。访问 `/api/v1/state` 等接口需要 Bearer 令牌或已登录的浏览器会话。文献库和 Wiki 接口默认允许本机请求免认证访问。如果希望这些接口也要求认证，请在启动网关前设置 `SCIFLEET_HTTP_API_TOKEN`，并使用该令牌登录。

<details>
<summary>存储位置、配置与文献库查询示例</summary>

| 配置 | 默认值 | 环境变量 |
| --- | --- | --- |
| 状态目录 | `~/.scifleet` | `SCIFLEET_STATE_DIR` |
| 文献库 | 状态目录中的 `bib.db` | `SCIFLEET_BIB_DB` |
| 研究数据下载目录 | `~/.scifleet/data` | `SCIFLEET_DATA_DIR` |
| 网关地址 | `127.0.0.1:8765` | `SCIFLEET_HTTP_API_ADDR` |
| 浏览器登录和 API 令牌 | 状态目录中的 `gateway.token` | `SCIFLEET_HTTP_API_TOKEN` |

状态目录还保存 `wiki.db`、`acp.db` 和 `config.db`。执行 `scifleet config show --with-sources` 可查看各项配置及其来源。外部研究服务所需的凭据可通过网关进程的[环境变量](.env.example)提供。

如果 8765 端口已被占用，可在启动网关前执行 `scifleet config set runtime.gateway.bind_addr 127.0.0.1:8877`。浏览器和 API 请求也要使用新端口。

下面的命令按默认设置检查网关状态并检索文献库中的白血病论文。

```bash
curl -fsS http://127.0.0.1:8765/api/health
curl -fsS -H "Authorization: Bearer $(cat "$HOME/.scifleet/gateway.token")" \
  'http://127.0.0.1:8765/api/v1/bib/articles?query=leukemia&limit=5'
```

</details>

## 开发

Rust 网关会内嵌 Web 客户端。修改前端后，先运行 `npm --prefix apps/gui run build:gateway`，再重新构建 Rust 程序。开发时可启动网关，然后运行 `npm --prefix apps/gui run dev`，在 1420 端口预览前端。

```bash
cargo fmt --all --check
cargo clippy --workspace --locked -- -D warnings
cargo test --locked -p bib-base
```

将 `bib-base` 替换为你修改的 crate。文献库浏览器测试在 `apps/gui/` 目录下运行，先执行 `npx playwright install chromium`，再执行 `npm run test:bib-search`。

| 模块 | 源码与指南 |
| --- | --- |
| 交互入口 | [命令行](apps/scifleet/) · [React 与 Electron](apps/gui/) · [无界面运行](crates/headless/) · [交互图表](apps/agent-demo/) |
| 会话与工具 | [ACP](crates/acp/) · [网关](crates/gateway/) · [HTTP API](crates/api-server/) · [工具编写指南](docs/tool-authoring_zh.md) |
| 研究工具 | [运行时](crates/runtime/) · [工具定义](crates/research-tools/) · [文献库](crates/bib-base/) · [PDF 提取](tools/zotero-extractor/) · [Wiki](crates/wiki/) · [数据湖](crates/data-lake/) |
| 设计文档 | [网关架构](docs/design/gateway-architecture.md) · [无界面运行](docs/headless-run-design.md) · [文献检索路线图](docs/literature-search-roadmap_zh.md) |

## 许可与研究用途

继承工作区许可配置的软件包采用 [Cargo.toml](Cargo.toml) 中声明的 MIT 许可。第三方代码、数据集、模型权重和外部服务各自适用其许可和使用条款。

[工作台图标](apps/gui/src/features/acp/acp-agent-icon.tsx)中的 JetBrains Junie 和 GLM Agent 图标来自 [ACP Registry](https://github.com/agentclientprotocol/registry)（[许可](docs/harnesses/ACP-REGISTRY-LICENSE)），其余 Harness 图标来自 [Orca](https://github.com/stablyai/orca)（[许可](apps/gui/src/features/acp/agent-icons/ORCA-LICENSE)）。各品牌商标归各自权利人所有。
