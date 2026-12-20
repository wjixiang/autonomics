# Orca 浏览器源码分析与 Autonomics 移植方案

源码基线为 Orca [f958b980316134c855f94e0e83776721d2925d26](https://github.com/stablyai/orca/tree/f958b980316134c855f94e0e83776721d2925d26) 和 Autonomics `26cc67481`。本文依据静态源码与项目文档，未运行 Orca，也未修改浏览器实现。

## Orca 的浏览器功能

| 模块 | 已实现的功能与实现入口 |
| --- | --- |
| 浏览器界面 | 地址历史和模糊补全、搜索引擎、前进后退、停止加载、强制刷新、页内查找、静音、链接状态、缩放、适应宽度、响应式 viewport、停靠或独立 DevTools。UI 在 `src/renderer/src/components/browser-pane`，站点显示设置在 `src/main/browser/site-settings`。 |
| 工作区与链接 | 按 worktree 管理标签、分屏、恢复关闭标签、后台加载、按设置将链接路由到工作台或系统浏览器。新标签继承 opener 的 profile，命名窗口和 OAuth 可走独立窗口路径。还支持工作区 HTML 预览与浏览器标签互转，以及本地 HTML 发布。见 `src/main/browser/routing` 与 `src/renderer/src/store/slices/browser`。 |
| Design Mode | 悬停高亮、元素抓取、页面标注、截图涂画。元素上下文可包含选择器、HTML、计算样式和裁剪截图，开发环境有可用映射时可附源码位置。标注支持草稿、编辑、复制和发送，默认发送摘要。抓取和截图见 `src/main/browser/element-grab`，交互与交付见 `src/renderer/src/components/browser-pane/annotate`。 |
| Agent 操作 | CLI 经 runtime RPC 路由到目标页面，支持快照、语义元素定位、点击、输入、截图、鼠标与键盘操作、等待和页面状态读取。可访问性树快照实现位于 `src/main/browser/cdp/snapshots/snapshot-engine.ts`，执行桥在 `src/main/browser/agent-browser`，命令与 RPC 入口在 `src/cli/browser` 和 `src/main/runtime/rpc/methods/browser`。 |
| 会话与数据 | Profile 管理登录和站点状态，以 Electron session partition 为基础。另有 Cookie 导入、按 profile 区分的密码管理、实验性扩展和扩展侧栏。下载栏支持取消、打开及定位文件。相关代码在 `src/main/browser/sessions`、`src/main/browser-passwords`、`src/main/browser/extensions`、`src/main/browser/downloads`。扩展能力受页面宿主与 API 支持限制。 |
| 生命周期与远端 | Memory Saver 回收符合条件的后台页面，保留标签和会话数据，页面按需重载。可见桌面页使用 Electron guest，服务端模式另有离屏 BrowserWindow 和 CDP 帧流。配对服务器支持本机渲染、远端出网，或服务端渲染并串流。代码见 `src/main/browser/guest-lifecycle`、`src/main/browser/backends`、`src/main/runtime/browser-host` 与 `mobile/src/browser`。 |

[浏览器文档](https://github.com/stablyai/orca/blob/f958b980316134c855f94e0e83776721d2925d26/docs/site/content/docs/browser/overview.mdx) · [Design Mode](https://github.com/stablyai/orca/blob/f958b980316134c855f94e0e83776721d2925d26/docs/site/content/docs/browser/design-mode.mdx) · [Profiles](https://github.com/stablyai/orca/blob/f958b980316134c855f94e0e83776721d2925d26/docs/site/content/docs/browser/profiles.mdx)

## 与 Autonomics 的接合点

- [Electron 主进程](../../apps/gui/electron/main.cjs) 按 tab ID 持有 `WebContentsView`，已有导航、弹窗路由和页面事件。网页共用内存 partition `autonomics-browser`，现有 `will-download` 会阻止网页下载。工作台本身使用独立 partition。
- [BrowserPane](../../apps/gui/src/features/browser/browser-pane.tsx) 已有地址栏、导航、搜索与选区交互。网页选区经 [browser-selection.cjs](../../apps/gui/electron/browser-selection.cjs) 采集，并通过现有 Selection Assistant 送入上下文。元素标注可以复用这条交付路径。
- [Electron Agent bridge](../../apps/gui/electron/agent-browser.cjs) 和 [Rust desktop tool](../../crates/runtime/src/desktop_browser.rs) 支持显式共享一张标签，当前操作为 read/click/type/scroll。独立的 [Rust 浏览器工具](../../crates/browser-use/src/browser.rs) 已经基于 chromiumoxide 提供标签、页面操作、截图和下载。两者的目标页生命周期和登录上下文不同。
- Orca 的桌面布局代码包含对 `<webview>` 重挂载行为的处理。Autonomics 可继续由主进程持有原生视图，用自己的布局、焦点和视图边界更新机制承接功能。React 浮层与原生页面可能发生遮挡，页内高亮应在网页层实现，评论编辑可放进工作台侧栏。

## 移植顺序与验收

| 阶段 | 实现范围 | 验收 |
| --- | --- | --- |
| P1 日常浏览 | 沿现有 browser IPC 加页内查找及匹配数、强制刷新、缩放、关闭后重新打开、地址历史。历史仅记录允许的顶层导航，对敏感 URL 数据做裁剪。 | 两张标签的查找与导航事件彼此独立。验证关闭、切换、失焦、重定向后的 UI 状态，以及工作台内部地址依然受现有策略约束。 |
| P2 元素抓取 | 先做悬停高亮、点击抓取、Escape 退出。抓取结构包含页面 URL、选择器、文本、截断 HTML 和有限样式。接入 Selection Assistant 后再补裁剪截图、多条草稿和涂画。 | 本地测试页覆盖滚动、缩放、跨文档导航取消旧抓取、敏感字段遮蔽以及截图对齐。先交付主文档，跨域 frame 和 shadow DOM 单独验证后扩展。 |
| P3 Agent 共享页 | 在当前共享授权上增加带引用的可访问性快照、目标页识别和按标签排序的变更操作。将引用绑定到标签及文档代次，在导航或撤销共享时失效。 | 未共享或已撤销的动作被拒绝，旧快照引用不能作用于新文档。Rust 独立浏览器的调用路径继续通过原有测试。 |
| P4 Profile 与下载 | 定义 profile ID 到持久 partition 的映射、切换和清除站点数据。恢复标签时保存 profile ID。网页下载通过明确的用户操作进入下载栏或保存对话框。 | 重启后同一 profile 保留会话，两个 profile 的站点状态隔离。验证下载取消、同名文件和失败状态。首版保留当前临时会话语义，持久会话由用户选择启用。 |
| 后续 | 按需求评估 viewport 模拟、后台页面回收、远端渲染与设备侧渲染。密码库、Cookie 导入、Chrome 扩展和公开发布分别立项。 | 远端方案先定义页面宿主、出网位置、文件落点和 agent 授权，再决定传输与渲染方式。 |

首个实现 PR 建议交付 P1 中的页内查找、强制刷新和缩放。这三项可通过现有主进程和 preload 通道落地，并用 [Electron 浏览器回归入口](../../apps/gui/tests/electron-browser.mjs) 验证。下一步做 P2 的主文档元素抓取，优先验证网页内容送入当前 agent 对话的闭环。修改 GUI 后运行 `npm run build:gateway`，涉及 Rust 共享页协议时再运行对应 crate 的测试。若复用 Orca 源码，按 [MIT LICENSE](https://github.com/stablyai/orca/blob/f958b980316134c855f94e0e83776721d2925d26/LICENSE) 保留版权及许可文本。
