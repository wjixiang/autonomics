# Orca 内嵌终端源码分析与 Autonomics 移植方案

建议先打通一条本地路径。用户在 ACP 工作区点击「新建终端」，工作台打开独立标签页，交互式 shell 从工作区根目录启动。切换标签保留进程和屏幕，关闭时确认终止，shell 自然退出后保留最后一屏和退出码。保留原有「在外部终端打开」。

首选复用 Orca 的 **Rust PTY 宿主及其测试**，以 stdio 子进程方式接到 Rust 网关。网关持有会话，React 使用 xterm.js 显示终端。这样可以先验证实际 shell、窗口尺寸和进程回收，再决定是否需要独立守护进程。本文是移植设计，尚未接入产品。

分析基线为 [Orca v1.4.297](https://github.com/stablyai/orca/tree/c9476f7dd519b800a5a540c2346490fb779b2f6a) 和 Autonomics `9bd0239ac` 所在工作区，含本地 LSP 改动。上游 [MIT 许可](https://github.com/stablyai/orca/blob/v1.4.297/LICENSE) 标注 Copyright (c) 2026 Lovecast Inc.。引入源码时随副本和分发包保留完整声明，记录上游提交及本地补丁。

## Orca 如何连接一个终端

下表沿本地 daemon 路径阅读。远端运行时另有 transport。表中链接固定到同一标签。

| 层次 | 关键源码 | 行为与移植边界 |
| --- | --- | --- |
| 窗格 | [TerminalPane.tsx](https://github.com/stablyai/orca/blob/v1.4.297/src/renderer/src/components/terminal-pane/TerminalPane.tsx)、[pane-dom-creation.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/renderer/src/lib/pane-manager/pane-dom-creation.ts) | 创建 xterm 实例，装配稳定单元格尺寸适配、搜索、序列化、Unicode 和链接等插件。先用 xterm 与 fit，布局交给现有工作台。 |
| 连接 | [pty-transport.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/renderer/src/components/terminal-pane/pty-transport/ipc/pty-transport.ts) | 区分 connect、attach、disconnect，生命周期代号阻止迟到结果接管新窗格。输入有排队和丢弃条件。首版连接就绪前禁用输入。 |
| Electron 桥 | [控制接口](https://github.com/stablyai/orca/blob/v1.4.297/src/preload/api/terminal/pty-bridge-session-control.ts)、[输出接口](https://github.com/stablyai/orca/blob/v1.4.297/src/preload/api/terminal/pty-bridge-stream-and-serialization.ts)、[主进程入口](https://github.com/stablyai/orca/blob/v1.4.297/src/main/ipc/pty/ipc/spawn.ts) | `pty:spawn` 与 `pty:attachPane` 分开，普通写入与 `writeAccepted` 分开，还有 resize、ackData、可见性和 kill。写入受理只说明输入已交付到相应队列，不能用来判断命令成功。 |
| 创建与恢复 | [daemon-pty-session-spawn.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/main/daemon/providers/adapter/daemon-pty-session-spawn.ts)、[shell-launch-plan.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/main/daemon/pty-subprocess/shell-launch-plan.ts) | 适配器处理会话标识、创建或附着、历史和 shell 就绪条件。启动计划负责程序、参数及环境。首版仅启动用户交互 shell，省去代理启动命令和历史注入。 |
| 会话 | [terminal-host.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/main/daemon/terminal-host/terminal-host.ts)、[session.ts](https://github.com/stablyai/orca/blob/v1.4.297/src/main/daemon/sessions/session.ts) | TypeScript 管理会话表、客户端附着令牌、生产者暂停、快照屏障和退出清理。最后一个客户端离开时释放暂停，避免无人恢复。移植后由网关承担这一层。 |
| 系统 PTY | [main.rs](https://github.com/stablyai/orca/blob/v1.4.297/native/orca-terminal-host/src/main.rs)、[pty_session.rs](https://github.com/stablyai/orca/blob/v1.4.297/native/orca-terminal-host/src/pty_session.rs)、[wire.rs](https://github.com/stablyai/orca/blob/v1.4.297/native/orca-terminal-host/src/wire.rs) | Rust 管理真实 PTY、读写、前台进程组、尺寸、退出和回收。同一连接可服务多个 PTY。宿主没有工作区授权、VT 屏幕模型或滚动历史。 |

**容易误判的两处实现**

- [宿主说明](https://github.com/stablyai/orca/blob/v1.4.297/native/orca-terminal-host/README.md) 仍提及 portable-pty，但该版本 [Cargo.toml](https://github.com/stablyai/orca/blob/v1.4.297/native/orca-terminal-host/Cargo.toml) 的 Unix 平台依赖是 libc。[unix_pty.rs](https://github.com/stablyai/orca/blob/v1.4.297/native/orca-terminal-host/src/unix_pty.rs) 直接调用 openpty、fork，专门处理多线程 fork 后的分配和文件描述符关闭。[Windows](https://github.com/stablyai/orca/blob/v1.4.297/native/orca-terminal-host/src/windows_conpty.rs) 有独立 ConPTY 路径。建议保留宿主进程边界，避免把平台相关代码并入网关进程。
- 独立监听模式可在 daemon 更换时保留进程。首版采用 `--pty-bridge`，网关关闭 stdin 即触发回收。它支持切换页面期间保持会话，无法跨网关重启保活。即使进程还在，重新绘制 vim 等全屏程序仍需要正确的屏幕状态。

### 网关与宿主之间的协议

以 [上游桥接测试](https://github.com/stablyai/orca/blob/v1.4.297/native/orca-terminal-host/tests/pty_bridge_integration.rs) 作为兼容性样例。帧由大端 u32 长度、u8 类型及载荷组成。严格按 wire.rs 校验长度、截断和上限。网关只从受信任的安装目录启动固定版本宿主，stdout 专用于帧，独立消费 stderr。先 ping 和检查版本，失败时禁用终端并提示原因。

| 类型 | 用途 |
| --- | --- |
| 0x01 / 0x81 | JSON 请求与回复、异步事件。按请求 id 匹配回复，按 ptyId 分派会话事件。 |
| 0x02 / 0x82 | 输入为 u32 PTY 编号和原始字节。输出还携带 i32 前台进程组编号。保持字节边界，允许 UTF-8 字符和 ANSI 序列跨帧。 |
| 0x03 | 附带预期前台进程组的条件写入。以后开放自动化输入时再评估，避免目标程序退出后输入落入 shell。 |

网关先分配内部 ptyId、登记输出接收器，再发送 spawn，防止丢失首个提示符。每个宿主实例内不复用编号。单独的读循环持续分发事件，慢标签页不能阻塞其他终端的控制回复。输入关闭后仍排空输出，最终只发一次退出事件。宿主崩溃时标记所有关联会话失联，禁止自动重放按键。

## Autonomics 接入点

| 位置 | 建议改动 |
| --- | --- |
| `apps/gui/src/features/acp/acp-workspace-external.tsx`、`apps/gui/electron/workspace-apps.cjs` | 现有入口调用系统终端，也能用分页器打开文件。保留这条路径。在工作区页另加「新建终端」，不要让内嵌功能依赖外部程序探测。 |
| `apps/gui/src/app/workbench/editor-kinds.tsx`、`editors/acp-workspace-file-editor.tsx`（同目录） | 在 AcpWorkspacePage 接入，注册 `acp-terminal`。参照文件编辑器的 keep-alive、visibility 和关闭保护。每次显式新建分配独立 ID，避免同工作区多个终端合并。恢复布局禁止隐式创建进程。 |
| 新增 `apps/gui/src/features/terminal/` | 从 index.ts 导出视图和打开接口。组件负责字体就绪、ResizeObserver、焦点、粘贴与销毁。首帧可测量后再创建，隐藏时跳过零尺寸，重新显示时 fit 并去重 resize。焦点在终端时保留 Ctrl+C、Ctrl+D、Tab 等输入。 |
| 新增 `crates/terminal/` 与宿主二进制 | 前者封装宿主连接、会话表、有界队列和退出通知。宿主可先独立构建，后续纳入 CLI 和 Electron 各平台打包及版本校验。上游 release profile、Windows 链接参数需逐项核对工作区构建。 |
| `crates/gateway/src/daemon.rs`、`server/state.rs`、`server/acp.rs`、`server/docs.rs` | 注册共享管理器，按需启动宿主，在 ACP 路由合并 `workspace_terminal::routes()`，同步 OpenAPI。网关退出时停止新建、回收会话并等待宿主退出。 |
| `crates/gateway/src/server/acp_workspaces.rs`、`workspace_lsp.rs` | 参考 active_local 和 confirm_editor_scope，独立判定终端权限。归档、删除或换根与创建共用工作区锁或版本号。删除文件前先停止会话，避免 Windows 文件占用。同步排查绕过 HTTP 的工作区删除路径。 |

### 建议的首版接口

前缀为 `/api/v1/acp/workspaces/{workspace_id}/terminals`。先采用普通 HTTP 请求和 fetch 流式响应。现有 [Electron 请求头注入](../../apps/gui/electron/main.cjs) 匹配 HTTP API，[Vite 代理](../../apps/gui/vite.config.ts) 在 proxyReq 添加令牌。虽然 axum 已启用 ws，也不能假设这两处覆盖 WebSocket 升级。若实测高延迟输入有瓶颈，再引入双向连接并单独验证握手授权。

| 操作 | 约定 |
| --- | --- |
| POST 集合 | 传 `{request_id, cols, rows}`，按调用方和工作区对 request_id 去重。返回随机 terminal_id。创建从显式用户动作触发，避免 React 重挂载重复创建。 |
| POST `/{id}/attach` | 单写者，返回 NDJSON 流。首帧给出 attachment_id，后续帧为带递增 seq 的 data、input_closed、exit 或 error。data 用 Base64 装原始字节。第二个活跃视图返回冲突。 |
| POST `/{id}/input`、`/{id}/resize`、`/{id}/ack` | 携带 attachment_id，拒绝过期连接。按序合批输入，超时不自动重发。resize 只保留最新有效尺寸。xterm.write 完成回调后累计确认 seq。 |
| DELETE `/{id}` | 显式终止并等待回收，重复请求幂等。用户取消关闭则保持连接。组件卸载只解除附着，避免切换布局误杀。 |

- **断线**。同一 xterm 实例重连提供最后已应用的 seq，服务端原子衔接未确认数据与实时流。重连期间停用输入，等待旧写回调结束。首次附着前缓存首屏。队列达到高水位暂停对应 PTY，降至低水位恢复。断线宽限期结束后回收，不能无限暂停。超过硬上限或出现缺口时明确报告输出不完整。页面刷新丢失终端模型时提示重新新建，禁止把任意尾部字节当作屏幕快照。
- **权限**。shell 拥有网关运行用户的系统权限，cwd 只决定起始位置。首版建议仅开放给明确启用的本机工作区和本地监听实例。沿用 [现有认证](../../crates/gateway/src/server/auth.rs)，增加可信来源校验和终端授权，不能仅凭工作区 ID、LSP 开关或浏览器 Cookie 获得执行权限。开发代理会自动加令牌，也要限制来源。长连接在授权失效时断开。
- **启动**。从工作区记录读取并复核本地根目录，排除已归档和远端工作区。服务端确定 shell、参数、环境白名单与 TERM，拒绝前端注入路径、命令或环境。禁止继承网关令牌及代理凭据。限制会话数、尺寸和单次写入量。默认关闭剪贴板写入和自动打开链接，日志只记状态与字节数。
- **后续能力**。需要刷新恢复、CLI 读屏或多端附着时，再增加服务端 VT 模型、快照游标、回放时禁止终端查询自动回写、视口所有权及输入授权。与 [CLI 方案](orca-cli-port_zh.md) 对齐。ACP 会话消息和终端字节流分开保存，首版终端内容只留内存。

## 验证与实施顺序

已在 Linux 临时目录用固定提交的原始宿主源码、上游锁文件和 Rust 1.96.0 运行以下命令。在完整 Orca 检出目录可复现。

```sh
cargo test --locked --manifest-path native/orca-terminal-host/Cargo.toml
```

**12 项单元测试和 4 项桥接集成测试全部通过**。集成测试覆盖版本探测、交互式 /bin/sh、前台进程组不匹配拒写、stty 验证 41 行 132 列、退出码 7、十个并发 PTY、stdin EOF 清理和快速取消启动。仅验证上游 Linux 宿主。未运行 Orca 整个桌面程序，未验证 macOS、Windows 或 Autonomics 端到端链路。

建议拆为三个可独立验收的改动。

1. **宿主与 Rust 客户端**。先保留上游测试，再用客户端复现启动、交互、resize、退出及 EOF 回收。补测宿主失联、分帧、取消与 spawn 回复竞态。检查打包后可执行文件位置和版本不匹配提示。
2. **网关**。在 `crates/gateway/tests/acp_terminal.rs` 验证未授权、跨工作区访问、归档与创建并发、旧连接写入、重复关闭、慢消费者及关闭网关无残留。验证单个高输出会话不阻塞另一个会话。
3. **工作台**。在 `apps/gui/tests/acp-terminal.mjs` 覆盖中文跨帧、彩色输出、Ctrl+C 中断前台任务但保留 shell、窗口缩放、两个标签隔离、切换与关闭、自然退出尾屏。分别在 Vite 和打包 Electron 验证鉴权与流式首屏。前端变更后先执行 `npm run build:gateway`，再构建 CLI 并运行相关 Rust 测试。
