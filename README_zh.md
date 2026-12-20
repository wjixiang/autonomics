<h1 align="center">
  <img src="apps/gui/public/icons/autonomics.svg" width="70" height="70" alt="" valign="middle"> Autonomics ARE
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
  <img src="docs/harnesses/codex.svg" alt="" width="21" height="21" align="absmiddle">&nbsp;Codex&emsp;
  <img src="docs/harnesses/claude-code.svg" alt="" width="21" height="21" align="absmiddle">&nbsp;Claude&nbsp;Code&emsp;
  <img src="apps/gui/src/features/acp/agent-icons/gemini.png" alt="" width="22" height="22" align="absmiddle">&nbsp;Gemini&nbsp;CLI&emsp;
  <img src="docs/harnesses/opencode.svg" alt="" width="29" height="29" align="absmiddle">&nbsp;OpenCode&emsp;
  <img src="docs/harnesses/copilot.svg" alt="" width="22" height="22" align="absmiddle">&nbsp;GitHub&nbsp;Copilot&emsp;
  <img src="apps/gui/src/features/acp/agent-icons/cursor.png" alt="" width="21" height="21" align="absmiddle">&nbsp;Cursor
</p>

<h3 align="center">
  <a href="https://github.com/wjixiang/autonomics/releases">下载 Autonomics ARE</a> &nbsp;·&nbsp;
  <a href="#快速开始">快速开始</a> &nbsp;·&nbsp;
  <a href="#接入智能体">接入智能体</a>
</h3>

<p align="center">
  <img src="docs/demos/research-zh.png" width="1160" alt="白血病缓解时间研究工作区，左侧为会话列表，Claude Code 展示 Kaplan–Meier 曲线，Codex 复核脚本与分组统计，右侧显示 Git 差异。">
</p>

## 白血病缓解时间分析

同一周既有人结束缓解，又有人停止随访，哪些人应该计入周初的风险集？我们用 [MASS::gehan](https://stat.ethz.ch/R-manual/R-devel/library/MASS/html/gehan.html) 中的 42 例白血病试验记录，让 Claude Code 和 Codex 分别核对数据和分析脚本。以下录屏压缩了等待时间。

<table>
<tr>
<td width="43%" valign="middle">

### 从一个具体问题开始

在工作区里点 **+** 选择 Codex 或 Claude Code。让一个会话复核原始表，另一个检查分析脚本。

第 6 周，6-MP 组有 3 例缓解结束、1 例右删失。这 4 例在周初都应计入风险集。

</td>
<td width="57%" valign="middle">
  <a href="docs/demos/harness-zh.gif"><img src="docs/demos/harness-zh.gif" width="680" alt="从工作区选择 Codex，读取 gehan.csv 并核对第 6 周的事件与删失。"></a>
</td>
</tr>
<tr>
<td width="43%" valign="middle">

### 逐周检查缓解曲线

在 Claude Code 会话里移动指针，查看任一周的缓解概率估计和周初风险集人数。点击可锁定周数，右上角可切换删失标记。

第 12 周，6-MP 组和对照组的估计缓解概率分别为 75.3% 和 19.0%。

</td>
<td width="57%" valign="middle">
  <a href="docs/demos/remission-zh.gif"><img src="docs/demos/remission-zh.gif" width="680" alt="在两条 Kaplan–Meier 阶梯曲线上选择随访周数，切换删失标记并对照风险集人数。"></a>
</td>
</tr>
<tr>
<td width="43%" valign="middle">

### 对照代码审阅结果

在 Codex 会话旁打开 **Git 改动**，展开 `km.py`。两行改动分别修正了事件编码和风险集的计算。

修正后，6-MP 组的中位缓解时间为 23 周，对照组为 8 周。

</td>
<td width="57%" valign="middle">
  <a href="docs/demos/review-zh.gif"><img src="docs/demos/review-zh.gif" width="680" alt="从工作区文件切到 Git 改动，展开两处 Python 修改并对照统计表。"></a>
</td>
</tr>
</table>

<details>
<summary>复算这项研究</summary>

1. 把 [gehan.csv](https://vincentarelbundock.github.io/Rdatasets/csv/MASS/gehan.csv) 和[修正后的 km.py](docs/demos/km.py) 保存在同一目录。在 **外部 ACP → 工作区 → 打开本地文件夹** 中选择该目录。
2. [接入智能体](#接入智能体)，点击工作区旁的 **+** 新建两个会话。请一个按组统计事件和删失，另一个运行 `python3 km.py` 核对中位数。也可以直接在终端运行这个脚本。
3. 录屏中的[交互图表](docs/demos/remission.tsx)按周汇总了事件数和删失数。把源码粘贴到 Wiki 的 TSX 单元格，保存并运行即可操作图表。

原始数据中的 `time` 表示缓解持续的周数。`cens = 1` 表示缓解结束，`cens = 0` 表示右删失。在第 `t` 周计算事件比例时，分母包含所有 `time >= t` 的记录。这里按组描述[这项配对试验](https://pubmed.ncbi.nlm.nih.gov/21730077/)的缓解时间，未做组间推断。

</details>

## 更多研究工作流

- **比较分析方法**。使用已有项目，或创建带有 `inputs/`、`work/` 和 `outputs/` 的研究工作区。两套实现若需同时修改同一段代码，可以分别使用独立的 Git worktree。
- **分屏和交接**。把会话标签拖到编辑区右边缘即可分屏。输入 `/fork` 探索另一条思路，或选择 **从此处转交** 将上下文交给另一个智能体。
- **追踪数据与计算**。在 **数据湖** 中检查版本、存储副本与上下游关系。配置 SSH 和[远程执行器](apps/autonomics-executor/)后，可授权会话在指定工作区提交任务、查看日志和取消计算。
- **核对文献**。在 **发现** 中检索 PubMed、OpenAlex 或 arXiv。可向会话共享[桌面浏览器标签页](apps/gui/README.md#use-the-browser-with-an-agent)，或按住鼠标右键将 PDF 高亮连同页码拖入会话。在 Wiki 中输入 `[@` 引用原文，保留引文和研究记录。

## 快速开始

安装[发布版](https://github.com/wjixiang/autonomics/releases)或按下方说明从源码构建。启动网关后，打开[本地工作台](http://127.0.0.1:8765/)，用 `~/.autonomics/gateway.token` 中的令牌登录，然后[接入智能体](#接入智能体)。

### Linux 与 macOS

预编译工作台支持 Ubuntu 24.04 或兼容的 Linux x86_64 发行版，以及搭载 Apple 芯片的 Mac。

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
autonomics serve
```

网关在后台运行。执行 `autonomics serve status` 查看地址，执行 `autonomics serve stop` 停止网关。[安装脚本](scripts/install.sh) 使用 `SHA256SUMS` 校验归档，默认安装到 `~/.local/bin`。可通过 `AUTONOMICS_INSTALL_DIR` 指定其他目录。

### Windows x64

Windows 10 和 11 x64 用户可在 PowerShell 中运行以下命令。Windows 安装包从 v0.1.19 起提供。 如果系统缺少 Microsoft Visual C++ v14 运行库，请先安装 x64 版本。 [Microsoft 下载](https://learn.microsoft.com/zh-cn/cpp/windows/latest-supported-vc-redist#latest-supported-redistributable-version)

```powershell
$installer = Join-Path $env:TEMP 'autonomics-install.ps1'
curl.exe -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.ps1 -o $installer
if ($LASTEXITCODE -ne 0) { throw '安装脚本下载失败。' }
powershell -NoProfile -ExecutionPolicy Bypass -File $installer
& "$env:LOCALAPPDATA\Autonomics\bin\autonomics.exe" serve
```

更新时重新运行脚本并加上 `-Update`。如果网关正在运行，安装器会在替换程序后重新启动网关。默认安装目录为 `%LOCALAPPDATA%\Autonomics\bin`。

网关运行时可在工作台中修改设置和访问文献库。运行 `autonomics config`、`autonomics bib` 等直接访问数据库的命令前，请先停止网关。

<details>
<summary>从源码构建</summary>

请先安装 Git、rustup、C/C++ 编译工具链，以及带 npm 的 Node.js 24。仓库指定了 [Rust 1.96.0](rust-toolchain.toml)。

```bash
git clone https://github.com/wjixiang/autonomics.git
cd autonomics
npm ci --prefix apps/gui
npm --prefix apps/gui run build:gateway
cargo build --locked -p autonomics
export PATH="$PWD/target/debug:$PATH"
autonomics serve
```

运行 `npm --prefix apps/gui run desktop` 即可在 [Electron 桌面端](apps/gui/README.md)打开同一个工作台。

</details>

<details>
<summary>更新 Linux 或 macOS 预编译版</summary>

已安装预编译版的用户可以用 `--update` 安装最新发布版。若首次安装时指定了 `AUTONOMICS_INSTALL_DIR`，更新时请使用同一个目录。Linux 用户请使用 Ubuntu 24.04 或兼容发行版。

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash -s -- --update
```

如需安装指定发布标签，在管道的 `bash` 一侧设置 `AUTONOMICS_VERSION`。如果工作台正在运行，请等当前任务结束，再在支持网关的版本上执行 `autonomics serve restart`。安装器只写入安装目录。

</details>

## 接入智能体

Autonomics ARE 通过 Agent Client Protocol（ACP）连接你自己的智能体。模型登录和用量由对应的智能体管理。

1. 安装并登录 [ACP 预设列表](crates/acp/src/presets.rs)中的智能体。在 **设置 → ACP Harness** 中按提示安装所需的适配器并启用它。
2. 打开 **外部 ACP → 工作区**，选择 **新建研究工作区** 或 **打开本地文件夹**。点击工作区旁的 **+**，选择适配器，发送第一条任务。可以从[白血病缓解时间分析](#白血病缓解时间分析)开始。
3. 按需为兼容的适配器启用 **自动挂载本地 ARE MCP**。检索文献库和 Wiki 时，可将 **知识库 MCP 权限** 设为 **只读**。在 **设置 → Skills 技能** 和 **设置 → MCP 服务** 中管理其他技能和工具。

连接远程模型前，请检查会话可以访问的文件、数据与原文片段。知识库权限只控制相应的 MCP 工具，不限制智能体通过其他途径访问文件。

### 在命令行运行单次分析

在 `gehan.csv` 所在目录中执行以下命令，用已启用的适配器名称或 ID 替换 `Codex`。运行过程以 JSON 行输出，`run.json` 保存运行信息，`check.md` 保存最后一条回复。

```bash
autonomics run --harness "Codex" --name "Review censoring" --json \
  --manifest run.json -o check.md \
  "按 treat 分组，统计事件（cens=1）和右删失（cens=0）的人数。用表格作答。" \
  < gehan.csv
```

## 本地网关与 API

浏览器、桌面端和 CLI 共用同一个网关。关闭窗口后，会话任务仍可在网关中继续运行，客户端重新连接时可接收事件更新。可在[本地 Swagger UI](http://127.0.0.1:8765/swagger-ui/) 查看 HTTP 接口，或阅读 [API 指南](docs/api-server_zh.md)。

**本地访问权限**。网关默认监听 `127.0.0.1`。访问 `/api/v1/state` 等接口需要 Bearer 令牌或已登录的浏览器会话。文献库和 Wiki 接口默认允许本机请求免认证访问。如果希望这些接口也要求认证，请在启动网关前设置 `AUTONOMICS_HTTP_API_TOKEN`，并使用该令牌登录。

<details>
<summary>存储位置、配置与文献库查询示例</summary>

| 配置 | 默认值 | 环境变量 |
| --- | --- | --- |
| 状态目录 | `~/.autonomics` | `AUTONOMICS_STATE_DIR` |
| 文献库 | 状态目录中的 `bib.db` | `AUTONOMICS_BIB_DB` |
| 研究数据下载目录 | `~/.autonomics/data` | `AUTONOMICS_DATA_DIR` |
| 网关地址 | `127.0.0.1:8765` | `AUTONOMICS_HTTP_API_ADDR` |
| 浏览器登录和 API 令牌 | 状态目录中的 `gateway.token` | `AUTONOMICS_HTTP_API_TOKEN` |

状态目录还保存 `wiki.db`、`acp.db` 和 `config.db`。执行 `autonomics config show --with-sources` 可查看各项配置及其来源。外部研究服务所需的凭据可通过网关进程的[环境变量](.env.example)提供。

如果 8765 端口已被占用，可在启动网关前执行 `autonomics config set runtime.gateway.bind_addr 127.0.0.1:8877`。浏览器和 API 请求也要使用新端口。

下面的命令按默认设置检查网关状态并检索文献库中的白血病论文。

```bash
curl -fsS http://127.0.0.1:8765/api/health
curl -fsS -H "Authorization: Bearer $(cat "$HOME/.autonomics/gateway.token")" \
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
| 交互入口 | [命令行](apps/autonomics/) · [React 与 Electron](apps/gui/) · [无界面运行](crates/headless/) · [交互图表](apps/agent-demo/) |
| 会话与工具 | [ACP](crates/acp/) · [网关](crates/gateway/) · [HTTP API](crates/api-server/) · [工具编写指南](docs/tool-authoring_zh.md) |
| 研究工具 | [运行时](crates/runtime/) · [工具定义](crates/research-tools/) · [文献库](crates/bib-base/) · [PDF 提取](tools/zotero-extractor/) · [Wiki](crates/wiki/) |
| 数据服务客户端 | [OpenGWAS](crates/opengwas/) · [ChEMBL](crates/chembl/) · [STRING](crates/string-sdk/) · [KEGG](crates/kegg/) · [RCSB PDB](crates/rcsb/) |
| 设计文档 | [网关架构](docs/design/gateway-architecture.md) · [无界面运行](docs/headless-run-design.md) · [文献检索路线图](docs/literature-search-roadmap_zh.md) |

## 许可与研究用途

继承工作区许可配置的软件包采用 [Cargo.toml](Cargo.toml) 中声明的 MIT 许可。第三方代码、数据集、模型权重和 KEGG 等外部服务各自适用其许可和使用条款。

外部智能体图标沿用[工作台的图标集](apps/gui/src/features/acp/acp-agent-icon.tsx)，来源与许可见 [Orca](https://github.com/stablyai/orca) 和[随附的许可声明](apps/gui/src/features/acp/agent-icons/ORCA-LICENSE)。各品牌商标归各自权利人所有。
