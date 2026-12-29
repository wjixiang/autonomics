import type { TFunction } from "i18next";
import { taskProgress, taskStatus, type Criterion, type Run, type Task, type TaskIndex } from "./model";

export type CriterionRow = {
  criterion: Criterion;
  number: number;
  code?: string;
  summary: string;
  metadata?: string;
  requirement?: string;
};
type Group = { name?: string; rows: CriterionRow[] };

// A structured label can carry a shared phase and an item code. Only split
// explicit markers for display. Always pass the original text to the editor.
export function groupCriteria(criteria: Criterion[]) {
  const groups: Group[] = [];
  criteria.forEach((criterion, index) => {
    const text = criterion.description.trim();
    const label = text.match(/^(?:【([^】\n]+)】|\[([^\]\n]+)\])\s*(?=\S)/);
    const tag = (label?.[1] ?? label?.[2])?.match(/^(.+?)\s*·\s*([\w.-]+)$/);
    const name = tag?.[1].trim();
    const body = tag && label ? text.slice(label[0].length) : text;
    const parts = body.match(/^([\s\S]+?)\s*(?:【验收(?:条件|标准)?】|\[Acceptance\])\s*([\s\S]+)$/i);
    const instruction = parts?.[1] ?? body;
    const prefix = tag && instruction.match(/^([^｜|\n]{1,64})[｜|]\s*(\S[\s\S]*)$/);
    const row: CriterionRow = {
      criterion, number: index + 1, code: tag?.[2], summary: prefix?.[2] ?? instruction,
      metadata: prefix?.[1].trim(), requirement: parts?.[2],
    };
    const last = groups.at(-1);
    if (last && name === last.name) last.rows.push(row);
    else groups.push({ name, rows: [row] });
  });
  return groups;
}

export type RunPart = "runOutput" | "paths" | "reviewRecord" | "dispatchedTask" | "shared" | "saved" | "runInfo";

export function runParts(run: Run): RunPart[] {
  const parts: RunPart[] = [];
  if (run.result || run.reconciliation || run.status === "succeeded") parts.push("runOutput");
  if (run.result?.touched_paths.length) parts.push("paths");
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
  count?: number;
  initiallyOpen?: boolean;
} & (
  | { kind: "task" | "group" | "constraints" | "runs" | "history" }
  | { kind: "criterion"; check: CriterionRow }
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
      rows.push({ ...base, kind: "runs", key: folder, name: t("runs"), count: task.history.length + 1, initiallyOpen: !sidebar && liveRun(task.current) });
      // Stable run IDs keep an expanded record attached to the same attempt after a retry.
      for (const run of [task.current, ...task.history.slice().reverse()]) {
        const key = folder + "/" + run.id;
        rows.push({ task, run, depth: depth + 1, kind: "attempt", key, name: t("attempt", { n: run.attempt }) });
        if (sidebar) continue;
        for (const part of runParts(run)) {
          rows.push({
            task, run, part, depth: depth + 2, kind: "runPart", key: key + "/" + part,
            name: runPartName(run, part, t),
            count: part === "paths" ? run.result?.touched_paths.length : undefined,
          });
        }
      }
    }
    const groups = groupCriteria(task.criteria);
    groups.forEach(({ name, rows: checks }, i) => {
      const label = name || (sidebar ? t("criteria") : undefined);
      if (label) rows.push({
        ...base, kind: "group", key: task.id + "/group/" + checks[0].criterion.id, name: label,
        progress: { done: checks.filter(c => c.criterion.accepted_at_version != null).length, total: checks.length },
        initiallyOpen: !sidebar && i === 0 && !task.progress.total,
      });
      for (const check of checks) rows.push({
        task, depth: depth + (label ? 1 : 0), kind: "criterion", key: task.id + "/check/" + check.criterion.id,
        name: check.summary, check,
      });
    });
    if (sidebar) return;
    if (constraints) rows.push({ ...base, key: task.id + "/constraints", kind: "constraints", name: t("constraints"), count: constraints });
    if (task.decisions.length) rows.push({ ...base, key: task.id + "/history", kind: "history", name: t("history"), count: task.decisions.length });
  }
  for (const { task, depth } of tree.rows()) {
    while (parents.length > depth) finishTask();
    parents.push({ task, constraints: (parents.at(-1)?.constraints ?? 0) + task.constraints.length });
    rows.push({
      key: task.id, name: task.title, kind: "task", task, depth, progress: taskProgress(task),
      initiallyOpen: task.progress.total > 0 || (sidebar ? !depth && !!task.criteria.length : !rows.length),
    });
  }
  while (parents.length) finishTask();
  return rows;
}

export function filterRows(rows: ExplorerRow[], query: string, filter: string, t: TFunction<"work">) {
  const term = query.trim().toLocaleLowerCase();
  if (!term && !filter) return { rows, firstMatch: undefined };
  const byCheck = filter === "verified" || filter === "unverified";
  const exactCode = term && rows.some(row => row.kind === "criterion" && row.check.code?.toLocaleLowerCase() === term);
  const include = new Set<string>();
  const path: string[] = [];
  const matchedTasks = new Set<string>();
  let firstMatch: string | undefined;
  for (const row of rows) {
    const { task, depth, key } = row;
    path.length = depth;
    if (row.kind === "task") {
      const status = taskStatus(task);
      if (!byCheck && !exactCode && (!filter || filter === status)
        && (!term || [task.title, task.description, t("status." + status)].some(text => text.toLocaleLowerCase().includes(term)))) {
        matchedTasks.add(task.id);
      }
    }
    // Sections follow their owner in the flat list, potentially after other tasks.
    let match = matchedTasks.has(task.id);
    if (!match && row.kind === "criterion" && (!filter || byCheck || filter === taskStatus(task))) {
      const { criterion, code, number } = row.check;
      match = (!byCheck || (filter === "verified") === (criterion.accepted_at_version != null))
        && (exactCode ? code?.toLocaleLowerCase() === term
          : !term || criterion.description.toLocaleLowerCase().includes(term) || String(number) === term);
    }
    if (match) {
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
