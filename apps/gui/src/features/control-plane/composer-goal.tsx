import { useMemo, useState } from "react";
import { ChevronDown, Circle, CircleCheck, CircleDot, Target } from "lucide-react";
import { useTranslation } from "react-i18next";
import { openAcpSessionTab, type SessionDetail, type SessionGoal } from "@/features/acp";
import { parseContextMessage } from "@/features/context";
import { activeGoal, date, goalTurns, taskStatus, type Run, type Task } from "./model";

type Progress = {
  firstTurn: string;
  persistent?: boolean;
  autoAccepted?: boolean;
  taskTitle?: string;
  taskTurns?: Run["turns"];
  objective?: string;
  criteria?: string;
  turns: number;
  limit: number;
  deadline: number;
  status: string;
  reason?: string | null;
  check?: SessionGoal["last_check"];
};

export function composerGoal(session: SessionDetail, task?: Task): Progress | undefined {
  const live = session.session_goal;
  if (!session.work_context && live && live.reason !== "user") {
    const check = live.last_check;
    const status = !live.reason ? (session.status === "idle" ? "goal_checking" : "running")
      : check?.verdict === "met" ? "succeeded"
      : check?.verdict === "needs_input" ? "goal_waiting_user"
      : check?.verdict === "blocked" ? "blocked" : "goal_stopped";
    return {
      firstTurn: live.id, objective: live.objective ?? undefined, turns: live.turns, persistent: live.persistent,
      limit: live.max_turns, deadline: live.deadline, status, reason: live.reason, check,
    };
  }

  const run = task?.current;
  const goal = run?.goal;
  const policy = run?.execution_policy;
  if (!task || !run || !goal || !policy || run.binding?.session_id !== session.id) return;
  const check = goal.checks.at(-1);
  const autoAccepted = !!check?.audit_session_id && run.review?.reviewer === "session:" + check.audit_session_id;
  const met = run.status === "succeeded" && (!run.review || autoAccepted)
    && check?.verdict === "met" && check.turn_id === run.binding.turn_id;
  if (!activeGoal(task) && !met) return;
  const first = run.turns?.[goal.start_turn ?? 0];
  const status = goal.phase === "paused" ? "goal_paused" : taskStatus(task);
  return {
    firstTurn: first?.turn_id ?? run.binding.turn_id, taskTurns: run.turns, taskTitle: task.title,
    objective: policy.objective || task.title, criteria: policy.done_when,
    turns: goalTurns(run), limit: policy.limits.max_turns + goal.extra_turns,
    persistent: policy.persistent, autoAccepted,
    deadline: goal.deadline, status: autoAccepted ? "succeeded" : met ? "in_review" : status, reason: goal.reason, check,
  };
}

// Some harnesses send their checklist as structured tool input instead of an
// ACP plan update. Never use the tool title, command or output as a task name.
function checklist(tool: SessionDetail["events"][number]["payload"]): SessionDetail["plan"] | undefined {
  if (typeof tool?.title !== "string" || tool.kind === "execute" || tool.status === "failed") return;
  const input = tool.rawInput ?? tool.raw_input;
  const items = /^update[ _-]?plan$/i.test(tool.title) ? input?.plan
    : /^todo[ _-]?write$/i.test(tool.title) ? input?.todos : undefined;
  if (!Array.isArray(items)) return;
  return items.flatMap(item => {
    const content = item?.step ?? item?.content;
    return typeof content === "string" && typeof item.status === "string" ? [{ content, status: item.status }] : [];
  });
}

// ACP retains the most recent plan across turns. Only use updates since this
// goal's first prompt, including automatic continuations and replayed history.
function goalEvents(events: SessionDetail["events"], firstTurn: string, taskTurns: Run["turns"],
  plan: SessionDetail["plan"], planTurn?: string | null) {
  const allowed = taskTurns?.length ? new Set(taskTurns.map(turn => turn.turn_id)) : null;
  let steps: SessionDetail["plan"] | undefined;
  let carriedOver = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (!event.turn_id || (allowed && !allowed.has(event.turn_id))) continue;
    if (!steps && event.turn_id === planTurn) steps = plan;
    if (!steps && event.kind === "plan" && Array.isArray(event.payload?.entries)) {
      steps = event.payload.entries.filter((step: { content?: unknown; status?: unknown }) =>
        typeof step?.content === "string" && typeof step.status === "string");
    }
    if (!steps && event.kind === "tool_call") steps = checklist(event.payload);
    if (event.kind === "user_prompt" && event.turn_id === firstTurn) {
      const prompt: unknown = event.payload?.text;
      return { prompt: typeof prompt === "string" ? prompt.trim() : "", steps: steps ?? [], carriedOver };
    }
    // Keep the last checklist for progress, but don't claim its active step
    // is still running after a continuation starts without a fresh plan.
    if (!steps && event.kind === "user_prompt") carriedOver = true;
  }
  return { prompt: "", steps: [], carriedOver: false };
}

export function ComposerGoal({ progress, session }: { progress: Progress; session: SessionDetail }) {
  const { t } = useTranslation("work");
  const [expanded, setExpanded] = useState(false);
  const { firstTurn, taskTurns, reason, check } = progress;
  const { events, plan, plan_turn_id: planTurn } = session;
  const { prompt, steps, carriedOver } = useMemo(() => goalEvents(events, firstTurn, taskTurns, plan, planTurn),
    [events, firstTurn, taskTurns, plan, planTurn]);
  // Composer goals use the original prompt as their criteria. Explicit
  // policies (including claimed tasks) have a separate objective and criteria.
  const implicit = !!prompt && progress.criteria === prompt;
  const text = implicit ? prompt : progress.objective || prompt;
  const objective = useMemo(() => (parseContextMessage(text)?.text ?? text).trim(), [text]);
  const pending = progress.status === "running" && (session.status === "waiting_permission" || session.pending_permissions_count > 0);
  const status = pending ? (session.activity?.pending_question_count ? "question" : "permission") : progress.status;
  const completed = steps.filter(step => step.status.toLowerCase() === "completed").length;
  const liveSteps = carriedOver ? [] : steps;
  const current = liveSteps.find(step => step.status.toLowerCase() === "in_progress" && step.content.trim());
  const next = liveSteps.find(step => step.status.toLowerCase() === "pending" && step.content.trim())?.content.trim()
    || check?.next_step?.trim();
  // The Goal task picker already displays the title and task status.
  const task = progress.taskTitle?.trim();
  const focus = current?.content.trim() || (next && t("goalNextStep") + " · " + next)
    || (task && task !== objective ? objective : undefined);
  const note = reason && reason !== check?.reason ? t("reason." + reason, { defaultValue: reason }) : reason;
  const action = progress.autoAccepted ? t("goalAutoAccepted") + " · " + check?.reason
    : status === "goal_checking" ? t(progress.persistent ? "goalAuditing" : "goalCheckingEvidence")
    : status === "permission" || status === "question" ? focus
    : status === "running" ? focus || t("goalWorking")
    : note || check?.next_step || check?.reason;
  const rounds = t("goalTurnBudget", { used: progress.turns, limit: progress.limit });
  const stepCount = t("goalSteps", { done: completed, total: steps.length });

  const summary = <>
      <span className="shrink-0 tabular-nums">{rounds}</span>
      {steps.length > 0 && <span className="flex shrink-0 items-center gap-1.5 tabular-nums" data-work-mode="goal">
        <span role="progressbar" aria-label={t("goalProgress")} aria-valuenow={completed} aria-valuemax={steps.length}
          aria-valuetext={stepCount} className="h-1 w-10 overflow-hidden rounded-full bg-current/15 @[26rem]:w-16">
          <span className="block h-full rounded-full bg-current transition-[width]" style={{ width: completed / steps.length * 100 + "%" }} />
        </span>
        {stepCount}
      </span>}
      {action && <span className="truncate" title={action}>{action}</span>}
  </>;
  const chevron = <ChevronDown className={"size-3.5 shrink-0 text-muted-foreground " + (expanded ? "rotate-180" : "")} />;
  const toggle = { type: "button" as const, "aria-expanded": expanded, onClick: () => setExpanded(value => !value) };
  return <section className={task ? "w-full min-w-0" : "mx-2 mt-2 min-w-0 rounded-lg bg-muted/50 text-xs"}
    data-testid="composer-goal" aria-label={t("goalProgress")}>
    {task ? <button {...toggle} aria-label={t("goalProgress")} data-status={status}
      className="@container flex w-full min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left text-muted-foreground hover:text-primary">
      {summary}
      <span className="ml-auto">{chevron}</span>
    </button> : <>
      <button {...toggle} className="flex w-full min-w-0 items-center gap-1.5 rounded-lg px-2 pt-1.5 text-left hover:text-primary focus-visible:ring-1 focus-visible:ring-ring">
        <Target data-work-mode="goal" className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-medium" title={objective}>
          {expanded ? t("goalProgress") : objective || t("goalObjective")}
        </span>
        <span className="work-status shrink-0" data-status={status} role="status">
          {status === "succeeded" ? t("verdict.met") : t("status." + status)}
        </span>
        {chevron}
      </button>
      <div className="@container flex min-w-0 items-center gap-2 px-2 pt-1 pb-1.5 text-muted-foreground">{summary}</div>
    </>}
    {expanded && <div className="max-h-[min(30dvh,16rem)] space-y-2 overflow-y-auto overscroll-contain border-t px-2 py-2 leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
      onMouseDown={event => event.stopPropagation()}>
      {objective && <p className="font-medium">{objective}</p>}
      {!implicit && progress.criteria && progress.criteria !== objective && <p>{t("goalCriteria")} · {progress.criteria}</p>}
      {!!steps.length && <ol className="space-y-1">{steps.map((step, i) => {
        const done = step.status.toLowerCase() === "completed";
        const Icon = done ? CircleCheck : step === current ? CircleDot : Circle;
        return <li key={i} className="flex items-start gap-1.5">
          <Icon className="mt-0.5 size-3.5 shrink-0" data-work-mode={done ? "goal" : step === current ? "direct" : undefined} />
          <span className="sr-only">{t(done ? "status.done" : step === current ? "status.in_progress" : "status.todo")}</span>
          <span className={done ? "text-muted-foreground" : ""}>{step.content}</span>
        </li>;
      })}</ol>}
      {note && note !== check?.reason && <p>{note}</p>}
      {check && <div>
        <p className="font-medium">{t("goalCheck")} · {t("verdict." + check.verdict)}</p>
        <p>{check.reason}</p>
        {check.unmet.map((item, i) => <p key={i}>{t("goalUnmet")} · {item}</p>)}
        {check.next_step && <p>{t("goalNextStep")} · {check.next_step}</p>}
        {check.audit_session_id && <button type="button" className="work-link" onClick={() => openAcpSessionTab(check.audit_session_id!)}>{t("openAuditBranch")}</button>}
      </div>}
      {!!progress.deadline && <p className="text-muted-foreground">{t("goalDeadline")} · {date(progress.deadline)}</p>}
    </div>}
  </section>;
}
