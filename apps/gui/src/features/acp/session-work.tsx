import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useProjectIndex } from "@/app/workbench/workbench-store";
import { Button } from "@/components/ui/button";
import { pendingPlan, taskControls, taskIndex, taskOptionLabel, taskStatus, unresolved, useWorkSnapshot } from "@/features/control-plane";
import { gatewayRequest } from "@/gateway";
import { loadAcpSessionDetail, refreshAcpOverview } from "./acp-store";
import type { SessionDetail } from "./acp-types";

type Props = {
  detail: SessionDetail;
  busy: boolean;
  run: (action: () => Promise<unknown>) => Promise<void>;
};

export function useSessionWork(detail: SessionDetail, busy: boolean, active = true) {
  const project = useProjectIndex().projects.find(p => !p.archived && p.workspaceId === detail.workspace_id);
  const eligible = !!project && !!detail.workspace_id && !detail.research_task;
  const { snapshot, loadError, refresh } = useWorkSnapshot(project?.id ?? "", active && eligible);
  const tree = useMemo(() => taskIndex(snapshot?.tasks ?? []), [snapshot?.tasks]);
  const rows = useMemo(() => tree.rows(), [tree]);
  if (!eligible) return null;
  const work = detail.work_context;
  const tasks = snapshot?.tasks ?? [];
  const bound = tree.all.get(work?.task_id ?? "");
  const blocker = bound && !bound.archived_by && bound.status !== "done" && bound.status !== "cancelled" ? tree.orderBlocker(bound) : undefined;
  const locked = tasks.some(task => (unresolved(task) || task.current?.status === "queued") && task.current &&
    (task.current.claimed_session_id === detail.id || task.current.binding?.session_id === detail.id || task.current.id === work?.run_id));
  const disabled = busy || locked || detail.archived || !!detail.queued_prompts?.length ||
    !["idle", "stopped"].includes(detail.status) || !!detail.pending_permissions_count;
  const canClaim = (task: typeof tasks[number]) =>
    (!task.current || task.current.status === "awaiting_claim" && (!task.current.harness_id || task.current.harness_id === detail.harness_id)) &&
    !pendingPlan(task) && tree.active(task) && tree.ready(task) &&
    (!work || work.task_id === task.id || tree.ancestors(task).some(p => p.id === work.task_id));
  async function update(action: "work" | "claim", body: object) {
    try {
      await gatewayRequest(action === "work" ? "PUT" : "POST", "/acp/sessions/" + encodeURIComponent(detail.id) + "/" + action, body);
    } finally {
      await Promise.all([refresh(true), loadAcpSessionDetail(detail.id), refreshAcpOverview({ silent: true })]);
    }
  }
  const bind = (taskId: string | null) => update("work", { task_id: taskId });
  const claimTask = (task: typeof tasks[number]) => update("claim", {
    task_id: task.id, run_id: task.current?.id, version: task.version,
  });
  const attempt = bound?.current;
  const sameAttempt = !!(work?.run_id && work.project_id === project.id && attempt?.id === work.run_id
    && attempt.binding?.session_id === detail.id && (!attempt.harness_id || attempt.harness_id === detail.harness_id)
    && !bound?.archived_by && bound?.status !== "cancelled");
  const interrupted = sameAttempt && !attempt.review && !detail.archived && ["unknown", "failed"].includes(attempt.status);
  const recovering = interrupted && !!bound && tree.active(bound) && tree.ready(bound);
  const continuing = recovering || sameAttempt && !attempt.review && ["dispatching", "running", "driving", "succeeded"].includes(attempt.status);
  const reviewed = sameAttempt && !!attempt.review && attempt.status === "succeeded" && !detail.archived;
  const acceptance = !disabled && !loadError && work?.project_id === project.id && bound
    && (sameAttempt || (!work.run_id && !attempt))
    ? taskControls(bound, tree).acceptance
    : undefined;
  const canRevise = reviewed && !!bound && tree.expandable(bound) && tree.ready(bound)
    && !detail.queued_prompts?.some(item => item.task_intent === "revise" && item.task_target?.run_id === attempt.id);
  const target = work && bound && (continuing || reviewed || !work.run_id && canClaim(bound)) ? work : undefined;
  async function recoverTurn(turnId: string) {
    if (!recovering || !bound || !attempt) return;
    try {
      await gatewayRequest("POST", "/tasks/" + bound.id + "/runs/" + attempt.id + "/recover-turn", {
        version: bound.version, session_id: detail.id, turn_id: turnId,
      });
    } finally {
      await refresh(true);
    }
  }
  return { tree, rows, bound, blocker, work, locked, disabled, snapshot, loadError, bind, canClaim, claimTask, target, continuing, reviewed, acceptance, canRevise, recovering, recoverTurn };
}

export function SessionWork({ detail, busy, run }: Props) {
  const { t } = useTranslation("work");
  const [selected, setSelected] = useState("");
  const state = useSessionWork(detail, busy);
  if (!state) return null;
  const { tree, rows, bound, work, locked, disabled, snapshot, loadError, bind, canClaim, claimTask } = state;
  const choices = rows.filter(({ task }) => canClaim(task));
  const claim = choices.find(({ task }) => task.id === selected)?.task;
  const update = (action: () => Promise<void>) => void run(async () => {
    await action();
    setSelected("");
  });
  const selectStyle = "w-full min-w-0 truncate rounded-md border bg-background p-1.5 disabled:opacity-60";
  return <section className="min-w-0 space-y-2 text-xs">
    <h3 className="font-medium">{t("projectWork")}</h3>
    {loadError && <p className="text-destructive">{loadError}</p>}
    <select className={selectStyle} aria-label={t("focusTask")} disabled={disabled || !snapshot}
      value={work?.task_id ?? ""} onChange={e => { const id = e.target.value; update(() => bind(id || null)); }}>
      <option value="">{t("noFocus")}</option>
      {bound?.archived_by && <option disabled value={bound.id}>{bound.title} · {t("archives")}</option>}
      {rows.map(({task, depth}) => <option key={task.id} value={task.id}>{taskOptionLabel(task, depth)}</option>)}
    </select>
    {work && <div className="space-y-1">
      <p className="break-words">{bound ? [...tree.ancestors(bound), bound].map(t => t.title).join(" / ") + " · " + t("status." + taskStatus(bound)) : work.task_id}</p>
      {state.blocker && <p className="work-order-wait">{t("waitingPrevious", { title: state.blocker.title })}</p>}
      {state.recovering && <p className="text-muted-foreground">{t("turnRecoveryHint")}</p>}
      {!locked && work.run_id && bound && !bound.archived_by &&
        <Button size="xs" variant="outline" disabled={disabled} onClick={() => update(() => bind(bound.id))}>{t("focusOnly")}</Button>}
    </div>}
    {!locked && snapshot && (choices.length ? <>
      <select className={selectStyle} aria-label={t("pickTask")} disabled={disabled} value={claim?.id ?? ""} onChange={e => setSelected(e.target.value)}>
        <option value="">{t("pickTask")}</option>
        {choices.map(({task}) => <option key={task.id} value={task.id}>
          {[...tree.ancestors(task), task].map(node => node.title).join(" / ")}
        </option>)}
      </select>
      <p className="text-muted-foreground">{t("claimHint")}</p>
      <Button size="sm" disabled={disabled || !claim} onClick={() => claim && update(() => claimTask(claim))}>{t("claimRun")}</Button>
    </> : <p className="text-muted-foreground">{t("noClaims")}</p>)}
  </section>;
}
