import { useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { ClipboardList, IndentDecrease, IndentIncrease, ListTree } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { newGatewayRequestId } from "@/gateway";
import type { DialogContext } from "./action-dialog";
import { groupCriteria } from "./explorer-rows";
import { taskIndex, type Criterion, type Task } from "./model";

type Line = { title: string; depth: number; parent: number };

function indentation(line: string) {
  const spaces = line.slice(0, line.length - line.trimStart().length);
  return spaces.replaceAll("\t", "  ").length / 2;
}

// Each flat row points to the nearest preceding task one level above it.
function parseOutline(text: string) {
  const rows: Line[] = [];
  const path: number[] = [];
  for (const [i, raw] of text.split("\n").entries()) {
    if (!raw.trim()) continue;
    const depth = indentation(raw);
    const title = raw.trimStart().replace(/^[-*+]\s+/, "").trim();
    if (!Number.isInteger(depth) || depth > path.length || !title) return { rows, error: i + 1 };
    path.length = depth;
    path.push(rows.length);
    rows.push({ title, depth, parent: path[depth - 1] ?? -1 });
  }
  return { rows, error: 0 };
}

function criterionOutline(criteria: Criterion[]) {
  const lines: string[] = [];
  const descriptions = new Map<string, string>();
  for (const group of groupCriteria(criteria)) {
    const grouped = criteria.length > 1 && group.name;
    if (grouped) lines.push(grouped);
    for (const row of group.rows) {
      const summary = row.summary.replace(/\s+/g, " ").trim();
      let title = row.code ? row.code + " " + summary : summary;
      if (descriptions.has(title)) title += " (" + row.number + ")";
      descriptions.set(title, row.criterion.description);
      lines.push((grouped ? "  " : "") + title);
    }
  }
  return { text: lines.join("\n"), descriptions };
}

export function SplitDialog({ task, seed, data, writing, write, navigate, dismiss }: DialogContext & {
  task: Task; seed?: Criterion;
}) {
  const { t } = useTranslation("work");
  const editor = useRef<HTMLTextAreaElement>(null);
  const tree = useMemo(() => taskIndex(data.tasks), [data.tasks]);
  const current = tree.byId.get(task.id);
  const stale = current?.version !== task.version || !tree.expandable(task);
  const pending = task.criteria.filter(c => c.accepted_at_version == null);
  const [draft, setDraft] = useState(() => criterionOutline(seed ? [seed] : []));
  const [error, setError] = useState("");
  const outline = useMemo(() => parseOutline(draft.text), [draft.text]);
  const disabled = writing || stale || !!outline.error || !outline.rows.length;
  const request = useRef<{ draft: typeof draft; ids: string[] } | null>(null);

  function indent(increase: boolean) {
    const field = editor.current;
    if (!field) return;
    const { selectionStart: start, selectionEnd: end, value } = field;
    const from = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
    const until = value.indexOf("\n", end > start ? end - 1 : end);
    const to = until < 0 ? value.length : until;
    const replacement = value.slice(from, to).split("\n").map(line =>
      increase ? "  " + line : line.replace(/^(?:\t| {1,2})/, "")).join("\n");
    setDraft({ ...draft, text: value.slice(0, from) + replacement + value.slice(to) });
    requestAnimationFrame(() => {
      field.focus();
      const last = from + replacement.length;
      if (start === end) field.setSelectionRange(Math.max(from, last - (to - start)), Math.max(from, last - (to - start)));
      else field.setSelectionRange(from, last);
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    if (request.current?.draft !== draft) {
      request.current = { draft, ids: outline.rows.map(() => newGatewayRequestId()) };
    }
    const { ids } = request.current;
    setError("");
    try {
      await write("POST", "/tasks/" + task.id + "/split", {
        project_id: task.project_id, version: task.version,
        tasks: outline.rows.map(({ title, parent }, i) => ({
          id: ids[i], title, parent_id: parent < 0 ? task.id : ids[parent],
          description: draft.descriptions.get(title) ?? (seed && outline.rows.length === 1 ? seed.description : ""),
        })),
      });
      navigate("tasks", ids[0]);
      dismiss();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !writing) dismiss(); }}>
    <DialogContent className="sm:max-w-3xl max-h-[90dvh] overflow-y-auto grid-cols-[minmax(0,1fr)]" showCloseButton={!writing}>
      <DialogHeader>
        <DialogTitle>{t("split")}</DialogTitle>
        <div className="flex min-w-0 items-center gap-2 pr-6 text-xs text-muted-foreground">
          <ClipboardList size={15} className="shrink-0" /><span className="truncate" title={task.title}>{task.title}</span>
        </div>
      </DialogHeader>
      <form className="work-form" onSubmit={submit}>
        {task.status === "done" && <p className="work-note">{t("reopenHint")}</p>}
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <div className="mb-1 flex h-7 items-center gap-1">
              <label htmlFor="split-outline" className="mr-auto">{t("outline")}</label>
              <Button type="button" size="icon-sm" variant="ghost" disabled={writing} aria-label={t("outdent")} title={t("outdent")}
                onClick={() => indent(false)}><IndentDecrease /></Button>
              <Button type="button" size="icon-sm" variant="ghost" disabled={writing} aria-label={t("indent")} title={t("indent")}
                onClick={() => indent(true)}><IndentIncrease /></Button>
            </div>
            <Textarea ref={editor} id="split-outline" name="outline" autoFocus disabled={writing} value={draft.text}
              className="h-44 resize-none font-mono [tab-size:2] text-[13px] leading-6 sm:h-64" spellCheck={false}
              placeholder={t("outlineExample")} aria-invalid={!!outline.error}
              onKeyDown={event => {
                if (event.key !== "Tab" || event.ctrlKey || event.metaKey || event.altKey) return;
                const { value, selectionStart } = event.currentTarget;
                const start = value.slice(0, selectionStart).lastIndexOf("\n") + 1;
                // At the outline edges, Tab keeps its usual focus-navigation role.
                const depth = indentation(value.slice(start).split("\n", 1)[0]);
                const previous = value.slice(0, start).trimEnd();
                if (event.shiftKey ? !depth : !previous || depth > indentation(previous.slice(previous.lastIndexOf("\n") + 1))) return;
                event.preventDefault();
                indent(!event.shiftKey);
              }}
              onChange={event => setDraft({ ...draft, text: event.target.value })} />
          </div>
          <div className="min-w-0">
            <div className="mb-1 flex h-7 items-center gap-2 text-[13px] font-medium">
              <ListTree size={15} />{t("splitPreview", { count: outline.rows.length })}
            </div>
            <ol className="h-36 overflow-auto rounded-lg border bg-muted/30 p-2 sm:h-64" aria-label={t("split")}>
              {outline.rows.map(({ title, depth }, i) => <li key={i} data-depth={depth} style={{ paddingInlineStart: depth * 16 }}
                className="flex w-max min-w-full items-center gap-1.5 whitespace-nowrap text-[13px] leading-6">
                <ClipboardList className="text-primary" size={14} />{title}
              </li>)}
              {!outline.rows.length && <li className="work-note">{t("emptyOutline")}</li>}
            </ol>
          </div>
        </div>
        <div className="work-note">
          <p>{t("outlineHint")}</p>
          {draft.descriptions.size > 0 && <p>{t("keepCriteria")}</p>}
          {pending.length > 0 && !draft.text.trim() && <Button type="button" variant="link" size="xs" disabled={writing}
            onClick={() => setDraft(criterionOutline(pending))}>{t("importCriteria", { count: pending.length })}</Button>}
        </div>
        {(stale || outline.error > 0 || error) && <p role="alert" className="text-destructive">
          {stale ? t("stale") : outline.error ? t("outlineError", { line: outline.error }) : error}
        </p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={writing} onClick={dismiss}>{t("back")}</Button>
          <Button type="submit" disabled={disabled}>{writing ? t("saving") : t("confirmSplit", { count: outline.rows.length })}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
