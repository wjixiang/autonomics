import type { AcpWorkspace, HarnessConfig, PendingPermission } from "@/features/acp";

export type Section = "goals" | "tasks" | "inbox";
export type Criterion = {
  id: string;
  description: string;
  revision: number;
  accepted_at_version: number | null;
};
type GoalRecord = {
  version: number;
  at: number;
  reviewer: string;
  action: { kind: string; criterion_id?: string; task_id?: string; run_id?: string; note?: string; description?: string };
  criterion_revision: number | null;
  evidence_sha256: string | null;
};
export type Goal = {
  id: string;
  original: { project_id?: string | null; objective: string; constraints: string[]; criteria: Pick<Criterion, "id" | "description">[] };
  version: number;
  updated_at: number;
  status: "active" | "paused" | "closed";
  criteria: Criterion[];
  history: GoalRecord[];
};

export const fields = ["completed", "pending", "decisions", "verification", "artifacts"] as const;
export type Checkpoint = Record<typeof fields[number], string[]>;
export type Run = {
  id: string;
  attempt: number;
  status: string;
  created_at: number;
  finished_at: number | null;
  cancel_requested_at: number | null;
  harness_id: string | null;
  claimed_session_id?: string;
  binding: { session_id: string; turn_id: string } | null;
  model: string | null;
  result: { assistant_text: string; error: string | null; touched_paths: string[]; stop_reason: string | null } | null;
  reconciliation: string | null;
  checkpoint: Checkpoint | null;
  goal_context?: { objective: string; version: number; criteria: Criterion[]; constraints: string[] };
  context: Checkpoint | null;
  review: { decision: string; reviewer: string; at: number; note: string; evidence: string | null; evidence_sha256: string | null } | null;
};
export type Task = {
  id: string;
  version: number;
  updated_at: number;
  input: { objective: string; goal_id: string | null; workspace_id: string; harness_id: string; allowed_harness_ids: string[]; await_claim?: boolean; scheduled_at: number | null };
  status: string;
  goal_constraints: string[];
  current: Run;
  history: Run[];
};
export type Item = {
  task_id: string;
  run_id: string;
  version: number;
  kind: string;
  read: boolean;
  updated_at: number;
  request: PendingPermission | null;
};
export type Data = {
  goals: Goal[];
  tasks: Task[];
  inbox: Item[];
  workspaces: AcpWorkspace[];
  harnesses: HarnessConfig[];
};
export type Action =
  | { kind: "newGoal" }
  | { kind: "newTask"; goal?: Goal }
  | { kind: "pause" | "resume" | "close" | "deleteGoal"; goal: Goal }
  | { kind: "revise" | "verify"; goal: Goal; criterion: Criterion }
  | { kind: "deleteTask" | "cancelRun" | "retry" | "confirm" | "reconcile" | "accept" | "return" | "checkpoint" | "continue"; task: Task };
export type Navigate = (section: Section, id?: string) => void;
export type Open = (action: Action) => void;
export const runPath = (task: Task) => `/tasks/${task.id}/runs/${task.current.id}`;
export const itemKey = (item: Item) => [item.task_id, item.run_id, item.kind, item.request?.request_id].join("/");
export const date = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
export const harnessName = (data: Data, id: string) => data.harnesses.find(h => h.id === id)?.name ?? id;
export const workspaceName = (data: Data, task: Task) => data.workspaces.find(w => w.id === task.input.workspace_id)?.name ?? task.input.workspace_id;
export const progress = (goal: Goal) => goal.criteria.filter(c => c.accepted_at_version != null).length;
export type Write = (method: string, path: string, body?: unknown) => Promise<unknown>;

export function unresolved(task: Task) {
  return task.status === "executing" || task.status === "needs_reconciliation";
}

export function goalControls(goal: Goal, linked: Task[]) {
  return {
    active: goal.status === "active",
    canDelete: !linked.some(unresolved),
    editable: goal.status !== "closed",
    canClose: progress(goal) === goal.criteria.length &&
      !linked.some(task => ["awaiting_claim", "scheduled", "needs_confirmation", "executing", "needs_reconciliation"].includes(task.status)),
  };
}

export type TaskCommand = Extract<Action, { task: Task }>["kind"];
export function taskControls(task: Task, goal?: Goal) {
  const active = !task.input.goal_id || goal?.status === "active";
  const canRetry = ["failed", "cancelled"].includes(task.status);
  const canContinue = canRetry || task.status === "changes_requested";
  const commands: { kind: TaskCommand; disabled?: boolean; variant?: "outline" | "destructive" }[] = [];
  if (task.status === "needs_review") commands.push({ kind: "accept" }, { kind: "return", variant: "outline" });
  if (task.status === "needs_confirmation") commands.push({ kind: "confirm", disabled: !active });
  if (task.status === "needs_reconciliation") commands.push({ kind: "reconcile" });
  if (canRetry) commands.push({ kind: "retry", disabled: !active });
  if (canContinue && task.current.checkpoint) commands.push({ kind: "continue", disabled: !active });
  if (task.status !== "accepted") commands.push({ kind: "checkpoint", variant: "outline" });
  if (["awaiting_claim", "scheduled", "needs_confirmation", "executing"].includes(task.status)) {
    commands.push({ kind: "cancelRun", variant: "destructive", disabled: !!task.current.cancel_requested_at });
  }
  const referenced = goal?.history.some(record => record.action.task_id === task.id);
  const deleteBlock = referenced ? "deleteReferenced" : unresolved(task) ? "deleteRunning" : undefined;
  commands.push({ kind: "deleteTask", variant: "destructive", disabled: !!deleteBlock });
  return { active, canContinue, commands, deleteBlock };
}
