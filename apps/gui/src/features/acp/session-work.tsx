import { useMemo } from "react";
import { useProjectIndex } from "@/app/workbench/workbench-store";
import { pendingPlan, taskControls, taskIndex, unresolved, useWorkSnapshot } from "@/features/control-plane";
import { gatewayRequest } from "@/gateway";
import { loadAcpSessionDetail, refreshAcpOverview } from "./acp-store";
import type { SessionDetail } from "./acp-types";

export function useSessionWork(detail: SessionDetail, busy: boolean, active = true) {
  const project = useProjectIndex().projects.find(p => !p.archived && p.workspaceId === detail.workspace_id);
  const eligible = !!project && !!detail.workspace_id && !detail.research_task;
  const { snapshot, loadError, refresh } = useWorkSnapshot(project?.id ?? "", active && eligible);
  const tree = useMemo(() => taskIndex(snapshot?.tasks ?? []), [snapshot?.tasks]);
  if (!eligible) return null;
  const work = detail.work_context;
  const tasks = snapshot?.tasks ?? [];
  const bound = tree.all.get(work?.task_id ?? "");
  const blocker = bound && !bound.archived_by && bound.status !== "done" && bound.status !== "cancelled" ? tree.orderBlocker(bound) : undefined;
  const locked = tasks.some(task => (unresolved(task) || task.current?.status === "queued") && task.current &&
    (task.current.claimed_session_id === detail.id || task.current.binding?.session_id === detail.id || task.current.id === work?.run_id));
  const disabled = busy || locked || detail.archived || !!detail.queued_prompts?.length ||
    !["idle", "stopped"].includes(detail.status) || !!detail.pending_permissions_count;
  async function bind(taskId: string | null) {
    try {
      await gatewayRequest("PUT", "/acp/sessions/" + encodeURIComponent(detail.id) + "/work", { task_id: taskId });
    } finally {
      await Promise.all([refresh(true), loadAcpSessionDetail(detail.id), refreshAcpOverview({ silent: true })]);
    }
  }
  const attempt = bound?.current;
  const claimable = bound && !work?.run_id && !pendingPlan(bound) && tree.active(bound) && tree.ready(bound)
    && (!attempt || attempt.status === "awaiting_claim" && (!attempt.harness_id || attempt.harness_id === detail.harness_id));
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
  const target = claimable || continuing || reviewed ? work : undefined;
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
  return { projectId: project.id, tree, bound, blocker, work, disabled, snapshot, loadError, bind, target, continuing, reviewed, acceptance, canRevise, recovering, recoverTurn };
}
