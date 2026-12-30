import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ClipboardCheck, ClipboardList, Link2, Link2Off, LoaderCircle, Play } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { type ExecutionPolicy, ModeTrigger, TaskBindingList, TaskStatus, taskStatus } from "@/features/control-plane";
import type { SessionDetail } from "./acp-types";
import { useSessionWork } from "./session-work";

function missedReply(detail: SessionDetail, previousId: string) {
  if (!["idle", "stopped"].includes(detail.status) || detail.queued_prompts?.length || detail.pending_permissions_count) return;
  let index = detail.events.length - 1;
  while (index >= 0 && detail.events[index].kind !== "user_prompt") index--;
  const prompt = detail.events[index];
  if (!prompt?.turn_id || prompt.turn_id === previousId || prompt.payload?.skip_task ||
      typeof prompt.payload?.text !== "string") return;
  // Match ACP's native_invocation, including Codex $commands and paths with arguments.
  const text = prompt.payload.text.trim();
  if (/^[/$]\S+$/.test(text) || /^[/$][^/\s]+\s/.test(text)) return;
  const reply = detail.events.slice(index + 1).filter(e => e.turn_id === prompt.turn_id);
  const terminal = reply.filter(e => e.kind === "turn_end" || e.kind === "error");
  if (terminal.length !== 1 || terminal[0].kind !== "turn_end" || terminal[0].payload?.stop_reason !== "end_turn" ||
      terminal[0].seq <= prompt.seq) return;
  if (!reply.some(e => e.kind === "assistant_message" && e.payload?.text?.trim() ||
      e.kind === "tool_call" || e.kind === "tool_call_update")) return;
  return { id: prompt.turn_id, text };
}

export function ComposerTask({ detail, busy, saving, onSaving, mode, onMode, onAccept, policy, onPolicy }: {
  policy?: ExecutionPolicy;
  onPolicy: (value?: ExecutionPolicy) => void;
  onAccept?: () => void;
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
  const [pickerHeight, setPickerHeight] = useState<number>();
  const pickerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const state = useSessionWork(detail, busy || saving, open || !!detail.work_context);
  if (!state) return null;
  const { work, bound, tree, loadError, snapshot, disabled, bind, canClaim, claimTask } = state;
  const parents = bound ? tree.ancestors(bound).map(task => task.title) : [];
  const path = bound ? [...parents, bound.title].join(" / ") : work?.task_id;
  const title = bound?.title ?? (snapshot ? work?.task_id : t("loading"));
  const status = bound?.archived_by ? t("archives") : bound ? t("status." + taskStatus(bound)) : undefined;
  const label = work ? t("focusTask") + " · " + path : t("bindTask");
  const claimable = !disabled && !query.trim() && bound && canClaim(bound);
  const Icon = saving ? LoaderCircle : ClipboardList;
  const skip = mode === "skip";
  const revising = mode === "revise";
  const recovery = state.recovering && !skip;
  const missed = recovery && bound?.current?.binding ? missedReply(detail, bound.current.binding.turn_id) : undefined;
  const review = bound?.current?.review;
  const reviseLabel = t(review?.decision === "return" && review.note ? "turnReviseReturned" : "turnRevise");

  async function save(action: () => Promise<void>, recovering = false) {
    if (busy || saving || (disabled && !recovering)) return;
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

  // The popover opens upwards. Keep its search field in place as results shrink.
  function keepPickerHeight() {
    if (!pickerHeight) setPickerHeight(pickerRef.current?.offsetHeight);
  }

  const picker = <Popover open={open} onOpenChange={next => {
    setOpen(next);
    if (next) {
      setQuery("");
      setPickerHeight(undefined);
    }
  }}>
    <PopoverTrigger type="button" data-composer-popover="" data-testid="composer-task"
      title={label} aria-label={label}
      className={work
        ? "flex min-w-0 max-w-full items-center gap-1.5 rounded-lg bg-primary/8 px-2 py-1 text-xs text-foreground hover:bg-primary/15"
        : "flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-accent-foreground pointer-coarse:size-11"}>
      <Icon className={saving ? "size-3.5 shrink-0 animate-spin" : "size-3.5 shrink-0"} />
      {work && <>
        <span className="truncate font-medium">{title}</span>
        {skip ? <span className="shrink-0 text-amber-500">{t("turnSkipped")}</span>
          : state.reviewed && bound?.current ? <span className="shrink-0 text-primary">
            {t("attempt", { n: bound.current.attempt + Number(revising) })} · {revising ? reviseLabel : t("turnDiscussion")}
          </span>
          : state.continuing && bound?.current ? <span className="shrink-0 text-primary">{t("attempt", { n: bound.current.attempt })} · {t(recovery ? "turnRecovery" : "turnContinue")}</span>
          : snapshot && !state.target && <span className="shrink-0 text-muted-foreground">{t("turnContext")}</span>}
        {status && !revising && <span className="shrink-0 text-muted-foreground">{status}</span>}
        {bound && bound.progress.total > 0 && <span className="shrink-0 tabular-nums">{bound.progress.done}/{bound.progress.total}</span>}
        <ChevronDown className="size-3 shrink-0" />
      </>}
    </PopoverTrigger>
    <PopoverContent side="top" align="start" sideOffset={8} data-composer-popover="" data-testid="composer-task-picker"
      ref={pickerRef} style={{ height: disabled ? undefined : pickerHeight }}
      initialFocus={type => type === "touch" ? true : searchRef.current}
      className="max-h-[min(30rem,var(--available-height))] w-[26rem] max-w-[calc(100vw-1.5rem)] gap-0 overflow-x-hidden overflow-y-auto rounded-xl p-0 text-xs">
      <div className="grid shrink-0 grid-cols-[minmax(0,1fr)] gap-1.5 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle className="flex items-center gap-1.5 text-muted-foreground">
            <Link2 className="size-3.5" />{t(work ? "focusTask" : "bindTask")}
          </PopoverTitle>
          {work && <Button size="xs" variant="ghost" className="-mr-1 text-muted-foreground hover:text-destructive"
            disabled={disabled} onClick={() => void save(() => bind(null))}>
            <Link2Off />{t("unbindTask")}
          </Button>}
        </div>
        {work && <div className="grid min-w-0 gap-0.5" title={path}>
          {!!parents.length && <span dir="rtl" className="block truncate text-left text-[11px] text-muted-foreground">
            {parents.join(" › ")}
          </span>}
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span className="line-clamp-2 text-[13px] leading-5 font-medium [overflow-wrap:anywhere]">{title}</span>
            {bound && (bound.archived_by ? <span className="text-muted-foreground">{status}</span>
              : <TaskStatus value={taskStatus(bound)} />)}
          </div>
        </div>}
        {state.blocker && <p className="work-order-wait line-clamp-2" title={state.blocker.title}>
          {t("waitingPrevious", { title: state.blocker.title })}
        </p>}
        {missed && <div className="grid min-w-0 gap-1.5 rounded-md border bg-background/50 p-2">
          <p className="text-muted-foreground">{t("turnImportHint")}</p>
          <p className="line-clamp-3 [overflow-wrap:anywhere]">{missed.text}</p>
          <Button size="xs" variant="outline" disabled={busy || saving}
            onClick={() => void save(() => state.recoverTurn(missed.id), true)}>{t("turnImport")}</Button>
        </div>}
        {state.reviewed && !skip && <p className="text-muted-foreground">{t(revising ? "turnReviseHint" : "turnDiscussionHint")}</p>}
        {disabled && !saving && !detail.archived && !recovery && <p className="text-muted-foreground">{t("bindingBusy")}</p>}
        {loadError && <p role="alert" className="break-words text-destructive">{loadError}</p>}
        {!snapshot && !loadError && <p className="text-muted-foreground">{t("loading")}</p>}
      </div>
      {!disabled && snapshot && <TaskBindingList tree={tree} selected={bound?.id}
        inputRef={searchRef} query={query} onQueryChange={setQuery} onBeforeFilter={keepPickerHeight}
        onSelect={id => id === work?.task_id ? setOpen(false) : void save(() => bind(id))} />}
      {work && <div className="grid shrink-0 gap-2 border-t bg-background/40 px-3 py-2">
        {claimable && !work.run_id && <p className="text-muted-foreground">{t("boundTurnHint")}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex min-h-6 cursor-pointer items-center gap-2">
            <Checkbox className="size-3.5" checked={skip} onCheckedChange={checked => {
              onMode(checked ? "skip" : undefined);
              setOpen(false);
            }} />
            {t("turnSkip")}
          </label>
          {claimable && <Button size="sm" title={bound.title} onClick={() => void save(() => claimTask(bound))}>
            <Play />{t("claimRun")}
          </Button>}
        </div>
      </div>}
    </PopoverContent>
  </Popover>;
  if (!work) return picker;
  return <div className="mx-2 mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
    {picker}
    {!skip && !revising && bound && !bound.archived_by && <ModeTrigger task={bound} session={detail} policy={policy} onPolicy={onPolicy} disabled={disabled} />}
    {!skip && !revising && onAccept && <Button data-testid="composer-accept" type="button" variant="outline" size="xs"
      className="text-primary" onClick={() => onAccept()}>
      <ClipboardCheck />{t(state.acceptance === "complete" ? "complete" : "acceptTask")}
    </Button>}
    {recovery && <p role="status" className="w-full px-1 text-xs text-muted-foreground">
      {t(missed ? "turnImportAvailable" : "turnRecoveryHint")}
    </p>}
    {!skip && (state.canRevise || revising) && <Button data-testid="composer-revise" type="button" variant="outline" size="xs"
      title={t(revising ? "turnDiscussionHint" : "turnReviseHint")} onClick={() => onMode(revising ? undefined : "revise")}>
      {revising ? t("turnBackToDiscussion") : reviseLabel}
    </Button>}
    {revising && <p role="status" className="w-full px-1 text-xs text-muted-foreground">
      {t(state.canRevise ? "turnReviseHint" : "turnReviseUnavailable")}
    </p>}
  </div>;
}
