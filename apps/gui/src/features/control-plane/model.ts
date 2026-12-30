import type { TFunction } from "i18next";
import type { AcpWorkspace, HarnessConfig, SessionGoal } from "@/features/acp";

export type Section = "tasks" | "archives";
type DecisionRecord = {
  version: number;
  at: number;
  reviewer: string;
  action: { kind: string; task_id?: string; run_id?: string; note?: string; description?: string; evidence?: string };
  criterion_revision?: number | null;
  evidence_sha256: string | null;
};
export const fields = ["completed", "pending", "decisions", "verification", "artifacts"] as const;
export type Checkpoint = Record<typeof fields[number], string[]>;
export type TaskTurn = {
  turn_id: string;
  origin?: "dispatch" | "goal_auto" | "chat" | "revision" | "recovery" | "imported";
  prompt_preview: string;
  model: string | null;
  started_at: number;
  finished_at: number | null;
  status: string;
  files: number;
};
export type TaskDiscussion = Omit<TaskTurn, "origin" | "files"> & {
  run_id: string;
  session_id: string;
  reply_preview: string;
};
export type TaskTurnDetail = {
  prompt: string;
  task_context: Run["task_context"];
  result: Run["result"];
};
export type SubtreeOptions = {
  parent_mode: "rollup" | "summarize";
  max_turns: number;
  window_minutes: number;
  max_parallel: number;
};
export type SubtreeGoal = {
  id: string;
  revision: number;
  state: "running" | "waiting" | "paused" | "turn_limit" | "time_limit" | "finished" | "stopped";
  options: SubtreeOptions;
  used_turns: number;
  deadline: number;
  members: {
    task_id: string;
    version: number;
    role: "skipped" | "leaf" | "rollup" | "summary";
    run_id: string | null;
    harness_id: string | null;
    session_id: string | null;
  }[];
};
export type ExecutionPolicy = {
  mode: "direct" | "goal";
  persistent?: boolean;
  task_version?: number;
  after_turn?: string;
  plan_revision?: number;
  objective: string;
  done_when: string;
  required_paths: string[];
  limits: { max_turns: number; window_minutes: number; max_stalled_turns: number };
};
export type PlanSummary = {
  revision: number;
  status: "generating" | "draft" | "approved" | "discarded" | "failed";
  session_id?: string | null;
  harness_id: string;
  error?: string | null;
};
export type GoalCheck = NonNullable<SessionGoal["last_check"]> & {
  turn_id: string;
  at: number;
  evidence: string;
};
export type Run = {
  execution_policy?: ExecutionPolicy;
  goal?: {
    start_turn?: number;
    phase: "running" | "checking" | "continue_pending" | "waiting_user" | "paused" | "stopped";
    generation: string;
    extra_turns: number;
    deadline: number;
    reason?: string | null;
    checks: GoalCheck[];
  };
  turns?: TaskTurn[];
  candidate_turn_id?: string;
  id: string;
  attempt: number;
  status: string;
  created_at: number;
  finished_at: number | null;
  cancel_requested_at: number | null;
  harness_id: string | null;
  claimed_session_id?: string;
  dispatch_root_id?: string;
  subtree?: { id: string; role: "leaf" | "summary"; children: string[] };
  binding: { session_id: string; turn_id: string } | null;
  model: string | null;
  result: { usage?: { used?: number; size?: number } | null; assistant_text: string; error: string | null; touched_paths: string[]; diff_turn_id?: string; stop_reason: string | null } | null;
  reconciliation: string | null;
  checkpoint: Checkpoint | null;
  scheduled_at: number | null;
  task_context?: {
    revision?: { run_id: string; note: string };
    task?: Pick<Task, "title" | "description" | "version">;
    ancestors?: { title: string }[];
    completed_children?: { task_id: string; title: string; summary: string }[];
    constraints: string[];
  };
  context: Checkpoint | null;
  review: { source_turn_ids?: string[]; through_turn_id?: string; decision: string; reviewer: string; at: number; note: string; evidence: string | null; evidence_sha256: string | null } | null;
};
export type Task = {
  plan?: PlanSummary;
  subtree_goal?: SubtreeGoal;
  subtree_wait?: "paused" | "turn_limit" | "time_limit" | "parallel" | "dependency" | "children" | "scope_changed";
  id: string;
  version: number;
  updated_at: number;
  project_id: string;
  parent_id: string | null;
  archived_by?: string;
  title: string;
  description: string;
  priority: number;
  sort_order: number;
  ordered: boolean;
  order_blocked_by?: string;
  depends_on: string[];
  constraints: string[];
  decisions: DecisionRecord[];
  paused: boolean;
  progress: { done: number; total: number };
  input: { workspace_id: string; harness_id: string; allowed_harness_ids: string[] };
  status: "todo" | "in_progress" | "blocked" | "in_review" | "done" | "cancelled";
  current?: Run;
  history: Run[];
  discussions?: TaskDiscussion[];
  attention?: "plan" | "goal" | "permission" | "question" | "review" | "changes_requested" | "failure" | "missed_schedule" | "reconciliation";
};
export type Data = {
  tasks: Task[];
  workspaces: AcpWorkspace[];
  harnesses: HarnessConfig[];
};
export type TaskCommand = "executionModes" | "archive" | "restore" | "newTask" | "edit" | "move" | "start" | "pause" | "resume" | "complete" | "cancel"
  | "deleteTask" | "cancelRun" | "retry" | "confirm" | "reconcile" | "audit" | "checkpoint" | "continue";
export type Action =
  | { kind: "newTask" }
  | { kind: TaskCommand; task: Task };
export type Navigate = (section: Section, id?: string) => void;
export type Open = (action: Action) => void;
export const date = (ms: number) => new Date(ms).toLocaleString(document.documentElement.lang || undefined, { dateStyle: "medium", timeStyle: "short" });
// Named reviewers on historical snapshots and ACP session identities stay intact.
export const reviewerName = (id: string, t: TFunction<"work">) => id === "user:local" ? t("localUser") : id;
export const harnessName = (data: Data, id: string) => data.harnesses.find(h => h.id === id)?.name ?? id;
export const workspaceName = (data: Data, task: Task) => data.workspaces.find(w => w.id === task.input.workspace_id)?.name ?? task.input.workspace_id;
export type Write = (method: string, path: string, body?: unknown) => Promise<unknown>;

export const unresolved = (task: Task) => ["preparing", "dispatching", "running", "driving", "unknown"].includes(task.current?.status ?? "");
export const openTask = (task: Task) => !task.paused && !["done", "cancelled"].includes(task.status);
export function pendingSession(task: Task) {
  return (task.attention === "permission" || task.attention === "question") ? task.current?.binding?.session_id : undefined;
}

export const pendingPlan = (task: Task) => !!task.plan && ["generating", "draft", "failed"].includes(task.plan.status);
export const activeSubtree = (task: Task) => !!task.subtree_goal && !["stopped", "finished"].includes(task.subtree_goal.state);
export const goalTurns = (run: Run) => Math.max(0, (run.turns?.length ?? 0) - (run.goal?.start_turn ?? 0));
export const activeGoal = (task: Task) => !!task.current?.goal && task.current.goal.phase !== "stopped"
  && ["running", "dispatching", "driving"].includes(task.current.status);
export function taskStatus(task: Task) {
  if (task.attention === "permission" || task.attention === "question" || task.attention === "changes_requested") return task.attention;
  if (task.attention === "failure") return task.current?.status ?? "failed";
  if (task.paused) return "paused";
  if (pendingPlan(task)) return "plan_" + task.plan!.status;
  if (task.subtree_wait) return "subtree_" + task.subtree_wait;
  if (task.current?.status === "driving") return "goal_" + task.current.goal?.phase;
  const status = task.current?.status;
  if (task.order_blocked_by && !status && task.status === "blocked") return "waiting_order";
  return status && ["scheduled", "queued", "awaiting_claim", "needs_confirmation", "running", "unknown", "failed"].includes(status)
    ? status : task.status;
}

export function taskOptionLabel(task: Task, depth: number) {
  const prefix = depth > 6 ? "… " + (depth + 1) + " · " : "";
  return "　".repeat(Math.min(depth, 6)) + prefix + task.title;
}

export function taskIndex(allTasks: Task[], archived = false) {
  const all = new Map(allTasks.map(task => [task.id, task]));
  const tasks = allTasks.filter(task => !!task.archived_by === archived);
  const archivedParents = new Set(allTasks.filter(t => t.archived_by).map(t => t.parent_id));
  const byId = new Map(tasks.map(task => [task.id, task]));
  const children = new Map<string | null, Task[]>();
  for (const task of tasks) {
    const parent = task.parent_id && byId.has(task.parent_id) ? task.parent_id : null;
    const list = children.get(parent) ?? [];
    list.push(task);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
  function ancestors(task: Task) {
    const path: Task[] = [];
    let current = all.get(task.parent_id ?? "");
    while (current && path.length < all.size) {
      path.push(current);
      current = all.get(current.parent_id ?? "");
    }
    return path.reverse();
  }
  function descendants(task: Task) {
    const nodes = [...children.get(task.id) ?? []];
    for (let i = 0; i < nodes.length && i < tasks.length; i++) nodes.push(...children.get(nodes[i].id) ?? []);
    return nodes;
  }
  function rows(folded = new Set<string>()) {
    const result: { task: Task; depth: number }[] = [];
    const stack = (children.get(null) ?? []).map(task => ({ task, depth: 0 })).reverse();
    while (stack.length) {
      const row = stack.pop()!;
      result.push(row);
      if (folded.has(row.task.id)) continue;
      const nested = children.get(row.task.id) ?? [];
      for (let i = nested.length - 1; i >= 0; i--) stack.push({ task: nested[i], depth: row.depth + 1 });
    }
    return result;
  }
  const orderBlocker = (task: Task) => all.get((all.get(task.id) ?? task).order_blocked_by ?? "");
  const predecessors = (parentId: string | null, taskId?: string) => {
    const peers = children.get(parentId) ?? [];
    const index = taskId ? peers.findIndex(task => task.id === taskId) : peers.length;
    return peers.slice(0, Math.max(0, index));
  };
  const ready = (task: Task) => {
    const latest = all.get(task.id) ?? task;
    return !latest.order_blocked_by && latest.depends_on.every(id => all.get(id)?.status === "done");
  };
  // In preorder each subtree is contiguous. Aggregate incoming link positions
  // and running descendants once for all rows, including collapsed branches.
  const order = rows();
  const state = new Map(order.map(({ task }, i) => [task.id, {
    pending: Number(!!task.attention), start: i, end: i, minRef: i, maxRef: i, busy: unresolved(task) || !!task.current?.subtree && task.current.status === "queued", active: !archived && openTask(task),
    archivedChild: archivedParents.has(task.id),
    archiveLocked: ["queued", "scheduled", "needs_confirmation"].includes(task.current?.status ?? ""),
    expandable: !archived && !task.paused && task.status !== "cancelled",
    queued: task.current?.status === "queued" && !!task.current.dispatch_root_id, planned: false,
  }]));
  for (const { task } of order) {
    const entry = state.get(task.id)!;
    if (task.parent_id && !state.get(task.parent_id)?.active) entry.active = false;
    if (task.parent_id && !state.get(task.parent_id)?.expandable) entry.expandable = false;
    entry.planned = entry.active && !task.current;
    const link = (id?: string) => {
      const target = id && state.get(id);
      if (target) {
        target.minRef = Math.min(target.minRef, entry.start);
        target.maxRef = Math.max(target.maxRef, entry.start);
      }
    };
    task.depends_on.forEach(link);
    task.decisions.forEach(d => link(d.action.task_id));
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const { task } = order[i];
    const entry = state.get(task.id)!;
    const parent = task.parent_id && state.get(task.parent_id);
    if (parent) {
      parent.pending += entry.pending;
      parent.end = Math.max(parent.end, entry.end);
      parent.minRef = Math.min(parent.minRef, entry.minRef);
      parent.maxRef = Math.max(parent.maxRef, entry.maxRef);
      parent.busy ||= entry.busy;
      parent.archiveLocked ||= entry.archiveLocked;
      parent.archivedChild ||= entry.archivedChild;
      parent.planned ||= entry.planned;
      parent.queued ||= entry.queued;
    }
  }
  const active = (task: Task) => !!state.get(task.id)?.active;
  const expandable = (task: Task) => !!state.get(task.id)?.expandable;
  const busy = (task: Task) => !!state.get(task.id)?.busy;
  const planned = (task: Task) => !!state.get(task.id)?.planned;
  const queued = (task: Task) => !!state.get(task.id)?.queued;
  const branch = (task: Task) => {
    const entry = state.get(task.id);
    return entry ? order.slice(entry.start, entry.end + 1) : [];
  };
  const referenced = (task: Task) => {
    const entry = state.get(task.id);
    return entry && (entry.minRef < entry.start || entry.maxRef > entry.end);
  };
  const archiveLocked = (task: Task) => !!state.get(task.id)?.archiveLocked || busy(task);
  const archivedChild = (task: Task) => !!state.get(task.id)?.archivedChild;
  const pendingChildren = (task: Task) => (state.get(task.id)?.pending ?? 0) - Number(!!task.attention);
  const pendingCount = tasks.filter(task => task.attention).length;
  return { pendingCount, pendingChildren, all, archived, archiveLocked, archivedChild, byId, children, ancestors, descendants, rows, ready, orderBlocker, predecessors, active, expandable, busy, planned, queued, branch, referenced };
}
export type TaskIndex = ReturnType<typeof taskIndex>;

export function taskControls(task: Task, tree: TaskIndex) {
  const run = task.current;
  const active = tree.active(task);
  const expandable = tree.expandable(task);
  const final = task.status === "done";
  const resolved = task.progress.total === task.progress.done;
  const canRetry = !!run && ["failed", "cancelled", "abandoned"].includes(run.status);
  const canContinue = canRetry || run?.review?.decision === "return";
  const busy = tree.busy(task);
  const deleteBlock = tree.referenced(task) ? "deleteReferenced" : busy ? "deleteRunning" : tree.archivedChild(task) ? "deleteArchived" : undefined;
  const primary: TaskCommand[] = [];
  const more: TaskCommand[] = [];
  const canFinish = active && !pendingPlan(task) && resolved && tree.ready(task) && (!run || run.review?.decision === "accept");
  if (canFinish && task.status === "in_review") primary.push("complete");
  if (pendingPlan(task) || activeGoal(task) || activeSubtree(task)) primary.push("executionModes");
  else if (task.plan || run?.goal || task.subtree_goal) more.push("executionModes");
  if (tree.planned(task) && !pendingPlan(task) && !activeSubtree(task)) primary.push("start");
  if (run?.status === "succeeded" && !run.review) primary.push("audit");
  if (run?.status === "needs_confirmation" && active && tree.ready(task)) primary.push("confirm");
  if (run?.status === "unknown") primary.push("reconcile");
  if (canRetry && !task.paused && tree.ready(task) && tree.ancestors(task).every(openTask)) primary.push("retry");
  if (canContinue && run?.checkpoint && !task.paused && tree.ready(task) && tree.ancestors(task).every(openTask)) primary.push("continue");
  if (expandable) primary.push("newTask");
  if (canFinish && task.status !== "in_review") primary.push("complete");
  if (run && run.review?.decision !== "accept" && !final) more.push("checkpoint");
  if (expandable) more.push("edit");
  const parent = tree.byId.get(task.parent_id ?? "");
  if (!busy && !tree.queued(task) && parent?.status !== "done" &&
    !parent?.decisions.some(event => event.action.task_id === task.id)) more.push("move");
  if (!final && task.status !== "cancelled") {
    more.push(task.paused ? "resume" : "pause");
    if (!run && resolved) more.push("cancel");
  }
  if (run && ["awaiting_claim", "scheduled", "queued", "needs_confirmation", "preparing", "running", "dispatching", "driving"].includes(run.status)) primary.push("cancelRun");
  more.push("archive", "deleteTask");
  const disabled = (kind: TaskCommand) => kind === "archive" ? tree.archiveLocked(task)
    : kind === "deleteTask" ? !!deleteBlock : kind === "cancelRun" && !!run?.cancel_requested_at;
  const label = (kind: TaskCommand) => kind === "newTask" ? "newChild"
    : kind === "start" && run ? "dispatchChildren"
    : kind === "cancelRun" && disabled(kind) ? "cancelling" : kind;
  if (task.archived_by) {
    const canRestore = task.archived_by === task.id && !parent;
    return { primary: canRestore ? ["restore" as const] : [], more: [] as TaskCommand[],
      disabled, label, canContinue: false, deleteBlock: undefined, active, expandable, acceptance: undefined };
  }
  const acceptance = taskStatus(task) === "in_review"
    ? primary.find(kind => kind === "audit" || kind === "complete")
    : undefined;
  return { primary, more, disabled, label, canContinue, deleteBlock, active, expandable, acceptance };
}
