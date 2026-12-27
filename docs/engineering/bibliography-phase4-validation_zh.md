# Phase 4 学术写作验收记录

2026-12-27，基于 `d92a29487` 的工作区。按[交付计划](bibliography-roadmap_zh.md#五phase-4-学术写作)仅使用合成条目、临时库、临时 LibreOffice 用户目录和本地宿主夹具。真实库待验证。未上传文档，未登录 Office 或 Google 账号，未发布插件。

**发布结论**　4.1 和 4.2 合成样稿通过。4.3 和 4.4 尚未关闭。Word 真机、Google Docs 在线宿主及独立人工复核均缺少验收证据，版本 C 暂不发布。[安装与恢复说明、兼容矩阵和样稿索引](../../apps/writing/README_zh.md)

## 已验证的范围

| 任务 | 操作及结果 | 限制 |
| --- | --- | --- |
| 4.1 样式 | 浏览器本机安装依赖样式，ISSN 匹配并移除。非法 XML、重复 ID、缺父样式均拒绝。自定义独立样式夹具和既有导出回归通过 | 校验结构、宏引用和样例渲染，未做完整 CSL 规范认证。语言资源为中英文 |
| 4.2 文档 | 测试中文机构、重音、花括号、同姓同年、合引、脚注、定位、前后缀、换序、未支持字段提示、CSL JSON 与 BibTeX 回读。四组 DOCX 引文快照可回读 | 样稿回读仅针对引用快照。BibTeX 比较记录和作者语义，未承诺保留原始排版和宏源码 |
| 4.2 Pandoc | 3.8 实际执行四组 Markdown → DOCX 转换。正文、书目和脚注顺序逐字比较通过，忽略空白和上标标记。静态副本文字相同，已检查移除控件标记和自定义 XML | Pandoc 缺少 zh.yaml，提示 Abstract 未翻译，样稿无摘要。未比较字体、缩进、上标等富文本版式 |
| 4.3 Word | 以真实临时 API 与模拟 Office.js 运行编译后的任务窗格。配对、搜索、取消、写前文档变化拦截、插入、重复刷新、编辑页码、重连、删除通过。单独验证旧 ID 合并重定向、元数据变化、断连不改草稿、脚注重排、换样式及重复书目拦截 | Windows、macOS、Web 均未交付实机支持。尚需验证文件 API、控件与 XML 持久化、移动脚注后的实际顺序、写入中断及操作前副本恢复 |
| 4.4 Writer | Linux LibreOffice 26.2.7.3 真实 UNO 进程新建 ODT，插入用户域和脚注，重开后 v1 切换 v2，再次重开逐域核对、拒绝回退版本，导出 PDF 并读回文本 | 文件交换工作流。未验图形宏选择器、手工移段后自动重排及跨平台行为 |
| 4.4 Google Docs | 提供绑定脚本。Node 虚拟环境验证无脚注样稿差异、旧版本拒绝、手工修改拒绝及脚注拒绝 | 未交付在线宿主。未验证授权、真实命名范围、异常恢复。无脚注夹具不能替代完整样稿 |
| 4.4 投稿检查 | 检出失联记录、重复 DOI 或书目域、未刷新字段、缺标题、撤稿和更正标记。刷新时读取引用条目的研究笔记关系，保留来源或推断及核查时间。只提示复核 | 依赖本库已有标记，无外部撤稿检索。离线快照不能确认最新状态 |

## 对照样稿与复核

- APA 首条应含 A. Smith、2024a 和第 32 页，脚注指向 2024b。另一位同姓作者应显示 J. Smith。合引含 García、中国研究院和第 2 章。
- Vancouver 和国标顺序制首条为 1，脚注为 2，随后为 3、4 合引，书目依次为 Alpha、Bravo、Charlie、RNA test。国标著者年份制保留 2024a、2024b。定位信息保留在对象中，是否展示取决于样式。
- 修正了 Pandoc 3.8 对 Vancouver 隐式作者名的处理。仅导出包显式加入默认 name 元素，原始 CSL 不变。中文 Markdown 使用“页”和“章”标记。[国标著者年份制来源](https://raw.githubusercontent.com/citation-style-language/styles/3c3995baaa0c4fe1e5c6328027ff6d985c07bfde/china-national-standard-gb-t-7714-2015-author-date.csl)已记录到来源清单。
- 发布前须逐宿主记录实际版本、安装和认证路径，在同一文档保存退出后重开，移动脚注并合并被引条目，核实连续刷新无额外变更。模拟断连、取消和写入中断，验证恢复副本及静态投稿副本。由写作和测试负责人独立核对样稿。

## 复跑

从仓库根目录运行。使用 Node 24、Chromium、Pandoc、LibreOffice 和带 uno 的系统 Python。测试端口为 14598。只使用新建的临时目录。当前工作区已有合成库示例二进制，干净工作区需先构建。

```bash
set -eu
export WRITING_OUT="$(mktemp -d)"
(cd apps/gui && npm run build:gateway)
cargo build --locked -p api-server --example bibliography_management_native
(
  cd apps/gui
  npm run test:writing
  node tests/bibliography-csl-fixture.mjs
  node tests/bibliography-transfer.mjs
)
(
  cd apps/writing
  python3 tests/pandoc.py "$WRITING_OUT"
  /usr/bin/python3 tests/writer.py "$WRITING_OUT"
  node tests/docs.mjs "$WRITING_OUT"
  pdftotext "$WRITING_OUT/submission.pdf" -
)
cargo fmt --all --check
cargo clippy --workspace --locked -- -D warnings
git diff --check
```

本次 GUI 类型检查、生产构建、Word 打包、上述合成测试、Rust 格式检查、工作区 Clippy 和差异检查通过。Vite 有大文件提示。未改动 Rust 业务逻辑，未运行全仓 Rust 单元测试。
