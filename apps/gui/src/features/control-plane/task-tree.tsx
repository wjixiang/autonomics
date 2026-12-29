import { useState, type DragEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Circle, CircleCheck, CircleDashed, CirclePause, CirclePlay, CircleX, ClipboardCheck, Plus, ListTree } from "lucide-react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { taskControls, taskProgress, taskStatus, type TaskIndex, type Task, type TaskCommand } from "./model";
import type { WorkRequest } from "./task-center";

const symbols = { todo: Circle, in_progress: CirclePlay, done: CircleCheck, blocked: CirclePause, cancelled: CircleX, in_review: ClipboardCheck };
const transfer = "application/x-autonomics-task";

type Props = {
  projectId: string;
  tree: TaskIndex;
  show: (request: WorkRequest) => void;
};

type Command = (task: Task, kind: TaskCommand, destination?: string | null) => void;

export function TaskMenu({ task, controls, onOpen, command, children }: {
  task: Task; controls: ReturnType<typeof taskControls>; onOpen: () => void; command: Command; children: ReactNode;
}) {
  const { t } = useTranslation("work");
  return <ContextMenu>
    {children}
    <ContextMenuContent>
      <ContextMenuItem onClick={onOpen}>{t("openTask")}</ContextMenuItem>
      <ContextMenuSeparator />
      {[...controls.primary, ...controls.more].map(kind =>
        <ContextMenuItem key={kind} disabled={controls.disabled(kind)}
          variant={["cancel", "cancelRun", "deleteTask"].includes(kind) ? "destructive" : "default"}
          onClick={() => command(task, kind)}>{t(kind === "start" && task.current ? "dispatchChildren" : kind)}</ContextMenuItem>)}
    </ContextMenuContent>
  </ContextMenu>;
}

export function useTaskDrag(tree: TaskIndex, command: Command) {
  const { t } = useTranslation("work");
  const [drag, setDrag] = useState<string>();
  const [target, setTarget] = useState<string>();
  const moving = drag && tree.byId.get(drag);
  const excluded = new Set(moving ? [moving, ...tree.descendants(moving)].map(n => n.id) : []);
  function dropZone(parent?: Task) {
    const dest = parent?.id ?? null;
    const allowed = moving && moving.parent_id !== dest && (!parent || (!excluded.has(parent.id) && tree.active(parent)));
    return {
      "data-target": !!allowed && target === (dest ?? "root"),
      onDragOver(event: DragEvent) {
        if (!allowed) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setTarget(dest ?? "root");
      },
      onDragLeave() { setTarget(undefined); },
      onDrop(event: DragEvent) {
        if (!allowed || !moving || event.dataTransfer.getData(transfer) !== moving.id) return;
        event.preventDefault();
        setDrag(undefined);
        setTarget(undefined);
        command(moving, "move", dest);
      },
    };
  }
  function dragSource(task: Task, draggable: boolean) {
    return {
      draggable,
      onDragStart(event: DragEvent) {
        event.dataTransfer.setData(transfer, task.id);
        event.dataTransfer.effectAllowed = "move";
        setDrag(task.id);
      },
      onDragEnd() { setDrag(undefined); setTarget(undefined); },
    };
  }
  const root = moving && <div className="task-drop-root" {...dropZone()}><ListTree size={14} />{t("root")}</div>;
  return { dropZone, dragSource, root };
}

export function TaskTree({ projectId, tree, show }: Props) {
  const { t } = useTranslation("work");
  const key = "autonomics.tasks.folded.sidebar." + projectId;
  const [folded, setFolded] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem(key) ?? "[]")); }
    catch { return new Set(); }
  });
  function toggle(id: string) {
    const next = new Set(folded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setFolded(next);
    try { localStorage.setItem(key, JSON.stringify([...next])); } catch { /* Memory only. */ }
  }
  const command: Command = (task, kind, destination) => {
    if (kind === "newChild" && folded.has(task.id)) toggle(task.id);
    show({ section: "tasks", id: task.id, action: "command", version: task.version, command: kind, destination });
  };
  const { dragSource, dropZone, root } = useTaskDrag(tree, command);
  return <div className="task-tree">
    {tree.rows(folded).map(({ task, depth }) => {
      const { done, total } = taskProgress(task);
      const expanded = !folded.has(task.id);
      const Icon = symbols[task.status] ?? CircleDashed;
      const status = taskStatus(task);
      const controls = taskControls(task, tree);
      const add = t("addChildFor", { title: task.title });
      const onOpen = () => show({ section: "tasks", id: task.id });
      return <TaskMenu key={task.id} task={task} controls={controls} onOpen={onOpen} command={command}>
        <ContextMenuTrigger className="task-branch" data-task-node={task.id}
          style={{ paddingInlineStart: Math.min(depth, 5) * 12 + 3 }} {...dropZone(task)}>
          {task.progress.total ? <button type="button" className="task-tree-toggle" aria-label={t("toggleChildren", { title: task.title })}
            aria-expanded={expanded} onClick={() => toggle(task.id)}>
            <ChevronRight size={14} className={expanded ? "rotate-90" : ""} />
          </button> : <span className="task-tree-toggle" />}
          <button className="task-node" title={task.title} {...dragSource(task, controls.more.includes("move"))} onClick={onOpen}>
            <Icon data-status={status} className="task-symbol" size={15} aria-label={t("status." + status)} />
            <span className="min-w-0 flex-1 truncate">{task.title}</span>
            {total > 0 && <span className="task-tree-count" title={t(task.progress.total ? "children" : "criteria")}>{done}/{total}</span>}
          </button>
          {controls.primary.includes("newChild") &&
            <button className="task-tree-add" title={add} aria-label={add} onClick={() => command(task, "newChild")}><Plus size={14} /></button>}
        </ContextMenuTrigger>
      </TaskMenu>;
    })}
    {root}
  </div>;
}
