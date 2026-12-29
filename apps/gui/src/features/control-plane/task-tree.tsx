import { useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  type LucideIcon, Ban, Check, ChevronRight, Circle, CircleCheck, ClipboardCheck, ClipboardList, CornerDownRight,
  ListChecks, ListTree, Move, Pause, Pencil, Play, Plus, RotateCcw, Save, SearchCheck, Square, SquareTerminal, Trash2,
} from "lucide-react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { AcpAgentIcon, resolveHarnessIconProps, useAcpSelector } from "@/features/acp";
import { Status } from "./details";
import { explorerRows, filterRows, liveRun, visibleRows, type ExplorerRow } from "./explorer-rows";
import { RunActivity, RunSessionButton } from "./run-record";
import { taskControls, taskStatus, type TaskIndex, type Task, type TaskCommand } from "./model";
import type { WorkRequest } from "./task-center";
import "./task-tree.css";

const transfer = "application/x-autonomics-task";

type Props = {
  dashboard: ReturnType<typeof useTaskDashboard>;
  tree: TaskIndex;
  show: (request: WorkRequest) => void;
};

type Command = (task: Task, kind: TaskCommand, destination?: string | null) => void;

const menuIcons: Record<TaskCommand, LucideIcon> = {
  newTask: CornerDownRight, split: ListTree, start: Play, edit: Pencil, move: Move, addCriterion: ListChecks,
  pause: Pause, resume: Play, complete: CircleCheck, cancel: Ban, deleteTask: Trash2, cancelRun: Square,
  retry: RotateCcw, confirm: Check, reconcile: SearchCheck, audit: ClipboardCheck,
  checkpoint: Save, continue: Play,
};

export function TaskMenu({ task, tree, controls, onOpen, onNewRoot, command, children }: {
  task: Task; tree: TaskIndex; controls: ReturnType<typeof taskControls>; onOpen: () => void;
  onNewRoot: () => void; command: Command; children: ReactNode;
}) {
  const { t } = useTranslation("work");
  const parent = tree.byId.get(task.parent_id ?? "");
  const canAddSibling = !task.parent_id || !!parent && tree.expandable(parent);
  const available = [...controls.primary, ...controls.more];
  const other = available.filter(kind => !["newTask", "split", "start", "cancel", "cancelRun", "deleteTask"].includes(kind));
  const danger = available.filter(kind => ["cancel", "cancelRun", "deleteTask"].includes(kind));
  const hint = !controls.expandable ? "menuInactive" : !controls.active ? "reopenHint"
    : !available.includes("start") ? "menuAssigned" : undefined;

  function item(kind: TaskCommand, destructive = false) {
    const Icon = menuIcons[kind];
    const label = kind === "start" && !task.progress.total ? "start" : controls.label(kind);
    return <ContextMenuItem key={kind} disabled={!available.includes(kind) || controls.disabled(kind)}
      variant={destructive ? "destructive" : "default"} onClick={() => command(task, kind)}>
      <Icon />{t(label)}
    </ContextMenuItem>;
  }

  return <ContextMenu>
    {children}
    <ContextMenuContent className="w-48 max-h-(--available-height)">
      <ContextMenuItem onClick={onOpen}><ClipboardList />{t("openTask")}</ContextMenuItem>
      <ContextMenuSeparator />
      {item("newTask")}
      <ContextMenuItem disabled={!canAddSibling} onClick={() => parent ? command(parent, "newTask") : onNewRoot()}>
        <Plus />{t("newSibling")}
      </ContextMenuItem>
      {item("split")}
      {item("start")}
      {hint && <p className="px-2 py-1 text-xs text-muted-foreground">{t(hint)}</p>}
      {other.length > 0 && <ContextMenuSeparator />}
      {other.map(kind => item(kind))}
      <ContextMenuSeparator />
      {danger.map(kind => item(kind, true))}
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
    const allowed = moving && moving.parent_id !== dest && (!parent || (!excluded.has(parent.id) && tree.expandable(parent)));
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

export function useTaskDashboard(projectId: string, tree: TaskIndex) {
  const { t } = useTranslation("work");
  const key = "autonomics.tasks.folded.sidebar." + projectId;
  const [folds, setFolds] = useState<Map<string, boolean>>(() => {
    try {
      return new Map<string, boolean>(JSON.parse(localStorage.getItem(key) ?? "[]"));
    } catch { return new Map(); }
  });
  const [filter, setFilter] = useState<string>();
  const [filteredFolds, setFilteredFolds] = useState(new Map<string, boolean>());
  const rows = useMemo(() => explorerRows(tree, t, true), [tree, t]);
  // Show two relevant statuses plus completion. Count the same status the
  // row displays, including queued tasks and ACP runs on a parent task.
  const counts = new Map<string, number>();
  for (const task of tree.byId.values()) {
    const status = taskStatus(task);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const active = filter && counts.has(filter) && tree.byId.size > 1 ? filter : undefined;
  useEffect(() => {
    if (filter && !active) setFilter(undefined);
  }, [active, filter]);
  const priority = ["running", "in_review", "failed", "blocked", "queued", "in_progress", "todo"];
  const summaries = [...new Set([...priority, ...counts.keys()])].filter(s => s !== "done" && counts.has(s)).slice(0, 2);
  if (active && active !== "done" && !summaries.includes(active)) summaries[1] = active;
  summaries.push("done");
  const displayed = useMemo(() => active ? filterRows(rows, "", active, t).rows : rows, [rows, active, t]);
  const state = active ? filteredFolds : folds;
  const items = useMemo(() => visibleRows(displayed, state, false), [displayed, state]);
  const anyOpen = items.some(item => item.expanded);
  const canFold = items.some(item => item.folder);

  function save(next: Map<string, boolean>, temporary = !!active) {
    if (temporary) return setFilteredFolds(next);
    setFolds(next);
    try { localStorage.setItem(key, JSON.stringify([...next])); } catch { /* Memory only. */ }
  }
  function expand(key: string, value: boolean) {
    save(new Map(state).set(key, value));
  }
  function toggleAll() {
    const next = new Map<string, boolean>();
    displayed.forEach((row, index) => {
      if (displayed[index + 1]?.depth > row.depth) next.set(row.key, !anyOpen);
    });
    save(next);
  }
  function select(status?: string) {
    setFilter(status === active ? undefined : status);
    setFilteredFolds(new Map());
  }
  function reveal(task: Task) {
    if (active) select();
    const next = new Map(folds);
    for (const node of [...tree.ancestors(task), task]) next.set(node.id, true);
    save(next, false);
  }
  return { items, summaries, counts, active, select, expand, reveal, canFold, anyOpen, toggleAll };
}

function Progress({ progress, label }: { progress: Task["progress"]; label: string }) {
  const { done, total } = progress;
  return <span className="task-tree-count" title={label} data-complete={done === total}>
    <span className="work-progress"><span style={{ width: done / total * 100 + "%" }} /></span>
    <span>{done}/{total}</span>
  </span>;
}

function Attempt({ row }: { row: Extract<ExplorerRow, { kind: "attempt" }> }) {
  const harnesses = useAcpSelector(s => s.harnesses);
  const id = row.run.harness_id || row.task.input.harness_id;
  const name = harnesses.find(h => h.id === id)?.name ?? id;
  const icon = resolveHarnessIconProps({ harness_id: id, harness_name: name }, harnesses);
  return <>
    <AcpAgentIcon {...icon} variant="inline" size={13} />
    <span className="truncate" title={[name, row.run.model].filter(Boolean).join(" · ")}>{row.name}</span>
    <Status value={row.run.status} />
  </>;
}

function SidebarEntry({ row }: { row: ExplorerRow }) {
  const { t } = useTranslation("work");
  const { task, kind, progress } = row;
  if (kind === "attempt") return <Attempt row={row} />;
  if (kind === "runs") return <><SquareTerminal size={14} /><span>{row.name}</span><small>{row.count}</small></>;
  if (kind === "criterion") {
    const verified = row.check.criterion.accepted_at_version != null;
    const Icon = verified ? CircleCheck : Circle;
    return <>
      <Icon size={13} data-done={verified} aria-label={t(verified ? "verified" : "unverified")} />
      <small>{row.check.code ?? String(row.check.number).padStart(2, "0")}</small>
      <span className="truncate">{row.name}</span>
    </>;
  }
  if (kind === "group") return <>
    <ListChecks className="task-checklist" size={14} />
    <span className="truncate">{row.name}</span>
    {progress && <Progress progress={progress} label={t("criteria")} />}
  </>;
  const Icon = task.status === "done" ? ClipboardCheck : ClipboardList;
  const status = taskStatus(task);
  return <>
    <span className="task-node-heading">
      <Icon className="task-clipboard" size={14} data-done={task.status === "done"} />
      {row.depth > 5 && <small title={t("level", { n: row.depth + 1 })}>{row.depth + 1}</small>}
      <span className="task-node-title">{task.title}</span>
      {!progress?.total && <Status value={status} />}
    </span>
    {!!progress?.total && <span className="task-node-metrics">
      <Status value={status} />
      <Progress progress={progress} label={t(task.progress.total ? "children" : "criteria")} />
    </span>}
    {task.current && liveRun(task.current) && <RunActivity task={task} run={task.current} />}
  </>;
}

export function TaskTree({ dashboard, tree, show }: Props) {
  const { t } = useTranslation("work");
  const { items, summaries, counts, active, select, expand } = dashboard;
  const list = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState("");
  const tabStop = items.some(item => item.row.key === focus) ? focus : items[0]?.row.key;
  const command: Command = (task, kind, destination) => {
    if (kind === "newTask" || kind === "split") dashboard.reveal(task);
    show({ section: "tasks", id: task.id, action: "command", version: task.version, command: kind, destination });
  };
  const { dragSource, dropZone, root } = useTaskDrag(tree, command);

  function keyDown(event: KeyboardEvent, index: number) {
    const { row, folder, expanded } = items[index];
    let next = index;
    switch (event.key) {
      case "ArrowDown": next++; break;
      case "ArrowUp": next--; break;
      case "Home": next = 0; break;
      case "End": next = items.length - 1; break;
      case "ArrowRight":
        if (expanded) next++;
        else if (folder) expand(row.key, true);
        break;
      case "ArrowLeft":
        if (expanded) expand(row.key, false);
        else if (row.depth) while (next && items[next].row.depth >= row.depth) next--;
        break;
      default: return;
    }
    event.preventDefault();
    if (next !== index && items[next]) list.current?.querySelectorAll<HTMLButtonElement>(".task-node")[next]?.focus();
  }

  return <div className="task-dashboard">
    {tree.byId.size > 1 && <div className="task-totals" role="group" aria-label={t("filter")}>
      {summaries.map(status => <button key={status} aria-pressed={status === active} disabled={!counts.has(status)}
        title={t("status." + status)} onClick={() => select(status)}>
        <Status value={status} />
        <span>{counts.get(status) ?? 0}{status === "done" && "/" + tree.byId.size}</span>
      </button>)}
    </div>}
    <div className="task-tree" role="tree" aria-label={t("taskList")} ref={list}>
      {items.map(({ row, folder, expanded }, index) => {
        const { task, key, kind, depth, name } = row;
        const isTask = kind === "task";
        const controls = isTask && taskControls(task, tree);
        const toggle = () => expand(key, !expanded);
        const onOpen = () => show({ section: "tasks", id: task.id, rowKey: key });
        const title = row.kind === "criterion" ? row.check.criterion.description : name;
        const attrs = {
          className: "task-branch", "data-kind": kind, "data-task-id": task.id,
          style: { "--depth": depth } as CSSProperties,
        };
        const content = <>
          {folder && isTask ? <button className="task-tree-toggle" tabIndex={-1}
            aria-label={t("toggleBranch", { title: task.title })} aria-expanded={expanded} onClick={toggle}>
            <ChevronRight size={13} />
          </button> : !folder && <span className="task-tree-spacer" />}
          <button className="task-node" role="treeitem" title={title} aria-level={depth + 1}
            aria-expanded={folder ? expanded : undefined} tabIndex={tabStop === key ? 0 : -1}
            onFocus={() => setFocus(key)} onKeyDown={event => keyDown(event, index)}
            {...(controls && dragSource(task, controls.more.includes("move")))}
            onClick={!isTask && folder ? toggle : onOpen}>
            {!isTask && folder && <ChevronRight className="task-tree-caret" size={13} />}
            <SidebarEntry row={row} />
          </button>
          {row.kind === "attempt" && <RunSessionButton run={row.run} compact />}
          {controls && <div className="task-quick-actions">
            {controls.primary.includes("start") && <button title={t("dispatchFor", { title })} aria-label={t("dispatchFor", { title })}
              onClick={() => command(task, "start")}><Play size={12} /></button>}
            {controls.primary.includes("newTask") && <button title={t("addChildFor", { title })} aria-label={t("addChildFor", { title })}
              onClick={() => command(task, "newTask")}><Plus size={14} /></button>}
          </div>}
        </>;
        return controls ? <TaskMenu key={key} task={task} tree={tree} controls={controls} onOpen={onOpen} command={command}
          onNewRoot={() => show({ section: "tasks", action: "create" })}>
          <ContextMenuTrigger {...attrs} data-task-node={task.id} {...dropZone(task)}>{content}</ContextMenuTrigger>
        </TaskMenu> : <div key={key} {...attrs}>{content}</div>;
      })}
      {root}
    </div>
  </div>;
}
