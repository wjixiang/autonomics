import { useEffect, useState } from "react";
import i18next from "i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  appendEvidence,
  openWikiEntry,
  rebuildLinks,
  returnToSource,
  wikiPages,
} from "@/features/wiki";
import {
  columns,
  detail,
  generate,
  markdown,
  matrixFor,
  reviewTasks,
  newNote,
  notes,
  saveNote,
  sources,
  withPageLabels,
  type Paragraph,
  type ResearchNote,
  type Source,
  type Page,
} from "@/features/research";
import { EvidenceQA } from "./evidence-qa";
import { SearchDialog } from "./search-dialog";

const l = (en: string, zh: string) =>
  i18next.language?.startsWith("zh") ? zh : en;
const border = "rounded border bg-background p-1";
const labels = {
  evidence: "原文摘录 / Excerpt",
  design: "研究设计 / Design",
  sample: "样本量 / Sample",
  conclusion: "结论 / Conclusion",
  limitations: "局限 / Limitations",
};
export function ResearchNotes({
  ids,
  initial,
  close,
}: {
  ids: string[];
  initial?: { note: string; paragraph: string };
  close: () => void;
}) {
  const [saved, setSaved] = useState<ResearchNote[]>([]);
  const [draft, setDraft] = useState(() =>
    newNote(ids.length === 1 ? ids[0] : ""),
  );
  const [pool, setPool] = useState<Source[]>([]);
  const [picked, pick] = useState<string[]>([]);
  const [selected, select] = useState<string[]>([]);
  const [diff, preview] = useState<ReturnType<typeof generate>>();
  const [filter, filterBy] = useState("");
  const [order, sort] = useState("paper");
  const [pages, setPages] = useState<Page[]>([]);
  const [page, setPage] = useState("");
  const [links, index] = useState<Awaited<ReturnType<typeof rebuildLinks>>>(
    new Map(),
  );
  const [busy, setBusy] = useState(false);
  const [status, message] = useState("");
  const [failure, error] = useState("");
  const [dirty, changed] = useState(false);
  const [repair, setRepair] = useState("");
  const [auto, connect] = useState(
    () => localStorage.getItem("bib.notes.refresh") !== "off",
  );
  const [from, start] = useState(""),
    [to, end] = useState("");
  const [relation, kind] = useState("supports"),
    [basis, setBasis] = useState("source");
  function patch(value: Partial<ResearchNote>) {
    setDraft((prev) => ({ ...prev, ...value }));
    changed(true);
    preview(undefined);
    message("");
  }
  function replace(p: Paragraph, value: Partial<Paragraph>) {
    patch({
      paragraphs: draft.paragraphs.map((x) =>
        x === p ? { ...p, ...value } : x,
      ),
    });
  }
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    error("");
    message("");
    try {
      await fn();
    } catch (e) {
      error(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function refreshLinks(data: ResearchNote[]) {
    const all = await wikiPages();
    setPages(all);
    index(data.length ? await rebuildLinks(data, all) : new Map());
  }
  useEffect(() => {
    void run(async () => {
      const data = await notes();
      setSaved(data);
      const previous = data.find((n) => n.id === initial?.note);
      if (previous && initial) {
        switchNote(previous);
        setRepair(initial.paragraph);
      }
      const all: Source[] = [];
      const unavailable = [];
      for (const id of new Set(ids)) {
        try {
          all.push(...sources(await detail(id)));
        } catch {
          unavailable.push(id);
        }
      }
      if (unavailable.length)
        error(
          l("Unavailable or recycled", "缺件或条目已回收") +
            " · " +
            unavailable.join(", "),
        );
      setPool(initial ? all.map((s) => ({ ...s, article: ids[0] })) : all);
      pick(all.map((s) => s.mark.id));
      if (auto) await refreshLinks(data);
      else setPages(await wikiPages());
    });
  }, []);
  function switchNote(note: ResearchNote) {
    if (dirty && !confirm(l("Discard unsaved changes?", "放弃未保存的修改？")))
      return;
    setDraft(note);
    changed(false);
    select(note.paragraphs.map((p) => p.id));
    preview(undefined);
    message("");
    error("");
    setRepair("");
  }
  const options = pool
    .filter((s) =>
      (s.title + " " + s.mark.tags.join(" ") + " " + s.mark.content)
        .toLowerCase()
        .includes(filter.toLowerCase()),
    )
    .sort(
      (a, b) =>
        (order === "topic"
          ? a.mark.tags.join().localeCompare(b.mark.tags.join())
          : order === "paper"
            ? a.title.localeCompare(b.title)
            : 0) || a.mark.page - b.mark.page,
    );
  const chosen = options.filter((s) => picked.includes(s.mark.id));
  const included = draft.paragraphs.filter((p) => selected.includes(p.id));
  const titles = new Map(
    draft.paragraphs.map((p) => [p.source.article, p.source.title]),
  );
  function backlinks(id: string) {
    return Array.from(links.get(id)?.values() ?? []).map((p) => (
      <button
        key={p.id}
        type="button"
        className="underline"
        onClick={() => {
          if (!dirty) {
            close();
            openWikiEntry(p.id);
          }
        }}
        disabled={dirty}
      >
        {p.title}
      </button>
    ));
  }
  function download() {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([JSON.stringify(draft, null, 2)], { type: "application/json" }),
    );
    link.download = "evidence-matrix.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }
  return (
    <SearchDialog
      title={l("Research notes", "研究笔记")}
      onClose={() => {
        if (
          !busy &&
          (!dirty ||
            confirm(l("Discard unsaved changes?", "放弃未保存的修改？")))
        )
          close();
      }}
      footer={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={!draft.title.trim() || busy || !!diff}
            onClick={() =>
              void run(async () => {
                const note = await saveNote(draft);
                setDraft(note);
                setSaved([note, ...saved.filter((n) => n.id !== note.id)]);
                changed(false);
                message(l("Saved", "已保存"));
              })
            }
          >
            {l("Save note", "保存笔记")}
          </Button>
          <select
            aria-label="Wiki"
            className={border}
            value={page}
            onChange={(e) => setPage(e.target.value)}
          >
            <option value="">Wiki</option>
            {pages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
          <Button
            disabled={
              busy || dirty || !draft.revision || !included.length || !page
            }
            onClick={() =>
              void run(async () => {
                await appendEvidence(page, markdown(draft, included));
                message(l("Inserted into Wiki", "已插入 Wiki"));
                if (auto) await refreshLinks(saved);
              })
            }
          >
            {l("Insert into Wiki", "插入 Wiki")} ({included.length})
          </Button>
          <span role="status" className="text-xs">
            {busy ? "…" : status}
          </span>
          {failure && (
            <p
              role="alert"
              className="max-h-20 overflow-auto text-xs text-destructive"
            >
              {failure}
            </p>
          )}
        </div>
      }
    >
      <fieldset disabled={busy} className="space-y-3 text-sm">
        <EvidenceQA
          key={draft.id}
          run={run}
          onPreview={async (question, selection) =>
            preview(
              generate({ ...draft, question }, await withPageLabels(selection)),
            )
          }
        />
        {reviewTasks([...saved.filter((n) => n.id !== draft.id), draft]).map(
          ({ relation: r, note, paragraphs, cells }, i) => (
            <details key={i} className="break-words rounded border p-2">
              <summary>
                {l("Review", "待复核")} · {r.kind} · {note} · @
                {paragraphs[0].source.citekey}
              </summary>
              <p>
                {r.from} → {r.to} · {r.basis} · {r.checked}
              </p>
              {paragraphs.map((p) => (
                <div key={p.id}>
                  {p.id} · {p.source.mark.content} {backlinks(p.id)}
                </div>
              ))}
              <p>
                {l("Matrix", "矩阵")} · {cells.join(", ") || "—"}
              </p>
            </details>
          ),
        )}
        <div className="flex flex-wrap gap-2">
          <select
            className={border}
            aria-label={l("Saved notes", "已有笔记")}
            value={draft.revision ? draft.id : ""}
            onChange={(e) =>
              switchNote(
                saved.find((n) => n.id === e.target.value) ?? newNote(),
              )
            }
          >
            <option value="">{l("New note", "新建笔记")}</option>
            {saved.map((n) => (
              <option key={n.id} value={n.id}>
                {n.title} ·{" "}
                {n.parent
                  ? l("Article", "子笔记")
                  : n.paragraphs.length
                    ? l("Synthesis", "综合")
                    : l("Standalone", "独立")}
              </option>
            ))}
          </select>
          <Button variant="outline" onClick={() => switchNote(newNote())}>
            {l("Standalone note", "独立笔记")}
          </Button>
          {ids.length === 1 && (
            <Button
              variant="outline"
              onClick={() => switchNote(newNote(ids[0]))}
            >
              {l("Article note", "文献子笔记")}
            </Button>
          )}
          <Button
            variant="outline"
            onClick={() => void run(() => refreshLinks(saved))}
          >
            {l("Rebuild links", "重建反向链接")}
          </Button>
          <label>
            <input
              type="checkbox"
              checked={auto}
              onChange={(e) => {
                connect(e.target.checked);
                localStorage.setItem(
                  "bib.notes.refresh",
                  e.target.checked ? "on" : "off",
                );
              }}
            />{" "}
            {l("Refresh links", "自动联动")}
          </label>
        </div>
        <Input
          aria-label={l("Note title", "笔记标题")}
          placeholder={l("Note title", "笔记标题")}
          value={draft.title}
          onChange={(e) => patch({ title: e.target.value })}
        />
        <textarea
          className={border + " w-full"}
          aria-label={l("Note body", "笔记正文")}
          value={draft.text}
          onChange={(e) => patch({ text: e.target.value })}
        />
        <div>{backlinks(draft.id)}</div>
        <details open={!draft.paragraphs.length && pool.length > 0}>
          <summary>
            {l("Annotations", "批注")} · {chosen.length}/{pool.length}
          </summary>
          <div className="my-2 flex gap-2">
            <Input
              placeholder={l("Article, topic or excerpt", "论文、主题或摘录")}
              value={filter}
              onChange={(e) => filterBy(e.target.value)}
            />
            <select
              className={border}
              aria-label={l("Order", "顺序")}
              value={order}
              onChange={(e) => sort(e.target.value)}
            >
              <option value="paper">{l("Article", "论文")}</option>
              <option value="topic">{l("Topic", "主题")}</option>
              <option value="page">{l("Page", "页序")}</option>
            </select>
            <Button
              variant="outline"
              onClick={() =>
                pick(chosen.length ? [] : options.map((s) => s.mark.id))
              }
            >
              {chosen.length ? l("Clear", "清空") : l("All", "全选")}
            </Button>
          </div>
          <div className="max-h-40 overflow-auto">
            {options.map((s) => (
              <label key={s.mark.id} className="block truncate">
                <input
                  type="checkbox"
                  checked={picked.includes(s.mark.id)}
                  onChange={(e) =>
                    pick(
                      e.target.checked
                        ? [...picked, s.mark.id]
                        : picked.filter((id) => id !== s.mark.id),
                    )
                  }
                />{" "}
                {s.title} · p. {s.pageLabel} · {s.mark.tags.join(" ")} ·{" "}
                {s.mark.content}
              </label>
            ))}
          </div>
          <Button
            disabled={!chosen.length}
            onClick={() =>
              void run(async () =>
                preview(generate(draft, await withPageLabels(chosen))),
              )
            }
          >
            {l("Preview draft", "预览草稿")}
          </Button>
        </details>
        {diff && (
          <div className="rounded border p-2">
            <pre className="max-h-44 overflow-auto whitespace-pre-wrap text-xs">
              {diff.changes.join("\n") || l("No changes", "无变化")}
            </pre>
            <Button
              onClick={() => {
                patch({
                  ...diff.note,
                  parent:
                    new Set(diff.note.paragraphs.map((p) => p.source.article))
                      .size === 1 &&
                    draft.parent === diff.note.paragraphs[0]?.source.article
                      ? draft.parent
                      : "",
                });
                select(diff.note.paragraphs.map((p) => p.id));
              }}
            >
              {l("Apply draft", "应用草稿")}
            </Button>
            <Button variant="ghost" onClick={() => preview(undefined)}>
              {l("Cancel", "取消")}
            </Button>
          </div>
        )}
        {draft.paragraphs.length > 0 && (
          <>
            <details className="rounded border p-2">
              <summary>{l("Evidence matrix", "证据矩阵")}</summary>
              <Input
                aria-label={l("Question", "研究问题")}
                placeholder={l("Question", "研究问题")}
                value={draft.question}
                onChange={(e) => patch({ question: e.target.value })}
              />
              <Button
                disabled={!draft.question.trim()}
                onClick={() => patch({ matrix: matrixFor(draft) })}
              >
                {l("Generate matrix", "生成矩阵")}
              </Button>
              <Button variant="outline" onClick={download}>
                {l("Export JSON", "导出 JSON")}
              </Button>
              {Object.entries(draft.matrix).map(([id, row]) => (
                <section key={id} className="my-2">
                  <b>{titles.get(id)}</b>
                  {columns.map((field) => {
                    const cell = row[field];
                    if (!cell) return null;
                    const update = (value: Partial<typeof cell>) =>
                      patch({
                        matrix: {
                          ...draft.matrix,
                          [id]: {
                            ...row,
                            [field]: {
                              ...cell,
                              edited: true,
                              verified: false,
                              ...value,
                            },
                          },
                        },
                      });
                    return (
                      <div
                        key={field}
                        className="my-1 grid grid-cols-[1fr_2fr_1fr_auto] items-center gap-2"
                      >
                        <span>{labels[field]}</span>
                        <Input
                          aria-label={labels[field]}
                          value={cell.value}
                          onChange={(e) => update({ value: e.target.value })}
                        />
                        <select
                          className={border + " min-w-0"}
                          aria-label={l("Evidence", "证据")}
                          value={cell.paragraph}
                          onChange={(e) =>
                            update({ paragraph: e.target.value })
                          }
                        >
                          <option value="">{l("Unknown", "待核")}</option>
                          {draft.paragraphs
                            .filter((p) => p.source.article === id)
                            .map((p) => (
                              <option key={p.id} value={p.id}>
                                p. {p.source.pageLabel} ·{" "}
                                {p.source.mark.content}
                              </option>
                            ))}
                        </select>
                        <label>
                          <input
                            type="checkbox"
                            checked={cell.verified}
                            disabled={!cell.value || !cell.paragraph}
                            onChange={(e) =>
                              update({ verified: e.target.checked })
                            }
                          />
                          {l("Verified", "核查")}
                        </label>
                      </div>
                    );
                  })}
                </section>
              ))}
            </details>
            <details className="rounded border p-2">
              <summary>
                {l("Relationships and review", "文献关系与复核")}
              </summary>
              <div className="flex flex-wrap gap-1">
                {[from, to].map((v, i) => (
                  <select
                    className={border + " max-w-40"}
                    key={i}
                    aria-label={i ? "Target" : "Source"}
                    value={v}
                    onChange={(e) => (i ? end : start)(e.target.value)}
                  >
                    <option value="">—</option>
                    {Array.from(titles, ([id, title]) => (
                      <option key={id} value={id}>
                        {title}
                      </option>
                    ))}
                  </select>
                ))}
                <select
                  aria-label="Relationship"
                  className={border}
                  value={relation}
                  onChange={(e) => kind(e.target.value)}
                >
                  {[
                    "cites",
                    "cited by",
                    "supports",
                    "refutes",
                    "replicates",
                    "preprint",
                    "dataset",
                    "correction",
                    "retraction",
                    "new version",
                  ].map((k) => (
                    <option key={k}>{k}</option>
                  ))}
                </select>
                <select
                  className={border}
                  value={basis}
                  onChange={(e) => setBasis(e.target.value)}
                >
                  <option value="source">
                    {l("Source claim", "来源声明")}
                  </option>
                  <option value="model">
                    {l("Model inference", "模型推断")}
                  </option>
                </select>
                <Button
                  disabled={!from || !to || from === to}
                  onClick={() =>
                    patch({
                      relations: [
                        ...draft.relations,
                        {
                          from,
                          to,
                          kind: relation,
                          basis,
                          checked: new Date().toISOString(),
                        },
                      ],
                    })
                  }
                >
                  {l("Record", "记录")}
                </Button>
              </div>
              {draft.relations.map((r, i) => (
                <p key={i}>
                  {titles.get(r.from)} → {r.kind} → {titles.get(r.to)} ·{" "}
                  {r.basis} · {r.checked}
                  {[
                    "correction",
                    "retraction",
                    "new version",
                    "refutes",
                  ].includes(r.kind) && (
                    <strong>
                      {" "}
                      · {l("Review", "待复核")}{" "}
                      {draft.paragraphs
                        .filter((p) => p.source.article === r.to)
                        .map(
                          (p) => p.source.citekey + " p." + p.source.pageLabel,
                        )
                        .join(", ")}{" "}
                      · {Object.keys(draft.matrix[r.to] ?? {}).join(", ")}{" "}
                      {backlinks(r.to)}
                    </strong>
                  )}
                </p>
              ))}
            </details>
            <label>
              <input
                type="checkbox"
                checked={selected.length === draft.paragraphs.length}
                onChange={(e) =>
                  select(
                    e.target.checked ? draft.paragraphs.map((p) => p.id) : [],
                  )
                }
              />{" "}
              Wiki · {selected.length}/{draft.paragraphs.length}
            </label>
          </>
        )}
        {draft.paragraphs.map((p) => (
          <section
            key={p.id}
            className="space-y-1 rounded border p-2"
            data-paragraph={p.id}
          >
            <label>
              <input
                type="checkbox"
                checked={selected.includes(p.id)}
                onChange={(e) =>
                  select(
                    e.target.checked
                      ? [...selected, p.id]
                      : selected.filter((id) => id !== p.id),
                  )
                }
              />{" "}
              {p.source.title} · @{p.source.citekey} · p. {p.source.pageLabel} ·{" "}
              {p.source.hash.slice(0, 10)}
            </label>
            <blockquote className="border-l-2 pl-2 text-muted-foreground">
              {p.source.mark.content}
            </blockquote>
            {(["text", "personal", "ai"] as const).map((key, i) => (
              <label key={key} className="flex items-center gap-2">
                <span className="w-24">
                  {[l("Draft", "正文"), l("Comment", "个人评论"), "AI"][i]}
                </span>
                <textarea
                  rows={1}
                  className={border + " flex-1"}
                  value={p[key]}
                  onChange={(e) => replace(p, { [key]: e.target.value })}
                />
              </label>
            ))}
            <Button
              size="xs"
              variant="outline"
              disabled={dirty}
              onClick={() =>
                void run(async () => {
                  await returnToSource(p);
                  if (!dirty) close();
                })
              }
            >
              {l("Open source", "返回原文")}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void run(async () => {
                  if (repair === p.id) {
                    setRepair("");
                    return;
                  }
                  const latest = sources(await detail(p.source.article));
                  setPool((old) => [
                    ...old.filter((s) => s.article !== p.source.article),
                    ...latest.map((s) => ({ ...s, article: p.source.article })),
                  ]);
                  setRepair(p.id);
                })
              }
            >
              {l("Repair", "修复")}
            </Button>
            {backlinks(p.source.mark.id)}
            {repair === p.id && (
              <select
                className={border + " block max-w-full"}
                value=""
                onChange={(e) => {
                  const source = pool.find((s) => s.mark.id === e.target.value);
                  if (
                    !source ||
                    !confirm(
                      p.source.mark.content +
                        " → " +
                        source.mark.content +
                        " · " +
                        source.hash,
                    )
                  )
                    return;
                  const matrix = structuredClone(draft.matrix);
                  for (const row of Object.values(matrix))
                    for (const cell of Object.values(row)) {
                      if (cell?.paragraph === p.id) cell.verified = false;
                    }
                  patch({
                    matrix,
                    paragraphs: draft.paragraphs.map((x) =>
                      x === p
                        ? {
                            ...p,
                            prior: [...(p.prior ?? []), p.source],
                            source,
                          }
                        : x,
                    ),
                  });
                  setRepair("");
                }}
              >
                <option value="">
                  {l("Choose a replacement annotation", "手动选择替代批注")}
                </option>
                {pool
                  .filter((s) => s.article === p.source.article)
                  .map((s) => (
                    <option key={s.mark.id} value={s.mark.id}>
                      {s.title} · {s.hash.slice(0, 10)} · p.{s.pageLabel} ·{" "}
                      {s.mark.content}
                    </option>
                  ))}
              </select>
            )}
            {p.prior?.map((s, i) => (
              <p key={i}>
                {s.hash.slice(0, 10)} · {s.mark.content}
              </p>
            ))}
          </section>
        ))}
      </fieldset>
    </SearchDialog>
  );
}
