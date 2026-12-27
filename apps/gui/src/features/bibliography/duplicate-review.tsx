import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { gatewayRequest } from "@/gateway";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { LibraryUndo } from "./library-undo";
import { SearchDialog } from "./search-dialog";
import type { BibArticle } from "@/types";
const mergeFields = [
  "title",
  "authors",
  "year",
  "journal",
  "volume",
  "issue",
  "pages",
  "abstract_text",
  "extra_fields",
] as const;
type Group = {
  reason: string;
  articles: BibArticle[];
  revisions: Record<string, string>;
  suggested_link?: { source_id: string; target_id: string; relation: "corrects" | "retracts" | "preprint_of" };
};
export function DuplicateReview({ onClose, onMerged }: { onClose: () => void; onMerged: () => void }) {
  const { t } = useTranslation("bibliography");
  const [groups, setGroups] = useState<Group[]>([]);
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [fieldSources, setFieldSources] = useState<Record<string, Record<string, string>>>({});
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const load = async (next?: string, showDismissed = dismissed) => {
    setBusy(true);
    setError("");
    try {
      const params = new URLSearchParams();
      if (next) params.set("cursor", next);
      if (showDismissed) params.set("dismissed", "true");
      const response = await gatewayRequest("GET", `/bib/duplicates${params.size ? "?" + params : ""}`);
      setGroups(response.groups);
      setDismissed(showDismissed);
      setCursor(response.next_cursor ?? null);
      setTargets({});
      setFieldSources({});
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load();
  }, []);
  const review = async (group: Group, link = false) => {
    setBusy(true);
    try {
      await gatewayRequest("POST", "/bib/duplicates", {
        ids: group.articles.map((article) => article.id),
        dismissed: !dismissed,
        ...(link ? { link: group.suggested_link } : {}),
      });
      await load();
    } catch (failure) {
      setError(String(failure));
      setBusy(false);
    }
  };
  const merge = async (group: Group) => {
    const target = targets[group.reason] || group.articles[0].id;
    const metadata = { ...group.articles.find((article) => article.id === target)! };
    for (const field of mergeFields) {
      const source = group.articles.find((article) => article.id === fieldSources[group.reason]?.[field]);
      if (source)
        Object.assign(metadata, {
          [field]: source[field] ?? (field === "extra_fields" ? {} : field === "authors" ? [] : null),
        });
    }
    setBusy(true);
    setError("");
    try {
      const sources = group.articles.filter((article) => article.id !== target);
      const affected: string[] = [];
      const citekeys = new Set<string>();
      for (const article of sources) {
        const detail = await gatewayRequest("GET", `/bib/articles/${encodeURIComponent(article.id)}?limit=1`);
        if (detail.revision !== group.revisions[article.id] || detail.article.id !== article.id) {
          throw new Error(t("duplicateReview.changed"));
        }
        if (article.citekey) citekeys.add(article.citekey);
        for (const alias of detail.citation_aliases ?? []) citekeys.add(alias);
        affected.push(
          t("duplicateReview.impact", {
            key: article.citekey || article.id,
            target: metadata.citekey || target,
            attachments: detail.attachments.length,
            annotations: detail.annotations.length,
          }),
        );
      }
      let wiki = t("duplicateReview.impactUnavailable");
      if (citekeys.size) {
        try {
          const result = await gatewayRequest("POST", "/wiki/citations/impact", {
            citekeys: [...citekeys].slice(0, 200),
          });
          const titles = result.entries.map((entry: { title: string }) => entry.title);
          wiki = t("duplicateReview.wikiImpact", { count: result.total, titles: titles.join("、") });
        } catch {
          // Bibliography is also served by hosts without the Wiki module.
        }
      }
      const coverage = citekeys.size > 200 ? t("duplicateReview.impactLimited") : t("duplicateReview.scope");
      const relationNotice = group.suggested_link ? t("duplicateReview.relationConfirm") : "";
      const message = [...affected, wiki, coverage, relationNotice, t("duplicateReview.mergeConfirm")].filter(Boolean).join("\n");
      if (!window.confirm(message)) {
        setBusy(false);
        return;
      }
      await gatewayRequest("POST", "/bib/duplicates/merge", {
        target_id: target,
        source_ids: group.articles.filter((article) => article.id !== target).map((article) => article.id),
        expected_revisions: group.revisions,
        metadata,
      });
      onMerged();
      await load();
    } catch (failure) {
      setError(String(failure));
      setBusy(false);
    }
  };
  return (
    <SearchDialog
      title={t("duplicateReview.title")}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <Button variant="outline" disabled={busy} onClick={() => void load()}>
          {t("duplicateReview.refresh")}
        </Button>
      }
    >
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">{t("duplicateReview.description")}</p>
        <LibraryUndo kind="merge" disabled={busy} onUndone={() => { onMerged(); void load(); }} />
      {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {busy && <p role="status">{t("duplicateReview.working")}</p>}
        <Button variant="outline" disabled={busy} onClick={() => void load(undefined, !dismissed)}>
          {t(dismissed ? "duplicateReview.candidates" : "duplicateReview.distinct")}
        </Button>
        {cursor && (
          <Button disabled={busy} onClick={() => void load(cursor)}>
            {t("duplicateReview.nextPage")}
          </Button>
        )}
        {!busy && !groups.length && !error && <p>{t("duplicateReview.empty")}</p>}
        {groups.map((group) => (
          <fieldset key={group.reason} className="space-y-2 rounded border p-3" disabled={busy}>
            <legend className="max-w-full truncate text-xs">{group.reason}</legend>
            {group.articles.map((article) => (
              <label key={article.id} className="flex items-start gap-2">
                <input
                  type="radio"
                  name={group.reason}
                  checked={(targets[group.reason] || group.articles[0].id) === article.id}
                  onChange={() => setTargets((current) => ({ ...current, [group.reason]: article.id }))}
                />
                <span>
                  <span className="block">{article.title}</span>
                  <span className="block text-xs text-muted-foreground">
                    {article.year ?? t("duplicateReview.noYear")} ·{" "}
                    {article.journal || t("duplicateReview.noPublication")} · {article.id}
                  </span>
                  <details className="text-xs">
                    <summary>{t("duplicateReview.compareMetadata")}</summary>
                    <pre className="whitespace-pre-wrap break-all">{JSON.stringify(article, null, 2)}</pre>
                  </details>
                </span>
              </label>
            ))}
            {!dismissed && (
              <div className="grid grid-cols-1 gap-2 rounded bg-muted/40 p-2">
                {mergeFields.map((field) => {
                  const label = t(`duplicateReview.fields.${field}`);
                  return (
                    <label key={field} className="grid gap-1 text-xs">
                      <span>{label}</span>
                      <Select
                        items={group.articles.map((article, index) => ({
                          value: article.id,
                          label: `${index + 1}: ${typeof article[field] === "object" ? JSON.stringify(article[field]) : String(article[field] ?? t("duplicateReview.emptyValue"))}`,
                        }))}
                        value={
                          fieldSources[group.reason]?.[field] || targets[group.reason] || group.articles[0].id
                        }
                        onValueChange={(next) =>
                          next !== null &&
                          setFieldSources((current) => ({
                            ...current,
                            [group.reason]: { ...current[group.reason], [field]: next },
                          }))
                        }
                      >
                        <SelectTrigger
                          size="sm"
                          aria-label={t("duplicateReview.mergedFieldAria", { label })}
                          className="w-full min-w-0"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="max-w-(--available-width)">
                          {group.articles.map((article, index) => (
                            <SelectItem
                              key={article.id}
                              value={article.id}
                              className="whitespace-normal break-words"
                            >
                              {index + 1}:{" "}
                              {typeof article[field] === "object"
                                ? JSON.stringify(article[field])
                                : String(article[field] ?? t("duplicateReview.emptyValue"))}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </label>
                  );
                })}
              </div>
            )}
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void review(group)}>
              {t(dismissed ? "duplicateReview.restore" : "duplicateReview.dismiss")}
            </Button>
            {!dismissed && group.suggested_link && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void review(group, true)}>
                {t(`duplicateReview.link.${group.suggested_link.relation}`)}
              </Button>
            )}
            {!dismissed && (
              <Button size="sm" disabled={busy} onClick={() => void merge(group)}>
                {t("duplicateReview.mergeButton")}
              </Button>
            )}
          </fieldset>
        ))}
      </div>
    </SearchDialog>
  );
}
