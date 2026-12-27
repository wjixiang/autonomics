import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { get, set } from "idb-keyval";
import { gatewayRequest } from "@/gateway";
import type { BibArticle, BibCollection, BibDetail } from "@/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SearchDialog } from "./search-dialog";
import { collectionPath } from "./collection-tree-model";

export type BatchPreset = { operation: string; value: string; scope?: string };
type Change = {
  id: string;
  collection?: string;
  revision: string;
  before: unknown;
  after: unknown;
  diff: string;
};
const historyKey = "bib.last-batch";
const path = (id: string) => "/bib/articles/" + encodeURIComponent(id);
const membership = (body: object) =>
  gatewayRequest("POST", "/bib/collections/membership", body);
export function manualTags(article: BibArticle): string[] {
  try {
    const list = JSON.parse(article.extra_fields?.["tags.manual"] ?? "null");
    if (Array.isArray(list)) return list;
  } catch {
    /* malformed imported metadata */
  }
  return article.source === "manual" && !article.extra_fields?.["zotero.raw"]
    ? (article.keywords ?? [])
    : [];
}
export function BatchOrganize({
  ids,
  collections,
  onClose,
  onChanged,
  preset,
}: {
  ids: string[];
  collections: BibCollection[];
  onClose: () => void;
  onChanged: () => void;
  preset?: BatchPreset;
}) {
  const { t, i18n } = useTranslation("bibliography");
  const l = (en: string, zh: string) =>
    i18n.language.startsWith("zh") ? zh : en;
  const [op, operation] = useState(preset?.operation ?? "add-tags");
  const [value, edit] = useState(preset?.value ?? "");
  const [replacement, rename] = useState("");
  const [preview, show] = useState<Change[]>([]);
  const [history, store] = useState<Change[]>([]);
  const [failures, fail] = useState<Record<string, string>>({});
  const [done, complete] = useState(0);
  const [busy, work] = useState(false);
  const [started, start] = useState(false);
  const [undoing, undo] = useState(false);
  const [error, alert] = useState("");
  useEffect(() => {
    void get<Change[]>(historyKey)
      .then((rows) => store(rows ?? []))
      .catch((e) => alert(String(e)));
  }, []);
  const options: Record<string, string> = {
    "add-tags": t("batchOrganize.opAddTags"),
    "remove-tags": t("batchOrganize.opRemoveTags"),
    "rename-tags": l("Rename / merge tag", "重命名或合并标签"),
    "add-collection": t("batchOrganize.opAddCollection"),
    "remove-collection": t("batchOrganize.opRemoveCollection"),
    journal: l("Journal", "期刊"),
    language: l("Language", "语言"),
    year: l("Year", "年份"),
    publisher: l("Publisher", "出版社"),
  };
  async function plan(id: string): Promise<Change> {
    if (op.endsWith("collection")) {
      const current = await membership({ id, collection: value });
      const after = op === "add-collection" ? current.value || true : false;
      return {
        id,
        collection: value,
        before: current.value,
        after,
        revision: current.revision,
        diff:
          id +
          " · " +
          collectionPath(collections, value) +
          " · " +
          !!current.value +
          " → " +
          !!after,
      };
    }
    const { article, revision }: BibDetail = await gatewayRequest(
      "GET",
      path(id) + "?limit=1",
    );
    if (!revision) throw Error("Missing revision");
    const after = { ...article, extra_fields: { ...article.extra_fields } };
    let diff = "";
    if (op.endsWith("tags")) {
      const tags = article.keywords ?? [];
      const names =
        op === "rename-tags" || (!!preset?.scope && op === "remove-tags")
          ? [value]
          : value
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
      const add =
        op === "add-tags"
          ? names
          : op === "rename-tags" && tags.includes(value)
            ? [replacement.trim()]
            : [];
      const next = Array.from(
        new Set([
          ...tags.filter((s) => op === "add-tags" || !names.includes(s)),
          ...add,
        ]),
      );
      after.keywords = next;
      after.extra_fields["tags.manual"] = JSON.stringify([
        ...new Set([
          ...manualTags(article).filter((s) => next.includes(s)),
          ...add,
        ]),
      ]);
      diff = tags.join(", ") + " → " + next.join(", ");
    } else {
      const before =
        op === "publisher"
          ? article.extra_fields?.publisher
          : article[op as keyof BibArticle];
      if (op === "publisher") after.extra_fields.publisher = value;
      else if (op === "year") {
        if (!/^\d{1,4}$/.test(value) || !Number(value))
          throw Error("Invalid year");
        after.year = Number(value);
      } else if (op === "journal" || op === "language") after[op] = value;
      diff = options[op] + " · " + (before ?? "—") + " → " + value;
    }
    return {
      id,
      before: {
        ...article,
        extra_fields: {
          ...article.extra_fields,
          "tags.manual": JSON.stringify(manualTags(article)),
        },
      },
      after,
      revision,
      diff: article.title + " · " + diff,
    };
  }
  async function prepare() {
    work(true);
    start(true);
    alert("");
    const changes: Change[] = [];
    const errors: Record<string, string> = {};
    for (const id of done || Object.keys(failures).length
      ? Object.keys(failures)
      : ids) {
      try {
        changes.push(await plan(id));
      } catch (e) {
        errors[id] = String(e);
      }
    }
    show(changes);
    fail(errors);
    work(false);
  }
  async function run(reverse = false) {
    work(true);
    undo(reverse);
    alert("");
    let log = reverse || done ? [...history] : [];
    const errors: Record<string, string> = reverse ? {} : { ...failures };
    for (const row of reverse ? history : preview) {
      const { id, collection, revision } = row;
      const value = reverse ? row.before : row.after;
      try {
        if (
          !collection ||
          JSON.stringify(row.before) !== JSON.stringify(row.after)
        ) {
          const result = collection
            ? await membership({ id, collection, expected: revision, value })
            : await gatewayRequest("PUT", path(id), {
                ...(value as BibArticle),
                expected_revision: revision,
              });
          log = reverse
            ? log.filter((r) => r.id !== id)
            : [...log, { ...row, revision: result.revision }];
          store(log);
          try {
            await set(historyKey, log);
          } catch (e) {
            alert(String(e));
          }
        }
        if (!reverse) complete((n) => n + 1);
      } catch (e) {
        errors[id] = String(e);
      }
    }
    fail(errors);
    show([]);
    work(false);
    onChanged();
  }
  return (
    <SearchDialog
      title={t("batchOrganize.title")}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <div className="flex justify-end gap-2">
          {history.length > 0 && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void run(true)}
            >
              {l("Undo last batch", "撤销上次批改")} ({history.length})
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("batchOrganize.close")}
          </Button>
          {!undoing && ids.length > done && (
            <Button
              disabled={
                busy ||
                !value.trim() ||
                (op === "rename-tags" && !replacement.trim())
              }
              onClick={() => void (preview.length ? run() : prepare())}
            >
              {busy
                ? t("batchOrganize.applying")
                : preview.length
                  ? t("batchOrganize.apply")
                  : Object.keys(failures).length
                    ? t("batchOrganize.retryFailed")
                    : l("Preview changes", "预览差异")}
            </Button>
          )}
        </div>
      }
    >
      <p role="status">
        {preset?.scope ?? l("Selected", "所选")} ·{" "}
        {t("batchOrganize.summary", { selected: ids.length, updated: done })}
      </p>
      <fieldset disabled={busy || started} className="space-y-3">
        <select
          aria-label={t("batchOrganize.operationAria")}
          className="w-full rounded border p-2"
          value={op}
          onChange={(e) => {
            operation(e.target.value);
            edit("");
          }}
        >
          {Object.entries(options).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
        {op.endsWith("collection") ? (
          <select
            aria-label={t("batchOrganize.collectionAria")}
            value={value}
            onChange={(e) => edit(e.target.value)}
          >
            <option value="">{t("batchOrganize.selectCollection")}</option>
            {collections
              .filter((c) => !c.deleted)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {collectionPath(collections, c.id)}
                </option>
              ))}
          </select>
        ) : (
          <Input
            aria-label={
              op.endsWith("tags") ? t("batchOrganize.tagsAria") : options[op]
            }
            value={value}
            onChange={(e) => edit(e.target.value)}
          />
        )}
        {op === "rename-tags" && (
          <Input
            aria-label={l("Destination tag", "目标标签")}
            value={replacement}
            onChange={(e) => rename(e.target.value)}
          />
        )}
      </fieldset>
      {preview.map((p) => (
        <p key={p.id} className="border-b py-2 text-sm">
          {p.diff}
        </p>
      ))}
      {Object.entries(failures).map(([id, e]) => (
        <p role="alert" key={id}>
          {id} · {e}
        </p>
      ))}
      {error && <p role="alert">{error}</p>}
      {!undoing && done > 0 && done === ids.length && (
        <p role="status">{t("batchOrganize.allUpdated")}</p>
      )}
    </SearchDialog>
  );
}
