import { useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { gatewayRequestOptional } from "@/gateway";
import { Button } from "@/components/ui/button";
import { acpHistoryMessages, fetchAcpTurnToolEvents, useAcpFileLinks, useAcpWorkspaces } from "@/features/acp";
import { computeTurnDiffs, formatChangedFilePath, TurnDiffCard, TurnFileList, type TurnDiffSummary } from "@/features/agent";
import { ReportEditorId } from "./work-report";

// The run's locations also include reads. Match both sides of renames and all
// intermediate edits before listing the remaining locations separately.
function otherFiles(paths: string[], diff: TurnDiffSummary | null, root: string) {
  const key = (path: string) => formatChangedFilePath(path, root).displayPath;
  const seen = new Set<string>();
  for (const file of diff?.files ?? []) {
    for (const edit of file.edits) {
      seen.add(key(edit.file.path));
      if (edit.file.oldPath) seen.add(key(edit.file.oldPath));
    }
  }
  const files = [];
  for (const path of paths) {
    const name = key(path);
    if (seen.has(name)) continue;
    seen.add(name);
    files.push({ path });
  }
  return files;
}

// Snapshot edits contain only the file-related fields of completed ACP tools.
// Older attempts without saved evidence can still use the original turn.
async function loadEdits(task: string, run: string, turn: string, workspace: string, session: string | undefined, signal: AbortSignal) {
  const snapshot = await gatewayRequestOptional<{ edits: Record<string, unknown>[] }>(
    `/tasks/${task}/runs/${run}/turns/${turn}/diff`, signal);
  if (!snapshot) return session ? fetchAcpTurnToolEvents(workspace, session, turn, signal) : null;
  return snapshot.edits.map((edit, index) => ({
    seq: index + 1, session_id: session ?? "", turn_id: turn, kind: "tool_call", created_at: 0,
    payload: { ...edit, status: "completed" },
  }));
}

export function RunFiles({ taskId, workspaceId, runId, sessionId, turnId, paths, expandFirstFile }: {
  taskId: string; workspaceId: string; runId: string;
  sessionId?: string; turnId?: string; paths: string[]; expandFirstFile?: boolean;
}) {
  const { t } = useTranslation("work");
  const workspaceRoot = useAcpWorkspaces().workspaces?.find(w => w.id === workspaceId)?.root_path ?? "";
  const { openMessageFileLink, canOpenFile } = useAcpFileLinks(workspaceId, workspaceRoot, useContext(ReportEditorId));
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<TurnDiffSummary | "unavailable" | "error" | null>();

  useEffect(() => {
    if (!turnId) {
      setResult("unavailable");
      return;
    }
    const controller = new AbortController();
    setResult(undefined);
    // Only the bound turn can describe this run. The current Git diff may
    // include unrelated edits or no longer include this attempt's changes.
    void loadEdits(taskId, runId, turnId, workspaceId, sessionId, controller.signal)
      .then(events => {
        if (controller.signal.aborted) return;
        if (!events) return setResult("unavailable");
        const { messages } = acpHistoryMessages(events);
        setResult(computeTurnDiffs(messages, workspaceRoot).values().next().value ?? null);
      })
      .catch(() => { if (!controller.signal.aborted) setResult("error"); });
    return () => controller.abort();
  }, [taskId, runId, workspaceId, workspaceRoot, sessionId, turnId, retry]);

  if (result === undefined) return <p className="work-note" role="status">{t("loading")}</p>;
  const diff = typeof result === "string" ? null : result;
  const files = otherFiles(paths, diff, workspaceRoot);
  const actions = { workspaceRoot, onOpenFile: openMessageFileLink, canOpenFile };
  const list = <TurnFileList files={files} {...actions} />;
  return <>
    {diff && <TurnDiffCard diff={diff} expandFirstFile={expandFirstFile} {...actions} />}
    {diff && files.length > 0 && <details className="rounded-lg border border-border/70 px-3 py-1 text-xs text-muted-foreground">
      <summary>{t("otherFiles", { count: files.length })}</summary>
      {list}
    </details>}
    {!diff && <div className="rounded-lg border border-border/70 bg-card/30 p-2 text-xs text-muted-foreground">
      <div className="flex items-center gap-2 px-1 py-0.5">
        {result === "error" ? <>{t("diffLoadFailed")}
          <Button size="xs" variant="ghost" onClick={() => setRetry(n => n + 1)}>{t("retry")}</Button>
        </> : t(result === "unavailable" ? "diffUnavailable" : "noDiff")}
      </div>
      {list}
    </div>}
  </>;
}
