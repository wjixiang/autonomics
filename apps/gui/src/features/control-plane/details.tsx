import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type LucideIcon, ArrowUpRight, CalendarClock, ClipboardCheck, ChevronDown, ChevronRight, CircleCheck, Ellipsis, Flag, Folder, Hourglass, ListOrdered, Play, Plus, RotateCcw } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ReportEditorId, WorkReport } from "./work-report";
import { ExecutionDialog } from "./task-modes";
import { activeGoal, activeSubtree, pendingPlan } from "./model";
import { TaskAcceptanceDialog, type TaskAcceptance } from "./action-dialog";
import { Button } from "@/components/ui/button";
import { openAcpSessionTab, useAcpSelector } from "@/features/acp";
import { type TaskCommand, type TaskIndex, taskControls, taskStatus, date, reviewerName, workspaceName, type Data, type Navigate, type Open, type Task } from "./model";

export function Status({ value, dotOnly }: { value: string; dotOnly?: boolean }) {
  const { t } = useTranslation("work");
  const label = t("status." + value);
  if (dotOnly) return <span className="work-status" data-status={value} role="img" aria-label={label} title={label} />;
  return <span className="work-status" data-status={value}>{label}</span>;
}

const AcceptanceContext = createContext<{
  tree: TaskIndex;
  open: (action: TaskAcceptance) => void;
  modes: (task: Task) => void;
} | null>(null);

// Keep the dialog independent of the row. Filtering or refreshing can remove its trigger.
export function TaskAcceptanceProvider({ tree, children }: { tree: TaskIndex; children: ReactNode }) {
  const [modes, setModes] = useState<Task>();
  const [action, setAction] = useState<TaskAcceptance>();
  const sourceEditorId = useContext(ReportEditorId);
  const current = action && tree.byId.get(action.task.id);
  return <AcceptanceContext.Provider value={{ tree, open: setAction, modes: setModes }}>
    {modes && <ExecutionDialog task={modes} dismiss={() => setModes(undefined)} />}
    {children}
    {action && <TaskAcceptanceDialog action={action} sourceEditorId={sourceEditorId}
      invalidated={!current || taskControls(current, tree).acceptance !== action.kind}
      dismiss={() => setAction(undefined)} />}
  </AcceptanceContext.Provider>;
}

export function SubtreeBadge({ task }: { task: Task }) {
  const { t } = useTranslation("work");
  const context = useContext(AcceptanceContext);
  if (!context || context.tree.archived || !task.subtree_goal || !activeSubtree(task)) return null;
  const group = task.subtree_goal;
  const label = t("subtree.title") + " · " + task.title;
  return <button type="button" aria-label={label} title={label + " · " + t("subtree.state." + group.state)}
    className={"shrink-0 rounded px-1 text-[11px] tabular-nums hover:bg-muted " + (["time_limit", "turn_limit", "paused"].includes(group.state) ? "text-amber-600 dark:text-amber-400" : "text-primary")}
    onClick={e => { e.stopPropagation(); context.modes(task); }} onDoubleClick={e => e.stopPropagation()}>
    Goal {group.used_turns}/{group.options.max_turns}
  </button>;
}

export function TaskStatusControl({ task, dotOnly }: { task: Task; dotOnly?: boolean }) {
  const { t } = useTranslation("work");
  const context = useContext(AcceptanceContext);
  const status = taskStatus(task);
  const kind = context && !context.tree.archived && status === "in_review"
    && context.tree.byId.has(task.id) && taskControls(task, context.tree).acceptance;
  if (context && !context.tree.archived && !kind && (pendingPlan(task) || activeGoal(task) || activeSubtree(task) || task.subtree_wait) && !["permission", "question"].includes(status)) {
    const hint = t("executionModes") + " · " + task.title;
    return <button type="button" className="work-status task-accept" data-status={status}
      aria-label={hint} title={hint} onClick={event => { event.stopPropagation(); context.modes(task); }}
      onDoubleClick={event => event.stopPropagation()}>{!dotOnly && t("status." + status)}</button>;
  }
  if (!kind) return <Status value={status} dotOnly={dotOnly} />;
  const label = t("status." + status);
  return <button type="button" className="work-status task-accept" data-status={status}
    aria-label={t(kind) + " · " + task.title} title={label + " · " + t(kind)}
    onClick={event => {
      event.stopPropagation();
      context.open({ kind, task });
    }} onDoubleClick={event => event.stopPropagation()}>
    {!dotOnly && label}
  </button>;
}

export function TaskOrder({ task, blocker, compact }: { task: Task; blocker?: Task; compact?: boolean }) {
  const { t } = useTranslation("work");
  const waiting = blocker && task.status !== "done" && task.status !== "cancelled" && !task.archived_by;
  if (!task.ordered && !waiting) return null;
  const Icon = task.ordered ? ListOrdered : Hourglass;
  const hint = waiting ? t("waitingPrevious", { title: blocker.title }) : t("orderedHint");
  return <span className="work-order-tag" data-waiting={!!waiting} data-compact={!!compact} title={hint} aria-label={hint}>
    <Icon size={compact ? 13 : 14} />
    {!compact && t(task.ordered ? "ordered" : "inheritedOrder")}
  </span>;
}

function TaskObjective({ text }: { text: string }) {
  const { t } = useTranslation("work");
  const id = useId();
  const body = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const node = body.current;
    if (!node || expanded) return;
    const observer = new ResizeObserver(() => setOverflows(node.scrollHeight > node.clientHeight + 1));
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, expanded]);

  return <div className="work-objective">
    <p ref={body} id={id} className={expanded ? undefined : "line-clamp-4"}>{text}</p>
    {(expanded || overflows) && <button type="button" className="work-link mt-1.5 text-xs"
      aria-controls={id} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {t(expanded ? "collapseObjective" : "expandObjective")}
      <ChevronDown size={14} className={expanded ? "rotate-180" : undefined} />
    </button>}
  </div>;
}

export function DecisionHistory({ task, navigate }: { task: Task; navigate: Navigate }) {
  const { t } = useTranslation("work");
  return <div className="work-events">
    {[...task.decisions].reverse().map(record => {
      const change = record.action;
      const description = change.description;
      return <div className="work-event" key={record.version}>
        <b>{t(record.criterion_revision ? "historicalCheck" : change.kind)}</b> · {reviewerName(record.reviewer, t)} <small>{date(record.at)}</small>
        {description && <p>{description} {record.criterion_revision && " · v" + record.criterion_revision}</p>}
        {change.task_id ? <button className="work-link" onClick={() => navigate("tasks", change.task_id)}>{change.note}<ArrowUpRight size={13} /></button> : change.note}
        {change.evidence && <WorkReport workspaceId={task.input.workspace_id} text={change.evidence} evidence initialOpen={false} />}
        {record.evidence_sha256 && <small className="block font-mono">SHA-256 {record.evidence_sha256}</small>}
      </div>;
    })}
  </div>;
}

const commandIcons: Partial<Record<TaskCommand, LucideIcon>> = {
  start: Play, newTask: Plus, audit: ClipboardCheck, retry: RotateCcw, complete: CircleCheck, continue: Play, confirm: Play,
};

export function TaskActions({ task, open, controls, showAddChild = false }: { showAddChild?: boolean; task: Task; open: Open; controls: ReturnType<typeof taskControls> }) {
  const { t } = useTranslation("work");
  const { primary, more, disabled, deleteBlock } = controls;
  if (task.archived_by) return primary.includes("restore")
    ? <Button size="sm" variant="outline" onClick={() => open({ kind: "restore", task })}>{t("restore")}</Button>
    : <span className="text-xs text-muted-foreground">{t("restoreParent")}</span>;
  return <div className="work-actions">
    {primary.filter(kind => showAddChild || kind !== "newTask").map((kind, i) => {
      const Icon = commandIcons[kind];
      return <Button key={kind} size="sm" variant={kind === "cancelRun" ? "destructive" : i === 0 ? "default" : "outline"}
        disabled={disabled(kind)} onClick={() => open({ kind, task })}>
        {Icon && <Icon />}{t(controls.label(kind))}
      </Button>;
    })}
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="icon-sm" aria-label={t("more")} title={t("more")} />}>
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto max-w-64">
        {more.map(kind => <DropdownMenuItem key={kind} disabled={disabled(kind)}
          variant={kind === "deleteTask" || kind === "cancel" ? "destructive" : "default"}
          onClick={() => open({ kind, task })}>{t(kind)}</DropdownMenuItem>)}
        {deleteBlock && <p className="px-2 py-1 text-xs text-muted-foreground">{t(deleteBlock)}</p>}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

function TaskLink({ node, navigate }: { node: Task; navigate: Navigate }) {
  return <div className="work-row">
    <button type="button" className="work-row-link" onClick={() => navigate("tasks", node.id)}>
      <span className="min-w-0 flex-1 line-clamp-2">{node.title}</span>
      {node.progress.total > 0 && <small>{node.progress.done}/{node.progress.total}</small>}
    </button>
    <TaskStatusControl task={node} /><ChevronRight size={14} />
  </div>;
}

export function TaskOverview({ task, tree, data, navigate, commands }: {
  task: Task; tree: TaskIndex; data: Data; navigate: Navigate;
  commands?: ReactNode;
}) {
  const { t } = useTranslation("work");
  const parents = tree.ancestors(task);
  const preceding = task.ordered && !tree.archived ? tree.predecessors(task.parent_id, task.id) : [];
  const blocker = tree.orderBlocker(task);
  const run = task.current;
  const controls = taskControls(task, tree);
  const sessions = useAcpSelector(s => s.sessions);
  const recoverySession = run?.binding && ["unknown", "failed"].includes(run.status) && tree.active(task) && tree.ready(task)
    && sessions.find(s => !s.archived && s.id === run.binding?.session_id && s.work_context?.task_id === task.id &&
      s.work_context.run_id === run.id && s.harness_id === run.harness_id);
  const linked = sessions.filter(s => s.work_context?.task_id === task.id && s.id !== run?.binding?.session_id);
  const description = task.description.startsWith(task.title + "\n")
    ? task.description.slice(task.title.length + 1).trimStart() : task.description;

  return <div className="work-overview">
    <div className="work-meta">
      <TaskStatusControl task={task} />
      {parents.length > 0 && <div className="work-path">
        {parents.map(p => <button key={p.id} title={p.title} className="work-link min-w-0" onClick={() => navigate("tasks", p.id)}>
          <ChevronRight size={13} /><span className="truncate">{p.title}</span>
        </button>)}
      </div>}
      {task.priority !== 0 && <span><Flag size={13} />{t("priority")} {task.priority}</span>}
      <span title={t(task.ordered ? "orderedHint" : "unorderedHint")}>{t("executionOrder")} · {t(task.ordered ? "ordered" : "unordered")}</span>
      {run?.scheduled_at && <span><CalendarClock size={13} />{date(run.scheduled_at)}</span>}
      <span className="work-workspace"><Folder size={13} />{workspaceName(data, task)}</span>
    </div>
    <h1>{task.title}</h1>
    {description && description !== task.title && <TaskObjective text={description} />}
    {commands && <div className="work-commands">
      {commands}
      <time dateTime={new Date(task.updated_at).toISOString()}>{t("updated", { date: date(task.updated_at) })}</time>
    </div>}
    {parents.some(p => p.paused) && <p className="work-note">{t("inactiveParent")}</p>}
    {run?.status === "awaiting_claim" && <p className="work-note">{t("awaitClaimHint")}</p>}
    {run?.status === "needs_confirmation" && <p className="work-note">{t("missedHint")}</p>}
    {recoverySession ? <div className="work-actions">
      <button className="work-link" onClick={() => openAcpSessionTab(recoverySession.id)}>
        <ArrowUpRight size={13} />{t("turnOpenRecovery")}
      </button>
      <span className="work-note">{t("turnRecoveryHint")}</span>
    </div> : run?.status === "unknown" && <p className="work-note">{t("unknownHint")}</p>}
    {controls.canContinue && !run?.checkpoint && <p className="work-note">{t("checkpointHint")}</p>}
    {!!linked.length && <div className="work-actions">{linked.map(s =>
      <button className="work-link max-w-full" key={s.id} onClick={() => openAcpSessionTab(s.id)}>
        <ArrowUpRight size={13} /><span className="truncate">{s.title || t("session")}</span>
      </button>)}</div>}
    {blocker && task.status !== "done" && task.status !== "cancelled" && !task.archived_by &&
      <button className="work-link work-order-wait max-w-full justify-self-start" onClick={() => navigate("tasks", blocker.id)}>
        <Hourglass size={13} />
        <span className="line-clamp-2">{t("waitingPrevious", { title: blocker.title })}</span>
        <ChevronRight size={14} />
      </button>}
    {!!preceding.length && <details className="work-dependencies">
      <summary>{t("previousSiblings")} · {preceding.filter(t => t.status === "done").length}/{preceding.length}</summary>
      {preceding.map(node => <TaskLink key={node.id} node={node} navigate={navigate} />)}
    </details>}
    {!!task.depends_on.length && <details className="work-dependencies">
      <summary>{t("dependsOn")} · {task.depends_on.length}</summary>
      {task.depends_on.map(id => tree.all.get(id)).map(n => n && <TaskLink key={n.id} node={n} navigate={navigate} />)}
    </details>}
    {task.depends_on.some(id => tree.all.get(id)?.status !== "done") && <p className="work-note">{t("waitingDependencies")}</p>}
  </div>;
}

export function TaskConstraints({ task, tree, navigate }: { task: Task; tree: TaskIndex; navigate: Navigate }) {
  const { t } = useTranslation("work");
  const sources = [...tree.ancestors(task), task].filter(node => node.constraints.length);
  return sources.map(source => <section key={source.id} className="work-constraints">
    {task.parent_id && (source.id === task.id ? <h2>{t("ownConstraints")}</h2>
      : <button className="work-link" onClick={() => navigate("tasks", source.id)}>
        {t("inherited", { title: source.title })}<ArrowUpRight size={13} />
      </button>)}
    <ol>{source.constraints.map((line, i) => <li key={i}>{line}</li>)}</ol>
  </section>);
}
