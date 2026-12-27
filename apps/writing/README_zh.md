# Phase 4 写作适配器与样稿

本目录用于合成样稿试用。Word 和 Google Docs 仍未通过真实宿主验收。没有向商店发布，也没有连接私人文献库。

## 入口与数据

文献库菜单 → 学术写作。选中文献后打开，或在面板内搜索。选择“新引文”或“合引”后添加结果。每个引文可调整顺序、页或章、前后缀及脚注。可输入样式标题或 ISSN 筛选本机目录。安装独立样式后再安装依赖样式，安装失败保留原设置。自定义 CSL 仅保存在当前浏览器源的本地存储，换机器或宿主需重新安装。

“刷新与投稿检查”读取当前库的元数据和研究笔记关系，先展示差异。确认后再导出引用对象 JSON，用作下一次编辑的底稿。关闭面板前请保存，面板不自动保存草稿。打开 JSON 或 DOCX 样稿会替换当前草稿。导入 CSL JSON 和 BibTeX 会追加条目。外部格式记录没有连接库条目，刷新不能补齐库内状态。

- 引用对象保存条目快照、内部 ID、版本、定位及复核信息。动态文档和 Pandoc 压缩包都含这些数据，请勿当作匿名投稿文件。
- GUI 打开 DOCX 只提取本系统的引用快照，生成的 Word 样稿按引文段落重新构建。已有论文请在 Word 任务窗格内操作，避免丢失正文或排版。
- 解压 Pandoc 包，在该目录运行 `pandoc --citeproc paper.md -o paper.docx`。保留 Markdown、references.json、style.csl 和 citations.json 供修改。Pandoc 转换的 DOCX 不含任务窗格动态域。
- 静态投稿副本脱离服务可读。Word 任务窗格保留当前正文，仅移除本系统引文控件和数据。请先应用最新差异，并独立检查批注、修订、作者属性等其他信息。静态副本无法接续动态刷新。

## 宿主矩阵

| 环境 | 安装与认证 | 适用范围和验收 |
| --- | --- | --- |
| Windows Word | 受信任的共享加载项目录添加 manifest.xml，启用任务窗格 | 宿主版本未知，待实机验证 |
| macOS Word | 按 [Microsoft 旁加载说明](https://learn.microsoft.com/en-us/office/dev/add-ins/testing/sideload-an-office-add-in-on-mac)将测试清单放到 ~/Library/Containers/com.microsoft.Word/Data/Documents/wef 后重启 Word | 宿主版本未知，待实机验证 |
| Word Web | 在支持旁加载的租户上传清单，HTTPS 地址须可访问 | 宿主版本未知，待验证压缩文件读取和恢复 |
| LibreOffice Writer 26.2.7.3 Linux | 本地 Python 宏，无服务令牌 | UNO 真实进程通过保存、重开、刷新及 PDF 导出，界面文件选择器待人工验证 |
| Google Docs | 单标签文档绑定脚本，当前文档授权 | 仅本地脚本逻辑通过，在线宿主未交付，脚注会拒绝 |

### Word

1. 在 apps/gui 执行 `npm run build:writing`，产物在 apps/writing/dist/word。下载包已提供编译后的 word 目录。
2. 在测试机用受信任的 HTTPS 证书将该目录映射到 https://localhost:3443/writing/，同源 /api/v1/bib/ 反向代理到隔离 Gateway，保留 Authorization 请求头。换地址时更新 manifest.xml 的 SourceLocation。只在自己控制的源部署，禁止缓存令牌。需可加载 Office.js。
3. 按上表加载 manifest.xml。核实地址后用隔离库的 Gateway 令牌配对。令牌仅在任务窗格内存使用。需 WordApi 1.5、压缩文件读取和自定义 XML 支持。备份读取失败会阻止写入。
4. 打开 0.docx 或空白 DOCX，在正文放置光标。一次插入一个引文簇，勾选脚注可新增脚注。现有脚注请在 Word 内移动。刷新预览后若移动光标或改动正文，请重新预览。通过面板删除引用，避免直接破坏控件。控件丢失时保留原件并导出 JSON 修复。
5. 确认后保存、关闭再打开。断网时可读现有文字。恢复按钮下载并尝试打开最近一次写入前的副本，不覆盖当前文件。写入报错时先核对副本，勿将部分更新的文件保存到原路径。关闭任务窗格会丢失内存备份。

### LibreOffice

将 libreoffice/Autonomics.py 放到 Writer 用户配置的 Scripts/python，例如 Linux 的 ~/.config/libreoffice/4/user/Scripts/python/。需要 Python 脚本支持。打开空白 Writer 文档，从“工具 → 宏 → 运行宏 → 我的宏 → Autonomics”运行 import_citations，选择 v1.json。确认后保存 ODT，重开后用 v2.json 刷新。选择“导出为 PDF”生成静态副本。刷新前保留一份 ODT 副本。

引用字段与文档属性共同保存快照。仅支持同一文档号的下一版本及相同引用结构。调整正文顺序或增删引文时，在 GUI 重新生成并导入空白文档。禁止用版本号跳过冲突检查。

### Google Docs

仅在空白测试文档中使用。打开“扩展程序 → Apps Script”，粘贴 google-docs/Code.gs，保存并重新加载。选择 Autonomics 菜单，依次粘贴 docs1.json 和 docs2.json 的内容。只对测试文档授权。脚本用命名范围及文档属性记录版本与摘要，不调用外部 Gateway。粘贴的内容会进入 Google 环境。导出 PDF 前核对全部引用。操作前另存副本，失败时从副本恢复。仅支持单标签、无脚注、结构不变的小样稿，摘要超过 8900 字节会拒绝更新。

## 样稿索引

0–3 对应 APA、Vancouver、国标顺序制、国标著者年份制。各有动态 DOCX 和 Pandoc ZIP。v1.json 与 v2.json 为同一篇从 APA 切到 Vancouver 的样稿，sample.odt 和 submission.pdf 为 Writer 刷新后结果。submission.docx 为 APA 静态样稿。docs1.json、docs2.json 为无脚注夹具。生成命令见 Phase 4 验收记录。

接口参考包括 [Word 自定义 XML](https://learn.microsoft.com/en-us/javascript/api/word/word.customxmlpart?view=word-js-preview)、[Word 脚注](https://learn.microsoft.com/en-us/javascript/api/word/word.noteitem?view=word-js-preview) 和 [Google Docs 命名范围](https://developers.google.com/apps-script/reference/document/named-range)。CSL 来源、许可和校验值在 word/csl 下。
