import { useTranslation } from "react-i18next";
import { ArrowUpRight, CheckCircle2, ClipboardCheck, Pause, Pencil, Play, Plus, RotateCcw, Save, Square, Target, Trash2, Undo2, Wrench } from "lucide-react";
import { ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu";
import { openAcpSessionTab } from "@/features/acp";
import { useSessionAvailable } from "./details";
import { goalControls, taskControls, type Goal, type Task } from "./model";
import type { WorkRequest } from "./task-center";

type MenuProps = { show: (request: WorkRequest) => void };

export function GoalMenu({ goal, tasks, create, show }: MenuProps & {
  goal: Goal; tasks: Task[]; create: () => void;
}) {
  const { t } = useTranslation("work");
  const { active, editable, canClose, canDelete } = goalControls(goal, tasks);
  const target = { section: "goals", id: goal.id, version: goal.version } as const;
  return <>
    <ContextMenuItem onClick={() => show({ section: "goals", id: goal.id })}><ArrowUpRight />{t("openGoal")}</ContextMenuItem>
    {active && <ContextMenuItem onClick={create}><Plus />{t("newTask")}</ContextMenuItem>}
    {editable && <>
      <ContextMenuSeparator />
      {(["revise", "verify"] as const).map(command => {
        const criteria = goal.criteria.filter(c => command === "revise" || c.accepted_at_version == null);
        if (!criteria.length) return null;
        return <ContextMenuSub key={command}>
          <ContextMenuSubTrigger>{command === "revise" ? <Pencil /> : <ClipboardCheck />}{t(command)}</ContextMenuSubTrigger>
          <ContextMenuSubContent className="max-w-xs">
            {criteria.map(c => <ContextMenuItem key={c.id} onClick={() => show({ ...target, action: "command", command, criterionId: c.id })}>
              <span className="truncate" title={c.description}>{c.description}</span>
            </ContextMenuItem>)}
          </ContextMenuSubContent>
        </ContextMenuSub>;
      })}
      <ContextMenuItem onClick={() => show({ ...target, action: "command", command: active ? "pause" : "resume" })}>
        {active ? <Pause /> : <Play />}{t(active ? "pause" : "resume")}
      </ContextMenuItem>
      {active && <ContextMenuItem disabled={!canClose} title={canClose ? undefined : t("closeHint")}
        onClick={() => show({ ...target, action: "command", command: "close" })}><CheckCircle2 />{t("close")}</ContextMenuItem>}
    </>}
    <ContextMenuSeparator />
    <ContextMenuItem variant="destructive" disabled={!canDelete} title={!canDelete ? t("deleteRunning") : undefined}
      onClick={() => show({ ...target, action: "command", command: "deleteGoal" })}><Trash2 />{t("deleteGoal")}</ContextMenuItem>
  </>;
}

const icons = { deleteTask: Trash2, accept: CheckCircle2, return: Undo2, confirm: Play, reconcile: Wrench, retry: RotateCcw, continue: Play, checkpoint: Save, cancelRun: Square };

export function TaskMenu({ task, goal, show, onSelect }: MenuProps & {
  task: Task; goal?: Goal; onSelect?: () => void;
}) {
  const { t } = useTranslation("work");
  const { commands, deleteBlock } = taskControls(task, goal);
  const session = task.current.binding?.session_id;
  const available = useSessionAvailable(session);
  return <>
    <ContextMenuItem onClick={() => show({ section: "tasks", id: task.id })}><ArrowUpRight />{t("openTask")}</ContextMenuItem>
    {goal && <ContextMenuItem onClick={() => show({ section: "goals", id: goal.id })}><Target />{t("openGoal")}</ContextMenuItem>}
    {session && available && <ContextMenuItem onClick={() => { openAcpSessionTab(session); onSelect?.(); }}>
      <ArrowUpRight />{t("session")}
    </ContextMenuItem>}
    {!!commands.length && <ContextMenuSeparator />}
    {commands.map(({ kind, disabled, variant }) => {
      const Icon = icons[kind];
      return <ContextMenuItem key={kind} disabled={disabled} title={kind === "deleteTask" && deleteBlock ? t(deleteBlock) : undefined} variant={variant === "destructive" ? variant : "default"}
        onClick={() => show({ section: "tasks", id: task.id, version: task.version, action: "command", command: kind })}>
        <Icon />{t(kind === "cancelRun" && disabled ? "cancelling" : kind)}
      </ContextMenuItem>;
    })}
  </>;
}
