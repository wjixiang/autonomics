<h1 align="center">
  <img src="apps/gui/public/icons/autonomics.svg" width="104" height="104" alt="Autonomics 项目图标"><br>
  Autonomics
</h1>

<p align="center">
  在本地运行的生物医学研究工作台。<br>
  检索文献、标注 PDF，与智能体讨论原文，再把结论和出处一起写进 Wiki。
</p>
<p align="center">
  <a href="README.md">English</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#demo">Demo</a> ·
  <a href="#接入智能体">接入智能体</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/demos/workbench-zh-dark.png">
    <img src="docs/demos/workbench-zh-light.png" width="1152" alt="左侧 PDF 高亮了工作日和周末的活动峰值，右侧智能体会话引用第 1 页的选段，用表格对比峰值时间和高度。">
  </picture>
  <br>
  <a href="docs/demos/walkthrough-zh.gif">观看 22 秒演示</a> ·
  在 <code>main</code> 分支录制，论文使用模拟数据，回复由演示脚本生成。
</p>

## 快速开始

预编译工作台支持 Ubuntu 24.04 或兼容的 Linux x86_64 发行版，以及搭载 Apple 芯片的 Mac。

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
autonomics serve
```

打开[本地工作台](http://127.0.0.1:8765/)，使用 `~/.autonomics/gateway.token` 中的令牌登录。导入文献、标注 PDF 和编写 Wiki 词条都不需要接入智能体。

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

## 更新预编译版

已安装预编译版的用户可以用 `--update` 安装最新发布版。若首次安装时指定了 `AUTONOMICS_INSTALL_DIR`，更新时请使用同一个目录。Linux 用户请使用 Ubuntu 24.04 或兼容发行版。

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh | bash -s -- --update
```

如需安装指定发布标签，在管道的 `bash` 一侧设置 `AUTONOMICS_VERSION`。如果工作台正在运行，请等当前任务结束，再在支持网关的版本上执行 `autonomics serve restart`。安装器只写入安装目录。

## Demo

**周末的活动峰值出现得更晚，能据此判断全天活动量更大吗？** 用 [docs/demos](docs/demos/) 里的虚构论文 *Daily activity rhythms* 试一试。

<details>
<summary>观看操作演示（22 秒）· 把高亮发给智能体，再沿着 Wiki 引文回到 PDF</summary>

![按住鼠标右键将高亮拖入会话，展开引用核对原文和页码，再从 Wiki 点击引文编号，回到文献记录并打开 PDF。](docs/demos/walkthrough-zh.gif)

</details>

1. **导入文献**。打开 **文献与证据 → … → 导入文件**，选择 [daily-activity.bib](docs/demos/daily-activity.bib)。点击 **预览导入**，再点击 **导入选中的 1 条**。
2. **标出证据**。选中 *Daily activity rhythms*，通过 **上传附件** 添加 [daily-activity.pdf](docs/demos/daily-activity.pdf)，再点击 **阅读 PDF**。选择 **高亮文本** 工具，拖选图 1 上方的两句话。
3. **向智能体提问（可选）**。在 PDF 旁打开 [ACP 会话](#接入智能体)。按住**鼠标右键**，把高亮拖到对话正文区，发送上面的问题。展开消息下方的引用，核对选段和页码。
4. **写下带引用的结论**。在 **知识库** 新建词条。在 Markdown 单元格写下结论，输入 `[@daily` 并选中这篇论文。按 **Shift+Enter** 保存。把鼠标悬停在引文编号上可预览来源，点击编号可返回文献记录。

**对照原文检查结论**。工作日的峰值出现在 09:00，周末出现在 11:00，峰值均为 90 个单位。只看高亮的两句话，无法判断全天总量。再读 *How the data were made* 一节就能发现，示例将同一组逐小时数据整体平移了两小时，因此全天总量相同。

## 使用自己的文献

| 任务 | 操作 |
| --- | --- |
| 查找论文 | 在 **发现** 中检索 PubMed、OpenAlex、arXiv、Crossref 和 Semantic Scholar，核对候选记录后再导入。 |
| 迁入文献库 | 按 DOI、PMID 或 arXiv ID 导入单篇文献，批量导入 BibTeX、RIS 或 Zotero JSON，也可以用[浏览器插件](apps/bib-connector/)收录网页上的文献。 |
| 复核证据 | 用分类整理文献，保存检索条件，搜索附件正文和批注。按 **Ctrl+K** 搜索论文、Wiki 词条和已打开的标签页。 |
| 写作与分享 | 用 `[[词条名]]` 连接笔记，查看历史版本。通过 **导出并引用** 复制排版好的引文，或导出 BibTeX、RIS、Markdown 和 CSL JSON。 |

## 接入智能体

Autonomics 通过 Agent Client Protocol（ACP）连接外部智能体。智能体负责访问模型，Autonomics 保存会话历史并显示权限请求。

1. 安装并登录[受支持的智能体](crates/acp/src/presets.rs)，在 **设置 → ACP Harness** 中启用对应的适配器。
2. 打开 **外部 ACP → 新建 ACP 会话**，选择适配器。将会话标签拖到 PDF 阅读器右边缘即可分屏。
3. 如果需要智能体检索文献库或 Wiki，可在支持该功能的适配器上启用 **自动挂载本地 ARE MCP**，并设置 **知识库 MCP 权限**。只需查询时，选择 **只读** 即可。

在 **设置 → Skills 技能** 中管理技能，在 **设置 → MCP 服务** 中添加其他 Model Context Protocol（MCP）服务。使用远程模型时，请留意发给智能体的原文片段和附件。

在命令行中运行单次任务时，用已启用的适配器名称或 ID 替换 `Codex`。下面的命令直接给出待比较的数据，`--json` 让每行输出一条事件。

```bash
autonomics run --harness "Codex" --json \
  "工作日的活动峰值为 09:00、90 个单位，周末为 11:00、90 个单位。请比较峰值时间和高度。"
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

下面的命令按默认设置检查网关状态并查询示例文献。

```bash
curl -fsS http://127.0.0.1:8765/api/health
curl -fsS -H "Authorization: Bearer $(cat "$HOME/.autonomics/gateway.token")" \
  'http://127.0.0.1:8765/api/v1/bib/articles?query=activity&limit=5'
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
| 交互入口 | [命令行](apps/autonomics/) · [React 与 Electron](apps/gui/) · [无界面运行](crates/headless/) |
| 会话与工具 | [ACP](crates/acp/) · [网关](crates/gateway/) · [HTTP API](crates/api-server/) · [工具编写指南](docs/tool-authoring_zh.md) |
| 研究工具 | [运行时](crates/runtime/) · [工具定义](crates/research-tools/) · [文献库](crates/bib-base/) · [PDF 提取](tools/zotero-extractor/) · [Wiki](crates/wiki/) |
| 数据服务客户端 | [OpenGWAS](crates/opengwas/) · [ChEMBL](crates/chembl/) · [STRING](crates/string-sdk/) · [KEGG](crates/kegg/) · [RCSB PDB](crates/rcsb/) |
| 设计文档 | [网关架构](docs/design/gateway-architecture.md) · [无界面运行](docs/headless-run-design.md) · [文献检索路线图](docs/literature-search-roadmap_zh.md) |

## 许可与研究用途

继承工作区许可配置的软件包采用 [Cargo.toml](Cargo.toml) 中声明的 MIT 许可。第三方代码、数据集、模型权重和 KEGG 等外部服务各自适用其许可和使用条款。
