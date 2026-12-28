import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useProjectIndex } from "@/app/workbench/workbench-store";
import { Button } from "@/components/ui/button";
import { useWorkSnapshot } from "@/features/control-plane";
import { gatewayRequest } from "@/gateway";
import { loadAcpSessionDetail, refreshAcpOverview } from "./acp-store";
import type { SessionDetail } from "./acp-types";

type Props = {
  detail: SessionDetail;
  busy: boolean;
  run: (action: () => Promise<unknown>) => Promise<void>;
};

export function SessionWork({ detail, busy, run }: Props) {
  const { t } = useTranslation("work");
  const project = useProjectIndex().projects.find(p => !p.archived && p.workspaceId === detail.workspace_id);
  const { snapshot, loadError, refresh } = useWorkSnapshot(project?.id ?? "", !!project && !detail.research_task);
  const [selected, setSelected] = useState("");
  if (!project || !detail.workspace_id || detail.research_task) return null;
  const work = detail.work_context;
  const goals = snapshot?.goals ?? [];
  const active = goals.filter(g => g.status === "active");
  const tasks = snapshot?.tasks ?? [];
  const bound = tasks.find(task => task.id === work?.task_id);
  const locked = tasks.some(task => ["executing", "needs_reconciliation"].includes(task.status) &&
    (task.current.claimed_session_id === detail.id || task.current.binding?.session_id === detail.id || task.current.id === work?.run_id));
  const disabled = busy || locked || detail.archived || !!detail.queued_prompts?.length ||
    !["idle", "stopped"].includes(detail.status) || !!detail.pending_permissions_count;
  const choices = tasks.filter(task => task.status === "awaiting_claim" && task.input.harness_id === detail.harness_id &&
    active.some(g => g.id === task.input.goal_id) && (!work || task.input.goal_id === work.goal_id));
  const claim = choices.find(task => task.id === selected);
  const update = (action: "work" | "claim", body: object) => void run(async () => {
    try {
      await gatewayRequest(action === "work" ? "PUT" : "POST", "/acp/sessions/" + encodeURIComponent(detail.id) + "/" + action, body);
      setSelected("");
    } finally {
      await Promise.all([refresh(true), loadAcpSessionDetail(detail.id), refreshAcpOverview({ silent: true })]);
    }
  });
  const selectStyle = "w-full min-w-0 truncate rounded-md border bg-background p-1.5 disabled:opacity-60";
  return <section className="min-w-0 space-y-2 text-xs">
    <h3 className="font-medium">{t("projectWork")}</h3>
    {loadError && <p className="text-destructive">{loadError}</p>}
    <select className={selectStyle} aria-label={t("goals")} disabled={disabled || !snapshot}
      value={work?.goal_id ?? ""} onChange={e => update("work", { goal_id: e.target.value || null })}>
      <option value="">{t("noBoundGoal")}</option>
      {goals.filter(g => g.status === "active" || g.id === work?.goal_id).map(g =>
        <option key={g.id} value={g.id}>{g.original.objective}</option>)}
    </select>
    {work?.task_id && <div className="space-y-1">
      <p className="break-words">{bound?.input.objective ?? work.task_id}
        {bound && bound.current.id === work.run_id && " · " + t("status." + bound.status)}</p>
      {!locked && active.some(g => g.id === work.goal_id) &&
        <Button size="xs" variant="outline" disabled={disabled} onClick={() => update("work", { goal_id: work.goal_id })}>{t("goalOnly")}</Button>}
    </div>}
    {!locked && snapshot && (choices.length ? <>
      <select className={selectStyle} aria-label={t("pickTask")} disabled={disabled} value={claim?.id ?? ""} onChange={e => setSelected(e.target.value)}>
        <option value="">{t("pickTask")}</option>
        {choices.map(task => <option key={task.id} value={task.id}>
          {!work && active.find(g => g.id === task.input.goal_id)?.original.objective + " · "}{task.input.objective}
        </option>)}
      </select>
      <p className="text-muted-foreground">{t("claimHint")}</p>
      <Button size="sm" disabled={disabled || !claim} onClick={() => claim && update("claim", {
        task_id: claim.id, run_id: claim.current.id, version: claim.version,
      })}>{t("claimRun")}</Button>
    </> : <p className="text-muted-foreground">{t("noClaims")}</p>)}
  </section>;
}
