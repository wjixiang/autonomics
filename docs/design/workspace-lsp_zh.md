# 工作区语言服务与 Agent 代码查询计划

**状态**　P0–P3 已实现，适用于 Gateway 主机上的本地工作区。桌面端、浏览器和已挂载内置 MCP 的普通 ACP 会话共用已保存视图。

在「设置 → 语言服务 (LSP)」统一配置所有现有和新建的本地工作区。全局配置 `runtime.acp.lsp_access` 默认开启「编辑器」模式。已有全局设置保持不变。只有选择「编辑器和智能体」才会允许智能体查询已保存的代码。打开支持的文件后，F12 跳转定义，Shift+F12 查找引用，悬停查看签名和文档，Ctrl+Space 请求补全。编辑器按服务器能力启用功能。智能体获得授权后可调用下表中的七种 `code_intel` 查询。已连接的会话可能需要重新加载工具列表。

打开受支持的文件后，编辑器标题栏会显示语言服务器。提供托管版本的服务器可点击安装，Gateway 会校验固定制品或 npm 锁文件中的完整性信息，并在空目录完成 LSP 握手后启用。已安装时打开服务器菜单可选择固定版本或恢复上一个托管版本。Python 使用 Pyright，没有 Node.js 时复用 ACP 的 Node 运行时安装器。Agent 的 `code_intel status` 只读地报告可用状态、来源和已知版本。

同一窗口内，当前项目的所有未保存文件进入同一个私有语言服务器。即使查询的文件自己没有修改，悬停、补全、跳转和诊断也能使用同窗口其他文件的草稿。其他窗口和 Agent 继续使用各自的视图。最后一份草稿保存或放弃后，编辑器回到已保存视图。默认 Rust 配置启用 rust-analyzer 自己的文件监听，关闭构建脚本、过程宏和保存时检查。

活动编辑器用 SSE 接收已保存诊断，用带草稿快照的认证 POST 轮询私有诊断。等待首个报告时显示等待状态，收到空报告时清除标记。未带版本的推送会标明「版本未确认」。Agent 看到的 `pending` 响应附有重试间隔，`versioned` 和 `unversioned` 说明报告的版本可信度。

构建 GUI 并安装 Playwright Chromium 后，用 `cargo test --locked -p gateway --test acp_lsp -- --include-ignored` 验证 ACP relay、工作区 API、SSE 和 Monaco。真实 `rust-analyzer` 在 PATH 时，用 `cargo test --locked -p autonomics-lsp --test rust_analyzer -- --ignored` 验证跨文件跳转、符号查询、悬停、补全和诊断。

用户在 Monaco 中按 F12，Agent 在聊天里回答「这个函数在哪里定义、改签名会影响哪些调用点」，两者应当指向同一个已保存版本。即使用户关闭编辑器，Agent 仍可查询。用户编辑期间，草稿只影响所在窗口。首版用 Rust 验证整条路径，再用 Python 验证语言配置的通用性。

## 注册语言与服务器

在全局设置启用语言服务后，展开「管理语言服务器」。列表只检查命令是否存在。「检查连接」在临时空目录执行一次 LSP 初始化，可识别损坏的 rustup 代理和缺少运行库的解释器。握手成功仅代表进程可启动，项目索引与依赖仍需在项目内验证。所有安装与版本切换对本机 Gateway 的各工作区生效。

| 语言 | 服务器 | 获取方式 |
| --- | --- | --- |
| Rust、Python | rust-analyzer、Pyright | 托管安装 |
| TS、TSX、JS、JSX | typescript-language-server | 托管 npm 安装，包含 TypeScript SDK |
| Bash、YAML | bash-language-server、yaml-language-server | 托管 npm 安装 |
| JSON、HTML、CSS | vscode-json-language-server、vscode-html-language-server、vscode-css-language-server | 托管 npm 安装 |
| C、C++、Go、Lua | clangd、gopls、lua-language-server | Gateway PATH 或绝对路径 |
| Markdown、LaTeX、TOML | marksman、texlab、taplo | Gateway PATH 或绝对路径 |
| R、Julia | R 加 languageserver 包、Julia 加 LanguageServer.jl | 预先在 Gateway 账户的解释器环境中安装包 |

只加载网关数据目录的 `languages.toml`（与 `gateway.token` 同级）。该文件可指定可执行程序，需由可信用户维护。工作区文件无法注册服务器。修改后重启 Gateway。配置无效时 Gateway 会报告错误并停止启动。按 ID 分别替换整条服务器或语言记录，也可只定义新语言并引用现有服务器。以下示例使用系统安装的 Zig 语言服务器。

```toml
[[servers]]
id = "zls"
command = "zls"
args = []
initialization_options = {}
configuration = {}

[[languages]]
id = "zig"
extensions = ["zig", "zon"]
filenames = []
servers = ["zls"]
roots = ["build.zig"]
workspace_root_fallback = true
```

- `id` 用于 LSP 的 `languageId`。优先匹配完整文件名，其次匹配扩展名（忽略大小写）。用户规则优先于同类内置规则。向上查找最近的项目标记文件，范围限于工作区。
- `servers` 按顺序选择首个能找到命令的服务器。只启动一个，启动失败不会再切换。相同服务器、项目根和视图共享进程，每次打开文档单独选择语言 ID。
- `initialization_options` 对应初始化请求。省略时沿用 `configuration`。服务器可通过 `workspace/configuration` 读取配置子项。只支持 stdio。
- 查找顺序为 `AUTONOMICS_LSP_<大写服务器ID，连字符换成下划线>_PATH`、显式绝对路径、托管版本、系统 PATH。配置的命令和参数直接传给子进程。请勿将不可信项目中的脚本设为启动命令。

### 维护内置清单

Rust 和 Python 继续使用 [原始配置](../../crates/lsp/languages.toml)。[扩展注册表](../../crates/lsp/registry.toml) 由 [生成脚本](../../scripts/generate_lsp_registry.py) 提取 [Helix 25.07.1](https://github.com/helix-editor/helix/blob/25.07.1/languages.toml) 的文件类型、项目标记与命令，以及 [Mason Registry](https://github.com/mason-org/mason-registry/releases/tag/2026-12-22-zippy-price) 的包标识和可执行文件映射。使用 Python 3.11 或更高版本，在仓库根目录执行以下命令。脚本校验两个快照的 SHA-256，更新上游时需复核差异和允许列表。

```sh
python3 scripts/generate_lsp_registry.py /path/to/helix/languages.toml /path/to/mason/registry.json
git diff -- crates/lsp/registry.toml
```

运行时不会拉取外部注册表。托管版本由单独的发布清单固定。新增 npm 包时，在空目录创建私有 package.json，使用 `npm install --save-exact --ignore-scripts --package-lock-only <包名>@<版本>`，按需加入 SDK。审查依赖来源、完整性和 Node 要求，将包名、允许的 bin 名称与完整 lockfile v3 一起写入 [lsp-npm-locks.json](../../crates/gateway/lsp-npm-locks.json)。安装时使用 Node 附带的 npm 在临时目录执行 `npm ci --ignore-scripts`，验证握手后切换。其他来源可使用 [固定制品清单](../../crates/gateway/language-server-releases.json) 或由主机环境管理。

工作区 API 前缀为 `/api/v1/acp/workspaces/{id}/lsp`。使用 `GET /servers` 列举服务器，`POST /servers/{server}/check` 检查握手，`POST /server` 通过 `server` 或 `path` 二选一指定目标，并提供 `revision` 和版本 `version`，省略版本表示回滚。所有接口复用本地工作区编辑器授权。

## 一套 Rust 服务，两个入口

```mermaid
flowchart LR
    UI[Monaco] -->|HTTP 请求与 SSE 事件| API[工作区 API]
    Agent[ACP Agent] -->|code_intel| Relay[内置 MCP relay]
    API --> Service[Gateway 共享的 LspService]
    Relay --> Service
    Service -->|stdio| RA[rust-analyzer]
    Service -->|stdio| PY[Pyright]
```

在 [daemon.rs](../../crates/gateway/src/daemon.rs) 初始化一个 `Arc<LspService>`，注入 [GatewayState](../../crates/gateway/src/server/state.rs) 和会话工具，测试入口 [testing.rs](../../crates/gateway/src/testing.rs) 采用相同装配方式。两个入口都调用进程内的类型化查询接口。Agent 可以先于 GUI 启动语言服务。

| 位置 | 负责的工作 |
| --- | --- |
| 新增 `crates/lsp`，包名 `autonomics-lsp` | 语言配置、进程和会话、文档同步、位置转换、能力协商、查询与诊断。只依赖通用库和工作区文件抽象 |
| `crates/gateway/src/server/` | 从工作区或已认证的 ACP 会话构造查询范围，提供 GUI 路由和会话级 MCP 工具，管理已安装服务器 |
| `apps/gui/src/features/lsp/` | 在 Monaco 注册通用 Provider，管理连接、状态、诊断标记和安装操作，跨功能调用通过 `index.ts` |

协议层优先验证 `async-lsp` 的 `MainLoop::new_client`、`Router` 和重导出的 `lsp_types`。用 Tokio 管理子进程、超时与关闭，按需开启 `tokio-util` 的 IO 适配。原型用真实服务器验证握手、`workspace/configuration` 反向请求、取消和进程退出。前端只处理编辑器接口，无需 Neovim、VS Code 扩展宿主或第二套 LSP 客户端。[async-lsp](https://docs.rs/async-lsp/latest/async_lsp/) · [MainLoop](https://docs.rs/async-lsp/latest/async_lsp/struct.MainLoop.html)

## Agent 如何使用

只注册一个 `code_intel` 工具。工具描述列出动作、坐标和版本规则，优先引导 Agent 用符号查询定位，再取定义和引用。用户在工作区聊天中附上代码选区时，沿用 [文件位置](../../apps/gui/src/features/acp/acp-file-context.ts) 和 [SourceRange](../../apps/gui/src/features/context/context-location.ts) 传递相对路径、范围及已保存内容的修订。草稿选区标明来源，避免把草稿行号直接用于磁盘查询。

| 动作 | 参数 | 返回 |
| --- | --- | --- |
| `status` | `path` | 语言、服务器、可用能力、安装或索引状态。只查看现有状态 |
| `symbols` | `path` | 文件内符号的名称、种类、容器和名称所在范围 |
| `search_symbols` | `path`、`query` | 用路径确定语言与项目根，再按名称查项目符号，避免启动所有服务器 |
| `definition` | `path`、`line`、`column` | 一个或多个定义位置，兼容 Location 和 LocationLink |
| `references` | 同上，可选 `include_declaration`，默认关闭 | 去重后的引用位置，按文件和位置排序 |
| `hover` | `path`、`line`、`column` | 类型、签名和限长的纯文本文档 |
| `diagnostics` | `path`，可选 `severity`（`error`、`warning`、`information`、`hint`） | 当前文件的诊断、来源、版本可信度和就绪状态 |

例如，用户问「给 `double` 增加参数需要改哪些地方？」假设 `src/main.rs` 第 4 行是缩进四个空格的 `math::double(21);`，Agent 可从调用处发起查询。

```json
{
  "action": "definition",
  "path": "src/main.rs",
  "line": 4,
  "column": 11
}
```

示意返回值中的修订号是按文件生成的不透明标识。

```json
{
  "state": "ready",
  "source": "saved",
  "revision": "rev-main-1",
  "items": [
    {
      "path": "src/math.rs",
      "line": 1,
      "column": 8,
      "end_line": 1,
      "end_column": 14,
      "revision": "rev-math-1"
    }
  ],
  "truncated": false
}
```

Agent 随后用目标位置查 `references`，把目标文件的 `revision` 作为 `expected_revision` 传回，避免在已修改的文件上查询错误符号。

```json
{
  "action": "references",
  "path": "src/math.rs",
  "line": 1,
  "column": 8,
  "expected_revision": "rev-math-1"
}
```

Agent 用 `hover` 核实签名，回答中使用现有 [文件链接](../../apps/gui/src/features/acp/acp-file-links.ts) 支持的 `src/math.rs:1:8`。用户要求改代码时，Agent 走原有编辑及授权流程，修改前记下受影响文件的诊断，保存后按新修订复查。仅在前后报告都能确认版本时，区分新增、已消除和原有问题。构建和测试结果单独列出。

- **坐标**　GUI 与 MCP 共用从 1 开始的行列，列按 UTF-16 码元计，结束位置不包含在内。Rust 在协议边界转为从 0 开始的 LSP 坐标，首版协商 UTF-16。拒绝越界或落在代理对中间的位置。处理中文、emoji、CRLF 和 BOM。[位置规范](https://github.com/microsoft/language-server-protocol/blob/gh-pages/_specifications/lsp/3.17/types/position.md)
- **上下文预算**　列表默认 20 项，最多 100 项，单次工具结果预算 16 KiB。先过滤越界目标再分页，返回 `truncated` 和可继续读取时的 `next_cursor`。游标绑定会话、查询和结果版本，失效后重新查询。大段文档按 UTF-8 边界裁剪，保持完整 JSON。默认只返回位置和必要的语义信息。
- **失败与降级**　`pending` 或 `indexing` 附重试间隔。缺少服务器、能力不支持、版本冲突、超时分别返回 `server_missing`、`unsupported`、`stale_revision`、`timeout` 和下一步。Agent 可改用已有文件搜索并说明结果来源。当前 MCP 适配层沿用 `ToolResult::success_json` 的 JSON 文本输出，失败设置 `isError`。[现有结果转换](../../crates/gateway/src/server/mcp.rs)

## 会话授权和工作区边界

1. 复用 [relay 的会话授权](../../crates/acp/src/mcp/relay.rs) 和 [BuiltinResearchMcp](../../crates/gateway/src/server/mcp_relay.rs)。从已验证的 grant 获得 ACP 会话 ID，扩展 [会话策略查询](../../crates/acp/src/manager.rs)，同一次读取取得会话限制与 `workspace_id`。工具参数只接受动作所需字段，工作区、进程、启动参数和原始 RPC 方法由服务端控制。
2. 参照 [desktop_browser 的会话注册方式](../../crates/gateway/src/server/mcp.rs)，用 `research_tools::tools::ToolFunction` 动态注册 `code_intel`。统一检查 `initialize` 提示、`tools/list` 和 `tools/call`。启用条件为普通会话已挂载内置 MCP、绑定有效工作区、全局已允许语言服务及 Agent 代码查询。知识库读写级别独立生效。直连 `/mcp`、探测、选区专用、引文核验、无工作区及已归档工作区均排除。当前 MCP 声明 `listChanged: false`，新启用时让适配器重新列出工具或重连。撤销时立即复查并中止未完成的查询，缓存的工具名无法继续使用。
3. 在全局设置提供「关闭」「编辑器」「编辑器和智能体」三档权限。首次启用说明服务器可能加载项目配置、运行构建脚本。每次查询仍验证工作区及其实际根目录。Agent 仅能调用查询动作。客户端拒绝服务端发起的 `workspace/applyEdit`，安装、执行命令和重命名均在该工具范围之外。[rust-analyzer 构建脚本配置](https://rust-analyzer.github.io/book/configuration.html)
4. 输入只允许工作区相对路径。复用 [WorkspaceFiles](../../crates/local-fs/src/workspace.rs) 和 [LocalStore](../../crates/local-fs/src/lib.rs) 检查真实路径，限制向上查找项目根的范围。对定义、引用、诊断附带位置和文档链接同样校验。过滤越界目标并标明结果受范围限制，避免泄露主机路径。服务端返回的 Markdown 按不可信文本呈现。首版只分析本机可读取的项目，远程根目录单独标记为不支持。

## 共享分析与草稿隔离

进程按 `(workspace_id, project_root, server_id, view)` 复用。相同键并发启动时只执行一次初始化。每种视图独立维护已打开文件、请求、诊断与进程代次。

| 情景 | 行为 |
| --- | --- |
| Agent 先查询、用户尚未打开文件 | 从磁盘读取，按需在 `saved` 视图发送 `didOpen`。工具请求结束释放引用，仍被 GUI 使用的文件保持打开 |
| GUI 与 Agent 读取已保存代码 | 复用 `saved` 进程、文档和索引。服务器从磁盘确认内容，前端传来的文本仅用于私有草稿 |
| 某个窗口首次修改 | 在发送任何修改前，为该窗口所在项目按需创建私有视图，重放该窗口的文档。该窗口的跨文件查询也进入私有视图，避免另一文件的草稿通过类型或诊断外泄 |
| 保存、放弃或保存冲突 | 沿用 [条件保存](../../crates/gateway/src/server/acp_workspaces.rs)。仅在成功落盘后更新 `saved`，最后一份草稿清除后回到共享视图。冲突保留本地草稿并刷新磁盘版本 |
| Agent 或外部程序改文件 | 复用工作区文件事件刷新 GUI，由 rust-analyzer 的项目监听覆盖无 GUI 的情况。每次查询复核输入文件，连接空闲时也会复核仍打开的磁盘文件，避免旧的打开缓冲区遮盖外部修改。删除或替换输入文件会使旧的查询结果失效 |

每个进程串行提交文档变更，依据服务器声明选择全量或增量同步，查询等待目标版本已发送。按文件内容生成修订号，按进程维护递增的 LSP 文档版本。查询期间文件、视图或进程代次发生变化时丢弃旧响应。修订号用于检测文件变化，跨文件索引仍可能处于更新中。

诊断支持服务端推送和按能力拉取。带版本的过期推送直接丢弃，空数组清除旧标记。无版本推送标为 `unversioned`，不能据此断言改动已验证。尚未收到报告时返回 `pending`。对仅支持推送的服务器，后台在有限等待期内保持文档打开，便于无 GUI 的 Agent 重试时取得报告。重启或切换视图清空旧代次缓存。[推送诊断](https://github.com/microsoft/language-server-protocol/blob/gh-pages/_specifications/lsp/3.17/language/publishDiagnostics.md) · [拉取诊断](https://github.com/microsoft/language-server-protocol/blob/gh-pages/_specifications/lsp/3.17/language/pullDiagnostics.md)

Agent 批量查询限制并发，交互式悬停和补全优先。取消或超时只结束对应请求。最后一个使用者退出后共享进程默认保留 5 分钟，私有视图闲置 15 秒后回收。连接意外中断时自动重试当前查询一次，重新打开当前文件及该视图的全部草稿。同一进程键每 30 秒内最多启动三次。关闭工作区、撤销语言服务或退出 Gateway 时执行 `shutdown`、`exit` 和超时回收。

## 编辑器与安装体验

- **GUI**　在 `/api/v1/acp/workspaces/{id}/lsp` 下提供文档同步、查询和状态接口，沿用工作区 HTTP 认证和 SSE 模式推送诊断及进度。已保存诊断沿用 SSE，私有查询通过 POST 发送每次请求的草稿快照。重连后以请求快照重新同步版本。以 [Monaco 模型](../../apps/gui/src/components/editor/monaco-text-editor.tsx) 绑定工作区、相对路径和窗口，跨文件跳转复用 [openAcpWorkspaceFile](../../apps/gui/src/features/acp/acp-workspace-file-opener.ts)。只读页面也支持悬停和导航。按服务器能力注册 Provider，避免与已有 TS/JS、JSON 等 worker 重复报错。
- **语言目录**　内置 `languages.toml`、生成的 `registry.toml` 和网关用户配置共同定义文件名或后缀、语言 ID、根标志、命令、参数和初始化选项。GUI 与无界面的 Agent 使用相同解析规则。工作区文件不能指定任意启动命令。
- **交付**　按显式配置、托管版本、系统 PATH 的顺序查找。显式配置由 Gateway 进程环境变量 `AUTONOMICS_LSP_RUST_ANALYZER_PATH` 或 `AUTONOMICS_LSP_PYRIGHT_PATH` 指定绝对路径。[版本清单](../../crates/gateway/language-server-releases.json) 固定安装来源、版本和 SHA-256。桌面版不随包分发 rust-analyzer。首次托管安装需要联网，安装后可离线启动。Rust 项目分析仍使用项目工具链和依赖。
- **安装复用**　沿用 [ACP 部署](../../crates/acp/src/deployment.rs) 的下载约束、校验、解包和原子写入，以及 [RunnerManager](../../crates/acp/src/runners.rs) 的 Node 运行时。托管版本保存在 Gateway 数据目录的 `language-servers` 下。并发安装同一版本合并，旧版本在下载或握手失败时继续提供服务。切换版本后重建受影响的进程，草稿按下一次请求的快照重放。编辑器查询与 Agent 查询不触发下载。

## 实施顺序和验收

| 阶段 | 交付与通过条件 |
| --- | --- |
| 1. Rust 服务和双入口原型 | 用两个 Rust 文件和一个可统计启动次数的假服务器，先从真实 ACP relay 调 `definition`，再从 Monaco 按 F12。验证目标文件、行列一致，进程数为 1。关闭编辑器仍能查，取消单次请求不影响另一端 |
| 2. 首版代码查询 | 补齐表中的七个动作和编辑器悬停、引用、补全、诊断。模拟 Agent 查调用点、通过现有文件工具修改、再查诊断。验证中文及 emoji 定位、空结果、未就绪、超时、分页、服务端反向请求和无版本诊断 |
| 3. 隔离和故障恢复 | 两个窗口编辑同一文件，另一个文件引用该符号。验证 Agent 只看到磁盘版本，保存后更新。覆盖拒绝直连、伪造工作区、越界链接、权限撤销、保存冲突、文件外部替换、崩溃重启和进程清理 |
| 4. 开箱即用与发布 | 在 Linux x64、macOS ARM64 和 Windows x64 的干净环境验证发行包。Rust 和 Python 均验证已有安装、一键安装及安装后离线启动，断网和校验失败可恢复。添加第二种语言不增加专用 Rust 查询代码或前端 Provider |

自动化测试使用假 stdio 服务器和假安装源，真实 `rust-analyzer`、Pyright 用于发布冒烟测试。安装、升级与回滚的 npm 在线测试可用 `cargo test --locked -p gateway --test acp_lsp installs_updates_and_restores_pinned_pyright -- --ignored` 运行。新增 `crates/lsp/tests/`、`crates/gateway/tests/acp_lsp.rs` 和 `apps/gui/tests/acp-lsp.mjs`。前端在 `apps/gui/` 运行 `npm run build:gateway` 和 Playwright 用例。仓库根目录运行 `cargo test --locked -p autonomics-lsp -p acp -p gateway`、`cargo fmt --all --check`、`cargo clippy --workspace --locked -- -D warnings`。

后续按使用情况增加调用层级、跳转实现、语义高亮和内联提示。若需 Agent 评审未保存内容，可增加用户针对当次会话分享的只读草稿快照，带版本和失效时间。
