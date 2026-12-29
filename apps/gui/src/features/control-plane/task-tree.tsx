import { useEffect, useState, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Circle, CircleCheck, CircleDashed, CirclePause, CirclePlay, CircleX, ClipboardCheck, Plus, ListTree, ListChecks, ListTodo } from "lucide-react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { taskControls, type TaskIndex, type Task, type TaskCommand } from "./model";
import type { WorkRequest } from "./task-center";

const symbols = { todo: Circle, in_progress: CirclePlay, done: CircleCheck, blocked: CirclePause, cancelled: CircleX, in_review: ClipboardCheck };
const transfer = "application/x-autonomics-task";

type Props = {
  projectId: string;
  tree: TaskIndex;
  show: (request: WorkRequest) => void;
  compact?: boolean;
  selected?: string;
  matches?: Set<string>;
};

export function TaskTree({ projectId, tree, show, compact, selected, matches }: Props) {
  const { t } = useTranslation("work");
  const key = "autonomics.tasks.folded." + (compact ? "sidebar." : "center.") + projectId;
  const [folded, setFolded] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem(key) ?? "[]")); }
    catch { return new Set(); }
  });
  const [drag, setDrag] = useState<string>();
  const [target, setTarget] = useState<string>();
  const selectedTask = selected && tree.byId.get(selected);
  const parents = !matches && selectedTask ? tree.ancestors(selectedTask).map(p => p.id).join("/") : "";
  useEffect(() => {
    if (parents) setFolded(prev => new Set([...prev].filter(id => !parents.split("/").includes(id))));
  }, [parents]);
  function toggle(id: string) {
    const next = new Set(folded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setFolded(next);
    try { localStorage.setItem(key, JSON.stringify([...next])); } catch { /* Memory only. */ }
  }
  function command(task: Task, kind: TaskCommand, destination?: string | null) {
    if (kind === "newChild" && folded.has(task.id)) toggle(task.id);
    show({ section: "tasks", id: task.id, action: "command", version: task.version, command: kind, destination });
  }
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
  return <div className="task-tree" data-compact={!!compact}>
    {tree.rows(matches ? new Set() : folded, matches).map(({ task, depth }) => {
      const { done, total } = task.progress;
      const count = total || task.criteria.length;
      const completed = total ? done : task.criteria.filter(c => c.accepted_at_version != null).length;
      const progress = count > 0 && <span className="task-tree-count" title={t(total ? "children" : "criteria")}>
        {!compact && (total ? <ListTodo size={13} /> : <ListChecks size={13} />)}{completed}/{count}
      </span>;
      const expanded = !!matches || !folded.has(task.id);
      const Icon = symbols[task.status] ?? CircleDashed;
      const status = task.paused ? "paused" : task.current && ["scheduled", "queued", "awaiting_claim", "needs_confirmation", "running", "unknown", "failed"].includes(task.current.status)
        ? task.current.status : task.status;
      const controls = taskControls(task, tree);
      const add = t("addChildFor", { title: task.title });
      return <ContextMenu key={task.id}>
        <ContextMenuTrigger className="task-branch" data-task-node={task.id} data-selected={task.id === selected}
          style={{ paddingInlineStart: Math.min(depth, compact ? 5 : 8) * (compact ? 12 : 15) + 3 }} {...dropZone(task)}>
          {total ? <button type="button" className="task-tree-toggle" aria-label={t("toggleChildren", { title: task.title })}
            aria-expanded={expanded} disabled={!!matches} onClick={() => toggle(task.id)}>
            <ChevronRight size={14} className={expanded ? "rotate-90" : ""} />
          </button> : <span className="task-tree-toggle" />}
          <button className="task-node" title={task.title} aria-current={task.id === selected || undefined}
            draggable={controls.more.includes("move")} onDragStart={event => {
              event.dataTransfer.setData(transfer, task.id);
              event.dataTransfer.effectAllowed = "move";
              setDrag(task.id);
            }} onDragEnd={() => { setDrag(undefined); setTarget(undefined); }}
            onClick={() => show({ section: "tasks", id: task.id })}>
            <Icon data-status={status} className="task-symbol" size={15} aria-label={t("status." + status)} />
            <span className="min-w-0 flex-1">
              <span className={compact ? "block truncate" : "line-clamp-2 font-medium"}>{task.title}</span>
              {!compact && <span className="task-node-meta">
                {t("status." + status)}
                {progress}
                {count > 0 && <span className="work-progress"><span style={{ width: (100 * completed / count) + "%" }} /></span>}
              </span>}
            </span>
            {compact && progress}
          </button>
          {controls.primary.includes("newChild") &&
            <button className="task-tree-add" title={add} aria-label={add} onClick={() => command(task, "newChild")}><Plus size={14} /></button>}
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onClick={() => show({ section: "tasks", id: task.id })}>{t("openTask")}</ContextMenuItem>
          <ContextMenuSeparator />
          {[...controls.primary, ...controls.more].map(kind =>
            <ContextMenuItem key={kind} disabled={controls.disabled(kind)}
              variant={["cancel", "cancelRun", "deleteTask"].includes(kind) ? "destructive" : "default"}
              onClick={() => command(task, kind)}>{t(kind)}</ContextMenuItem>)}
        </ContextMenuContent>
      </ContextMenu>;
    })}
    {moving && <div className="task-drop-root" {...dropZone()}><ListTree size={14} />{t("root")}</div>}
  </div>;
}
