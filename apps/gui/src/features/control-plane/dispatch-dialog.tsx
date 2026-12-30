import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CornerDownRight, ClipboardList, Play } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { resolveDefaultHarness, useAcpSelector, type SessionSummary } from "@/features/acp";
import { TaskHarnessPicker } from "./task-harness-picker";
import type { DialogContext } from "./action-dialog";
import { defaultGoal, ExecutionDialog, GoalFields, ModeSelector, type ExecutionMode } from "./task-modes";
import { SubtreeFields } from "./subtree-goal";
import { pendingPlan, taskIndex, taskStatus, type SubtreeOptions, type Task } from "./model";
import "./dispatch-dialog.css";

type Props = DialogContext & { task: Task; classic: ReactNode; onSetup: () => void };

function linkedSessions(sessions: SessionSummary[], task: Task) {
  const linked = new Map<string, SessionSummary[]>();
  for (const session of sessions) {
    const work = session.work_context;
    if (!work || work.project_id !== task.project_id || session.workspace_id !== task.input.workspace_id ||
        session.archived || session.research_task) continue;
    const group = linked.get(work.task_id) ?? [];
    group.push(session);
    linked.set(work.task_id, group);
  }
  return linked;
}

function sessionChoice(session: SessionSummary) {
  return "session:" + session.id + ":" + session.harness_id;
}

function idle(session: SessionSummary) {
  return ["idle", "stopped"].includes(session.status) && !session.pending_permissions_count;
}

export function DispatchDialog({ task, data, classic, onSetup, dismiss, writing, write, navigate }: Props) {
  const { t } = useTranslation("work");
  const sessions = useAcpSelector(s => s.sessions);
  const linked = useMemo(() => linkedSessions(sessions, task), [sessions, task]);
  const tree = useMemo(() => taskIndex(data.tasks), [data.tasks]);
  const workspace = data.workspaces.find(w => !w.archived && w.id === task.input.workspace_id);
  const harnesses = data.harnesses.filter(h => h.enabled);
  const enabled = new Set(harnesses.map(h => h.id));
  const defaultHarnessId = useAcpSelector(s => s.defaultHarnessId);
  const [fallback, setFallback] = useState(() =>
    resolveDefaultHarness(harnesses, workspace?.default_harness_id, defaultHarnessId)?.id ?? "");
  // Freeze both the reviewed tree and the suggested destinations. Polling
  // cannot add tasks or silently switch an existing conversation to a new one.
  const [branch] = useState(() => tree.branch(task).map(({ task: node, depth }) => {
    const bound = linked.get(node.id) ?? [];
    const single = bound.length === 1 && idle(bound[0]) && enabled.has(bound[0].harness_id) ? bound[0] : undefined;
    return {
      node, depth, parent: !!tree.children.get(node.id)?.length, eligible: tree.active(node) && !node.current,
      suggested: single ? sessionChoice(single) : bound.length ? "" : "default",
    };
  }));
  const [subtree, setSubtree] = useState(branch.length > 1);
  const [mode, setMode] = useState<ExecutionMode>("direct");
  const [planning, setPlanning] = useState(false);
  const [goal, setGoal] = useState(() => defaultGoal(task));
  const [budget, setBudget] = useState<SubtreeOptions>(() => ({
    parent_mode: "rollup", max_turns: Math.min(10000, Math.max(5, branch.filter(n => n.eligible && !n.parent).length * 3)),
    window_minutes: 60, max_parallel: 2,
  }));
  const [advanced, setAdvanced] = useState(false);
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  if (advanced) return classic;

  const nodes = subtree ? branch : branch.slice(0, 1);
  const current = tree.branch(task);
  const stale = !tree.active(task) || tree.byId.get(task.id)?.version !== task.version ||
    (subtree && current.length !== branch.length) ||
    nodes.some(({ node, eligible }, i) => current[i]?.task.id !== node.id || current[i].task.version !== node.version ||
      eligible !== (tree.active(node) && !node.current));
  const grouped = subtree && mode === "goal";
  const assignments = nodes.map(({ node, depth, parent, eligible: planned, suggested }) => {
    const rollup = grouped && parent && planned && budget.parent_mode === "rollup";
    const summary = grouped && parent && planned && !rollup;
    const eligible = planned && !rollup;
    const choice = overrides[node.id] ?? suggested;
    const options = (linked.get(node.id) ?? []).map(session => ({
      session, value: sessionChoice(session), disabled: !idle(session) || !enabled.has(session.harness_id),
    }));
    const session = options.find(option => option.value === choice && !option.disabled)?.session;
    const harness = choice === "default" ? fallback : choice.startsWith("new:") ? choice.slice(4) : session?.harness_id;
    const valid = !eligible || !!harness && enabled.has(harness);
    return { node, depth, eligible, rollup, summary, options, choice, valid, session, harness };
  });
  const count = assignments.filter(row => row.eligible).length;
  const usesSession = assignments.some(row => row.eligible && row.session);
  const needsSetup = !workspace || !harnesses.length;
  const incomplete = assignments.some(row => !row.valid);
  const disabled = stale || needsSetup || writing || !count || incomplete || nodes.some(n => pendingPlan(n.node))
    || mode === "goal" && !goal.done_when.trim();
  if (planning) return <ExecutionDialog task={task} harnessId={assignments[0].harness}
    sessionId={assignments[0].session?.id} dismiss={dismiss} />;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    if (mode === "plan") { setPlanning(true); return; }
    setError("");
    const tasks = Object.fromEntries(assignments.map(({ node, eligible, session, harness }) => [
      node.id, eligible ? { version: node.version, harness_id: harness, session_id: session?.id } : { version: node.version },
    ]));
    try {
      await write("POST", "/tasks/" + task.id + "/dispatch", {
        project_id: task.project_id, scope: subtree ? "subtree" : "task", tasks,
        execution_policy: grouped ? { ...goal, required_paths: [] } : mode === "goal" ? goal : undefined,
        subtree_goal: grouped ? budget : undefined,
      });
      toast.success(t("dispatchQueued", { count }));
      navigate("tasks", task.id);
      dismiss();
    } catch (cause) {
      setError(String(cause));
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !writing) dismiss(); }}>
    <DialogContent className="sm:max-w-2xl dispatch-dialog max-h-[90dvh] overflow-y-auto" showCloseButton={!writing}>
      <DialogHeader>
        <DialogTitle>{t("start")}</DialogTitle>
        <div className="dispatch-subject"><ClipboardList size={15} /><span>{workspace?.name} / {task.title}</span></div>
      </DialogHeader>
      <form className="work-form" onSubmit={submit}>
        <div className="dispatch-settings">
          <label>{t("dispatchScope")}
            <select name="scope" value={subtree ? "subtree" : "task"} disabled={!!task.current || branch.length < 2 || writing}
              onChange={e => { setSubtree(e.target.value === "subtree"); setMode("direct"); }}>
              {!task.current && <option value="task">{t("dispatchOnly")}</option>}
              {branch.length > 1 && <option value="subtree">{t(task.current ? "dispatchChildren" : "dispatchSubtree")}</option>}
            </select>
          </label>
          <label>{t("dispatchDefault")}
            <TaskHarnessPicker label={t("dispatchDefault")} name="default_harness_id" workspace={workspace}
              harnesses={harnesses} value={fallback} onChange={setFallback} disabled={writing} />
          </label>
        </div>
        <ModeSelector value={mode} onChange={setMode} disabled={writing} allowPlan={!subtree} />
        {grouped && <SubtreeFields value={budget} onChange={setBudget} count={count} />}
        {mode === "goal" && <GoalFields value={goal} onChange={setGoal} grouped={grouped} />}
        {mode === "plan" && <p className="work-note">{t("planMaterialHint")}</p>}
        {nodes.some(n => pendingPlan(n.node)) && <p className="work-note">{t("pendingPlanHint")}</p>}
        <div className="dispatch-preview">
          <div className="dispatch-heading">
            <span>{t("dispatchCount", { count, skipped: nodes.length - count })}</span>
            <span>{t("dispatchTarget")}</span>
          </div>
          <div className="dispatch-rows">
            {assignments.map(({ node, depth, eligible, rollup, summary, options, choice, valid }) => {
              const indent = Math.min(6, depth - branch[0].depth);
              const blocker = tree.orderBlocker(node);
              return <div className="dispatch-row" key={node.id} data-skipped={!eligible}>
                <div className="dispatch-name" style={{ paddingInlineStart: indent * 12 }}>
                  {indent > 0 && <CornerDownRight size={13} />}
                  <div className="min-w-0">
                    <span className="line-clamp-2" title={node.title}>{node.title}</span>
                    {summary && <small className="block text-primary">{t("subtree.after")}</small>}
                    {eligible && blocker && <small className="work-order-wait">{t("waitingPrevious", { title: blocker.title })}</small>}
                    {eligible && !blocker && !tree.ready(node) && <small>{t("dispatchWaiting")}</small>}
                    {eligible && node.ordered && tree.ready(node) && <small>{t("orderReady")}</small>}
                  </div>
                </div>
                {eligible ? <TaskHarnessPicker label={t("dispatchAgentFor", { title: node.title })} name={"target-" + node.id}
                  workspace={workspace} harnesses={harnesses} value={choice} disabled={writing} invalid={!valid}
                  target={{ fallback, sessions: options }}
                  onChange={value => setOverrides({ ...overrides, [node.id]: value })} /> : <span className="dispatch-skip">{rollup ? t("subtree.rollup") : t("dispatchSkip", {
                  reason: !tree.active(node) && !node.paused && !["done", "cancelled"].includes(node.status)
                    ? t("dispatchInactive") : t("status." + taskStatus(node)),
                })}</span>}
              </div>;
            })}
          </div>
        </div>
        <div className="work-note">
          {mode === "direct" && <p>{t("dispatchHint")}</p>}
          {usesSession && <p>{t("dispatchSessionHint")}</p>}
          {!needsSetup && incomplete && <p className="text-destructive">{t("dispatchIncomplete")}</p>}
          {needsSetup && <p>{t("setupHint")} <Button type="button" size="xs" variant="link" onClick={() => { dismiss(); onSetup(); }}>{t("setup")}</Button></p>}
        </div>
        {(stale || error) && <p role="alert" className="text-destructive">{stale ? t("stale") : error}</p>}
        <DialogFooter>
          {!task.current && mode === "direct" && <Button type="button" className="sm:mr-auto" size="sm" variant="ghost" disabled={writing}
            onClick={() => setAdvanced(true)}>{t("dispatchAdvanced")}</Button>}
          <Button type="button" variant="outline" disabled={writing} onClick={dismiss}>{t("back")}</Button>
          <Button type="submit" disabled={disabled}><Play />{writing ? t("saving") : mode === "plan" ? t("openPlanner") : grouped ? t("subtree.start", { count }) : mode === "goal" ? t("startGoal") : t("dispatchConfirm", { count })}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
