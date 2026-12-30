import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { fetchAcpTurnMessages, openAcpSessionTab, useAcpSelector } from "@/features/acp";
import { gatewayRequest } from "@/gateway";
import { date, type Run, type Task, type TaskDiscussion, type TaskTurn, type TaskTurnDetail } from "./model";
import { RunPartBody, useSessionAvailable } from "./run-record";
import { WorkReport } from "./work-report";
import { useWorkSnapshot } from "./work-snapshot";

const turnOrigin = {
  goal_auto: "turnGoalAuto", dispatch: "turnDispatch", chat: "turnChat", revision: "turnRevise", recovery: "turnRecovery", imported: "turnImported",
} as const;

export function turnLabel(run: Run, turnId: string, t: TFunction<"work">) {
  if (run.review) return run.review.source_turn_ids?.includes(turnId)
    ? t(run.review.decision === "accept" ? "turnAdopted" : "turnEvidence") : "";
  return run.candidate_turn_id === turnId ? t("turnCandidate") : "";
}

export function CandidateButton({ task, run, turn }: { task: Task; run: Run; turn: TaskTurn }) {
  const { t } = useTranslation("work");
  const { refresh } = useWorkSnapshot(task.project_id, false);
  const [saving, setSaving] = useState(false);
  if (task.archived_by || task.current?.id !== run.id || run.review || run.status !== "succeeded"
    || turn.status !== "succeeded" || run.candidate_turn_id === turn.turn_id) return null;
  async function select() {
    setSaving(true);
    try {
      await gatewayRequest("PUT", "/tasks/" + task.id + "/runs/" + run.id + "/candidate", {
        version: task.version, turn_id: turn.turn_id,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      await refresh(true);
      setSaving(false);
    }
  }
  return <Button size="xs" variant="outline" disabled={saving} onClick={select}>{t("turnSet")}</Button>;
}

export function fetchTurn(taskId: string, runId: string, turnId: string, signal: AbortSignal): Promise<TaskTurnDetail> {
  return gatewayRequest("GET", "/tasks/" + taskId + "/runs/" + runId + "/turns/" + turnId, undefined, { signal });
}

export function TurnBody({ task, run, turn }: { task: Task; run: Run; turn: TaskTurn }) {
  const { t } = useTranslation("work");
  const [detail, setDetail] = useState<TaskTurnDetail>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setDetail(undefined);
    void fetchTurn(task.id, run.id, turn.turn_id, controller.signal)
      .then(value => { if (!controller.signal.aborted) setDetail(value); })
      .catch(reason => { if (!controller.signal.aborted) setError(String(reason)); });
    return () => controller.abort();
  }, [task.id, run.id, turn.turn_id, turn.status]);
  if (error) return <p className="text-destructive" role="alert">{error}</p>;
  if (!detail) return <p className="work-note">{t("turnLoading")}</p>;
  // The run binding is the latest turn, while its result is the candidate.
  // Scope both to the selected turn before resolving workspace links or diffs.
  const view: Run = {
    ...run, binding: run.binding && { ...run.binding, turn_id: turn.turn_id },
    result: detail.result, status: turn.status, task_context: detail.task_context,
    reconciliation: run.binding?.turn_id === turn.turn_id ? run.reconciliation : null,
  };
  const usage = detail.result?.usage;
  const workspaceId = task.input.workspace_id;
  return <div className="work-run">
    <div className="flex flex-wrap items-center gap-2">
      <small>{[turn.origin && t(turnOrigin[turn.origin]),
        turn.model, date(turn.started_at), turn.finished_at && ((turn.finished_at - turn.started_at) / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " s",
        usage?.used != null && usage.used.toLocaleString() + " tokens"].filter(Boolean).join(" · ")}</small>
      <CandidateButton task={task} run={run} turn={turn} />
    </div>
    {run.goal?.checks.filter(check => check.turn_id === turn.turn_id).map((check, i) =>
      <details key={i} className="work-note"><summary>{t("goalCheck")} · {t("verdict." + check.verdict)}</summary>
        <p>{check.reason}</p>{check.evidence && <blockquote>{check.evidence}</blockquote>}
        {check.next_step && <p>{check.next_step}</p>}
      </details>)}
    {detail.prompt && <div className="whitespace-pre-wrap break-words text-[13px]"><b>{t("turnPrompt")}</b> · {detail.prompt}</div>}
    {detail.result && <RunPartBody taskId={task.id} workspaceId={workspaceId} run={view} part="runOutput" inline />}
    {(turn.files > 0 || detail.result?.diff_turn_id) && <RunPartBody taskId={task.id} workspaceId={workspaceId} run={view} part="paths" inline />}
    {!!run.turns && run.turns[0].turn_id !== turn.turn_id && detail.task_context && <details><summary>{t("dispatchedTask")} · v{detail.task_context.task?.version}</summary>
      <RunPartBody taskId={task.id} workspaceId={workspaceId} run={view} part="dispatchedTask" inline /></details>}
  </div>;
}

export function ReviseButton({ task, run }: { task: Task; run: Run }) {
  const { t } = useTranslation("work");
  const session = useAcpSelector(s => s.sessions.find(item => item.id === run.binding?.session_id));
  const work = session?.work_context;
  if (!run.review || task.current?.id !== run.id || !session || session.archived
    || session.workspace_id !== task.input.workspace_id || work?.project_id !== task.project_id
    || work.task_id !== task.id || work.run_id !== run.id || run.harness_id && session.harness_id !== run.harness_id) return null;
  return <Button type="button" variant="outline" size="xs" className="mt-2" title={t("turnReviseHint")}
    onClick={() => openAcpSessionTab(session.id, undefined, { reviseRunId: run.id })}>
    {t(run.review.decision === "return" && run.review.note ? "turnReviseReturned" : "turnRevise")}
  </Button>;
}

export function DiscussionBody({ task, discussion, run, canRevise }: {
  task: Task; discussion: TaskDiscussion; run: Run; canRevise: boolean;
}) {
  const { t } = useTranslation("work");
  const { session_id: sessionId, turn_id: turnId, status } = discussion;
  const workspace = task.input.workspace_id;
  const available = useSessionAvailable(sessionId);
  const [messages, setMessages] = useState<Awaited<ReturnType<typeof fetchAcpTurnMessages>>>();
  useEffect(() => {
    if (available === false) return;
    const controller = new AbortController();
    setMessages(undefined);
    void fetchAcpTurnMessages(workspace, sessionId, turnId, controller.signal)
      .then(value => { if (!controller.signal.aborted) setMessages(value); })
      .catch(() => { if (!controller.signal.aborted) setMessages(null); });
    return () => controller.abort();
  }, [workspace, sessionId, turnId, status, available]);
  const original = available === false ? null : messages;
  return <div className="work-run">
    <div className="flex flex-wrap items-baseline justify-between gap-x-2">
      <small>{[discussion.model, date(discussion.started_at), t("turnDiscussionHint")].filter(Boolean).join(" · ")}</small>
      {canRevise && <ReviseButton task={task} run={run} />}
    </div>
    <div className="whitespace-pre-wrap break-words text-[13px]">{original?.prompt || discussion.prompt_preview}</div>
    {original?.reply ? <WorkReport workspaceId={workspace} text={original.reply} inline />
      : discussion.reply_preview && <p className="whitespace-pre-wrap break-words">{discussion.reply_preview}</p>}
    {original === null && <p className="work-note">{t("discussionUnavailable")}</p>}
  </div>;
}
