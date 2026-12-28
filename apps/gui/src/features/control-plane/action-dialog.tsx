import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { newGatewayRequestId } from "@/gateway";
import { setProjectWorkLink, useProjectIndex } from "@/app/workbench/workbench-store";
import { Target } from "lucide-react";
import { GoalFields, type GoalDraft } from "./goal-fields";
import { CheckpointView } from "./details";
import { fields, runPath, type Action, type Data, type Navigate, type Write } from "./model";

type Props = {
  projectId?: string;
  action: Action;
  data: Data;
  dismiss: () => void;
  navigate: Navigate;
  write: Write;
  writing: boolean;
  onSetup: () => void;
};

const lines = (value: string) => value.split("\n").map(line => line.trim()).filter(Boolean);

export function ActionDialog({ projectId, action, data, dismiss, write, navigate, writing, onSetup }: Props) {
  const { t } = useTranslation("work");
  const { kind } = action;
  // Hold the reviewed revision while the list is refreshed in the background.
  const goal = "goal" in action ? action.goal : undefined;
  const task = "task" in action ? action.task : undefined;
  const criterion = "criterion" in action ? action.criterion : undefined;
  const [id] = useState(newGatewayRequestId);
  const [draft, setDraft] = useState<GoalDraft>(() => ({
    objective: "", criteria: kind === "newGoal" ? [{ id: newGatewayRequestId(), description: "" }] : [],
  }));
  const criteria = draft.criteria.map(row => ({ ...row, description: row.description.trim() })).filter(row => row.description);
  const incomplete = kind === "newGoal" && (!draft.objective.trim() || !criteria.length);
  const [error, setError] = useState("");
  const [goalId, setGoalId] = useState(goal?.id ?? "");
  const project = useProjectIndex().projects.find(p => p.id === projectId);
  const [selectedWorkspace, setWorkspaceId] = useState(task?.input.workspace_id ?? "");
  const workspaceId = kind === "newTask" && project ? project.workspaceId : selectedWorkspace;
  const [harnessId, setHarnessId] = useState("");
  const [scheduled, setScheduled] = useState(false);
  const [source, setSource] = useState("");
  const activeGoals = data.goals.filter(g => g.status === "active");
  const selectedGoal = activeGoals.find(g => g.id === goalId);
  const workspaces = data.workspaces.filter(w => !w.archived && (kind !== "newTask" || !project || w.id === project.workspaceId));
  const workspace = workspaces.find(w => w.id === workspaceId);
  const harnesses = data.harnesses.filter(h => h.enabled && (kind !== "continue" ||
    h.id === task?.input.harness_id || task?.input.allowed_harness_ids.includes(h.id)));
  const harness = harnesses.find(h => h.id === harnessId);
  const needsSetup = (kind === "newTask" || kind === "continue") && (!harnesses.length || !workspaces.length || kind === "continue" && !workspace);
  const sources = data.tasks.filter(a => a.input.goal_id === goal?.id && a.status === "accepted" && a.current.review?.evidence);
  const evidence = sources.find(a => a.current.id === source);
  const goalCommand = goal && kind !== "newTask";
  const review = kind === "accept" || kind === "return";
  const stale = goalCommand && data.goals.find(g => g.id === goal.id)?.version !== goal.version
    || task && data.tasks.find(a => a.id === task.id)?.version !== task.version;
  const title = kind === "newTask" && scheduled ? "schedule" : kind;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writing || stale || incomplete) return;
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? "").trim();
    setError("");
    try {
      if (kind === "newGoal") {
        await write("PUT", "/goals/" + id, { objective: text("objective"), constraints: lines(text("constraints")), criteria });
        if (projectId) setProjectWorkLink(projectId, "goalIds", id, true);
        navigate("goals", id);
      } else if (kind === "newTask") {
        const at = scheduled ? new Date(text("time")).getTime() : null;
        if (at !== null && (!Number.isFinite(at) || at <= Date.now())) throw new Error(t("future"));
        if (!harness || !workspace || goalId && !selectedGoal) throw new Error(t("chooseValid"));
        await write("PUT", "/tasks/" + id, {
          objective: text("objective"), workspace_id: workspace.id, harness_id: harness.id, goal_id: goalId || null,
          scheduled_at: at, allowed_harness_ids: form.getAll("allowed"),
        });
        if (projectId && !goalId) setProjectWorkLink(projectId, "taskIds", id, true);
        navigate("tasks", id);
      } else if (goal) {
        let command: object = { kind };
        if (kind === "revise") command = { kind, criterion_id: criterion?.id, description: text("description") };
        if (kind === "verify") {
          if (!evidence) throw new Error(t("needAccepted"));
          command = { kind: "accept", criterion_id: criterion?.id, task_id: evidence.id, run_id: source, note: text("note") };
        }
        await write("POST", `/goals/${goal.id}/actions`, { version: goal.version, reviewer: text("reviewer"), action: command });
      } else if (task) {
        const version = task.version;
        const path = runPath(task);
        if (review) {
          // Indentation and trailing newlines are part of the evidence digest.
          const evidence = kind === "accept" ? String(form.get("evidence") ?? "") : null;
          if (evidence !== null && !evidence.trim()) throw new Error(t("emptyEvidence"));
          const original = task.current.result?.assistant_text;
          await write("POST", path + "/review", { version, reviewer: text("reviewer"), decision: kind, note: text("note"),
            evidence: original?.replace(/\r\n?/g, "\n") === evidence ? original : evidence });
        } else if (kind === "checkpoint") {
          const checkpoint = Object.fromEntries(fields.map(key => [key, lines(text(key))]));
          await write("PUT", path + "/checkpoint", { version, checkpoint });
        } else if (kind === "continue") {
          if (!harness || !workspace) throw new Error(t("chooseValid"));
          await write("POST", path + "/continue", { version, harness_id: harness.id,
            confirmed_workspace_id: workspace.id, confirm_share: form.has("share") });
        } else if (kind === "reconcile") {
          await write("POST", path + "/reconcile", { confirmed_stopped: form.has("stopped"), note: text("note") });
        } else {
          const endpoint = kind === "cancelRun" ? "cancel" : kind;
          await write("POST", path + "/" + endpoint, kind === "confirm" ? { version } : undefined);
        }
        navigate("tasks", task.id);
      }
      dismiss();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !writing) dismiss(); }}>
    <DialogContent className={kind === "newGoal" ? "sm:max-w-xl" : "sm:max-w-lg"} showCloseButton={!writing}>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          {kind === "newGoal" && <Target className="size-5 text-primary" />}{t(title)}
        </DialogTitle>
      </DialogHeader>
      <form className="work-form" onSubmit={submit}>
        {task && <p className="work-subject">{task.input.objective}</p>}
        {goalCommand && <p className="work-subject">{criterion?.description ?? goal.original.objective}</p>}
        {kind === "newGoal" && <GoalFields draft={draft} update={setDraft} />}
        {kind === "newTask" && <>
          <label>{t("taskObjective")}<Textarea autoFocus required name="objective" placeholder={t("taskExample")} /></label>
          <label>{t("goal")}<select value={goalId} onChange={e => setGoalId(e.target.value)}>
            <option value="">{t("standalone")}</option>
            {activeGoals.map(g => <option key={g.id} value={g.id}>{g.original.objective}</option>)}
          </select></label>
          {!!selectedGoal?.original.constraints.length && <p className="work-note">{selectedGoal.original.constraints.join("\n")}</p>}
          <label>{t("workspace")}<select value={workspaceId ?? ""} disabled={Boolean(project)} required onChange={e => {
            setWorkspaceId(e.target.value);
            const preferred = workspaces.find(w => w.id === e.target.value)?.default_harness_id;
            if (!harnessId && harnesses.some(h => h.id === preferred)) setHarnessId(preferred!);
          }}>
            <option value="">{t("choose")}</option>
            {workspaces.map(w => <option value={w.id} key={w.id}>{w.name}</option>)}
          </select></label>
        </>}
        {(kind === "newTask" || kind === "continue") && <>
          <label>{t("harness")}<select value={harnessId} required onChange={e => setHarnessId(e.target.value)}>
            <option value="">{t("choose")}</option>
            {harnesses.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
          </select></label>
          {needsSetup && <div className="work-note">{t("setupHint")} <Button size="xs" variant="link" onClick={() => {dismiss(); onSetup();}}>{t("setup")}</Button></div>}
        </>}
        {kind === "newTask" && <>
          {harnesses.length > 1 && <details>
            <summary>{t("alternates")}</summary>
            <p className="work-note">{t("alternateHint")}</p>
            {harnesses.filter(h => h.id !== harnessId).map(h => <label className="work-check" key={h.id}><input type="checkbox" name="allowed" value={h.id} />{h.name}</label>)}
          </details>}
          <label className="work-check"><input type="checkbox" checked={scheduled} onChange={e => setScheduled(e.target.checked)} />{t("scheduleOnce")}</label>
          {scheduled && <label>{t("localTime")} · {Intl.DateTimeFormat().resolvedOptions().timeZone}<Input name="time" type="datetime-local" required /></label>}
        </>}
        {kind === "revise" && <><label>{t("description")}<Textarea name="description" required defaultValue={criterion?.description} /></label><p className="work-note">{t("reviseHint")}</p></>}
        {kind === "verify" && <>
          <label>{t("source")}<select required value={source} onChange={e => setSource(e.target.value)}>
            <option value="">{t("choose")}</option>
            {sources.map(a => <option key={a.id} value={a.current.id}>{a.input.objective} · #{a.current.attempt}</option>)}
          </select></label>
          {!sources.length && <p className="work-note">{t("needAccepted")}</p>}
          {evidence && <div className="work-output">{evidence.current.review?.evidence}</div>}
        </>}
        {kind === "accept" && <label>{t("evidence")}<Textarea required name="evidence" defaultValue={task?.current.result?.assistant_text} /></label>}
        {(review || goalCommand) && <label>{t("reviewer")}<Input required name="reviewer" autoComplete="off" /></label>}
        {(review || kind === "verify" || kind === "reconcile") && <label>{t(kind === "return" ? "feedback" : "note")}<Textarea required name="note" /></label>}
        {kind === "reconcile" && <label className="work-check"><input type="checkbox" name="stopped" required />{t("stopped")}</label>}
        {kind === "checkpoint" && <>
          <p className="work-note">{t("checkpointInfo")}</p>
          {fields.map(key => <label key={key}>{t(key)}<Textarea name={key} defaultValue={(task?.current.checkpoint ?? task?.current.context)?.[key]?.join("\n")} /></label>)}
        </>}
        {kind === "continue" && task && <>
          <div className="work-panel">
            <b>{t("scope")}</b>
            <p>{workspace?.name} · {workspace?.remote_root_path || workspace?.root_path}</p>
            {workspace?.mounts?.map(m => <p key={m.path}>{m.path} · {m.access}</p>)}
            {task.goal_constraints.map((line, index) => <p key={index}>{line}</p>)}
            {task.current.checkpoint && <CheckpointView value={task.current.checkpoint} />}
          </div>
          <p className="work-note">{t("scopeHint")}</p>
          {harness && <label key={harness.id} className="work-check"><input type="checkbox" name="share" required />{t("share", { name: harness.name })}</label>}
        </>}
        {["cancelRun","close","pause","resume","retry","confirm"].includes(kind) && <p className="work-note">{t("confirmText." + kind)}</p>}
        {(stale || error) && <p role="alert" className="text-destructive">{stale ? t("stale") : error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={writing} onClick={dismiss}>{t(kind === "newGoal" ? "cancelGoal" : "back")}</Button>
          <Button type="submit" variant={kind === "cancelRun" ? "destructive" : "default"} disabled={incomplete || writing || !!stale || needsSetup || kind === "verify" && !evidence}>{t(writing ? "saving" : title)}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
