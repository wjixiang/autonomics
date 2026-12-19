# autonomics / agentik

[English](README.md) | [中文](README_zh.md)

Autonomics 是面向生物医学研究的工作台，集成文献检索、文献库、Wiki、手稿和研究文件。桌面端、网页端和无头 CLI 通过外部 ACP harness 执行任务，Autonomics 管理研究数据、技能、工具访问和会话历史。

## 系统契约

- **ACP 会话**由外部 harness 管理模型、对话和权限请求。
- **研究数据**包括文献、文献库、Wiki、手稿和文件。
- **操作入口**包括桌面端、网页端、无头 CLI 和版本化 HTTP API。

## 系统架构

常驻 Gateway 持有状态目录的单写者锁。它提供 REST 和支持重放的 SSE，通过 MCP 向 ACP 会话提供研究工具。前端断开后，ACP 会话继续运行。运行 `autonomics serve` 启动服务，在设置中配置外部 harness。

```text
桌面端 / 网页端 ─┐
无头 CLI ──────┴─ REST/SSE ── Gateway ─── ACP ── 外部 harness 与模型
                                  │                       │
                                  ├─ Wiki、文献库           │
                                  └─ 托管技能、MCP ◄────────┘
```

以前的内置对话与 Wiki 对话卡片可通过只读归档查看。

## 托管技能

在「设置 → 技能」安装系统技能，或将扫描到的外部技能移入全局托管目录。多个 harness 通过软链接使用同一份托管技能。

## 能力地图

| 领域 | 主要 crate | 提供什么 |
| --- | --- | --- |
| ACP 会话 | `acp`、`gateway`、`headless` | 外部 harness、会话流、权限请求、MCP 和托管技能。 |
| 知识 | `wiki`、`manuscript-core`、`manuscript-engine` | 带 cell、检索、附件与智能体工具的 wiki；引文从文献库解析的 LaTeX 手稿。 |
| 文献 | `arxiv`、`openalex`、`crossref`、`semantic-scholar`、`europepmc`、`bib-types`、`bib-base` | 统一文献检索与发现（PubMed、arXiv、bioRxiv、OpenAlex、Crossref、Semantic Scholar、Europe PMC）、文献库、全文存储与抽取，以及 BibTeX/RIS/Markdown/CSL 导出。 |
| 数据基础设施 | `vfs`、`resource-downloader`、`text-embedding` | 基于 OpenDAL 的 VFS、allowlist 下载与本地文本嵌入。 |
| 科研数据客户端 | `eutils`、`opengwas`、`gwascatalog-sdk`、`opentargets`、`chembl`、`string-sdk`、`kegg`、`rcsb` | PubMed/Entrez/GEO、OpenGWAS、GWAS Catalog、Open Targets、ChEMBL、STRING、KEGG 与 RCSB PDB 的 SDK 与智能体工具。 |
| 界面 | `apps/autonomics`、`gateway`、`api-server`、`headless`、`apps/gui`、`acp` | 常驻 gateway 守护进程、流式终端对话、无头 CLI 执行、`/api/v1` HTTP API、桌面/Web GUI，以及供外部编辑器使用的 ACP 端点。 |

## 工作空间结构

```text
autonomics/
├── apps/
│   ├── autonomics/               终端应用与 CLI 子命令
│   ├── gui/                      桌面外壳与 Web 界面
│   ├── bib-connector/            文献库的浏览器连接器
│   └── vscode-bridge/            面向 ACP 客户端的编辑器桥接
├── crates/
│   ├── agentik-*/                LLM SDK、类型、过程宏、运行时、网络
│   ├── gateway/, headless/       常驻守护进程与无头 CLI 执行
│   ├── api-server/               版本化 HTTP API
│   ├── runtime/                  RuntimeHost 与共享智能体基础设施
│   ├── vfs/                      基于 OpenDAL 的虚拟文件系统与 vbash 工具
│   ├── bib-*, wiki/              文献库与 wiki
│   ├── manuscript-*
│   ├── text-embedding/           本地嵌入 provider
│   └── ...                       科研 API SDK 与支撑 crate
├── tools/                        Zotero 全文抽取器及其测试 fixture
├── docs/                         设计文档与专题指南
├── infra/                        本地对象存储测试环境（Garage）
└── scripts/                      安装脚本与文献库基准脚本
```

每用户状态存于 `~/.autonomics`：智能体、文献库与 wiki 的 SQLite/Turso 数据库、gateway 令牌，以及 `vfs.toml`。

## 快速开始

### 安装预编译二进制

无需重新构建即可安装平台二进制：

```bash
curl --fail --location https://raw.githubusercontent.com/auto-nomics/autonomics/main/scripts/install.sh | bash
```

脚本下载匹配的 Linux 或 macOS 二进制，校验 `SHA256SUMS`，并安装到 `~/.local/bin`。可用 `AUTONOMICS_INSTALL_DIR` 覆盖安装位置，用 `AUTONOMICS_VERSION=v0.1.0` 固定版本，或用 `AUTONOMICS_REPO=owner/repo` 指向 fork。

### 构建并运行

前置要求：

- Rust 1.96，由 `rust-toolchain.toml` 钉定；可复现构建使用已检入的 `Cargo.lock`。
- 用于原生依赖的 C/C++ 编译器。
- 可选：用于手稿编译的 XeLaTeX。
- 桌面/Web GUI 需要 Node.js 24（见 `apps/gui`）。

```bash
git clone --recurse-submodules <repository-url>
cd autonomics
cargo run -p autonomics
```

首次完整工作空间构建规模很大。若默认 target 目录不合适，可设置 `CARGO_TARGET_DIR=/path/to/target`。

二进制名为 `autonomics`；不带子命令时打印入门指南：

```bash
autonomics                         # 探测 + 就绪指南（无副作用）
autonomics serve          # 启动分离模式的 gateway 守护进程
autonomics serve status | stop | restart  # 查看 / 停止 / 重启守护进程
autonomics run --harness "Codex" "..." --json
autonomics bib list
```

使用 Cargo 时把子命令放在 `--` 之后，例如：

```bash
cargo run -p autonomics -- run --harness "Codex" "总结最近关于 BMI 的 GWAS meta 分析。" --json
```

### 配置运行时

模型配置和登录由外部 harness 处理。如果 harness 提供多个模型，可以在 ACP 会话中切换，也可以通过 `autonomics run --model` 指定模型 ID。研究检索使用的嵌入服务有独立的设置页。

科研 API 凭据必须存在于进程环境中。请在 shell 或服务定义中导出变量。以 [`.env.example`](.env.example) 为模板，只为你使用的服务提供凭据。常见示例：

- `OPENGWAS_TOKEN`
- `OPENALEX_API_KEY`
- `EUTILS_API_KEY`
- `PROTOCOLS_IO_ACCESS_TOKEN`
- `EMBASE_API_KEY`、`EMBASE_INSTTOKEN` 及相关 Embase token
- `UMLS_API_KEY`

默认状态存于 `~/.autonomics`，下载文件存于 `~/.autonomics/data`，VFS 挂载从 `$AUTONOMICS_STATE_DIR/vfs.toml` 读取。用 `AUTONOMICS_STATE_DIR`、`AUTONOMICS_DATA_DIR`、`AUTONOMICS_BIB_DB` 重定位状态。

### 使用本地 HTTP API

gateway 守护进程默认在 `127.0.0.1:8765` 上提供 GUI、Swagger UI 与 `/api/v1` API。可用 `AUTONOMICS_HTTP_API_ADDR` 覆盖地址。`/api/v1` 路由需要凭据：Bearer 令牌（来自 `~/.autonomics/gateway.token`，若设置了 `AUTONOMICS_HTTP_API_TOKEN` 则以它为准）或浏览器会话 Cookie。浏览器只需把令牌 POST 一次到 `/api/session` 换取 Cookie——令牌本身不会出现在页面、JS 全局变量或 console 里。若服务暴露到回环之外，请设置一个固定的 `AUTONOMICS_HTTP_API_TOKEN`，这样守护进程重启后令牌不变。

```bash
curl http://127.0.0.1:8765/api/health
curl 'http://127.0.0.1:8765/api/v1/bib/articles?query=gwas&limit=10'
```

API 还提供ACP 会话（`/api/v1/acp/sessions`）、SSE 事件流（`/api/v1/events`）、wiki（`/api/v1/wiki…`）与 VFS（`/api/v1/vfs…`）。前端开发工作流见 [docs/api-server_zh.md](docs/api-server_zh.md)。

## 开发

```bash
# 只编译全部测试目标，不运行测试。
cargo test --workspace --no-run

# 聚焦测试循环。
cargo test -p agentik-core
cargo test -p runtime
cargo test -p gateway
cargo test -p api-server
cargo test -p bib-base
cargo test -p wiki
cargo test -p vfs

# 格式化与 lint。
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
```

部分测试调用在线公共 API 或需要凭据。外部资源测试标记为 `#[ignore]`；仅当依赖可用时用 `cargo test -- --ignored` 显式运行。

## 文档索引

多数专题指南同时提供中文版（`*_zh.md`）与英文原版。

### 平台与基础设施

- [SDK 指南](docs/sdk_zh.md)：消息、流式、服务商适配器、工具、文件、批处理与用量。
- [智能体运行时](docs/agent-runtime_zh.md)：智能体循环、上下文、记忆、生命周期与编排。
- [工具编写](docs/tool-authoring_zh.md)：类型化 `ToolFunction` 输入与生成的 schema。
- [Gateway 架构设计](docs/design/gateway-architecture.md)：常驻守护进程、线协议与多前端设计。
- [Headless 运行模式设计](docs/headless-run-design.md)：`autonomics run`、`RunEvent` 契约与退出码。
- [模型策略组](docs/design/model-strategy-groups.md)：顺序主备与加权分流。
- [以知识为核心的词条](docs/design/knowledge-centric-entries_zh.md)与 [wiki 作为信息索引](docs/design/wiki-information-index_zh.md)。
- [本地基础设施](infra/README.md)：Garage 对象存储测试环境。

### 文献、文献库与知识

- [文献检索路线图](docs/literature-search-roadmap_zh.md)及 P1–P5 设计文档 `docs/literature-search-*`。
- [Zotero 对齐](docs/zotero-alignment.md)、[标注](docs/zotero-annotations.md)、[集合](docs/zotero-collections.md)、[阅读模式](docs/zotero-reading-mode.md)。
- [PMC 全文存储](docs/pmc-fulltext-storage.md)。
- [手稿工作区](docs/engineering/manuscript-workspace.md)。

### 科研工作流

- [TUI 指南](docs/tui_zh.md)
- [API Server（HTTP API）](docs/api-server_zh.md)

## 范围与边界

- 外部 API 行为、速率限制、凭据、数据集可用性与服务条款仍由调用方负责。
- 智能体通过运行时暴露的工具行事，不持有 git、registry 或主机文件系统凭据。
- KEGG 供学术使用；非学术使用需要相应的 KEGG 许可。
- 数据集与模型 checkpoint 携带各自条款；在生产或商业工作中使用前请查阅。
- 本系统是科研软件，不是经认证的临床或监管决策系统。

## 许可证

工作空间元数据为继承它的 Autonomics 包声明 MIT 许可；当前未检入独立的顶层许可证文件。Vendored 的第三方软件保留其上游许可。数据集与模型 checkpoint 携带各自条款。

## 中央资源下载

Agent 可以通过 `resource_download` 工具下载 allowlist 内的 HTTP(S) 文件。共享下载器由 `state_dir/resource-downloader.toml` 配置；文件缺失时默认拒绝所有来源。策略支持 host/子域和路径前缀、目标路径限制、大小上限、跳转重校验、SHA-256 校验以及后台进度。也可以在同一配置中声明由宿主管的 S3/OSS profile，Agent 只引用 profile，不接触凭据。
