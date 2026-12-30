import { useMemo, useState } from "react";
import { ChevronDown, Circle, CircleCheck, CircleDot, Target } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAcpSelector, type SessionDetail, type SessionGoal } from "@/features/acp";
import { parseContextMessage } from "@/features/context";
import { activeGoal, date, goalTurns, taskStatus, type Run, type Task } from "./model";

type Progress = {
  firstTurn: string;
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

export function composerGoal(session: SessionDetail, task?: Task, showResult = true): Progress | undefined {
  const live = session.session_goal;
  if (live && (!live.reason || (showResult && live.reason !== "user"))) {
    const check = live.last_check;
    const status = !live.reason ? (session.status === "idle" ? "goal_checking" : "running")
      : check?.verdict === "met" ? "succeeded"
      : check?.verdict === "needs_input" ? "goal_waiting_user"
      : check?.verdict === "blocked" ? "blocked" : "goal_stopped";
    return {
      firstTurn: live.id, objective: live.objective ?? undefined, turns: live.turns,
      limit: live.max_turns, deadline: live.deadline, status, reason: live.reason, check,
    };
  }

  const run = task?.current;
  const goal = run?.goal;
  const policy = run?.execution_policy;
  if (!task || !run || !goal || !policy || run.binding?.session_id !== session.id) return;
  const check = goal.checks.at(-1);
  const met = showResult && run.status === "succeeded" && !run.review
    && check?.verdict === "met" && check.turn_id === run.binding.turn_id;
  if (!activeGoal(task) && !met) return;
  const first = run.turns?.[goal.start_turn ?? 0];
  const status = goal.phase === "paused" ? "goal_paused" : taskStatus(task);
  return {
    firstTurn: first?.turn_id ?? run.binding.turn_id, taskTurns: run.turns,
    objective: policy.objective || task.title, criteria: policy.done_when,
    turns: goalTurns(run), limit: policy.limits.max_turns + goal.extra_turns,
    deadline: goal.deadline, status: met ? "in_review" : status, reason: goal.reason, check,
  };
}

// ACP retains the most recent plan across turns. Only use updates since this
// goal's first prompt, including automatic continuations and replayed history.
function goalEvents(events: SessionDetail["events"], firstTurn: string, taskTurns: Run["turns"],
  plan: SessionDetail["plan"], planTurn?: string | null) {
  const allowed = taskTurns?.length ? new Set(taskTurns.map(turn => turn.turn_id)) : null;
  let steps: SessionDetail["plan"] | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (!event.turn_id || (allowed && !allowed.has(event.turn_id))) continue;
    if (!steps && event.turn_id === planTurn) steps = plan;
    if (!steps && event.kind === "plan" && Array.isArray(event.payload?.entries)) {
      steps = event.payload.entries.filter((step: { content?: unknown; status?: unknown }) =>
        typeof step?.content === "string" && typeof step.status === "string");
    }
    if (event.kind === "user_prompt" && event.turn_id === firstTurn) {
      const prompt: unknown = event.payload?.text;
      return { prompt: typeof prompt === "string" ? prompt.trim() : "", steps: steps ?? [] };
    }
  }
  return { prompt: "", steps: [] };
}

export function ComposerGoal({ progress, session }: { progress: Progress; session: SessionDetail }) {
  const { t } = useTranslation("work");
  const [expanded, setExpanded] = useState(false);
  const { firstTurn, taskTurns, reason, check } = progress;
  const { events, plan, plan_turn_id: planTurn } = session;
  const { prompt, steps } = useMemo(() => goalEvents(events, firstTurn, taskTurns, plan, planTurn),
    [events, firstTurn, taskTurns, plan, planTurn]);
  // Composer goals use the original prompt as their criteria. Explicit
  // policies (including claimed tasks) have a separate objective and criteria.
  const implicit = !!prompt && progress.criteria === prompt;
  const text = implicit ? prompt : progress.objective || prompt;
  const objective = useMemo(() => (parseContextMessage(text)?.text ?? text).trim(), [text]);
  const activity = useAcpSelector(s => s.sessions.find(item => item.id === session.id)?.activity) ?? session.activity;
  const pending = progress.status === "running" && (session.status === "waiting_permission" || session.pending_permissions_count > 0);
  const status = pending ? (activity?.pending_question_count ? "question" : "permission") : progress.status;
  const completed = steps.filter(step => step.status.toLowerCase() === "completed").length;
  const current = steps.find(step => step.status.toLowerCase() === "in_progress")
    ?? steps.find(step => step.status.toLowerCase() === "pending");
  const note = reason && reason !== check?.reason ? t("reason." + reason, { defaultValue: reason }) : reason;
  const action = status === "permission" || status === "question" ? activity?.pending_attention_title
    : status === "goal_checking" ? t("goalCheckingEvidence")
    : status === "running" ? current?.content || activity?.last_tool_title || check?.next_step || t("goalWorking")
    : note || check?.next_step || check?.reason;
  const rounds = t("goalTurnBudget", { used: progress.turns, limit: progress.limit });
  const stepCount = t("goalSteps", { done: completed, total: steps.length });

  return <section className="mx-2 mt-2 min-w-0 rounded-lg bg-muted/50 text-xs" data-testid="composer-goal"
    aria-label={t("goalProgress")}>
    <button type="button" className="flex w-full min-w-0 items-center gap-1.5 rounded-lg px-2 pt-1.5 text-left hover:text-primary focus-visible:ring-1 focus-visible:ring-ring"
      aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <Target data-work-mode="goal" className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate font-medium" title={objective}>
        {expanded ? t("goalProgress") : objective || t("goalObjective")}
      </span>
      <span className="work-status shrink-0" data-status={status} role="status">
        {status === "succeeded" ? t("verdict.met") : t("status." + status)}
      </span>
      <ChevronDown className={"size-3.5 shrink-0 text-muted-foreground " + (expanded ? "rotate-180" : "")} />
    </button>
    <div className="@container flex min-w-0 items-center gap-2 px-2 pt-1 pb-1.5 text-muted-foreground">
      <span className="shrink-0 tabular-nums">{rounds}</span>
      {steps.length > 0 && <span className="flex shrink-0 items-center gap-1.5 tabular-nums" data-work-mode="goal">
        <span role="progressbar" aria-label={t("goalProgress")} aria-valuenow={completed} aria-valuemax={steps.length}
          aria-valuetext={stepCount} className="h-1 w-10 overflow-hidden rounded-full bg-current/15 @[26rem]:w-16">
          <span className="block h-full rounded-full bg-current transition-[width]" style={{ width: completed / steps.length * 100 + "%" }} />
        </span>
        {stepCount}
      </span>}
      {action && <span className="truncate" title={action}>{action}</span>}
    </div>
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
      </div>}
      {!!progress.deadline && <p className="text-muted-foreground">{t("goalDeadline")} · {date(progress.deadline)}</p>}
    </div>}
  </section>;
}
