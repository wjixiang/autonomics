import type { TFunction } from "i18next";
import { taskStatus, type Run, type TaskDiscussion, type TaskTurn, type Task, type TaskIndex } from "./model";

export type RunPart = "runOutput" | "paths" | "reviewRecord" | "dispatchedTask" | "shared" | "saved" | "runInfo";

export function runParts(run: Run): RunPart[] {
  const parts: RunPart[] = [];
  if (run.result || run.reconciliation || run.status === "succeeded") parts.push("runOutput");
  if (run.result?.touched_paths.length || run.result?.diff_turn_id) parts.push("paths");
  if (run.review) parts.push("reviewRecord");
  if (run.task_context) parts.push("dispatchedTask");
  if (run.context) parts.push("shared");
  if (run.checkpoint) parts.push("saved");
  parts.push("runInfo");
  return parts;
}

export function runPartName(run: Run, part: RunPart, t: TFunction<"work">) {
  const version = run.task_context?.task?.version;
  return t(part) + (part === "dispatchedTask" && version != null ? " · v" + version : "");
}

export const liveRun = (run: Run) => ["preparing", "dispatching", "running"].includes(run.status);

export type ExplorerRow = {
  key: string;
  task: Task;
  depth: number;
  name: string;
  progress?: Task["progress"];
  pendingChildren?: number;
  orderBlocker?: Task;
  count?: number;
  initiallyOpen?: boolean;
} & (
  | { kind: "task" | "constraints" | "runs" | "history" | "discussions" }
  | { kind: "discussion"; run: Run; discussion: TaskDiscussion }
  | { kind: "turn"; run: Run; turn: TaskTurn; index: number }
  | { kind: "attempt"; run: Run }
  | { kind: "runPart"; run: Run; part: RunPart }
);

// Keep subtrees contiguous. A task's own files follow its child tasks, and
// inherited constraints count once per ancestor, even if that branch is closed.
export function explorerRows(tree: TaskIndex, t: TFunction<"work">, sidebar = false) {
  const rows: ExplorerRow[] = [];
  const parents: { task: Task; constraints: number }[] = [];
  function finishTask() {
    const { task, constraints } = parents.pop()!;
    const depth = parents.length + 1;
    const base = { task, depth };
    if (task.current) {
      const folder = task.id + "/runs";
      if (!sidebar) rows.push({ ...base, kind: "runs", key: folder, name: t("runs"), count: task.history.length + 1, initiallyOpen: liveRun(task.current) });
      // Sidebar sessions are direct children but keep the keys used to reveal attempts in the task center.
      for (const run of [task.current, ...task.history.slice().reverse()]) {
        if (sidebar && !run.binding?.session_id && !run.claimed_session_id) continue;
        const key = folder + "/" + run.id;
        rows.push({ task, run, depth: sidebar ? depth : depth + 1, kind: "attempt", key, name: t("attempt", { n: run.attempt }) });
        if (sidebar) continue;
        run.turns?.forEach((turn, index) => {
          const name = turn.prompt_preview || run.task_context?.task?.title || t("runOutput");
          rows.push({ task, run, turn, index, depth: depth + 2, kind: "turn", key: key + "/turn/" + turn.turn_id, name });
        });
        for (const part of runParts(run)) {
          if (run.turns?.length && (part === "runOutput" || part === "paths")) continue;
          rows.push({
            task, run, part, depth: depth + 2, kind: "runPart", key: key + "/" + part,
            name: runPartName(run, part, t),
            count: part === "paths" ? run.result?.touched_paths.length : undefined,
          });
        }
      }
    }
    if (sidebar) return;
    if (task.current && task.discussions?.length) {
      const folder = task.id + "/discussions";
      const runs = new Map([task.current, ...task.history].map(run => [run.id, run]));
      rows.push({ ...base, kind: "discussions", key: folder, name: t("turnDiscussion"), count: task.discussions.length,
        initiallyOpen: task.discussions.some(item => item.status === "running") });
      for (const discussion of task.discussions) {
        const run = runs.get(discussion.run_id);
        if (!run || run.binding?.session_id !== discussion.session_id) continue;
        rows.push({ task, run, discussion, depth: depth + 1, kind: "discussion", key: folder + "/" + discussion.turn_id,
          name: discussion.prompt_preview || t("turnDiscussion") });
      }
    }
    if (constraints) rows.push({ ...base, key: task.id + "/constraints", kind: "constraints", name: t("constraints"), count: constraints });
    if (task.decisions.length) rows.push({ ...base, key: task.id + "/history", kind: "history", name: t("history"), count: task.decisions.length });
  }
  for (const { task, depth } of tree.rows()) {
    while (parents.length > depth) finishTask();
    parents.push({ task, constraints: (parents.at(-1)?.constraints ?? 0) + task.constraints.length });
    rows.push({
      key: task.id, name: task.title, kind: "task", task, depth, pendingChildren: tree.pendingChildren(task), progress: task.progress,
      orderBlocker: tree.orderBlocker(task),
      initiallyOpen: task.progress.total > 0 || (!sidebar && !rows.length),
    });
  }
  while (parents.length) finishTask();
  return rows;
}

export function filterRows(rows: ExplorerRow[], query: string, filter: string, t: TFunction<"work">) {
  const term = query.trim().toLocaleLowerCase();
  if (!term && !filter) return { rows, firstMatch: undefined };
  const include = new Set<string>();
  const path: string[] = [];
  const matchedTasks = new Set<string>();
  let firstMatch: string | undefined;
  for (const row of rows) {
    const { task, depth, key } = row;
    path.length = depth;
    if (row.kind === "task") {
      const status = taskStatus(task);
      if ((filter === "attention" ? !!task.attention : !filter || filter === status)
        && (!term || [task.title, task.description, t("status." + status)].some(text => text.toLocaleLowerCase().includes(term)))) {
        matchedTasks.add(task.id);
      }
    }
    // Sections follow their owner in the flat list, potentially after other tasks.
    if (matchedTasks.has(task.id)) {
      firstMatch ??= key;
      include.add(key);
      for (let i = depth - 1; i >= 0 && !include.has(path[i]); i--) include.add(path[i]);
    }
    path.push(key);
  }
  return { rows: rows.filter(row => include.has(row.key)), firstMatch };
}

export function visibleRows(rows: ExplorerRow[], folds: Map<string, boolean>, searching: boolean) {
  const result = [];
  let hiddenBelow = Infinity;
  for (const [i, row] of rows.entries()) {
    if (row.depth > hiddenBelow) continue;
    const folder = rows[i + 1]?.depth > row.depth;
    const expanded = folder && (folds.get(row.key) ?? (searching || row.initiallyOpen));
    hiddenBelow = folder && !expanded ? row.depth : Infinity;
    result.push({ row, folder, expanded: !!expanded });
  }
  return result;
}
