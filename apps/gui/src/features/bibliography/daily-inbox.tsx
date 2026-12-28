import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { createStore, values, set, del } from "idb-keyval";
import { gatewayRequest, uploadBibAttachment } from "@/gateway";
import { newId } from "@/lib/utils";
import type { BibArticle, BibDetail } from "@/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SearchDialog } from "./search-dialog";
import {
  catalog,
  droppedFiles,
  identifier,
  inspectPdf,
  matchLibrary,
  readSetting,
  saveSetting,
  type Identity,
} from "./daily-model";

type Entry = {
  uid: string;
  file?: File;
  line?: string;
  hash?: string;
  ids: Identity[];
  title: string;
  author: string;
  ocr?: boolean;
  remote?: BibArticle;
  target?: string;
  search?: string;
  reason: string;
  broken?: boolean;
  archived?: string;
  attachment?: string;
};
const queue = createStore("bib-inbox-v1", "originals");
const articlePath = (id: string) => "/bib/articles/" + encodeURIComponent(id);
export function DailyInbox({
  onClose,
  onChanged,
}: {
  onClose: () => void;
  onChanged: () => void;
}) {
  const { i18n } = useTranslation();
  const l = (en: string, zh: string) =>
    i18n.language.startsWith("zh") ? zh : en;
  const [items, update] = useState<Entry[]>([]);
  const [library, refresh] = useState<BibArticle[]>([]);
  const [lines, input] = useState("");
  const [auto, toggle] = useState(() => readSetting("auto", false));
  const [sources, configure] = useState(() =>
    readSetting<string[]>("sources", []),
  );
  const [available, list] = useState<string[]>([]);
  const [busy, progress] = useState("…");
  const [failure, error] = useState("");
  useEffect(() => {
    void values<Entry>(queue)
      .then(update)
      .catch((e) => error(String(e)));
    Promise.all([catalog(), gatewayRequest("GET", "/bib/health")])
      .then(([all, h]) => {
        refresh(all);
        list(h.sources ?? []);
      })
      .catch((e) => error(String(e)))
      .finally(() => progress(""));
  }, []);
  async function save(row: Entry) {
    await set(row.uid, row, queue);
    update((rows) => [...rows.filter((x) => x.uid !== row.uid), row]);
  }
  async function archive(row: Entry, all: BibArticle[]) {
    const local = all.find((a) => a.id === row.target);
    const ids = row.ids.map((i) =>
      i.kind === "isbn" ? { kind: "other", value: "ISBN:" + i.value } : i,
    );
    const article = local ?? {
      ...row.remote,
      title: row.title,
      authors: row.author
        ? [{ last_name: row.author }]
        : (row.remote?.authors ?? []),
      identifiers: row.remote?.identifiers?.length
        ? row.remote.identifiers
        : ids,
      source: row.remote?.source ?? "manual",
      keywords: row.remote?.keywords ?? [],
      pub_types: row.remote?.pub_types ?? [
        row.ids[0]?.kind === "isbn" ? "Book" : "Journal Article",
      ],
    };
    if (!article.title.trim()) throw Error(l("Enter a title", "请补充标题"));
    // A reviewed re-link must not reuse a mistaken attachment target.
    const key = row.hash
      ? row.hash + (local ? "/" + local.id : "")
      : row.ids.map((k) => k.kind + ":" + k.value).join(",");
    // Manual links without strong identifiers cannot be re-created by identity.
    let id = local?.id;
    if (
      !local ||
      local.identifiers?.some((i) =>
        ["doi", "pmid", "arxiv", "pmc", "openalex"].includes(i.kind),
      )
    ) {
      const result = await gatewayRequest("POST", "/bib/inbox", {
        article,
        channel: row.file ? "pdf" : "identifier",
        key,
      });
      if (id && id !== result.article.id)
        throw Error(l("Conflicting identity", "标识符冲突"));
      id = result.article.id as string;
      if (!all.some((a) => a.id === id)) all.push(result.article);
    }
    if (!id) throw Error("Unknown target");
    if (row.file) {
      const detail: BibDetail = await gatewayRequest("GET", articlePath(id));
      if (!detail.attachments?.some((f) => f.storage_hash === row.hash)) {
        const result = await uploadBibAttachment(id, row.file, {
          title: row.file.name,
          preferred: !detail.attachments?.length,
        });
        row.attachment = result.attachment.key;
      }
    }
    row.archived = id;
    row.reason = l("Archived", "已建档");
    refresh([...all]);
    onChanged();
  }
  async function process(
    rows: Entry[],
    mode: "inspect" | "save" | "undo" = "inspect",
  ) {
    error("");
    progress("…");
    try {
      if (mode === "inspect")
        for (const row of rows)
          await save({ ...row, reason: l("Queued", "排队中"), broken: true });
      const all = await catalog();
      refresh(all);
      for (const [index, original] of rows.entries()) {
        const row = { ...original };
        progress(`${index + 1}/${rows.length} · ${row.file?.name ?? row.line}`);
        try {
          if (mode === "undo" && row.archived && row.attachment) {
            const path =
              articlePath(row.archived) +
              "/attachments/" +
              encodeURIComponent(row.attachment);
            const { annotations } = await gatewayRequest(
              "GET",
              path + "/annotations",
            );
            if (annotations?.length)
              throw Error(l("Attachment has annotations", "附件已有批注"));
            await gatewayRequest("DELETE", path);
            row.archived = undefined;
            row.attachment = undefined;
            row.target = "";
            row.reason = l(
              "Unlinked, original retained",
              "已撤销挂接，原件保留",
            );
            onChanged();
          } else if (mode === "save") await archive(row, all);
          else {
            row.broken = true;
            if (row.file) {
              row.hash = Array.from(
                new Uint8Array(
                  await crypto.subtle.digest(
                    "SHA-256",
                    await row.file.arrayBuffer(),
                  ),
                ),
                (b) => b.toString(16).padStart(2, "0"),
              ).join("");
              Object.assign(row, await inspectPdf(row.file));
            } else row.ids = [identifier(row.line!)];
            row.broken = false;
            const { candidates, strong } = matchLibrary(
              all,
              row.ids,
              row.title,
              row.file?.name ?? "",
            );
            row.target = candidates.length === 1 ? candidates[0].id : "";
            row.reason = candidates.length
              ? l("Review match", "请复核匹配")
              : l("No local match", "本库无命中");
            if (!candidates.length && sources.length && row.ids.length) {
              const found = await gatewayRequest("POST", "/bib/inbox", {
                ...row.ids[0],
                sources,
              });
              row.remote = found.article;
              row.title = found.article?.title || row.title;
              row.reason = found.article
                ? l("Review metadata", "请核对元数据")
                : found.failed_sources?.length
                  ? l("Source unavailable", "来源离线或不可用") +
                    " " +
                    found.failed_sources.join(", ")
                  : l("No results", "无命中");
            }
            if (
              auto &&
              strong &&
              row.file &&
              !row.ocr &&
              readSetting("auto", false)
            )
              await archive(row, all);
          }
        } catch (e) {
          row.reason = String(e);
        }
        await save(row);
      }
    } catch (e) {
      error(String(e));
    } finally {
      progress("");
    }
  }
  const entry = (): Entry => ({
    uid: newId(),
    ids: [],
    title: "",
    author: "",
    reason: "",
  });
  const add = (files: File[]) =>
    process(
      files
        .filter((f) => /\.pdf$/i.test(f.name))
        .map((file) => ({ ...entry(), file })),
    );
  return (
    <SearchDialog
      title={l("PDF & identifier inbox", "PDF 与标识符收件箱")}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <fieldset disabled={!!busy} className="space-y-3 text-sm">
        <div
          className="rounded border border-dashed p-3"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (!busy)
              void droppedFiles(e.dataTransfer)
                .then(add)
                .catch((e) => error(String(e)));
          }}
        >
          <p>{l("Drop PDFs or directories", "拖入 PDF 或目录")}</p>
          {[false, true].map((dir) => (
            <label className="block" key={String(dir)}>
              {dir ? l("Folder", "目录") : l("Files", "文件")}{" "}
              <input
                type="file"
                multiple
                accept=".pdf"
                {...(dir ? { webkitdirectory: "" } : {})}
                onChange={(e) => {
                  void add(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
            </label>
          ))}
        </div>
        <textarea
          className="w-full rounded border p-2"
          aria-label="DOI / PMID / ISBN"
          placeholder="DOI / PMID / ISBN / arXiv"
          value={lines}
          onChange={(e) => input(e.target.value)}
        />
        <Button
          size="sm"
          disabled={!lines.trim()}
          onClick={() => {
            void process(
              lines
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean)
                .map((line) => ({ ...entry(), line })),
            );
            input("");
          }}
        >
          {l("Preview", "预览")}
        </Button>
        <label className="ml-3">
          <input
            type="checkbox"
            checked={auto}
            onChange={(e) => {
              toggle(e.target.checked);
              saveSetting("auto", e.target.checked);
            }}
          />{" "}
          {l("Auto-link unique matches", "唯一强匹配时自动挂接")}
        </label>
        <details>
          <summary>
            {l(
              "External sources after local lookup",
              "本库无命中时查询外部来源",
            )}{" "}
            · {sources.length}
          </summary>
          {available.map((s) => (
            <label className="mr-3" key={s}>
              <input
                type="checkbox"
                checked={sources.includes(s)}
                onChange={() => {
                  const next = sources.includes(s)
                    ? sources.filter((v) => v !== s)
                    : [...sources, s];
                  configure(next);
                  saveSetting("sources", next);
                }}
              />{" "}
              {s}
            </label>
          ))}
        </details>
        {items.map((row) => {
          const { candidates } = matchLibrary(
            library,
            row.ids,
            row.title,
            row.file?.name ?? "",
          );
          const edit = (patch: Partial<Entry>) =>
            update(items.map((i) => (i === row ? { ...row, ...patch } : i)));
          return (
            <section key={row.uid} className="space-y-2 rounded border p-3">
              <strong>{row.file?.name ?? row.line}</strong> {row.ocr && "OCR"}{" "}
              {row.ids.map((k) => k.value).join(" · ")}
              {!row.archived &&
                new Set(row.ids.map((i) => i.kind)).size < row.ids.length && (
                  <div>
                    {l(
                      "Choose one identifier per type",
                      "每种标识符只保留一个",
                    )}
                    {row.ids.map((i, n) => (
                      <Button
                        variant="outline"
                        size="xs"
                        key={n}
                        onClick={() =>
                          edit({
                            ids: row.ids.filter(
                              (id) => id.kind !== i.kind || id === i,
                            ),
                            target: "",
                            remote: undefined,
                          })
                        }
                      >
                        {i.value}
                      </Button>
                    ))}
                  </div>
                )}
              <p className="break-all text-xs text-muted-foreground">
                {row.hash}
              </p>
              <p>
                {row.reason}{" "}
                {row.archived &&
                  (library.find((a) => a.id === row.archived)?.title ??
                    row.archived)}
              </p>
              {!row.archived && !row.broken && (
                <>
                  <Input
                    aria-label={l("Title", "标题")}
                    value={row.title}
                    placeholder={l("Title", "标题")}
                    onChange={(e) => edit({ title: e.target.value })}
                  />
                  <Input
                    aria-label={l("Author", "作者")}
                    value={row.author}
                    placeholder={l("Author", "作者")}
                    onChange={(e) => edit({ author: e.target.value })}
                  />
                  <Input
                    aria-label={l("Find another record", "查找其他条目")}
                    placeholder={l("Find another record", "查找其他条目")}
                    value={row.search ?? ""}
                    onChange={(e) => edit({ search: e.target.value })}
                  />
                  <select
                    className="w-full border"
                    aria-label={l("Destination", "归属")}
                    value={row.target ?? ""}
                    onChange={(e) => edit({ target: e.target.value })}
                  >
                    <option value="">{l("New record", "新建条目")}</option>
                    {[
                      ...candidates,
                      ...library.filter(
                        (a) => !candidates.includes(a) && a.id === row.target,
                      ),
                      ...library
                        .filter(
                          (a) =>
                            !candidates.includes(a) &&
                            a.id !== row.target &&
                            a.title
                              .toLocaleLowerCase()
                              .includes(row.search?.toLocaleLowerCase() ?? ""),
                        )
                        .slice(0, 30),
                    ].map((a) => (
                      <option key={a.id} value={a.id}>
                        {candidates.includes(a) ? "✓ " : ""}
                        {a.title} · {a.id.slice(-8)}
                      </option>
                    ))}
                  </select>
                  <Button
                    size="xs"
                    disabled={!row.target && !row.title.trim()}
                    onClick={() => void process([row], "save")}
                  >
                    {l("Confirm", "确认归档")}
                  </Button>
                </>
              )}
              {!row.archived && (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void process([row])}
                >
                  {l("Retry", "重试")}
                </Button>
              )}
              {row.attachment && (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void process([row], "undo")}
                >
                  {l("Undo link", "撤销挂接")}
                </Button>
              )}
              <Button
                variant="ghost"
                size="xs"
                onClick={() =>
                  void del(row.uid, queue).then(() =>
                    update(items.filter((i) => i !== row)),
                  )
                }
              >
                {l("Remove from inbox", "移出收件箱")}
              </Button>
            </section>
          );
        })}
      </fieldset>
      <p role="status">{busy}</p>
      {failure && <p role="alert">{failure}</p>}
    </SearchDialog>
  );
}
