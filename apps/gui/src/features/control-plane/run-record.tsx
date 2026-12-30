import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Unplug } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AgentStatusIcon } from "@/features/agent";
import { acpAgentStatus, acpSessionStep, ensureAcpLoaded, openAcpSessionTab, useAcpSelector } from "@/features/acp";
import type { RunPart } from "./explorer-rows";
import { date, fields, reviewerName, type Checkpoint, type Run, type Task } from "./model";
import { RunFiles } from "./run-files";
import { WorkReport } from "./work-report";

export function CheckpointView({ value }: { value: Checkpoint }) {
  const { t } = useTranslation("work");
  return <dl className="work-facts">{fields.map(field => <div key={field}>
    <dt>{t(field)}</dt><dd>{value[field].join("\n") || "—"}</dd>
  </div>)}</dl>;
}

export function useSessionAvailable(sessionId?: string) {
  const available = useAcpSelector(s => {
    if (!sessionId) return null;
    if (s.sessions.some(session => session.id === sessionId)) return true;
    return s.archivesLoaded ? false : null;
  });
  useEffect(() => {
    if (sessionId && available === null) ensureAcpLoaded({ includeArchived: true });
  }, [sessionId, available]);
  return available;
}

export function RunSessionButton({ run, compact, turnId }: { run: Run; compact?: boolean; turnId?: string }) {
  const { t } = useTranslation("work");
  const sessionId = run.binding?.session_id ?? run.claimed_session_id;
  const available = useSessionAvailable(sessionId);
  if (!sessionId || available == null) return null;
  if (!available) return compact
    ? <span className="explorer-session" title={t("sessionUnavailable")}><Unplug size={14} aria-label={t("sessionUnavailable")} /></span>
    : <small className="ml-auto">{t("sessionUnavailable")}</small>;
  return <Button size={compact ? "icon-xs" : "xs"} variant="ghost" className={compact ? "explorer-session" : "ml-auto"}
    title={t("session")} aria-label={t("session")} onClick={() => openAcpSessionTab(sessionId, undefined, { turnId: turnId ?? run.binding?.turn_id })}>
    {!compact && t("session")}<ArrowUpRight className="size-4" />
  </Button>;
}

// A session can be reused. Never attribute another task's work or a later turn
// to this attempt, even between a live ACP event and the next tasks refresh.
export function RunActivity({ task, run }: { task: Task; run: Run }) {
  const { t } = useTranslation("work");
  const session = useAcpSelector(s => {
    const id = run.binding?.session_id ?? run.claimed_session_id;
    const candidate = s.sessions.find(item => id ? item.id === id : item.work_context?.run_id === run.id);
    if (!candidate || candidate.archived || candidate.workspace_id !== task.input.workspace_id) return;
    const work = candidate.work_context;
    if (work && (work.project_id !== task.project_id || work.task_id !== task.id || work.run_id !== run.id)) return;
    if (!work && !run.binding) return;
    const turn = s.streaming[candidate.id]?.turnId;
    if (turn && run.binding && turn !== run.binding.turn_id) return;
    return candidate;
  });
  const step = session && acpSessionStep(session);
  if (!step) return null;
  return <span className="run-live" title={step}>
    <AgentStatusIcon status={acpAgentStatus(session.status)} />
    <span className="sr-only">{t("liveAction")}</span>
    <span className="truncate">{step}</span>
  </span>;
}

export function RunPartBody({ taskId, workspaceId, run, part, inline }: { taskId: string; workspaceId: string; run: Run; part: RunPart; inline?: boolean }) {
  const { t } = useTranslation("work");
  const { task_context: context, result, review } = run;
  const audit = run.goal?.checks.find(check => check.audit_session_id && review?.reviewer === "session:" + check.audit_session_id)?.audit_session_id;
  switch (part) {
    case "runOutput": {
      const reason = result?.stop_reason;
      const showReason = reason && !["end_turn", "cancelled"].includes(reason);
      return <>
        {result?.error && <p className="text-destructive">{result.error}</p>}
        {showReason && <p>{reason}</p>}
        {result?.assistant_text && <WorkReport workspaceId={workspaceId} key={run.id} text={result.assistant_text} inline={inline} />}
        {run.reconciliation && <p>{run.reconciliation}</p>}
        {!result?.assistant_text && !result?.error && !showReason && !run.reconciliation &&
          <p className="work-note">{t(run.status === "succeeded" && !review ? "missingEvidence" : "noRunOutput")}</p>}
      </>;
    }
    case "paths": return <RunFiles key={run.id} taskId={taskId} workspaceId={workspaceId} runId={run.id}
      sessionId={run.binding?.session_id} turnId={result?.diff_turn_id ?? run.binding?.turn_id} paths={result?.touched_paths ?? []} />;
    case "reviewRecord": return review && <div className="work-panel">
      <p><b>{t(audit ? "goalAutoAccepted" : review.decision === "accept" ? "accepted" : "returned")}</b> · {audit
        ? <button type="button" className="work-link" onClick={() => openAcpSessionTab(audit)}>{t("openAuditBranch")}</button>
        : reviewerName(review.reviewer, t)} <small>{date(review.at)}</small></p>
      {!!review.source_turn_ids?.length && !!run.turns?.length && <p className="work-note">
        {t("turnEvidence")} · {run.turns.flatMap((turn, i) => review.source_turn_ids?.includes(turn.turn_id) ? [t("turnNumber", { n: i + 1 })] : []).join(" · ")}
      </p>}
      {review.note && <p>{review.note}</p>}
      {review.evidence && <><WorkReport workspaceId={workspaceId} text={review.evidence} evidence initialOpen={false} />
        <small className="block font-mono">SHA-256 {review.evidence_sha256}</small></>}
    </div>;
    case "dispatchedTask": return context && <>
      {context.ancestors?.length ? <small>{context.ancestors.map(p => p.title).join(" / ")}</small> : null}
      <p className="font-medium">{context.task?.title}</p>
      {context.task?.description && <p className="whitespace-pre-wrap">{context.task.description}</p>}
      {context.revision?.note && <p className="whitespace-pre-wrap"><b>{t("feedback")}</b> · {context.revision.note}</p>}
      {!!context.constraints?.length && <>
        <p>{t("constraints")}</p>
        <ul className="list-disc pl-5">{context.constraints.map((line, i) => <li key={i}>{line}</li>)}</ul>
      </>}
      {context.completed_children?.map(child => <p key={child.task_id}><b>{child.title}</b> {child.summary}</p>)}
    </>;
    case "shared": return run.context && <CheckpointView value={run.context} />;
    case "saved": return run.checkpoint && <CheckpointView value={run.checkpoint} />;
    case "runInfo": return <dl className="work-facts">
      <div><dt>{t("runCreated")}</dt><dd>{date(run.created_at)}</dd></div>
      {run.finished_at && <div><dt>{t("runFinished")}</dt><dd>{date(run.finished_at)}</dd></div>}
      <div><dt>{t("runId")}</dt><dd className="font-mono">{run.id}</dd></div>
      {(run.binding || run.claimed_session_id) && <div><dt>{t("runSession")}</dt><dd className="font-mono">{run.binding?.session_id ?? run.claimed_session_id}</dd></div>}
      {run.binding && <div><dt>{t("turnId")}</dt><dd className="font-mono">{run.binding.turn_id}</dd></div>}
    </dl>;
  }
}
