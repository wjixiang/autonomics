# 文献库 TUI

[English](tui.md) | [中文](tui_zh.md)

在终端中打开本地文献库，可浏览文献集合、检索文献并查看详情和笔记。

```bash
autonomics bib tui
autonomics bib --db /path/to/bib.db tui
```

桌面或网页工作台提供 ACP 对话。无头执行可使用 `autonomics run --harness <HARNESS>`。

## `bib` 子命令

本地文献库管理。所有子命令默认走 runtime 配置的文献库路径（`AUTONOMICS_BIB_DB` → `~/.autonomics/bib.db`，与 daemon 一致），可用 `--db <PATH>` 显式覆盖。

```
autonomics bib [OPTIONS] <ACTION>

Actions:
  upload    上传 PDF（或其他文档）作为文章全文
  requests  列出标记为需要上传全文的文章
  info      查看指定文章的当前全文状态
  list      列出文献库中的所有文章
  export    以引用格式导出文章（BibTeX、RIS、Markdown）
```

### `upload` — 上传全文

```bash
autonomics bib upload \
  --pdf <PATH> \
  --article-id <ID> \
  [--collection-id <CID>]
```

读取文件，根据扩展名（`pdf` / `html` / `txt`）检测格式，
将原始文件按 SHA-256 内容寻址保存到 runtime 文献 VFS，并安排文本抽取。
PDF 使用 Zotero SDT；HTML/TXT 使用 `SimpleExtractor`。
抽取失败不会拒绝上传，原始文件仍可下载并支持重试。
若提供 `--collection-id`，该集合内文章的 `fetch_status`
将更新为 `fulltext_available`。

### `requests` — 待处理全文请求

```bash
autonomics bib requests [--collection-id <CID>]
```

列出所有 `fetch_status = fulltext_requested` 的文章。输出包含文章 ID、标题、
DOI、年份、所属集合及备注。

### `info` — 文章详情

```bash
autonomics bib info --article-id <ID>
```

打印文章的书目元数据（标题、期刊、年份、DOI），以及——若已上传全文——其格式、
来源、文件路径、字节大小和 200 字文本预览。

### `list` — 搜索 / 列出文献库

```bash
autonomics bib list [--query <关键词>] [--limit <N>]
```

`--query` 匹配标题和摘要。默认上限 50 条（最大 500）。

### `export` — 引用导出

```bash
autonomics bib export \
  --format <bibtex|ris|markdown|csl_json> \
  [--collection-id <CID>] \
  [--output <PATH>] \
  [--limit <N>]
```

导出某个集合或整个文献库。不指定 `--output` 时，渲染后的引用文本输出到
stdout。
