import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useProjectIndex } from "@/app/workbench/workbench-store";
import { Button } from "@/components/ui/button";
import { taskIndex, taskOptionLabel, unresolved, useWorkSnapshot } from "@/features/control-plane";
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
  const tasks = snapshot?.tasks ?? [];
  const tree = taskIndex(tasks);
  const rows = tree.rows();
  const bound = tree.all.get(work?.task_id ?? "");
  const locked = tasks.some(task => (unresolved(task) || task.current?.status === "queued") && task.current &&
    (task.current.claimed_session_id === detail.id || task.current.binding?.session_id === detail.id || task.current.id === work?.run_id));
  const disabled = busy || locked || detail.archived || !!detail.queued_prompts?.length ||
    !["idle", "stopped"].includes(detail.status) || !!detail.pending_permissions_count;
  const choices = rows.filter(({ task }) =>
    (!task.current || task.current.status === "awaiting_claim" && (!task.current.harness_id || task.current.harness_id === detail.harness_id)) &&
    tree.active(task) && tree.ready(task) &&
    (!work || work.task_id === task.id || tree.ancestors(task).some(p => p.id === work.task_id)));
  const claim = choices.find(({ task }) => task.id === selected)?.task;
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
    <select className={selectStyle} aria-label={t("focusTask")} disabled={disabled || !snapshot}
      value={work?.task_id ?? ""} onChange={e => update("work", { task_id: e.target.value || null })}>
      <option value="">{t("noFocus")}</option>
      {bound?.archived_by && <option disabled value={bound.id}>{bound.title} · {t("archives")}</option>}
      {rows.map(({task, depth}) => <option key={task.id} value={task.id}>{taskOptionLabel(task, depth)}</option>)}
    </select>
    {work && <div className="space-y-1">
      <p className="break-words">{bound ? [...tree.ancestors(bound), bound].map(t => t.title).join(" / ") + " · " + t("status." + bound.status) : work.task_id}</p>
      {!locked && work.run_id && bound && !bound.archived_by &&
        <Button size="xs" variant="outline" disabled={disabled} onClick={() => update("work", { task_id: bound.id })}>{t("focusOnly")}</Button>}
    </div>}
    {!locked && snapshot && (choices.length ? <>
      <select className={selectStyle} aria-label={t("pickTask")} disabled={disabled} value={claim?.id ?? ""} onChange={e => setSelected(e.target.value)}>
        <option value="">{t("pickTask")}</option>
        {choices.map(({task}) => <option key={task.id} value={task.id}>
          {[...tree.ancestors(task), task].map(node => node.title).join(" / ")}
        </option>)}
      </select>
      <p className="text-muted-foreground">{t("claimHint")}</p>
      <Button size="sm" disabled={disabled || !claim} onClick={() => claim && update("claim", {
        task_id: claim.id, run_id: claim.current?.id, version: claim.version,
      })}>{t("claimRun")}</Button>
    </> : <p className="text-muted-foreground">{t("noClaims")}</p>)}
  </section>;
}
