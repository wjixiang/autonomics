import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { gatewayRequest } from "@/gateway";
import { date, type Run, type Task, type TaskTurn, type TaskTurnDetail } from "./model";
import { RunPartBody } from "./run-record";
import { useWorkSnapshot } from "./work-snapshot";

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
      <small>{[turn.origin && t(turn.origin === "chat" ? "turnChat" : "turnDispatch"),
        turn.model, date(turn.started_at), turn.finished_at && ((turn.finished_at - turn.started_at) / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " s",
        usage?.used != null && usage.used.toLocaleString() + " tokens"].filter(Boolean).join(" · ")}</small>
      <CandidateButton task={task} run={run} turn={turn} />
    </div>
    {detail.prompt && <div className="whitespace-pre-wrap break-words text-[13px]"><b>{t("turnPrompt")}</b> · {detail.prompt}</div>}
    {detail.result && <RunPartBody taskId={task.id} workspaceId={workspaceId} run={view} part="runOutput" inline />}
    {(turn.files > 0 || detail.result?.diff_turn_id) && <RunPartBody taskId={task.id} workspaceId={workspaceId} run={view} part="paths" inline />}
    {!!run.turns && run.turns[0].turn_id !== turn.turn_id && detail.task_context && <details><summary>{t("dispatchedTask")} · v{detail.task_context.task?.version}</summary>
      <RunPartBody taskId={task.id} workspaceId={workspaceId} run={view} part="dispatchedTask" inline /></details>}
  </div>;
}
