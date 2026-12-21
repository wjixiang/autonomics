# 图片、网页和 PDF 批注

## Orca 源码对照

以 [Orca f958b98](https://github.com/stablyai/orca/tree/f958b980316134c855f94e0e83776721d2925d26) 为基线。截图中的蓝色编号、框选和右侧笔记栏来自聊天媒体预览。Autonomics 在现有图像标注组件上实现这些交互，让三个入口共用同一套编辑与导出逻辑。

| Orca 入口 | 交互与数据 | Autonomics 实现 |
| --- | --- | --- |
| [native-chat/media/notes](https://github.com/stablyai/orca/tree/f958b980316134c855f94e0e83776721d2925d26/src/renderer/src/components/native-chat/media/notes) | `NativeChatMediaMarks` 处理点、框和移动手势，`NativeChatMediaNotesPanel` 管理列表和草稿，导出器将编号画进图片。 | [图像标注组件](../../apps/gui/src/components/image-markup/)保留原有画布坐标。点存一个坐标，框存左上与右下两个坐标。显示时按百分比定位，编号保持固定显示尺寸，复制或下载时再绘制到 PNG。 |
| [browser-pane/annotate](https://github.com/stablyai/orca/tree/f958b980316134c855f94e0e83776721d2925d26/src/renderer/src/components/browser-pane/annotate) | 元素抓取、页面批注和截图绘制由不同模块处理。工具栏可拖动，绘图支持线宽、字号、撤销和重做。 | [浏览器面板](../../apps/gui/src/features/browser/browser-pane.tsx)通过 Electron 主进程截取可见视口。标注元素时，拾取器返回的 CSS 边界按网页缩放和模拟视口比例转换为截图内的相对位置。移动自动框选的标记后清除原选择器。 |
| [editor/pdf/PdfViewer.tsx](https://github.com/stablyai/orca/blob/f958b980316134c855f94e0e83776721d2925d26/src/renderer/src/components/editor/pdf/PdfViewer.tsx) | 该版本的 PDF.js 阅读器管理缩放、搜索、表单和阅读位置。 | [PDF 阅读器](../../apps/gui/src/features/reader/pdf-reader.ts)把图片批注扩展到当前页。页面按原始朝向生成编辑底图，绘图和编号点击区域跟随阅读器一起缩放、旋转。只有编号接受点击，框内正文仍能选中。 |

## 操作与保存

- **工作区和文献图片**　选择「批注」，单击打点，任意方向拖动框选。拖动编号或框可移动位置。点列表项可重新编辑。对话图片可从预览进入，已有图片上的编号会保留，新批注接着编号。
- **内置浏览器**　地址栏旁的批注按钮截取当前可见网页。「浏览器工具 → 标注网页元素」可自动框选一个元素。截取后编辑静态副本，返回网页后可继续标注。每个标签在内存中保留一份有标记的快照，按 URL 和浏览器配置匹配。需要重新截取同一页时，在浏览器工具中丢弃旧快照。关闭标签或切换浏览器配置会清除它。
- **PDF**　用「图像批注」打开当前页。已应用的批注按来源、文档指纹和页码保存在本机。点击页面编号可直接回到这条批注。原 PDF 文件和文献文本批注保持独立。
- **快捷键**　聚焦图片并按 Enter 在视口中心打点。输入时 Enter 应用，Shift+Enter 换行，Esc 取消草稿。按住 Alt 拖动可临时平移。Ctrl/Cmd+Z 撤销，另加 Shift 重做。
- **导出**　下载会生成带编号和框线的 PNG。复制同时提供 PNG 和批注纯文本。加入上下文托盘时附带图片、文字、来源和标记坐标。图片和网页快照不会写回源文件。分享网页截图前请检查可见区域中的敏感信息。

## 验证

在 `apps/gui` 运行 `npm run build:gateway`，再运行 `npm run test:acp-workspaces`、`npm run test:pdf` 和 `npm run test:electron`。Electron 测试读取生产构建的 `dist`。Linux 无显示器环境可以使用 `xvfb-run -a npm run test:electron`。
