# Autonomics

[English](README.md) · [简体中文](README_zh.md)

Autonomics 是面向生物医学研究的工作台，用于检索论文、管理文献库、整理 Wiki 笔记，以及与智能体协作。你可以在浏览器或 Electron 桌面客户端中使用工作台，也可以从命令行运行单次智能体任务。

## 你可以做什么

- **检索文献。** 查询 PubMed、Europe PMC、arXiv、bioRxiv、OpenAlex、Crossref 和 Semantic Scholar 等来源，将论文保存到文献库。
- **阅读和整理论文。** 通过 DOI、PMID 或 arXiv ID 导入文献，用集合分类，在 PDF 上做标注，并以 BibTeX、RIS、Markdown 或 CSL JSON 格式导出引文。
- **建立研究 Wiki。** 将笔记和附件保存在可搜索、带版本历史的条目中。你可以把论文、阅读时选中的段落或知识条目加入智能体会话，作为任务上下文。
- **用智能体执行研究任务。** 通过 Agent Client Protocol（ACP）连接外部执行环境（harness）。Autonomics 提供会话历史、权限请求、技能管理，并通过 Model Context Protocol（MCP）提供研究工具，例如 OpenGWAS、ChEMBL、STRING、KEGG 和 RCSB PDB 的查询工具。

## 快速开始

当前 [GitHub 发布版本](https://github.com/wjixiang/autonomics/releases/latest) 提供 Linux x86_64 和 Apple Silicon macOS 的 CLI 与网关二进制文件。安装脚本通过 `SHA256SUMS` 校验下载的归档，默认将二进制文件安装到 `~/.local/bin`。

```bash
curl -fsSL https://raw.githubusercontent.com/wjixiang/autonomics/main/scripts/install.sh \
  | AUTONOMICS_REPO=wjixiang/autonomics bash
export PATH="$HOME/.local/bin:$PATH"
autonomics serve
```

打开[本地工作台](http://127.0.0.1:8765/)。在默认本地配置下，使用 `~/.autonomics/gateway.token` 中的令牌登录。运行 `autonomics serve status` 可查看网关状态。

若要使用智能体，先安装并登录支持 ACP 的 harness，然后在 **设置 → ACP Harness** 中添加或启用它。你可以在工作台中打开会话，也可以在命令行中使用已配置的 harness 名称或 ID：

```bash
autonomics run --harness "Codex" "总结我研究文献库中的一篇论文。" --json
```

如果你配置的 harness 名称不同，请替换 `Codex`。模型访问和认证由 harness 负责。`--json` 每行输出一条事件，便于脚本读取。运行 `autonomics run --help` 查看模型选择、超时和输出选项。

设置 `AUTONOMICS_VERSION` 可安装指定标签的版本，设置 `AUTONOMICS_INSTALL_DIR` 可更改安装目录。运行和打包桌面客户端的步骤见 [GUI 指南](apps/gui/README.md)。

## 网关与本地状态

常驻网关提供 Web 工作台和版本化 HTTP API。桌面端和网页端通过 HTTP 和支持重放的服务端发送事件（SSE）与网关通信。只要网关继续运行，前端断开后智能体任务仍可继续。网关通过 ACP 连接外部 harness，并通过 MCP 向会话提供研究工具。

| 配置 | 默认值 | 环境变量 |
| --- | --- | --- |
| 网关地址 | `127.0.0.1:8765` | `AUTONOMICS_HTTP_API_ADDR` |
| 状态目录 | `~/.autonomics` | `AUTONOMICS_STATE_DIR` |
| 研究数据下载目录 | `~/.autonomics/data` | `AUTONOMICS_DATA_DIR` |
| 文献数据库 | 状态目录中的 `bib.db` | `AUTONOMICS_BIB_DB` |
| 网关认证令牌 | 状态目录中的 `gateway.token` | `AUTONOMICS_HTTP_API_TOKEN` |

状态目录也保存 ACP、Wiki 和配置数据库，以及可选的 VFS 挂载配置 `vfs.toml`。按需参考 [`.env.example`](.env.example)，将科学数据服务的凭据配置到网关进程环境中。在 **设置 → Skills 技能** 中管理 harness 使用的技能。

`/api/health` 提供健康检查。`/api/v1` 下的请求使用 Bearer 令牌或已登录的浏览器会话。以下示例使用默认令牌文件：

```bash
curl --fail --silent --show-error http://127.0.0.1:8765/api/health
curl --fail --silent --show-error \
  -H "Authorization: Bearer $(cat "$HOME/.autonomics/gateway.token")" \
  'http://127.0.0.1:8765/api/v1/bib/articles?query=gwas&limit=10'
```

会话、事件、文献库、Wiki 和 VFS 的接口见 [Swagger UI](http://127.0.0.1:8765/swagger-ui/) 和 [HTTP API 指南](docs/api-server_zh.md)。

## 从源码构建

通过 rustup 使用 [`rust-toolchain.toml`](rust-toolchain.toml) 锁定的 Rust 工具链，并安装 Node.js 24、npm 和 C/C++ 编译工具链。从新克隆的仓库开始：

```bash
git clone https://github.com/wjixiang/autonomics.git
cd autonomics
npm ci --prefix apps/gui
npm --prefix apps/gui run build:gateway
cargo build --locked -p autonomics
cargo run --locked -p autonomics -- serve
```

首次构建网关或修改前端后，先运行 `build:gateway`。该命令检查 GUI 类型，并将网关要内嵌的 Web 产物写入 `crates/gateway/gui-dist/`。开发前端时，运行 `npm --prefix apps/gui run dev` 可在 1420 端口启动 Vite。

在仓库根目录运行检查：

```bash
cargo fmt --all --check
cargo clippy --workspace --locked -- -D warnings
cargo test --locked -p bib-base
```

将 `bib-base` 替换为你修改的 crate。部分标记为忽略的测试依赖外部服务、数据或凭据。运行文献库浏览器测试时，在 `apps/gui/` 下执行 `npx playwright install chromium` 和 `npm run test:bib-search`。

## 仓库导览

| 路径 | 内容 |
| --- | --- |
| [`apps/autonomics/`](apps/autonomics/) | 网关、无界面 ACP 任务、文献管理和配置的 CLI |
| [`apps/gui/`](apps/gui/) | React Web 客户端和 Electron 桌面壳 |
| [`crates/gateway/`](crates/gateway/) · [`crates/api-server/`](crates/api-server/) | 常驻网关、HTTP API 和事件流 |
| [`crates/runtime/`](crates/runtime/) · [`crates/research-tools/`](crates/research-tools/) | 共享研究服务和智能体工具定义 |
| [`crates/bib-base/`](crates/bib-base/) · [`crates/wiki/`](crates/wiki/) | 文献库、全文和 Wiki 存储 |
| [`apps/bib-connector/`](apps/bib-connector/) · [`tools/zotero-extractor/`](tools/zotero-extractor/) | 浏览器采集和全文提取 |

实现细节见[网关架构](docs/design/gateway-architecture.md)、[无界面运行设计](docs/headless-run-design.md)、[工具编写指南](docs/tool-authoring_zh.md)和[文献检索路线图](docs/literature-search-roadmap_zh.md)。

## 许可与研究用途

继承工作区元数据的 Autonomics 软件包在 [`Cargo.toml`](Cargo.toml) 中声明 MIT 许可。第三方代码、数据集、模型权重和外部服务各自适用其许可或服务条款。请按用途核对 KEGG 等服务的许可与使用限制。Autonomics 是研究软件。
