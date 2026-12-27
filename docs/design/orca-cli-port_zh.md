# Orca CLI 源码分析与 Autonomics 移植方案

建议从一个可独立交付的流程开始：脚本列出已登记的工作区，定位当前目录所属的工作区，再读取其中的 ACP 会话。现有网关已提供所需数据。第一批只需补 Rust 客户端、命令解析和输出，不需要启动 Electron。第二批再开放创建 worktree 和向已有会话发消息。

分析基线为本机安装包对应的 [Orca v1.4.297](https://github.com/stablyai/orca/tree/c9476f7dd519b800a5a540c2346490fb779b2f6a) 与 Autonomics `9bd0239ac`。以下命令方案属于设计，尚未实现。只运行了上游命令规格和路由清单的提取与比对，未连接 Orca 运行时。上游采用 [MIT 许可](https://github.com/stablyai/orca/blob/c9476f7dd519b800a5a540c2346490fb779b2f6a/LICENSE)，若后续复制源码或实质性片段，保留版权与许可声明。

## 命令如何到达运行时

| 环节 | Orca 源码入口 | 移植意义 |
| --- | --- | --- |
| 启动 | [index.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/index.ts)、[cli-main.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/cli-main.ts) | SSH 调用可覆盖 cwd，MCP stdio 单独进入。常规命令先处理帮助与参数，再解析调用方、目标主机和客户端。保留 Autonomics 的 MCP 独立入口，避免 stdout 混入日志。 |
| 发现 | [specs/index.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/specs/index.ts)、[agent-context.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/discovery/agent-context.ts) | 参数表提供别名、位置参数、重复选项和隐藏标记。机器可读索引过滤隐藏命令，计算有效选项。Rust 可用 `Cli::command()` 递归生成，离线可用。 |
| 分发 | [dispatch.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/dispatch/dispatch.ts)、[处理组清单](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/dispatch/handler-group-manifest.ts) | 路径映射到唯一处理组，按需加载。Rust 沿用 clap 枚举和穷尽匹配，测试发现结果与实际解析是否一致。 |
| 执行 | [runtime/client.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/runtime/client.ts)、[RPC 分发](https://github.com/stablyai/orca/blob/v1.4.297/src/main/runtime/rpc/dispatcher.ts) | Orca 区分本地与配对连接，服务端维护调用方作用域。首期只连 Autonomics 本地网关，复用令牌和地址发现。目标不可达时禁止改投其他实例。 |
| 输出 | [通用结果](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/output/command-result-output.ts)、[退出码](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/output/cli-exit-code.ts) | 通用 JSON 保留 RPC 响应，文本只格式化结果。插件有专属退出码。Autonomics 已有多种输出约定，应按命令族维护。 |

从 `COMMAND_SPECS` 读到 **458 条唯一主路径**，另有 17 条别名。79 个处理组声明 458 个唯一键，与主路径集合相同。调用 `buildAgentContext` 得到 433 条公开命令，另 25 条隐藏。31 条带 `destructive` 标记，标记用于控制拼写建议，不能代替写操作授权。统计不含入口特判的非注册路径，也未执行各处理函数。

复核方法：在该标签下将 `src/cli/specs/index.ts` 的主路径以空格拼接，和 `src/cli/dispatch/handler-group-manifest.ts` 中各组的 `keys` 比较，分别检查重复项和双向差集。有效参数取 `arguments/args.ts` 的 `effectiveAllowedFlags`。上游 [清单测试](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/dispatch/handler-group-manifest.test.ts) 还会加载各处理组核对实际导出。

## 功能对应与取舍

| Orca 功能 | Autonomics 落点 | 建议 |
| --- | --- | --- |
| `status`、`agent-context` | `apps/autonomics/src/commands/serve.rs`、`cli.rs` | 扩展现有 `serve status`，新增离线命令索引。状态只覆盖本机网关，不能推断浏览器桥可用。 |
| `repo` 8 条、`worktree` 8 条 | `crates/acp/src/workspace/mod.rs`、`git.rs` | 统一使用 ACP 工作区 ID。Managed、Local、Worktree 都可列出，只有 Worktree 表示派生工作树。Orca 的 `workspace` 三条命令实际做清理，不对应 ACP 工作区 CRUD。 |
| `agent` 12 条 | `crates/gateway/src/client.rs`、`crates/headless/src/acp_runner.rs` | 按会话 ID 查询和发送，按轮次等待。已有 `run --harness … --workspace …` 可执行一次性任务。暂不承诺 Orca 的 hooks 和终端启动行为。 |
| 浏览器 84 条，按处理组前缀统计 | `apps/autonomics/src/{cli,commands}/browser.rs`、`apps/gui/electron/agent-browser/` | 本版本上游用 `orca snapshot`、`orca keypress`。保留本地 `browser snapshot`、`browser press` 与共享页面限制。逐项验证参数和返回值，参见 [浏览器方案](orca-browser-port_zh.md)。 |
| `mcp`、`skills`、`serve` | 已有 `mcp`、`skill`、`serve` | 先比较 connect、安装范围和守护进程生命周期。避免更改已有脚本和 MCP stdio 帧。 |
| `terminal` 12 条、`orchestration` 34 条 | 现有 ACP 会话接口无法表达全部语义 | 另立后端任务。终端需要 PTY 句柄、输出游标、屏幕状态和退出事件。编排需要持久化 run、worker、审批和消息回执。 |
| 配对、远端、第三方集成 | [远端方案](orca-remote-host-port_zh.md) | 主机身份、服务能力与凭据作用域明确后再开放。Slack、Google、Jira、Linear 等不作为本地工作区功能的依赖。 |

## P0：只读功能与验收

建议命令如下。左列为拟议接口，右列的 HTTP 路径均相对 `/api/v1`。

| Autonomics 命令 | 数据来源与行为 |
| --- | --- |
| `agent-context --json` | 从 clap 取得命令、别名、帮助、位置参数和继承选项，输出版本号及命令总数。排除隐藏项与自动生成的 help 子命令。 |
| `serve status --json` | 复用 `gateway::manager::probe()`，区分未启动与探测失败。保留原文本输出。 |
| `workspace list [--include-archived] [--kind worktree]` | `GET /acp/workspaces?include_archived=…`，返回扁平化工作区和 `session_count`。按 kind 本地过滤。 |
| `workspace show <id> [--git]` | `GET /acp/workspaces/{id}` 返回 Workspace。按需另取 `GET /acp/workspaces/{id}/git`，非 Git 目录允许空结果。 |
| `workspace current` | 规范化 cwd 与未归档工作区根目录，按路径组件取最长祖先。相同根对应多个 ID 时报告歧义。找不到时不自动登记。 |
| `agent list [--workspace <id>]` | 复用 `acp_sessions()`，按 `workspace_id` 过滤。 |
| `agent show <id>`、`agent read <id> [--limit N]` | 复用 `acp_session()`。show 只投影摘要，read 默认只返回用户及助手可见消息，按 seq 升序展示最后 N 条。排除内部思考、stderr 和原始工具载荷。 |

**建议拆成两个可单独合并的改动。**

1. 在 `crates/gateway/src/proto.rs` 公开共享列表类型，将 `server/acp_workspaces.rs` 中的私有 `WorkspaceView` 移过去，更新 `server/docs.rs` 的 schema 引用，保留扁平序列化。给 `GatewayClient` 增加列表、详情和 Git 查询。复用 `request` 的鉴权和错误处理，ID 作为单个路径段编码。列表含会话数，详情没有，避免共用错误的反序列化类型。
2. 在 `apps/autonomics/src/cli/` 和 `commands/` 添加 workspace、agent、agent_context，通过 `cli.rs`、`commands.rs`、`main.rs` 注册。复用 headless 的连接查找逻辑，帮助和命令索引不探测网关。新命令的 `--json` 成功时 stdout 只写一个 `{"ok":true,"result":…}`，执行失败时写 `{"ok":false,"error":{"code":…,"message":…}}`。诊断走 stderr。建议执行失败返回 1，clap 参数错误保持 stderr 和 2，网关不可达返回 3。保留 `run --json` 的 JSONL。

验收时用临时网关登记一个父目录和一个嵌套目录，从子目录及符号链接进入，验证 current 选中同一 ID。加入路径前缀相似的兄弟目录、已归档工作区和非 Git 目录。检查错误令牌不会触发自动启动，读取会话不会发送提示词，断开网关后命令索引仍可用。

## P1：创建与会话回执

**创建工作树。** [Orca 的 current 和 show](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/workspaces/worktree.ts) 共用 `worktree.show`，创建还会处理父级、setup 和启动代理。[重试逻辑](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/workspaces/worktree-create-idempotency.ts) 区分创建请求与启动操作，服务端支持仅重放时才能安全重试。

建议 `workspace worktree create --parent <id> --branch <branch> [--base-branch <ref>] [--reuse-branch] [--name <name>]` 调用 `POST /acp/workspaces/{id}/worktrees`。成功返回 201 和新 Workspace。服务端负责目录、分支、归档检查和继承配置。省略基线时实现先取当前分支，再回退到 HEAD。创建完成后由用户选择是否运行 `run --workspace <新 ID>`。当前请求体没有幂等键，超时后提示按父 ID 和分支核对，禁止自动重发。删除、清理和执行 hooks 另行设计。

**发送与等待。** [Orca agent send/wait](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/agents/agent-send-wait.ts) 以请求 ID 关联。Autonomics 的 `acp_submit_prompt` 已返回 `turn_id` 和 `queued`，而 `acp_send_prompt` 会丢弃这两个值。建议 `agent send <session-id> <text>` 返回会话 ID、轮次 ID 和排队状态，`agent wait <session-id> --turn <turn-id> --timeout <秒>` 只观察指定轮次。

参考 `crates/headless/src/acp_runner.rs::wait_for_turn`，先读历史，再按轮次和 seq 去重，识别 `turn_end`、`error`、待审批和会话停止。等待超时只停止观察。测试排队时上一轮刚结束、等待前目标已完成、审批阻塞、请求响应丢失。只有服务端支持持久化请求去重后才加入重放参数。工作区进程概览需标明只统计 ACP 会话，不能据此判断终端空闲。

## P2：终端和编排的前置条件

[终端读取](https://github.com/stablyai/orca/blob/v1.4.297/src/cli/terminals/terminal.ts) 区分当前渲染屏幕和累积输出，屏幕模式与游标互斥。等待条件区分进程退出与 TUI 空闲，超时单位为毫秒。ACP 的轮次结束无法证明这两件事。先定义终端所属工作区、句柄失效、断线恢复、输出截断和输入授权，再开放 read、wait、send。测试关闭后句柄失效、重连后无重复输入、游标过期，以及不支持屏幕快照时明确报错。

编排可先复用 P1 的回执。多 worker 派发前需要明确调用方、目标会话和审批者，持久化任务归属及幂等键。远端断线后应允许查询原操作，避免在本地重复执行。

## 实现后的检查

在 `apps/autonomics/src/cli_tests.rs` 增加参数与发现一致性测试，在 `crates/gateway/tests/acp_workspaces.rs` 扩展已有 REST 与真实临时 Git 仓库用例。会话测试使用可控的模拟 harness。按仓库说明准备前端产物后，从根目录运行：

```sh
cargo test --locked -p gateway --test acp_workspaces
cargo test --locked -p autonomics
cargo fmt --all --check
cargo clippy --workspace --locked -- -D warnings
```
