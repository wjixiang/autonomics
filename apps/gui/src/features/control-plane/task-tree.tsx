import { useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  type LucideIcon, Archive, ArchiveRestore, Ban, Check, ChevronRight, CircleCheck, ClipboardCheck, ClipboardList, CornerDownRight,
  ListTree, Move, Pause, Pencil, Play, Plus, RotateCcw, Save, SearchCheck, Square, Trash2,
} from "lucide-react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { AcpAgentIcon, openAcpSessionTab, resolveHarnessIconProps, useAcpSelector } from "@/features/acp";
import { Status, SubtreeBadge, TaskAcceptanceProvider, TaskOrder, TaskStatusControl } from "./details";
import { explorerRows, filterRows, liveRun, visibleRows, type ExplorerRow } from "./explorer-rows";
import { RunActivity, RunSessionButton } from "./run-record";
import { goalTurns, taskControls, pendingSession, taskStatus, type TaskIndex, type Task, type TaskCommand } from "./model";
import type { WorkRequest } from "./task-center";
import { toast } from "sonner";
import { gatewayRequest, GatewayHttpError } from "@/gateway";
import { useWorkSnapshot } from "./work-snapshot";
import "./task-tree.css";

const transfer = "application/x-autonomics-task";

type Props = {
  dashboard: ReturnType<typeof useTaskDashboard>;
  tree: TaskIndex;
  show: (request: WorkRequest) => void;
};

type Command = (task: Task, kind: TaskCommand) => void;

const menuIcons: Record<TaskCommand, LucideIcon> = {
  executionModes: ListTree, archive: Archive, restore: ArchiveRestore, newTask: CornerDownRight, start: Play, edit: Pencil, move: Move,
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
  const other = available.filter(kind => !["newTask", "start", "cancel", "cancelRun", "deleteTask"].includes(kind));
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
      {task.archived_by ? (available.includes("restore") ? item("restore") :
        <p className="px-2 py-1 text-xs text-muted-foreground">{t("restoreParent")}</p>) : <>
        <ContextMenuSeparator />
        {item("newTask")}
        <ContextMenuItem disabled={!canAddSibling} onClick={() => parent ? command(parent, "newTask") : onNewRoot()}>
          <Plus />{t("newSibling")}
        </ContextMenuItem>
        {item("start")}
        {hint && <p className="px-2 py-1 text-xs text-muted-foreground">{t(hint)}</p>}
        {other.length > 0 && <ContextMenuSeparator />}
        {other.map(kind => item(kind))}
        <ContextMenuSeparator />
        {danger.map(kind => item(kind, true))}
        {controls.disabled("archive") && <p className="px-2 py-1 text-xs text-muted-foreground">{t("archiveLocked")}</p>}
      </>}
    </ContextMenuContent>
  </ContextMenu>;
}

type Placement = "before" | "after" | "inside";

export function useTaskDrag(tree: TaskIndex, projectId: string, moved: (task: Task, parent?: Task) => void) {
  const { t } = useTranslation("work");
  const { refresh } = useWorkSnapshot(projectId, false);
  const [drag, setDrag] = useState<Task>();
  const [target, setTarget] = useState<string>();
  const [saving, setSaving] = useState(false);
  const excluded = useMemo(() => new Set(drag ? [drag, ...tree.descendants(drag)].map(n => n.id) : []), [drag, tree]);

  function reset() {
    setDrag(undefined);
    setTarget(undefined);
  }

  async function move(task: Task, parent: Task | undefined, placement: Placement, anchor?: Task) {
    setSaving(true);
    try {
      await gatewayRequest("POST", "/tasks/" + task.id + "/actions", {
        version: task.version,
        action: { kind: "move", parent_id: parent?.id ?? null,
          before_id: placement === "before" ? anchor?.id : undefined,
          after_id: placement === "after" ? anchor?.id : undefined },
      });
      await refresh(true);
      moved(task, parent);
    } catch (error) {
      toast.error(error instanceof GatewayHttpError && error.status === 409
        ? t("conflict") + " " + error.message : String(error));
      await refresh(true);
    } finally {
      setSaving(false);
    }
  }

  function dropZone(anchor?: Task) {
    const key = anchor?.id ?? "root";
    function resolve(event: DragEvent) {
      if (!drag || excluded.has(key)) return;
      const rect = event.currentTarget.getBoundingClientRect();
      const fraction = (event.clientY - rect.top) / rect.height;
      const placement: Placement = !anchor ? "inside" : fraction < 0.28 ? "before" : fraction > 0.72 ? "after" : "inside";
      const parent = placement === "inside" ? anchor : tree.byId.get(anchor?.parent_id ?? "");
      const dest = parent?.id ?? null;
      if (dest !== drag.parent_id && parent && !tree.expandable(parent)) return;
      if (dest === drag.parent_id) {
        const siblings = tree.children.get(dest) ?? [];
        const index = siblings.findIndex(task => task.id === drag.id);
        if (placement === "inside" ? index === siblings.length - 1
          : siblings[index + (placement === "before" ? 1 : -1)]?.id === key) return;
      }
      return { placement, parent };
    }
    return {
      "data-target": target === key + ":inside",
      "data-insert": target === key + ":before" ? "before" : target === key + ":after" ? "after" : undefined,
      onDragOver(event: DragEvent) {
        const drop = resolve(event);
        if (!drop) return setTarget(undefined);
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        setTarget(key + ":" + drop.placement);
      },
      onDragLeave(event: DragEvent) {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        setTarget(prev => prev?.startsWith(key + ":") ? undefined : prev);
      },
      onDrop(event: DragEvent) {
        const drop = resolve(event);
        if (!drop || !drag || event.dataTransfer.getData(transfer) !== drag.id) return;
        event.preventDefault();
        event.stopPropagation();
        reset();
        void move(drag, drop.parent, drop.placement, anchor);
      },
    };
  }
  function dragSource(task: Task, draggable: boolean) {
    return {
      draggable: draggable && !saving,
      onDragStart(event: DragEvent) {
        event.dataTransfer.setData(transfer, task.id);
        event.dataTransfer.effectAllowed = "move";
        setDrag(task);
      },
      onDragEnd: reset,
    };
  }
  const root = drag && <div className="task-drop-root" {...dropZone()}><ListTree size={14} />{t("root")}</div>;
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
  const priority = ["permission", "question", "subtree_turn_limit", "subtree_time_limit", "subtree_scope_changed", "plan_draft", "goal_waiting_user", "goal_paused", "running", "in_review", "failed", "blocked", "waiting_order", "queued", "in_progress", "todo"];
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
  return { projectId, items, summaries, counts, active, select, expand, reveal, canFold, anyOpen, toggleAll };
}

function Progress({ progress, label }: { progress: Task["progress"]; label: string }) {
  const { done, total } = progress;
  return <span className="task-tree-count" title={label} data-complete={done === total}>
    <span className="work-progress"><span style={{ width: done / total * 100 + "%" }} /></span>
    <span>{done}/{total}</span>
  </span>;
}

function Attempt({ row }: { row: Extract<ExplorerRow, { kind: "attempt" }> }) {
  const { t } = useTranslation("work");
  const { task, run } = row;
  const sessionId = run.binding?.session_id ?? run.claimed_session_id;
  const title = useAcpSelector(s => s.sessions.find(session =>
    session.id === sessionId && session.workspace_id === task.input.workspace_id)?.title?.trim());
  const harnesses = useAcpSelector(s => s.harnesses);
  const id = run.harness_id || task.input.harness_id;
  const name = harnesses.find(h => h.id === id)?.name ?? id;
  const icon = resolveHarnessIconProps({ harness_id: id, harness_name: name }, harnesses);
  return <>
    <AcpAgentIcon {...icon} variant="inline" size={13} />
    <span className="truncate" title={[title, row.name, name, run.model].filter(Boolean).join(" · ")}>{title || row.name}</span>
    {title && task.history.length > 0 && <small title={row.name}>#{run.attempt}</small>}
    {!!run.turns?.length && <small>{t("turnCount", { count: run.turns.length })}</small>}
  </>;
}

function SidebarEntry({ row }: { row: ExplorerRow }) {
  const { t } = useTranslation("work");
  const { task, kind, progress } = row;
  if (kind === "attempt") return <Attempt row={row} />;
  const Icon = task.status === "done" ? ClipboardCheck : ClipboardList;
  const showMetrics = !!progress?.total || !!pendingSession(task);
  const marker = <TaskStatusControl task={task} dotOnly={!showMetrics} />;
  return <>
    <span className="task-node-heading">
      <Icon className="task-clipboard" size={14} data-done={task.status === "done"} />
      {row.depth > 5 && <small title={t("level", { n: row.depth + 1 })}>{row.depth + 1}</small>}
      <span className="task-node-title">{task.title}</span>
      <SubtreeBadge task={task} />
      <TaskOrder task={task} blocker={row.orderBlocker} compact />
      {!!row.pendingChildren && <span className="task-attention" title={t("pendingChildren", { n: row.pendingChildren })}>{row.pendingChildren}</span>}
      {!showMetrics && marker}
    </span>
    {showMetrics && <span className="task-node-metrics">
      {marker}
      {!!progress?.total && <Progress progress={progress} label={t("children")} />}
    </span>}
    {task.current?.goal && task.current.status === "driving" && <span className="task-node-metrics truncate">
      Goal {goalTurns(task.current)} / {(task.current.execution_policy?.limits.max_turns ?? 0) + task.current.goal.extra_turns}
      <span className="truncate">{t("status." + taskStatus(task))}</span>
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
  const command: Command = (task, kind) => {
    if (kind === "newTask") dashboard.reveal(task);
    show({ section: "tasks", id: task.id, action: "command", version: task.version, command: kind });
  };
  const { dragSource, dropZone, root } = useTaskDrag(tree, dashboard.projectId, (_, parent) => {
    if (parent) dashboard.expand(parent.id, true);
  });

  function keyDown(event: KeyboardEvent<HTMLDivElement>, index: number) {
    if (event.target !== event.currentTarget) return;
    const { row, folder, expanded } = items[index];
    const session = row.kind === "task" && pendingSession(row.task);
    let next = index;
    switch (event.key) {
      case "Enter": case " ":
        if (event.key === "Enter" && session) openAcpSessionTab(session);
        else event.currentTarget.click();
        break;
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
    if (next !== index && items[next]) list.current?.querySelectorAll<HTMLElement>(".task-node")[next]?.focus();
  }

  return <TaskAcceptanceProvider tree={tree}><div className="task-dashboard">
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
        const session = isTask && pendingSession(task);
        const onOpen = () => show({ section: "tasks", id: task.id, rowKey: key });
        const title = name;
        const attrs = {
          className: "task-branch", "data-kind": kind, "data-task-id": task.id,
          style: { "--depth": depth } as CSSProperties,
        };
        const content = <>
          {folder ? <button className="task-tree-toggle" tabIndex={-1}
            aria-label={t("toggleBranch", { title: task.title })} aria-expanded={expanded} onClick={toggle}>
            <ChevronRight size={13} />
          </button> : <span className="task-tree-spacer" />}
          <div className="task-node" role="treeitem" title={title} aria-level={depth + 1}
            aria-expanded={folder ? expanded : undefined} tabIndex={tabStop === key ? 0 : -1}
            onFocus={() => setFocus(key)} onKeyDown={event => keyDown(event, index)}
            {...(controls && dragSource(task, controls.more.includes("move")))}
            onClick={event => {
              if (session && (event.target as Element).closest(".work-status")) openAcpSessionTab(session);
              else onOpen();
            }}>
            <SidebarEntry row={row} />
          </div>
          {row.kind === "attempt" && <>
            <RunSessionButton run={row.run} compact />
            <Status value={row.run.status} dotOnly />
          </>}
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
  </div></TaskAcceptanceProvider>;
}
