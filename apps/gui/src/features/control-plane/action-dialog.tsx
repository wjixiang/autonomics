import { useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { ReviewDialog } from "./review-dialog";
import { SplitDialog } from "./split-dialog";
import { TaskHarnessPicker } from "./task-harness-picker";
import { DispatchDialog } from "./dispatch-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { newGatewayRequestId } from "@/gateway";
import { useProjectIndex } from "@/app/workbench/workbench-store";
import { CriterionFields, type CriterionDraft } from "./criterion-fields";
import { CheckpointView } from "./run-record";
import { fields, taskIndex, taskOptionLabel, type Action, type Data, type Navigate, type Write } from "./model";

export type DialogContext = {
  data: Data;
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

export function ActionDialog(props: Props) {
  const { action } = props;
  if (action.kind === "audit" || action.kind === "verify") {
    return <ReviewDialog {...props} task={action.task} kind={action.kind}
      criterion={action.kind === "verify" ? action.criterion : undefined} />;
  }
  if (action.kind === "split") {
    return <SplitDialog {...props} task={action.task} seed={action.seed} />;
  }
  if (action.kind === "start") {
    return <DispatchDialog {...props} task={action.task} classic={<TaskActionDialog {...props} />} />;
  }
  return <TaskActionDialog {...props} />;
}

function TaskActionDialog({ projectId, action, data, dismiss, write, navigate, writing, onSetup }: Props) {
  const { t } = useTranslation("work");
  const { kind } = action;
  // Hold the reviewed revision while the list is refreshed in the background.
  const tree = useMemo(() => taskIndex(data.tasks), [data.tasks]);
  const task = "task" in action ? action.task : undefined;
  const criterion = "criterion" in action ? action.criterion : undefined;
  const deleting = kind === "deleteTask";
  const creating = kind === "newTask";
  const launching = creating || kind === "start";
  const [children] = useState(() => deleting && task ? tree.descendants(task) : []);
  const [id] = useState(newGatewayRequestId);
  const [draft, setDraft] = useState<CriterionDraft[]>([]);
  const [error, setError] = useState("");
  const project = useProjectIndex().projects.find(p => p.id === projectId);
  const workspaceId = task?.input.workspace_id ?? project?.workspaceId;
  const workspace = data.workspaces.find(w => !w.archived && w.id === workspaceId);
  const [harnessId, setHarnessId] = useState(() => {
    const enabled = data.harnesses.filter(h => h.enabled);
    if (kind !== "start") return "";
    return enabled.find(h => h.id === workspace?.default_harness_id)?.id ?? (enabled.length === 1 ? enabled[0].id : "");
  });
  const [mode, setMode] = useState(creating ? "plan" : kind === "start" && task && !tree.ready(task) ? "ready" : "now");
  const harnesses = data.harnesses.filter(h => h.enabled && (kind !== "continue" ||
    h.id === task?.current?.harness_id || h.id === task?.input.harness_id || task?.input.allowed_harness_ids.includes(h.id)));
  const harness = harnesses.find(h => h.id === harnessId);
  const needsHarness = kind === "continue" || launching && mode !== "plan" && mode !== "claim";
  const missingHarness = !harness && (needsHarness || mode === "claim" && !!harnessId);
  const needsSetup = needsHarness && (!harnesses.length || !workspace);
  // The add button just preselects a parent in the same project task form.
  const destination = creating ? task?.id
    : "destination" in action && action.destination !== undefined ? action.destination : task?.parent_id;
  const [parentId, setParentId] = useState(destination ?? "");
  const parent = tree.byId.get(parentId);
  const subject = creating ? parent : task;
  const path = subject ? [...tree.ancestors(subject), subject] : [];
  const inherited = creating || kind === "continue" ? path : path.slice(0, -1);
  const excluded = new Set(path.map(p => p.id));
  const descendantIds = new Set(task && (kind === "move" || deleting) ? tree.descendants(task).map(t => t.id) : []);
  const dependencies = tree.rows().filter(row => !excluded.has(row.task.id));
  const stale = creating ? !!parentId && (!parent || !tree.expandable(parent))
    : deleting && (children.length !== descendantIds.size ||
      children.some(child => !descendantIds.has(child.id) || tree.byId.get(child.id)?.version !== child.version))
    || task && tree.byId.get(task.id)?.version !== task.version;
  const decision = ["revise", "complete", "addCriterion", "pause", "resume", "cancel"].includes(kind);
  const siblings = (tree.children.get(parentId || null) ?? []).filter(node => node.id !== task?.id);
  const [depIds, setDepIds] = useState(kind === "edit" ? task?.depends_on ?? [] : []);
  const waiting = kind === "start" && task ? !tree.ready(task) : depIds.some(id => tree.byId.get(id)?.status !== "done");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writing || stale) return;
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? "").trim();
    const attributes = {
      title: text("title"), description: text("description"), constraints: lines(text("constraints")),
      priority: Number(text("priority")), depends_on: depIds,
    };
    setError("");
    try {
      if (launching) {
        if (creating && (!project?.workspaceId || project.archived)) throw new Error(t("bindFirst"));
        const at = mode === "schedule" ? new Date(text("time")).getTime() : null;
        if (at !== null && (!Number.isFinite(at) || at <= Date.now())) throw new Error(t("future"));
        if (missingHarness || needsSetup) throw new Error(t("chooseValid"));
        const execution = mode === "plan" ? {} : {
          harness_id: harnessId, await_claim: mode === "claim", when_ready: mode === "ready", scheduled_at: at,
        };
        if (creating) {
          const criteria = draft.map(row => ({ ...row, description: row.description.trim() })).filter(row => row.description);
          await write("PUT", "/tasks/" + id, {
            project_id: projectId, parent_id: parentId || null, ...attributes, criteria,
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
        if (kind === "move") command = { kind, parent_id: text("parent_id") || null, sort_order: Number(text("sort_order")) };
        if (kind === "addCriterion" || kind === "revise") command = {
          kind: kind === "revise" ? kind : "add_criterion", criterion_id: criterion?.id ?? id, description: text("description"),
        };
        await write("POST", "/tasks/" + task.id + "/actions", {
          version: task.version, action: command,
        });
        navigate("tasks", task.id);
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

  const parentPicker = (creating || kind === "move") && <label>{t("parent")}
    <select name="parent_id" value={parentId} disabled={writing} onChange={event => {
      const next = event.target.value;
      setParentId(next);
      const selected = tree.byId.get(next);
      if (creating && selected) {
        const ancestors = new Set([...tree.ancestors(selected), selected].map(node => node.id));
        setDepIds(ids => ids.filter(id => !ancestors.has(id)));
      }
    }}>
      <option value="">{t("root")}</option>
      {tree.rows().filter(({ task: p }) => creating ? tree.expandable(p) :
        p.id !== task?.id && !descendantIds.has(p.id) && (p.id === task?.parent_id || tree.expandable(p)))
        .map(({ task: p, depth }) => <option key={p.id} value={p.id}>{taskOptionLabel(p, depth)}</option>)}
    </select>
  </label>;
  const reopen = creating || kind === "move" && parentId !== task?.parent_id ? parent
    : ["edit", "revise", "addCriterion"].includes(kind) ? task : undefined;
  const title = t(kind);
  return <Dialog open onOpenChange={open => { if (!open && !writing) dismiss(); }}>
    <DialogContent className="sm:max-w-lg max-h-[90dvh] overflow-y-auto" showCloseButton={!writing}>
      <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
      <form className="work-form" onSubmit={submit}>
        {reopen?.status === "done" && <p className="work-note">{t("reopenHint")}</p>}
        {!creating && task && kind !== "edit" && <p className="work-subject">{criterion?.description ?? task.title}</p>}
        {deleting && <>
          <p>{t("deleteTaskHint", { count: children.length })}</p>
          {!!children.length && <ul className="max-h-48 list-disc overflow-auto pl-5">
            {children.map(child => <li className="break-words" key={child.id}>{child.title} · {t("status." + child.status)}</li>)}
          </ul>}
          <p className="work-note">{t("deleteKeep")}</p>
        </>}
        {(creating || kind === "edit") && <>
          {creating && parentPicker}
          <label>{t("title")}<Input autoFocus required name="title" defaultValue={creating ? "" : task?.title} /></label>
          <label>{t("taskObjective")}<Textarea name="description" defaultValue={creating ? "" : task?.description} placeholder={t("taskExample")} /></label>
          {creating && <CriterionFields criteria={draft} update={setDraft} />}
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
          {parentPicker}
          <label>{t("order")}<select key={parentId} name="sort_order" defaultValue={task.sort_order}>
            <option value={task.sort_order}>{t("retainOrder")}</option>
            {siblings.map((other, i) => {
              const prev = siblings[i - 1];
              if (prev && other.sort_order - prev.sort_order < 2) return null;
              const pos = prev ? Math.floor((other.sort_order + prev.sort_order) / 2) : other.sort_order - 1024;
              return <option key={other.id} value={pos}>{t("before", { title: other.title })}</option>;
            })}
            {!!siblings.length && <option value={siblings[siblings.length - 1].sort_order + 1024}>{t("last")}</option>}
          </select></label>
          <p className="work-note">{t("moveHint")}</p>
        </>}
        {launching && <>
          <div className="work-note">{t("workspace")} · {workspace?.name ?? workspaceId}</div>
          <label>{t("execution")}<select name="mode" value={mode} onChange={e => setMode(e.target.value)}>
            {creating && <option value="plan">{t("plan")}</option>}
            <option value="now" disabled={waiting}>{t("now")}</option>
            <option value="ready">{t("whenReady")}</option>
            <option value="schedule">{t("scheduleOnce")}</option>
            <option value="claim">{t("awaitClaim")}</option>
          </select></label>
          {waiting && <p className="work-note">{t("waitingDependencies")}</p>}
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
          {harnesses.filter(h => mode === "plan" || h.id !== harnessId).map(h => <label className="work-check" key={h.id}><input type="checkbox" name="allowed" value={h.id} />{h.name}</label>)}
        </details>}
        {(kind === "revise" || kind === "addCriterion") && <>
          <label>{t("description")}<Textarea name="description" required defaultValue={criterion?.description} /></label>
          {kind === "revise" && <p className="work-note">{t("reviseHint")}</p>}
        </>}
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
          <Button type="submit" variant={deleting || kind === "cancelRun" ? "destructive" : "default"} disabled={writing || !!stale || needsSetup || missingHarness || launching && waiting && mode === "now"}>{writing ? t("saving") : title}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
