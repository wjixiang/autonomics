import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CornerDownRight, FolderTree, Play } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAcpSelector, type SessionSummary } from "@/features/acp";
import type { DialogContext } from "./action-dialog";
import { taskIndex, taskStatus, type Task } from "./model";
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
  const [fallback, setFallback] = useState(() => harnesses.find(h => h.id === workspace?.default_harness_id)?.id
    ?? (harnesses.length === 1 ? harnesses[0].id : ""));
  // Freeze both the reviewed tree and the suggested destinations. Polling
  // cannot add tasks or silently switch an existing conversation to a new one.
  const [branch] = useState(() => tree.branch(task).map(({ task: node, depth }) => {
    const bound = linked.get(node.id) ?? [];
    const single = bound.length === 1 && idle(bound[0]) && enabled.has(bound[0].harness_id) ? bound[0] : undefined;
    return {
      node, depth, eligible: tree.active(node) && !node.current,
      suggested: single ? sessionChoice(single) : bound.length ? "" : "default",
    };
  }));
  const [subtree, setSubtree] = useState(branch.length > 1);
  const [advanced, setAdvanced] = useState(() => !task.current && !task.progress.total && !linked.has(task.id));
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  if (advanced) return classic;

  const nodes = subtree ? branch : branch.slice(0, 1);
  const current = tree.branch(task);
  const stale = !tree.active(task) || tree.byId.get(task.id)?.version !== task.version ||
    (subtree && current.length !== branch.length) ||
    nodes.some(({ node, eligible }, i) => current[i]?.task.id !== node.id || current[i].task.version !== node.version ||
      eligible !== (tree.active(node) && !node.current));
  const assignments = nodes.map(({ node, depth, eligible, suggested }) => {
    const choice = overrides[node.id] ?? suggested;
    const options = linked.get(node.id) ?? [];
    const session = options.find(s => choice === sessionChoice(s) && idle(s));
    const harness = choice === "default" ? fallback : choice.startsWith("new:") ? choice.slice(4) : session?.harness_id;
    const valid = !eligible || !!harness && enabled.has(harness);
    return { node, depth, eligible, options, choice, valid, session, harness };
  });
  const count = assignments.filter(row => row.eligible).length;
  const usesSession = assignments.some(row => row.eligible && row.session);
  const needsSetup = !workspace || !harnesses.length;
  const incomplete = assignments.some(row => !row.valid);
  const disabled = stale || needsSetup || writing || !count || incomplete;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    setError("");
    const tasks = Object.fromEntries(assignments.map(({ node, eligible, session, harness }) => [
      node.id, eligible ? { version: node.version, harness_id: harness, session_id: session?.id } : { version: node.version },
    ]));
    try {
      await write("POST", "/tasks/" + task.id + "/dispatch", {
        project_id: task.project_id, scope: subtree ? "subtree" : "task", tasks,
      });
      toast.success(t("dispatchQueued", { count }));
      navigate("tasks", task.id);
      dismiss();
    } catch (cause) {
      setError(String(cause));
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !writing) dismiss(); }}>
    <DialogContent className="sm:max-w-2xl dispatch-dialog" showCloseButton={!writing}>
      <DialogHeader>
        <DialogTitle>{t("start")}</DialogTitle>
        <div className="dispatch-subject"><FolderTree size={15} /><span>{workspace?.name} / {task.title}</span></div>
      </DialogHeader>
      <form className="work-form" onSubmit={submit}>
        <div className="dispatch-settings">
          <label>{t("dispatchScope")}
            <select name="scope" value={subtree ? "subtree" : "task"} disabled={!!task.current || branch.length < 2 || writing}
              onChange={e => setSubtree(e.target.value === "subtree")}>
              {!task.current && <option value="task">{t("dispatchOnly")}</option>}
              {branch.length > 1 && <option value="subtree">{t(task.current ? "dispatchChildren" : "dispatchSubtree")}</option>}
            </select>
          </label>
          <label>{t("dispatchDefault")}
            <select name="default_harness_id" value={fallback} disabled={writing} onChange={e => setFallback(e.target.value)}>
              <option value="">{t("choose")}</option>
              {harnesses.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
          </label>
        </div>
        <div className="dispatch-preview">
          <div className="dispatch-heading">
            <span>{t("dispatchCount", { count, skipped: nodes.length - count })}</span>
            <span>{t("dispatchTarget")}</span>
          </div>
          <div className="dispatch-rows">
            {assignments.map(({ node, depth, eligible, options, choice, valid }) => {
              const indent = Math.min(6, depth - branch[0].depth);
              return <div className="dispatch-row" key={node.id} data-skipped={!eligible}>
                <div className="dispatch-name" style={{ paddingInlineStart: indent * 12 }}>
                  {indent > 0 && <CornerDownRight size={13} />}
                  <div className="min-w-0">
                    <span className="line-clamp-2" title={node.title}>{node.title}</span>
                    {eligible && !tree.ready(node) && <small>{t("dispatchWaiting")}</small>}
                  </div>
                </div>
                {eligible ? <select name={"target-" + node.id} aria-label={t("dispatchAgentFor", { title: node.title })}
                  value={choice} disabled={writing} aria-invalid={!valid} onChange={e => setOverrides({ ...overrides, [node.id]: e.target.value })}>
                  {!choice && <option value="" disabled>{t("choose")}</option>}
                  {choice && !valid && choice !== "default" && !options.some(s => sessionChoice(s) === choice) &&
                    <option value={choice} disabled>{t("dispatchUnavailable")}</option>}
                  <option value="default">{t("dispatchInherit", { name: harnesses.find(h => h.id === fallback)?.name ?? t("choose") })}</option>
                  {options.length > 0 && <optgroup label={t("dispatchBound")}>
                    {options.map(s => <option key={s.id} value={sessionChoice(s)} disabled={!idle(s) || !enabled.has(s.harness_id)}>
                      {t("dispatchSession", { name: s.title || s.harness_name })} · {s.harness_name}
                      {(!idle(s) || !enabled.has(s.harness_id)) && " · " + t("dispatchUnavailable")}
                    </option>)}
                  </optgroup>}
                  <optgroup label={t("dispatchNew")}>
                    {harnesses.map(h => <option key={h.id} value={"new:" + h.id}>{h.name}</option>)}
                  </optgroup>
                </select> : <span className="dispatch-skip">{t("dispatchSkip", {
                  reason: !tree.active(node) && !node.paused && !["done", "cancelled"].includes(node.status)
                    ? t("dispatchInactive") : t("status." + taskStatus(node)),
                })}</span>}
              </div>;
            })}
          </div>
        </div>
        <div className="work-note">
          <p>{t("dispatchHint")}</p>
          {usesSession && <p>{t("dispatchSessionHint")}</p>}
          {!needsSetup && incomplete && <p className="text-destructive">{t("dispatchIncomplete")}</p>}
          {needsSetup && <p>{t("setupHint")} <Button type="button" size="xs" variant="link" onClick={() => { dismiss(); onSetup(); }}>{t("setup")}</Button></p>}
        </div>
        {(stale || error) && <p role="alert" className="text-destructive">{stale ? t("stale") : error}</p>}
        <DialogFooter>
          {!task.current && <Button type="button" className="sm:mr-auto" size="sm" variant="ghost" disabled={writing}
            onClick={() => setAdvanced(true)}>{t("dispatchAdvanced")}</Button>}
          <Button type="button" variant="outline" disabled={writing} onClick={dismiss}>{t("back")}</Button>
          <Button type="submit" disabled={disabled}><Play />{writing ? t("saving") : t("dispatchConfirm", { count })}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
