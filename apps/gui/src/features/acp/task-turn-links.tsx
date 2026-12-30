import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ClipboardCheck } from "lucide-react";
import { openEditor, patchEditorState } from "@/app/workbench/workbench-store";
import { Button } from "@/components/ui/button";
import { CandidateButton, turnLabel } from "@/features/control-plane";
import type { ChatItem } from "@/types";
import type { ReactNode } from "react";
import type { useSessionWork } from "./session-work";

// A turn can produce several assistant messages, or none when it is cancelled.
// Show one permanent link on the last reply, falling back to the user's prompt.
export function useTaskTurnLinks(
  sessionId: string,
  snapshot: NonNullable<ReturnType<typeof useSessionWork>>["snapshot"],
  messages: ChatItem[],
  acceptance?: { runId?: string; open: (turnId: string) => void },
) {
  const { t } = useTranslation("work");
  return useMemo(() => {
    if (!snapshot) return;
    const anchors = new Map<string, number>();
    for (const message of messages) {
      if (message.turnId && (message.role === "assistant" || message.role === "user")) {
        anchors.set(message.turnId, message.id);
      }
    }
    const links = new Map<number, ReactNode>();
    for (const task of snapshot.tasks) {
      function reveal(rowKey: string) {
        const id = openEditor({ kind: "task-center" });
        patchEditorState(id, { section: task.archived_by ? "archives" : "tasks", id: task.id, rowKey });
      }
      for (const item of task.discussions ?? []) {
        if (item.session_id !== sessionId) continue;
        const anchor = anchors.get(item.turn_id);
        const run = [task.current, ...task.history].find(run => run?.id === item.run_id);
        if (anchor == null || !run) continue;
        links.set(anchor, <div data-task-discussion={item.turn_id} className="min-w-0 text-xs text-muted-foreground">
          <button type="button" title={t("turnOpen")} className="max-w-full truncate hover:text-primary"
            onClick={() => reveal(task.id + "/discussions/" + item.turn_id)}>
            {task.title} · {t("attempt", { n: run.attempt })} · {t("turnDiscussion")} ↗
          </button>
        </div>);
      }
      for (const run of [task.current, ...task.history]) {
        if (!run?.turns || run.binding?.session_id !== sessionId) continue;
        run.turns.forEach((turn, index) => {
          const anchor = anchors.get(turn.turn_id);
          if (anchor == null) return;
          const rowKey = task.id + "/runs/" + run.id + "/turn/" + turn.turn_id;
          links.set(anchor, <div data-task-turn={turn.turn_id} className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <button type="button" title={t("turnOpen")} onClick={() => reveal(rowKey)} className="max-w-full truncate hover:text-primary">
              {task.title} · {t("attempt", { n: run.attempt })} · {t("turnNumber", { n: index + 1 })} ↗
            </button>
            <span className="text-primary">{turnLabel(run, turn.turn_id, t)}</span>
            <CandidateButton task={task} run={run} turn={turn} />
            {acceptance?.runId === run.id && turn.status === "succeeded" &&
              <Button type="button" size="xs" variant="ghost" className="text-primary"
                onClick={() => acceptance.open(turn.turn_id)}><ClipboardCheck />{t("acceptTurn")}</Button>}
          </div>);
        });
      }
    }
    return (message: ChatItem) => links.get(message.id);
  }, [messages, snapshot, sessionId, t, acceptance]);
}
