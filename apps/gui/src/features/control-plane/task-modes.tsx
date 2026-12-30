import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ListChecks, Play, Target } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { gatewayRequest, newGatewayRequestId } from "@/gateway";
import { openAcpSessionTab, useAcpSelector, type SessionDetail } from "@/features/acp";
import { activeGoal, date, goalTurns, pendingPlan, taskStatus, type Task, type ExecutionPolicy } from "./model";
import { useTaskWriter, useWorkSnapshot } from "./work-snapshot";
import { ReportBody } from "./work-report";
import { SubtreePanel } from "./subtree-goal";
import { ComposerGoal, composerGoal } from "./composer-goal";

const modes = ["direct", "plan", "goal"] as const;
const modeIcons = { direct: Play, plan: ListChecks, goal: Target };
export type ExecutionMode = typeof modes[number];

export function defaultGoal(task: Pick<Task, "title" | "description">): ExecutionPolicy {
  return {
    mode: "goal", objective: task.title, done_when: task.description || "", required_paths: [],
    limits: { max_turns: 5, window_minutes: 30, max_stalled_turns: 2 },
  };
}

export function ModeSelector({ value, onChange, disabled, allowPlan = true }: {
  value: ExecutionMode; onChange: (value: ExecutionMode) => void; disabled?: boolean; allowPlan?: boolean;
}) {
  const { t } = useTranslation("work");
  return <div role="group" aria-label={t("executionModes")} className="flex rounded-lg border bg-muted/40 p-1 gap-1">
    {modes.filter(m => allowPlan || m !== "plan").map(m => {
      const Icon = modeIcons[m];
      return <Button key={m} variant="ghost" size="sm" type="button" aria-pressed={m === value}
        data-work-mode={m} className="min-w-0 flex-1 px-1 text-xs aria-pressed:bg-current/10"
        disabled={disabled} onClick={() => onChange(m)} data-testid={"mode-" + m}>
        <Icon className="size-3.5" />{t(m === "direct" ? "dispatchOnce" : "modes." + m)}
      </Button>;
    })}
  </div>;
}

function PersistentSwitch({ checked, onChange, disabled, standalone }: {
  checked: boolean; onChange: (value: boolean) => void; disabled?: boolean; standalone?: boolean;
}) {
  const { t } = useTranslation("work");
  return <label data-composer-popover="" data-work-mode="goal" title={t(standalone ? "persistentSessionHint" : "persistentGoalHint")}
    className="inline-flex h-7 w-fit shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs hover:bg-current/10">
    <Switch size="sm" checked={checked} disabled={disabled} onCheckedChange={onChange}
      className="after:inset-x-0 data-checked:bg-current" data-testid="goal-persistent" aria-label={t("persistentGoal")} />
    <span className="@max-[18rem]/toolbar:sr-only">{t("persistentGoal")}</span>
  </label>;
}

export function GoalFields({ value, onChange, grouped }: { value: ExecutionPolicy; onChange: (p: ExecutionPolicy) => void; grouped?: boolean }) {
  const { t } = useTranslation("work");
  const [paths, setPaths] = useState(value.required_paths.join("\n"));
  const limits = <div className="grid grid-cols-3 gap-3">
      {(["max_turns", "window_minutes", "max_stalled_turns"] as const).map((key, i) => <label key={key}>
        {t("limits." + key)}
        <Input type="number" name={key} min={1} required max={[50, 1440, 10][i]} value={value.limits[key] || ""}
          onChange={e => onChange({ ...value, limits: { ...value.limits, [key]: Number(e.target.value) } })} />
      </label>)}
    </div>;
  return <div className="grid min-w-0 gap-3 text-sm" data-testid="goal-fields">
    <label>{t("goalObjective")}<Input required maxLength={2000} value={value.objective}
      onChange={e => onChange({ ...value, objective: e.target.value })} /></label>
    <label>{t(grouped ? "subtree.criteria" : "goalCriteria")}<Textarea name="done_when" required rows={grouped ? 2 : 3} maxLength={2000}
      placeholder={t("goalCriteriaHint")} value={value.done_when} onChange={e => onChange({ ...value, done_when: e.target.value })} /></label>
    <div className="flex items-center gap-2">
      <PersistentSwitch checked={!!value.persistent} onChange={checked => onChange({ ...value, persistent: checked || undefined })} />
      <p className="work-note">{t("persistentGoalHint")}</p>
    </div>
    {grouped ? <details><summary>{t("subtree.local", { turns: value.limits.max_turns, minutes: value.limits.window_minutes })}</summary>{limits}</details> : limits}
    {!grouped && <details><summary>{t("goalPaths")}</summary>
      <Textarea rows={2} value={paths} placeholder={t("goalPathsHint")} onChange={e => {
        setPaths(e.target.value);
        onChange({ ...value, required_paths: e.target.value.split("\n").map(p => p.trim()).filter(Boolean) });
      }} />
    </details>}
    {!grouped && !value.persistent && <p className="work-note">{t("goalHint")}</p>}
  </div>;
}

type Props = {
  task: Task;
  sessionId?: string;
  harnessId?: string;
  dismiss: () => void;
};

// The saved assignment belongs to Goal. Direct and Plan suspend it across
// messages. Only sending in Goal can adopt a specific pending proposal.
export function useComposerModes({ scope, task, session, projectId, onError }: {
  scope: string;
  task?: Task;
  session: SessionDetail;
  projectId?: string;
  onError: (cause: unknown) => void;
}) {
  const { t } = useTranslation("work");
  const { refresh } = useWorkSnapshot(task?.project_id ?? "", !!task);
  const { write, writing } = useTaskWriter(task ? refresh : async () => {});
  const [choice, setChoice] = useState<{ scope: string; mode: ExecutionMode; revision?: number }>();
  useEffect(() => setChoice(undefined), [scope]);
  const plan = task && pendingPlan(task) ? task.plan : undefined;
  const run = task?.current;
  const active = task && run?.binding?.session_id === session.id && activeGoal(task);
  const live = session.session_goal;
  const driving = live && !live.reason;
  // An unbound draft may acquire its first task. Never carry auto-approval
  // across a subsequent task switch, attempt change or completed Goal.
  const [armed, setArmed] = useState<{ session: string; scope?: string }>();
  const draft = armed?.session === session.id && (!armed.scope || armed.scope === scope);
  const persistent = active ? !!run?.execution_policy?.persistent : driving ? !!live.persistent : draft;
  useEffect(() => {
    if (!armed) return;
    if (active || driving || !draft) setArmed(undefined);
    else if (!armed.scope && session.work_context) setArmed({ ...armed, scope });
  }, [scope, active, driving, armed, draft, session.work_context]);
  const selected = choice?.scope === scope && (choice.mode !== "goal" || !plan || plan.revision === choice.revision)
    ? choice.mode : undefined;
  const mode = selected ?? (plan ? "plan" : session.work_context || driving ? "goal" : "direct");
  const Icon = modeIcons[mode];
  const progress = mode === "goal" && composerGoal(session, task);
  const goalProgress = progress && <ComposerGoal key={progress.firstTurn} progress={progress} session={session} />;
  const label = t("modes." + mode);
  const controlSession = (action: "persistent" | "stop") =>
    write("POST", "/acp/sessions/" + encodeURIComponent(session.id) + "/goal/" + live!.id + "/" + action, {});
  const setPersistent = async (value: boolean) => {
    if (writing) return;
    try {
      if (active && task && run?.goal) {
        await write("POST", "/tasks/" + task.id + "/runs/" + run.id + "/control",
          { version: task.version, generation: run.goal.generation, action: value ? "enable_persistent" : "takeover" });
      } else if (driving) {
        await controlSession(value ? "persistent" : "stop");
      } else {
        setArmed(value ? { session: session.id, scope: session.work_context ? scope : undefined } : undefined);
      }
    } catch (cause) { onError(cause); }
  };
  const persistentControl = <PersistentSwitch checked={persistent} onChange={value => void setPersistent(value)}
    disabled={writing} standalone={!projectId && !session.work_context} />;
  const select = async (next: ExecutionMode | null) => {
    if (!next || writing) return;
    try {
      if (next !== "goal" && driving) {
        await controlSession("stop");
      }
      if (next !== "goal" && task && active && run?.goal) {
        await write("POST", "/tasks/" + task.id + "/runs/" + run.id + "/control",
          { version: task.version, generation: run.goal.generation, action: "takeover" });
      }
      if (next !== "goal") setArmed(undefined);
      setChoice({ scope, mode: next, revision: plan?.revision });
    } catch (cause) { onError(cause); }
  };
  const prepare = async () => {
    if (mode !== "goal") return;
    if (!task || !plan) return task;
    if (plan.status === "generating" || plan.revision !== choice?.revision) throw new Error(t("pendingPlanHint"));
    return await write("POST", "/tasks/" + task.id + "/plans/" + plan.revision + "/decide",
      { version: task.version, action: plan.status === "draft" ? "save" : "discard" }) as Task;
  };
  const placeholder = mode === "plan" ? t("composerPlanPrompt")
    : mode === "goal" ? t(projectId && !session.work_context ? "composerNewTaskPrompt" : "composerGoalPrompt") : undefined;
  const adopting = mode === "goal" && plan?.status === "draft";
  const hint = adopting ? t("composerUsePlan", { revision: plan.revision })
    : mode === "goal" && draft && (session.work_context || projectId) ? t("persistentApproval") : undefined;
  const trigger = <Select<ExecutionMode> value={mode} onValueChange={value => void select(value)} disabled={writing} modal={false}>
    <SelectTrigger size="sm" data-testid="composer-execution" data-composer-popover="" data-work-mode={mode}
      aria-label={t("executionModes") + " · " + label} title={t("executionModes") + " · " + label}
      className="shrink-0 gap-1 rounded-md border-0 bg-transparent px-1.5 text-xs hover:bg-current/10 dark:bg-transparent dark:hover:bg-current/10 [&_svg]:size-3.5">
      <Icon className="size-3.5" /><span className="@max-[20rem]/toolbar:sr-only">{label}</span>
    </SelectTrigger>
    <SelectContent data-composer-popover="" data-testid="composer-modes" className="w-32 min-w-32" align="start" side="top" alignItemWithTrigger={false}>
      {modes.map(value => {
        const ItemIcon = modeIcons[value];
        return <SelectItem key={value} value={value} data-work-mode={value} data-testid={"mode-" + value} className="py-1.5 text-xs">
          <ItemIcon className="size-3.5" />{t("modes." + value)}
        </SelectItem>;
      })}
    </SelectContent>
  </Select>;
  return { mode, trigger, persistent, persistentControl, placeholder, hint, goalProgress, writing, prepare, select };
}

type PlanDetail = { markdown: string; instruction: string; materials: string };
type Post = (path: string, body: object, close?: boolean) => Promise<void>;

export function ExecutionDialog({ task: initial, dismiss, sessionId, harnessId }: Props) {
  const { t } = useTranslation("work");
  const { snapshot, refresh } = useWorkSnapshot(initial.project_id, true);
  const { write, writing } = useTaskWriter(refresh);
  const latest = snapshot?.tasks.find(item => item.id === initial.id);
  const task = latest ?? initial;
  const [error, setError] = useState("");
  const plan = task.plan;
  const run = task.current;
  const locked = !!snapshot && (!latest || !!latest.archived_by);
  const post: Post = async (path, body, close = true) => {
    if (locked || writing) return;
    setError("");
    try {
      await write("POST", "/tasks/" + task.id + path, { ...body, version: task.version });
      if (close) dismiss();
    } catch (cause) {
      setError(String(cause));
    }
  };
  const showExecution = !!run && run.status !== "awaiting_claim";
  const sharedRoot = task.subtree_goal ? task : run?.subtree
    ? snapshot?.tasks.find(node => node.id === run.dispatch_root_id && node.subtree_goal?.id === run.subtree?.id) : undefined;
  return <Dialog open onOpenChange={open => { if (!open && !writing) dismiss(); }}>
    <DialogContent className="sm:max-w-xl max-h-[88dvh] overflow-y-auto grid-cols-[minmax(0,1fr)]" showCloseButton={!writing}>
      <DialogHeader>
        <DialogTitle>{t("executionModes")}</DialogTitle>
        <p className="truncate text-sm text-muted-foreground" title={task.title}>{task.title}</p>
      </DialogHeader>
      <fieldset className="work-form" disabled={writing || locked}>
        {sharedRoot?.subtree_goal && !pendingPlan(task) && <SubtreePanel key={sharedRoot.subtree_goal.id} root={sharedRoot} tasks={snapshot?.tasks ?? [task]}
          control={async body => {
            if (writing || locked) return;
            setError("");
            try {
              await write("POST", "/tasks/" + sharedRoot.id + "/subtree-goal/control", body);
            } catch (cause) { setError(String(cause)); }
          }} />}
        {showExecution && run.goal && !["queued", "preparing"].includes(run.status) && <GoalPanel task={task} post={post} />}
        {(plan || !showExecution && !sharedRoot?.subtree_goal) && <PlanPanel
          key={[task.id, plan?.revision, plan?.status].join("/")} task={task} post={post}
          harnessId={harnessId ?? plan?.harness_id} sessionId={sessionId ?? plan?.session_id ?? undefined} />}
        {(locked || error) && <p className="text-destructive text-sm" role="alert">{locked ? t("stale") : error}</p>}
      </fieldset>
    </DialogContent>
  </Dialog>;
}

function PlanPanel({ task, harnessId, sessionId, post }: Pick<Props, "harnessId" | "sessionId"> & { task: Task; post: Post }) {
  const { t } = useTranslation("work");
  const plan = task.plan;
  const harness = useAcpSelector(s => s.harnesses.find(h => h.id === (plan?.harness_id ?? harnessId))?.name);
  const session = useAcpSelector(s => s.sessions.find(item => item.id === (plan?.session_id ?? sessionId))?.title);
  const [revision, setRevision] = useState(plan?.revision ?? 0);
  const [detail, setDetail] = useState<PlanDetail>();
  const [error, setError] = useState("");
  const [instruction, setInstruction] = useState("");
  const [materials, setMaterials] = useState("");
  const [markdown, setMarkdown] = useState("");
  const [editing, setEditing] = useState(false);
  const [children, setChildren] = useState("");
  const [ordered, setOrdered] = useState(false);
  const [goal, setGoal] = useState(() => defaultGoal(task));
  const [byGoal, setByGoal] = useState(false);
  const generating = plan?.status === "generating";
  const current = plan?.revision === revision;
  const draft = plan?.status === "draft" && current;
  const titles = children.split("\n").map(title => title.trim()).filter(Boolean);
  useEffect(() => {
    if (!revision || generating) return;
    const controller = new AbortController();
    setError("");
    setDetail(undefined);
    void gatewayRequest("GET", "/tasks/" + task.id + "/plans/" + revision, undefined, { signal: controller.signal })
      .then((data: PlanDetail) => {
        if (controller.signal.aborted) return;
        setDetail(data);
        setMarkdown(data.markdown);
        setMaterials(data.materials);
      }).catch(cause => { if (!controller.signal.aborted) setError(String(cause)); });
    return () => controller.abort();
  }, [task.id, revision, generating]);
  function request(manual: boolean) {
    return post("/plans", {
      request_id: newGatewayRequestId(), harness_id: harnessId, session_id: sessionId,
      instruction, materials, markdown: manual ? markdown : undefined,
    }, false);
  }
  function decide(action: "save" | "discard" | "execute") {
    return post("/plans/" + revision + "/decide", {
      action, children: action === "save" ? titles.map(title => ({ title, ordered })) : [],
      execution_policy: action === "execute" && byGoal ? goal : undefined,
    });
  }
  return <>
    <div className="flex items-center justify-between gap-3">
      <strong className="text-sm"><span data-work-mode="plan">{t("modes.plan")}</span>{plan && " · " + t("planState." + plan.status)}</strong>
      {plan && <select className="max-w-28" aria-label={t("planVersion")} disabled={generating || editing}
        value={revision} onChange={e => setRevision(Number(e.target.value))}>
        {Array.from({ length: plan.revision }, (_, i) => <option key={i} value={i + 1}>v{i + 1}</option>)}
      </select>}
    </div>
    {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
    <p className="work-note">{harness ?? harnessId} · {session ?? (plan?.session_id || sessionId ? t("sessionUnavailable") : t("planNewSession"))}</p>
    {current && plan?.error && <p role="alert" className="work-note">{t(plan.error === "scope_changed" ? "planScopeChanged" : "planFailedHint")}</p>}
    {detail?.instruction && <p className="work-note">{detail.instruction}</p>}
    {!editing && detail?.markdown && <div className="max-h-[36dvh] overflow-auto rounded-lg border bg-muted/20 p-3 text-sm">
      <ReportBody workspaceId={task.input.workspace_id} text={detail.markdown} />
    </div>}
    {!task.current && (!plan || current) && <>
      {!generating && (!plan || detail) && <>
        <p className="work-note">{t("planMaterialHint")}</p>
        {editing ? <label>{t("planMarkdown")}<Textarea rows={7} value={markdown} onChange={e => setMarkdown(e.target.value)} /></label> :
          <label>{t("planInstruction")}<Textarea name="instruction" value={instruction} rows={2} onChange={e => setInstruction(e.target.value)} /></label>}
        <details><summary>{t("planMaterials")}</summary>
          <Textarea value={materials} rows={4} onChange={e => setMaterials(e.target.value)} /></details>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setEditing(!editing)}>{t(editing ? "back" : "editPlan")}</Button>
          <Button variant={draft ? "outline" : "default"} size="sm" disabled={!harnessId || editing && !markdown.trim()}
            onClick={() => void request(editing)}>{t(editing ? "saveDraft" : plan ? "regeneratePlan" : "generatePlan")}</Button>
        </div>
        {draft && !editing && <form className="work-form border-t pt-3" onSubmit={event => { event.preventDefault(); void decide("execute"); }}>
          <details><summary>{t("planChildren")}</summary>
            <Textarea placeholder={t("planChildrenHint")} value={children} onChange={e => setChildren(e.target.value)} />
            <label className="work-check"><input type="checkbox" checked={ordered} onChange={e => setOrdered(e.target.checked)} />{t("ordered")}</label>
          </details>
          {!titles.length && <>
            <ModeSelector value={byGoal ? "goal" : "direct"} allowPlan={false} onChange={m => setByGoal(m === "goal")} />
            {byGoal && <GoalFields value={goal} onChange={setGoal} />}
          </>}
          <div className="flex flex-wrap gap-2 justify-end">
            <Button type="button" variant="outline" onClick={() => void decide("save")}>{titles.length ? t("saveChildren", { count: titles.length }) : t("approveSave")}</Button>
            {!titles.length && <Button type="submit" disabled={byGoal && !goal.done_when.trim()}>{t(byGoal ? "approveGoal" : "approveDirect")}</Button>}
          </div>
        </form>}
      </>}
      {pendingPlan(task) && <Button variant="ghost" size="sm" onClick={() => void decide("discard")}>{t("discardPlan")}</Button>}
    </>}
  </>;
}

function GoalPanel({ task, post }: { task: Task; post: Post }) {
  const { t } = useTranslation("work");
  const run = task.current!;
  const goal = run.goal!;
  const policy = run.execution_policy!;
  const [guidance, setGuidance] = useState("");
  const [confirm, setConfirm] = useState(false);
  const waiting = run.status === "driving" && ["paused", "waiting_user"].includes(goal.phase);
  const recheck = run.status === "succeeded" && !run.review && !!run.candidate_turn_id
    && run.candidate_turn_id === run.binding?.turn_id;
  const scopeChange = goal.reason === "scope_changed";
  const addTurns = goalTurns(run) >= policy.limits.max_turns + goal.extra_turns ? 2 : 0;
  const addTime = goal.reason === "time_limit" || goal.deadline <= Date.now() ? 15 : 0;
  const control = (action: string) => post("/runs/" + run.id + "/control", {
    action, generation: goal.generation, guidance, confirm_scope: confirm, add_turns: addTurns, add_minutes: addTime,
  });
  return <>
    <div className="grid gap-2 rounded-lg border bg-muted/20 p-3 text-sm">
      <strong><span data-work-mode="goal">{t("modes.goal")}{policy.persistent && " · " + t("persistentGoal")}</span> · {goalTurns(run)}/{policy.limits.max_turns + goal.extra_turns} · {t("status." + taskStatus(task))}</strong>
      <p>{policy.done_when}</p>
      {!!goal.deadline && <small className="text-muted-foreground">{t("goalDeadline")} · {date(goal.deadline)}</small>}
      {goal.reason && goal.phase !== "waiting_user" && <p role="status" className="text-amber-600 dark:text-amber-400">{t("reason." + goal.reason, { defaultValue: goal.reason })}</p>}
    </div>
    {goal.checks.map((check, i) => <details key={i} open={i === goal.checks.length - 1}>
      <summary className="text-sm">{t("goalCheck")} {i + 1} · {t("verdict." + check.verdict)}</summary>
      <p className="text-sm">{check.reason}</p>
      {check.evidence && <blockquote className="work-note whitespace-pre-wrap">{check.evidence}</blockquote>}
      {check.next_step && <p className="work-note">{check.next_step}</p>}
      {check.audit_session_id && <button type="button" className="work-link" onClick={() => openAcpSessionTab(check.audit_session_id!)}>{t("openAuditBranch")}</button>}
    </details>)}
    {(activeGoal(task) || recheck) && <>
      {(waiting || recheck) && <>
        <label>{t("goalGuidance")}<Textarea value={guidance} onChange={e => setGuidance(e.target.value)} /></label>
        {scopeChange && !policy.plan_revision && <label className="work-check">
          <input type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} />{t("confirmScope")}
        </label>}
      </>}
      <div className="flex flex-wrap justify-end gap-2">
        {!recheck && <Button variant="ghost" className="text-destructive" onClick={() => void post("/runs/" + run.id + "/cancel", {})}>{t("cancelRun")}</Button>}
        {!recheck && <Button variant="outline" onClick={() => void control("takeover")}>{t("goalTakeover")}</Button>}
        {waiting && <Button variant="outline" onClick={() => void control("submit")}>{t("goalSubmit")}</Button>}
        {waiting || recheck ? <Button disabled={scopeChange && !confirm} onClick={() => void control("resume")}>
          {t(recheck ? "goalRecheck" : "goalResume")}{!!addTurns && " +2 " + t("goalRounds")}{!!addTime && " +15 min"}
        </Button> : <Button disabled={goal.phase === "paused"} onClick={() => void control("pause")}>{t("goalPause")}</Button>}
      </div>
    </>}
  </>;
}
