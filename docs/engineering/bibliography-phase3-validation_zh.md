# Phase 3 阅读与知识沉淀验收

2026-12-27，基于 `f0efe3158` 的工作区。按[路线图 3.1–3.4](bibliography-roadmap_zh.md)使用合成 PDF、临时文献库与临时 Wiki。真实库保持待验证。手写、EPUB、网页快照阅读及文字处理器集成未纳入本轮。

## 使用路径

1. 在 PDF 工具栏选择下划线或区域框选。批注侧栏按颜色、标签组合筛选，区域可下载 PNG，也可导出带原生批注的 PDF 副本。副本导出包含当前附件所有有坐标的受支持批注。
2. 文献列表勾选论文，打开菜单中的「研究笔记」。可建独立笔记，单选时可建子笔记，多选时生成综合笔记。按论文、主题或页序筛选后预览草稿，确认差异再应用。原文、个人评论、编辑正文和 AI 内容分别保存。AI 栏供记录已有模型输出，本流程不外发原文。
3. 保存后勾选段落，选定已有 Wiki 页面，执行「插入 Wiki」。通过页面证据栏回原文或打开笔记修复。链接校验依次检查条目重定向、附件键、版本哈希、批注 ID、页码、内容和选区，并校验原始文件字节。缺件或选区变化时保留快照，不按相似文本重定位。
4. 「证据矩阵」按研究问题汇总每篇论文的研究设计、样本量、结论和局限。自动填充仅识别明确标注的中英文片段。未知值留空，人工录入时选择证据段落再核查。JSON 导出含原字段、核查状态和来源快照。关系面板区分来源声明与模型推断，记录时间，撤稿、更正、反驳或新版本会列出待复核的段落、矩阵字段和关联页面。已发布页面由用户决定是否更新。

## 重启与故障演练

| 场景 | 实测结果 |
|---|---|
| 两篇文献各取一条批注 | 生成两段草稿。独立笔记、单篇子笔记、双篇及二十篇综合笔记均在服务重启后读回。过期版本保存返回 409 |
| 20 篇、80 条 | 每篇各有高亮、下划线、区域、评论。第二页旋转 90°，第一篇另有更新的首选附件。插入 Wiki 后关闭服务和浏览器页面，重开同一临时库。解析 80 个不同段落，逐条核对附件键、SHA-256、页码和矩形，80/80 一致 |
| 阅读器与反向索引 | 80/80 次打开阅读器后在目标页找到正确批注及类型。对每条分别核对笔记、段落、批注和条目到 Wiki 页面的反向记录。解析检查和阅读器打开分两步执行 |
| 页面和条目变动 | Wiki 改名显示新标题，移入回收站后从反向列表消失，恢复后重新出现。条目回收阻止访问，恢复后可用。合并后旧 ID 解析到目标条目 |
| 故障与修复 | 实际移走临时库 PDF 后阻止跳转。另注入错误哈希、缺失附件键及失效选区。由 Wiki 显式选择替代批注，保留原快照和手工正文，关联核查状态重置，Wiki 正文保持不变 |
| 批注与导出 | PDF 原版跨页下划线按页分别保存引文。3 种设备像素比 × 4 种旋转角度 × 2 档缩放核对高亮和下划线位置。重排选区、跨页、旧选区、重复短语及批注评论回归通过。PDF 副本读回 Highlight、Underline、Square、Text 四种批注，源文件哈希不变 |
| 矩阵与复核 | 对立结论分别保留，局限空缺不补写，人工修正样本量后再生成仍保留修改。界面录入撤稿关系后出现复核提示 |

## 存储和恢复边界

研究笔记在文献数据库的 `researchNotes` 表按版本保存。通过 `GET /api/v1/bib/research-notes` 读取，`PUT` 提交完整笔记及预期 revision，新建为 0。Wiki 使用原有单元格接口和 mtime 检查。自动联动异常时，取消「自动联动」，再使用「重建反向链接」。反向索引由笔记与当前 Wiki Markdown 单元格按需构建，不写回页面正文。该过程需读取活动页面，大库耗时未评估。

本版遇到未来批注类型时只读保留，数据库拒绝编辑和删除。未验证历史二进制程序读写新版数据库的行为。未对私人库、外部 AI 模型或 Office 稿件执行测试。

## 复跑

使用固定 Rust 工具链、Node 24 和 Chromium。在干净环境先在 apps/gui 安装依赖与浏览器。以下命令从仓库根目录执行，浏览器用例顺序运行。可用 `PDF_TEST_CHROMIUM` 指定浏览器路径。

```bash
(cd apps/gui && npm run build:gateway)
cargo build --locked -p api-server --example bibliography_management_native
cargo test --locked -p bib-base -p api-server -p bib-types
cargo test --locked -p bib-base --lib annotations::tests
cargo fmt --all --check
cargo clippy --workspace --locked -- -D warnings
(
  cd apps/gui
  node tests/research-evidence.mjs
  node tests/pdf-reader.mjs
  node tests/highlight-notes.mjs
  node tests/reading-selection.mjs
  node tests/wiki-citations.mjs
  node tests/wiki-citation-verification.mjs
  node tests/zotero-bundle.mjs
)
```

`research-evidence.mjs` 自行创建临时目录与合成库，测试结束后清理。可设置 `BIB_NOTES_SCREENSHOT` 和 `BIB_ANNOTATED_PDF` 为输出文件路径保存截图和导出副本。

## 本轮回归结果

三项 Rust crate 的回归合计 521 项通过、0 失败、2 项默认忽略（持续写入、万条和十万条快照容量）。补充未知批注保护后，批注专项 10 项全部通过，并用重建后的临时服务复跑完整证据演练。GUI 构建与资源同步、上述七个浏览器及脚本入口、工作区 Clippy、格式和差异检查通过。Wiki 引用核查曾在工作台启动阶段超时，单独复跑通过。构建仍有大分块提示。
