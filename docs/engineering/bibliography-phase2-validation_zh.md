# Phase 2 日常管理合成库验收

2026-12-27，基于 `c2e4c464f` 的工作区。范围见[路线图第 2.1–2.5 项及同期追踪任务](bibliography-roadmap_zh.md)。使用临时 Rust 服务、合成文献与本地模拟来源。**合成库核心流程通过，真实库待验证。** 本次没有操作个人文献库、访问受限出版商正文或提交扩展上架。

## 退出条件

1. 通过 Connector 客户端生成入库请求，重复提交标识符、PDF 和 Connector 来源，再检查两次本地 RSS 并确认导入。相同 DOI 最后只有一条文献，来源为 connector、identifier、pdf、rss 各一条。RSS 两次新增量分别为 1 和 0。
2. 建档后上传文本附件，用只存在于附件正文的词查询 `/bib/search/v2`，命中一条。工作区分别显示建档、全文与检索状态。浏览器另测生成的 PDF，未将扫描件的首页 OCR 当作整篇全文索引。
3. 自动挂接默认关闭。打开后仍要求单一强匹配，冲突、无标识符、疑似版本、补充材料及 OCR 留待核对。误配时取消勾选自动挂接，撤销新挂接并保留浏览器队列原件。已有批注的附件阻止直接撤销。清理浏览器存储会丢失本地队列和撤销记录。
4. 同一临时浏览器配置及解压路径执行 0.2.0 → 0.3.0 → 0.2.0，逐次核对版本与待发送对象。旧包回退步骤见 [Connector 说明](../../apps/bib-connector/README.md)。

## 任务和证据

| 项目 | 实现及合成测试 | 使用边界 |
|---|---|---|
| 2.1 收件箱 | 文件和目录、原名与 SHA-256、多行标识符、先查本库、可选外部来源。验证 DOI、ISBN 校验、无命中与故障区分、损坏 PDF、文本 PDF、扫描页识别 PMID 12345678、撤销挂接 | 本地英语模型只处理无文本的首页。外部 ISBN 命中取决于数据源。目录递归与真实扫描件识别率需另测 |
| 2.2 附件 | 同名不同内容生成不同附件键，按哈希修复移位文件，孤立文件仅列出，两个条目共享内容删除其一后另一份仍可读取。提供失败重试、版本对照和替换入口 | 模板修改显示标题，保留原始文件名和存储路径。旧批注仍使用旧附件键，未逐版本验证所有批注类型 |
| 2.3 采集 | 配对、确认集合、多选、文本快照、RIS/BibTeX 预览导入、缺权限与断网重试。使用模拟网关验证 PDF 上传及队列 | 一个配对网关的默认库和集合，文件手选。没有捕获主动内容或自动接管下载 |
| 2.4 整理 | 标签计数、来源、组合筛选、颜色、数字键、合并清理和集合拖放。两条批改中注入一条版本冲突，仅重试失败项。再次并发改写后，撤销保留该修改。集合旧版本返回 409 | 本地保存最近一批撤销记录。逐项提交，可能部分成功，按预览和错误清单复核 |
| 2.5 工作区 | 扩展类型表单、固定筛选、列宽顺序和排序、阅读标记、首选 PDF 和并排查看。重新挂载恢复固定视图，键盘跨页区分选中 2 条与全部 53 条，模拟输入法组合事件不触发数字键 | 最近视图按 30 天，个人标记和视图保存在当前浏览器。固定视图在当前检索结果上过滤，可能加载全部命中。读屏软件、系统中英文输入法及多窗口人工操作待验证 |
| 自动追踪 | 复用 RSS 调度和候选箱，OPML 重复地址仅加入一次且暂停。保存按来源的检索、手动重试、字段变更历史和匹配理由。合成来源连续检查无重复，未自动建档 | 每个检索源每轮取前 50 项，界面最多读取最近 50 个历史版本。真实来源限流与召回率待验证 |
| 同期 CSL 夹具 | 用本地 citeproc 加载自定义样式，断言序号和含中文标题的书目文本 | 仅为测试，样式安装与写作集成仍属 Phase 4 |

## 浏览器矩阵

四种浏览器使用合成 DOM 检查 PubMed、arXiv、Nature、Science、Springer、Wiley、ScienceDirect、IEEE、ACM、知网、万方的列表、详情和脚本及表单剔除。此处没有对线上站点兼容率作推断。

| 环境 | 页面夹具 | 扩展加载和保存 | 升级及回退 |
|---|---|---|---|
| Chromium、Edge | 通过 | 临时配置加载并向模拟网关保存 PDF 通过 | 通过 |
| Google Chrome | 正式版通过 | 正式版拒绝命令行加载未打包扩展，Chrome for Testing 通过 | Chrome for Testing 通过 |
| Firefox | 通过 | web-ext 检查无错误或警告，临时安装通过，完整保存待验证 | 待验证 |

扩展测试共 12 项通过。Edge 与 Chrome for Testing 各另跑 2 项通过。自动化用例预置测试权限，原生授权弹窗仍需手测。三个平台包均通过校验，未签名或上架。Safari 不在本次范围。

## 复跑

使用仓库固定 Rust 工具链、Node 24、Python 3 和独立测试端口。安装 GUI 依赖与 Playwright 浏览器后，从仓库根目录执行以下命令。浏览器套件默认使用 Linux 系统 Chromium，平台测试需要相应可执行文件。

```bash
(cd apps/gui && npm run build:gateway)
cargo fmt --all --check
cargo clippy --workspace --locked -- -D warnings
cargo test --locked -p bib-base -p api-server
cargo test --locked -p bib-base --test rss_workflow
cargo build --locked -p api-server --example bibliography_management_native
(
  cd apps/gui
  node tests/bibliography-daily-native.mjs
  node tests/bibliography-daily.mjs
  node tests/bibliography-csl-fixture.mjs
  npm run test:bib-management
  npm run test:bib-search
  npm run test:bib-semantic
  npm run test:bib-discovery
  npm run test:rss-workbench
  npm run test:rss-design
)
(
  cd apps/bib-connector
  npm run build
  (cd dist && sha256sum -c SHA256SUMS)
  # 预先设置 BIB_PREVIOUS_ZIP 和 BIB_EDGE，检查输出中的跳过项
  npm test
  PDF_TEST_CHROMIUM="$BIB_EDGE" node --test tests/e2e.test.mjs
  PDF_TEST_CHROMIUM="$CHROME_FOR_TESTING" node --test tests/e2e.test.mjs
)
```

本轮两 crate 回归有 482 项通过、0 失败、2 项默认忽略。后续追踪调整后单跑 RSS 6 项通过，重建临时服务并复跑日常管理原生及浏览器测试。上述 GUI 构建、各 GUI 套件、格式检查和工作区 Clippy 均通过。构建仍有大分块提示。持续写入和万条、十万条快照容量用例未跑，统一性能基线、真实库隔离副本及独立发布验收仍待验证。
