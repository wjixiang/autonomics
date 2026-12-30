import { useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { openAcpHarnessesTab, resolveDefaultHarness, useAcpSelector, useAcpWorkspaces } from "@/features/acp";
import { ExecutionDialog } from "./task-modes";
import { ReviewDialog } from "./review-dialog";
import { TaskHarnessPicker } from "./task-harness-picker";
import { DispatchDialog } from "./dispatch-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { newGatewayRequestId } from "@/gateway";
import { useProjectIndex } from "@/app/workbench/workbench-store";
import { CheckpointView } from "./run-record";
import { fields, taskIndex, taskOptionLabel, type Action, type Data, type Navigate, type Task, type Write } from "./model";
import { useTaskWriter, useWorkSnapshot } from "./work-snapshot";
import { ReportEditorId } from "./work-report";

export type DialogContext = {
  data: Data;
  invalidated?: boolean;
  dismiss: () => void;
  navigate: Navigate;
  write: Write;
  writing: boolean;
};

type Props = DialogContext & {
  projectId?: string;
  action: Action;
  onSetup: () => void;
};

const lines = (value: string) => value.split("\n").map(line => line.trim()).filter(Boolean);

export type TaskAcceptance = { kind: "audit" | "complete"; task: Task; turnId?: string };

/** Keep the selected revision pinned while the session and task tree continue to update. */
export function TaskAcceptanceDialog({ action, sourceEditorId, invalidated, dismiss }: {
  action: TaskAcceptance;
  sourceEditorId?: string;
  invalidated: boolean;
  dismiss: () => void;
}) {
  const { t } = useTranslation("work");
  const { task, kind, turnId } = action;
  const { snapshot, refresh } = useWorkSnapshot(task.project_id, true);
  const writer = useTaskWriter(refresh);
  const harnesses = useAcpSelector(s => s.harnesses);
  const { workspaces } = useAcpWorkspaces();
  const context: DialogContext = {
    ...writer, dismiss, invalidated,
    data: { tasks: snapshot?.tasks ?? [], harnesses, workspaces: workspaces ?? [] },
    navigate: () => toast.success(t(kind === "audit" ? "auditSaved" : "status.done")),
  };
  return <ReportEditorId.Provider value={sourceEditorId}>
    {kind === "audit"
      ? <ReviewDialog {...context} task={task} initialDecision="accept" initialTurnId={turnId} />
      : <TaskActionDialog {...context} action={action} projectId={task.project_id} onSetup={openAcpHarnessesTab} />}
  </ReportEditorId.Provider>;
}

export function ActionDialog(props: Props) {
  const { action } = props;
  if (action.kind === "executionModes") return <ExecutionDialog task={action.task} dismiss={props.dismiss} />;
  if (action.kind === "audit") {
    return <ReviewDialog {...props} task={action.task} />;
  }
  if (action.kind === "start") {
    return <DispatchDialog {...props} task={action.task} classic={<TaskActionDialog {...props} />} />;
  }
  return <TaskActionDialog {...props} />;
}

function TaskActionDialog({ projectId, action, data, dismiss, write, navigate, writing, onSetup, invalidated }: Props) {
  const { t } = useTranslation("work");
  const { kind } = action;
  // Hold the reviewed revision while the list is refreshed in the background.
  const tree = useMemo(() => taskIndex(data.tasks, kind === "restore"), [data.tasks, kind]);
  const task = "task" in action ? action.task : undefined;
  const deleting = kind === "deleteTask";
  const creating = kind === "newTask";
  const launching = creating || kind === "start";
  const [children] = useState(() => deleting && task ? tree.descendants(task) : []);
  const [id] = useState(newGatewayRequestId);
  const [error, setError] = useState("");
  const project = useProjectIndex().projects.find(p => p.id === projectId);
  const workspaceId = task?.input.workspace_id ?? project?.workspaceId;
  const workspace = data.workspaces.find(w => !w.archived && w.id === workspaceId);
  const defaultHarnessId = useAcpSelector(s => s.defaultHarnessId);
  const [selectedHarness, setHarnessId] = useState<string>();
  const [mode, setMode] = useState(creating ? "create_only" : kind === "start" && task && !tree.ready(task) ? "ready" : "now");
  const harnesses = data.harnesses.filter(h => h.enabled && (kind !== "continue" ||
    h.id === task?.current?.harness_id || h.id === task?.input.harness_id || task?.input.allowed_harness_ids.includes(h.id)));
  const harnessId = selectedHarness ?? (launching && mode !== "claim"
    ? resolveDefaultHarness(harnesses, workspace?.default_harness_id, defaultHarnessId)?.id ?? "" : "");
  const harness = harnesses.find(h => h.id === harnessId);
  const needsHarness = kind === "continue" || launching && mode !== "create_only" && mode !== "claim";
  const missingHarness = !harness && (needsHarness || mode === "claim" && !!harnessId);
  const needsSetup = needsHarness && (!harnesses.length || !workspace);
  const [moveParentId, setMoveParentId] = useState(task?.parent_id ?? "");
  const parentId = creating ? task?.id ?? "" : moveParentId;
  const parent = tree.byId.get(parentId);
  const subject = creating ? parent : task;
  const path = subject ? [...tree.ancestors(subject), subject] : [];
  const inherited = creating || kind === "continue" ? path : path.slice(0, -1);
  const excluded = new Set(path.map(p => p.id));
  const descendantIds = new Set(task && (kind === "move" || deleting) ? tree.descendants(task).map(t => t.id) : []);
  const dependencies = tree.rows().filter(row => !excluded.has(row.task.id));
  const stale = creating ? !!parentId && (!parent || !tree.expandable(parent))
    : invalidated || deleting && (children.length !== descendantIds.size ||
      children.some(child => !descendantIds.has(child.id) || tree.byId.get(child.id)?.version !== child.version))
    || task && tree.byId.get(task.id)?.version !== task.version;
  const decision = ["archive", "restore", "complete", "pause", "resume", "cancel"].includes(kind);
  const siblings = (tree.children.get(parentId || null) ?? []).filter(node => node.id !== task?.id);
  const [depIds, setDepIds] = useState(kind === "edit" ? task?.depends_on ?? [] : []);
  const [ordered, setOrdered] = useState(!creating && !!task?.ordered);
  const preceding = ordered ? tree.predecessors(parentId || null, creating ? undefined : task?.id) : [];
  const blocker = (parent && tree.orderBlocker(parent)) ?? preceding.find(node => node.status !== "done");
  const waiting = kind === "start" && task ? !tree.ready(task) : !!blocker || depIds.some(id => tree.all.get(id)?.status !== "done");
  const executionMode = waiting && mode === "now" ? "ready" : mode;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writing || stale) return;
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? "").trim();
    const attributes = {
      title: text("title"), description: text("description"), constraints: lines(text("constraints")),
      priority: Number(text("priority")), ordered, depends_on: depIds,
    };
    setError("");
    try {
      if (launching) {
        if (creating && (!project?.workspaceId || project.archived)) throw new Error(t("bindFirst"));
        const at = mode === "schedule" ? new Date(text("time")).getTime() : null;
        if (at !== null && (!Number.isFinite(at) || at <= Date.now())) throw new Error(t("future"));
        if (missingHarness || needsSetup) throw new Error(t("chooseValid"));
        const execution = mode === "create_only" ? {} : {
          harness_id: harnessId, await_claim: mode === "claim", when_ready: executionMode === "ready", scheduled_at: at,
        };
        if (creating) {
          await write("PUT", "/tasks/" + id, {
            project_id: projectId, parent_id: parentId || null, ...attributes,
            ...execution, allowed_harness_ids: form.getAll("allowed"),
          });
          navigate("tasks", id);
        } else if (task) {
          await write("POST", "/tasks/" + task.id + "/start", { version: task.version, ...execution });
          navigate("tasks", task.id);
        }
      } else if (task && deleting) {
        await write("DELETE", "/tasks/" + task.id, {
          version: task.version, tasks: Object.fromEntries(children.map(child => [child.id, child.version])),
        });
        navigate("tasks", task.parent_id ?? undefined);
      } else if (task && (decision || kind === "edit" || kind === "move")) {
        let command: object = { kind };
        if (kind === "edit") command = { kind, ...attributes };
        if (kind === "move") {
          const position = text("sort_order");
          command = { kind, parent_id: text("parent_id") || null,
            ...(position === "retain" ? { sort_order: task.sort_order } : position === "last" ? {} : { before_id: position }) };
        }
        await write("POST", "/tasks/" + task.id + "/actions", {
          version: task.version, action: command,
        });
        navigate("tasks", kind === "archive" ? task.parent_id ?? undefined : task.id);
      } else if (task?.current) {
        const version = task.version;
        const path = "/tasks/" + task.id + "/runs/" + task.current.id;
        if (kind === "checkpoint") {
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

  const reopen = creating || kind === "move" && parentId !== task?.parent_id ? parent
    : kind === "edit" ? task : undefined;
  const title = t(kind);
  return <Dialog open onOpenChange={open => { if (!open && !writing) dismiss(); }}>
    <DialogContent className="sm:max-w-lg max-h-[90dvh] overflow-y-auto" showCloseButton={!writing}>
      <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
      <form className="work-form" onSubmit={submit}>
        {reopen?.status === "done" && <p className="work-note">{t("reopenHint")}</p>}
        {kind === "edit" && task && tree.busy(task) && <p className="work-note">{t("editRunningHint")}</p>}
        {!creating && task && kind !== "edit" && <p className="work-subject">{task.title}</p>}
        {(kind === "archive" || kind === "restore") && <p className="work-note">{t(kind === "archive" ? "archiveHint" : "restoreHint")}</p>}
        {deleting && <>
          <p>{t("deleteTaskHint", { count: children.length })}</p>
          {!!children.length && <ul className="max-h-48 list-disc overflow-auto pl-5">
            {children.map(child => <li className="break-words" key={child.id}>{child.title} · {t("status." + child.status)}</li>)}
          </ul>}
          <p className="work-note">{t("deleteKeep")}</p>
        </>}
        {(creating || kind === "edit") && <>
          <label>{t("title")}<Input autoFocus required name="title" defaultValue={creating ? "" : task?.title} /></label>
          <label>{t("taskObjective")}<Textarea name="description" defaultValue={creating ? "" : task?.description} placeholder={t("taskExample")} /></label>
          <fieldset className="work-order">
            <legend>{t("executionOrder")}</legend>
            <div>
              {[false, true].map(value => <label key={String(value)}>
                <input type="radio" name="ordered" value={String(value)} checked={ordered === value}
                  onChange={() => setOrdered(value)} />
                {t(value ? "ordered" : "unordered")}
              </label>)}
            </div>
            <p className="work-note">{t(ordered ? "orderedHint" : "unorderedHint")}</p>
            {blocker && <p className="work-order-wait">{t("waitingPrevious", { title: blocker.title })}</p>}
          </fieldset>
          <details open={kind === "edit"}>
            <summary>{t("options")}</summary>
            <div className="mt-2 grid min-w-0 gap-3">
              {inherited.flatMap(node => node.constraints).map((line, i) => <p className="work-note" key={i}>{line}</p>)}
              <label>{t("constraints")}<Textarea name="constraints" placeholder={t("optionalLines")} defaultValue={creating ? "" : task?.constraints.join("\n")} /></label>
              <label>{t("priority")}<Input name="priority" type="number" min="-2147483648" max="2147483647" defaultValue={creating ? 0 : task?.priority} /></label>
              {!!dependencies.length && <fieldset className="max-h-44 min-w-0 overflow-auto"><legend>{t("dependsOn")}</legend>
                {dependencies.map(({task: dep, depth}) => <label key={dep.id} className="work-check" style={{ paddingInlineStart: Math.min(depth, 7) * 10 }}>
                  <input type="checkbox" value={dep.id} checked={depIds.includes(dep.id)} onChange={e =>
                    setDepIds(e.target.checked ? [...depIds, dep.id] : depIds.filter(id => id !== dep.id))} />{dep.title}
                </label>)}
              </fieldset>}
            </div>
          </details>
        </>}
        {kind === "move" && task && <>
          <label>{t("parent")}
            <select name="parent_id" value={parentId} disabled={writing} onChange={event => setMoveParentId(event.target.value)}>
              <option value="">{t("root")}</option>
              {tree.rows().filter(({ task: p }) =>
                p.id !== task.id && !descendantIds.has(p.id) && (p.id === task.parent_id || tree.expandable(p)))
                .map(({ task: p, depth }) => <option key={p.id} value={p.id}>{taskOptionLabel(p, depth)}</option>)}
            </select>
          </label>
          <label>{t("order")}<select key={parentId} name="sort_order" defaultValue="retain">
            <option value="retain">{t("retainOrder")}</option>
            {siblings.map(other => <option key={other.id} value={other.id}>{t("before", { title: other.title })}</option>)}
            {!!siblings.length && <option value="last">{t("last")}</option>}
          </select></label>
          <p className="work-note">{t("moveHint")}</p>
        </>}
        {launching && <>
          <div className="work-note">{t("workspace")} · {workspace?.name ?? workspaceId}</div>
          <label>{t("execution")}<select name="mode" value={executionMode} onChange={e => setMode(e.target.value)}>
            {creating && <option value="create_only">{t("plan")}</option>}
            <option value="now" disabled={waiting}>{t("now")}</option>
            <option value="ready">{t("whenReady")}</option>
            <option value="schedule">{t("scheduleOnce")}</option>
            <option value="claim">{t("awaitClaim")}</option>
          </select></label>
          {waiting && (!blocker || !creating) && <p className="work-note">{blocker ? t("waitingPrevious", { title: blocker.title }) : t("waitingDependencies")}</p>}
          {mode === "schedule" && <label>{t("localTime")} · {Intl.DateTimeFormat().resolvedOptions().timeZone}<Input name="time" type="datetime-local" required /></label>}
        </>}
        {(needsHarness || mode === "claim") && <>
          <label>{t("harness")}
            <TaskHarnessPicker label={t("harness")} name="harness_id" workspace={workspace} harnesses={harnesses}
              value={harnessId} onChange={setHarnessId} disabled={writing} allowAny={mode === "claim"}
              invalid={!!harnessId && !harness} />
          </label>
          {needsSetup && <div className="work-note">{t("setupHint")} <Button type="button" size="xs" variant="link" onClick={() => {dismiss(); onSetup();}}>{t("setup")}</Button></div>}
        </>}
        {creating && harnesses.length > 1 && <details>
          <summary>{t("alternates")}</summary>
          <p className="work-note">{t("alternateHint")}</p>
          {harnesses.filter(h => mode === "create_only" || h.id !== harnessId).map(h => <label className="work-check" key={h.id}><input type="checkbox" name="allowed" value={h.id} />{h.name}</label>)}
        </details>}
        {kind === "reconcile" && <label>{t("note")}<Textarea required name="note" /></label>}
        {kind === "reconcile" && <label className="work-check"><input type="checkbox" name="stopped" required />{t("stopped")}</label>}
        {kind === "checkpoint" && <>
          <p className="work-note">{t("checkpointInfo")}</p>
          {fields.map(key => <label key={key}>{t(key)}<Textarea name={key} defaultValue={(task?.current?.checkpoint ?? task?.current?.context)?.[key]?.join("\n")} /></label>)}
        </>}
        {kind === "continue" && task && <>
          <div className="work-panel">
            <b>{t("scope")}</b>
            <p>{workspace?.name} · {workspace?.remote_root_path || workspace?.root_path}</p>
            {workspace?.mounts?.map(m => <p key={m.path}>{m.path} · {m.access}</p>)}
            {inherited.flatMap(node => node.constraints).map((line, index) => <p key={index}>{line}</p>)}
            {task.current?.checkpoint && <CheckpointView value={task.current.checkpoint} />}
          </div>
          <p className="work-note">{t("scopeHint")}</p>
          {harness && <label key={harness.id} className="work-check"><input type="checkbox" name="share" required />{t("share", { name: harness.name })}</label>}
        </>}
        {["cancelRun","cancel","complete","pause","resume","retry","confirm"].includes(kind) && <p className="work-note">{t("confirmText." + kind)}</p>}
        {(stale || error) && <p role="alert" className="text-destructive">{stale ? t("stale") : error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={writing} onClick={dismiss}>{t("back")}</Button>
          <Button type="submit" variant={deleting || kind === "cancelRun" ? "destructive" : "default"} disabled={writing || !!stale || needsSetup || missingHarness}>{writing ? t("saving") : title}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
