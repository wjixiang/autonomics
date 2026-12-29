import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ClipboardList, Link2Off, LoaderCircle, Play, Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { taskStatus } from "@/features/control-plane";
import type { SessionDetail } from "./acp-types";
import { useSessionWork } from "./session-work";

export function ComposerTask({ detail, busy, saving, onSaving, mode, onMode }: {
  mode?: "skip" | "revise";
  onMode: (mode?: "skip" | "revise") => void;
  detail: SessionDetail;
  busy: boolean;
  saving: boolean;
  onSaving: (value: boolean) => void;
}) {
  const { t } = useTranslation("work");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const state = useSessionWork(detail, busy || saving, open || !!detail.work_context);
  if (!state) return null;
  const { work, bound, tree, rows, loadError, snapshot, disabled, bind, canClaim, claimTask } = state;
  const path = bound ? [...tree.ancestors(bound), bound].map(task => task.title).join(" / ") : work?.task_id;
  const status = bound?.archived_by ? t("archives") : bound ? t("status." + taskStatus(bound)) : undefined;
  const label = work ? t("focusTask") + " · " + path : t("bindTask");
  const needle = query.trim().toLowerCase();
  const matches = !open ? [] : needle ? rows.filter(({ task }) => task.title.toLowerCase().includes(needle)) : rows;
  const Icon = saving ? LoaderCircle : ClipboardList;
  const skip = mode === "skip";
  const revising = mode === "revise";
  const reviseLabel = t(bound?.current?.review?.decision === "return" ? "turnReviseReturned" : "turnRevise");

  async function save(action: () => Promise<void>) {
    if (disabled) return;
    onSaving(true);
    try {
      await action();
      setOpen(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      onSaving(false);
    }
  }

  const picker = <Popover open={open} onOpenChange={next => { setOpen(next); if (next) setQuery(""); }}>
    <PopoverTrigger type="button" data-composer-popover="" data-testid="composer-task"
      title={label} aria-label={label}
      className={work
        ? "flex min-w-0 max-w-full items-center gap-1.5 rounded-lg bg-primary/8 px-2 py-1 text-xs text-foreground hover:bg-primary/15"
        : "flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-accent-foreground pointer-coarse:size-11"}>
      <Icon className={saving ? "size-3.5 shrink-0 animate-spin" : "size-3.5 shrink-0"} />
      {work && <>
        <span className="truncate font-medium">{bound?.title ?? (snapshot ? work.task_id : t("loading"))}</span>
        {skip ? <span className="shrink-0 text-amber-500">{t("turnSkipped")}</span>
          : state.reviewed && bound?.current ? <span className="shrink-0 text-primary">
            {t("attempt", { n: bound.current.attempt + Number(revising) })} · {revising ? reviseLabel : t("turnDiscussion")}
          </span>
          : state.continuing && bound?.current ? <span className="shrink-0 text-primary">{t("attempt", { n: bound.current.attempt })} · {t("turnContinue")}</span>
          : snapshot && !state.target && <span className="shrink-0 text-muted-foreground">{t("turnContext")}</span>}
        {status && !revising && <span className="shrink-0 text-muted-foreground">{status}</span>}
        {bound && bound.progress.total > 0 && <span className="shrink-0 tabular-nums">{bound.progress.done}/{bound.progress.total}</span>}
        <ChevronDown className="size-3 shrink-0" />
      </>}
    </PopoverTrigger>
    <PopoverContent side="top" align="start" data-composer-popover="" data-testid="composer-task-picker"
      className="max-h-[min(26rem,var(--available-height))] w-80 max-w-[calc(100vw-1.5rem)] gap-2 overflow-y-auto p-2 text-xs">
      <div className="flex items-center gap-2 px-1">
        <span className="flex-1 font-medium">{t("focusTask")}</span>
        {work && <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => void save(() => bind(null))}>
          <Link2Off />{t("unbindTask")}
        </Button>}
      </div>
      {work && <p className="line-clamp-3 break-words px-1 text-muted-foreground" title={path}>{path}</p>}
      {state.blocker && <p className="work-order-wait line-clamp-3 px-1">{t("waitingPrevious", { title: state.blocker.title })}</p>}
      {state.reviewed && !skip && <p className="px-1 text-muted-foreground">{t(revising ? "turnReviseHint" : "turnDiscussionHint")}</p>}
      {work && <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 hover:bg-accent">
        <input type="checkbox" checked={skip} onChange={e => { onMode(e.target.checked ? "skip" : undefined); setOpen(false); }} />
        {t("turnSkip")}
      </label>}
      {disabled && !saving && !detail.archived && <p className="px-1 text-muted-foreground">{t("bindingBusy")}</p>}
      {loadError && <p role="alert" className="break-words px-1 text-destructive">{loadError}</p>}
      {!disabled && snapshot && <>
        <label className="flex items-center gap-2 rounded-md border bg-background px-2 py-1.5">
          <Search className="size-3.5 text-muted-foreground" />
          <input type="search" className="min-w-0 flex-1 outline-none" aria-label={t("searchBinding")}
            placeholder={t("searchBinding")} value={query} onChange={event => setQuery(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} />
        </label>
        <div className="min-h-12 overflow-y-auto">
          {matches.map(({ task, depth }) => {
            const current = task.id === work?.task_id;
            const fullPath = needle && depth ? tree.ancestors(task).map(p => p.title).join(" / ") : "";
            return <button type="button" key={task.id} aria-pressed={current} aria-label={task.title} title={fullPath ? fullPath + " / " + task.title : task.title}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-accent aria-pressed:bg-primary/10"
              style={{ paddingInlineStart: needle ? 8 : 8 + Math.min(depth, 7) * 12 }}
              onClick={() => current ? setOpen(false) : void save(() => bind(task.id))}>
              {current ? <Check className="size-3.5 shrink-0 text-primary" /> : <ClipboardList className="size-3.5 shrink-0 text-muted-foreground" />}
              <span className="min-w-0 flex-1">
                <span className="block truncate">{task.title}</span>
                {fullPath && <span dir="rtl" className="block truncate text-left text-muted-foreground">{fullPath}</span>}
              </span>
              <span className="text-muted-foreground">{t("status." + taskStatus(task))}</span>
            </button>;
          })}
          {!matches.length && <p className="p-2 text-muted-foreground">{t(needle ? "noResults" : "empty.tasks")}</p>}
        </div>
        {!needle && bound && canClaim(bound) && !work?.run_id &&
          <p className="px-1 text-muted-foreground">{t("boundTurnHint")}</p>}
        {!needle && bound && canClaim(bound) && <Button type="button" size="sm" variant="outline" title={bound.title}
          onClick={() => void save(() => claimTask(bound))}><Play />{t("claimRun")}</Button>}
      </>}
      {!snapshot && !loadError && <p className="px-1 text-muted-foreground">{t("loading")}</p>}
    </PopoverContent>
  </Popover>;
  if (!work) return picker;
  return <div className="mx-2 mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
    {picker}
    {!skip && (state.canRevise || revising) && <Button data-testid="composer-revise" type="button" variant="outline" size="xs"
      title={t(revising ? "turnDiscussionHint" : "turnReviseHint")} onClick={() => onMode(revising ? undefined : "revise")}>
      {revising ? t("turnBackToDiscussion") : reviseLabel}
    </Button>}
    {revising && <p role="status" className="w-full px-1 text-xs text-muted-foreground">
      {t(state.canRevise ? "turnReviseHint" : "turnReviseUnavailable")}
    </p>}
  </div>;
}
