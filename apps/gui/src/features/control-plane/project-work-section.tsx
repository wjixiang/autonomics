import { useState } from "react";
import { ChevronRight, ListChecks, Plus, Target } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Project } from "@/app/workbench/project-index";
import { openEditor, patchEditorState } from "@/app/workbench/workbench-store";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { GoalMenu, TaskMenu } from "./work-menu";
import { SplitSectionPane } from "@/components/ui/split-sections";
import { Status } from "./details";
import { progress, type Goal, type Task } from "./model";
import type { WorkRequest } from "./task-center";
import { useWorkSnapshot } from "./work-snapshot";

const action = "flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground";

export function ProjectWorkSection({ project, height, collapsed, onToggle, stacked, onSelect }: {
  project: Project;
  height?: number;
  collapsed: boolean;
  onToggle: () => void;
  stacked: boolean;
  onSelect?: () => void;
}) {
  const { t } = useTranslation("work");
  const section = "goals";
  const storageKey = "autonomics.workbench.collapsedGoals.v1." + project.id;
  const [folded, setFolded] = useState<Set<string>>(() => {
    try {
      const ids = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
      return new Set(Array.isArray(ids) ? ids : []);
    } catch {
      return new Set();
    }
  });

  function toggle(id: string) {
    const next = new Set(folded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setFolded(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...next]));
    } catch {
      // Collapsing still works when storage is unavailable.
    }
  }
  const { snapshot, loadError } = useWorkSnapshot(project.id, true);
  const data = snapshot ?? { goals: [], tasks: [] };
  const create = t("newGoal");
  const children = new Map<string, Task[]>();
  for (const task of data.tasks) {
    const parent = task.input.goal_id;
    if (!parent) continue;
    const list = children.get(parent) ?? [];
    list.push(task);
    children.set(parent, list);
  }
  const count = data.goals.length;

  function taskRow(task: Task, goal?: Goal) {
    return <ContextMenu key={task.id}>
      <ContextMenuTrigger render={<button title={task.input.objective} onClick={() => show({ section: "tasks", id: task.id })}
        className="flex w-full items-start gap-1.5 rounded-md px-2 py-1.5 text-left text-xs hover:bg-sidebar-accent">
        <ListChecks className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{task.input.objective}</span>
          <Status value={task.status} />
        </span>
      </button>} />
      <ContextMenuContent>
        <TaskMenu task={task} goal={goal} show={show} onSelect={onSelect} />
      </ContextMenuContent>
    </ContextMenu>;
  }

  function show(request: WorkRequest) {
    const id = openEditor({ kind: "task-center" });
    patchEditorState(id, request);
    onSelect?.();
  }

  return <SplitSectionPane id={section} label={t(section)} count={count} height={height}
    collapsed={collapsed} onToggle={onToggle} stacked={stacked}
    actions={<>
      <button disabled={!project.workspaceId} className={action} title={create} aria-label={create}
        onClick={() => show({ section, action: "create" })}><Plus className="size-3.5" /></button>
    </>}>
    {loadError && <p className="px-2 py-1 text-xs text-destructive" title={loadError}>{t("retryLoad")}</p>}
    {!snapshot
      ? !loadError && <p className="px-2 py-1 text-xs text-muted-foreground">{t("loading")}</p>
      : !count && <button disabled={!project.workspaceId} className="w-full rounded-md px-2 py-2 text-left text-xs text-muted-foreground hover:bg-sidebar-accent"
          onClick={() => show({ section, action: "create" })}>{project.workspaceId ? t("empty.goals") : t("bindFirst")}</button>}
    {data.goals.map(goal => {
      const tasks = children.get(goal.id) ?? [];
      const open = !folded.has(goal.id);
      const title = goal.original.objective;
      const addTask = t("newTaskForGoal", { title });
      function create() {
        if (!open) toggle(goal.id);
        show({ section: "goals", id: goal.id, action: "createTask" });
      }
      return <div key={goal.id} data-project-goal={goal.id}>
        <ContextMenu>
          <ContextMenuTrigger className="flex items-start rounded-md hover:bg-sidebar-accent">
            {tasks.length ? <button className="mt-0.5 flex h-6 w-5 shrink-0 items-center justify-center rounded hover:bg-muted"
              aria-expanded={open} aria-label={t("toggleGoalTasks", { title })} onClick={() => toggle(goal.id)}>
              <ChevronRight className={open ? "size-3.5 rotate-90" : "size-3.5"} />
            </button> : <span className="w-5 shrink-0" />}
            <button title={title} className="min-w-0 flex-1 py-1.5 pr-1 text-left text-xs"
              onClick={() => show({ section: "goals", id: goal.id })}>
              <span className="flex items-center gap-1">
                <Target className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1 truncate">{title}</span>
                {!!tasks.length && <span className="text-[11px] tabular-nums text-muted-foreground" title={t("tasks")}>{tasks.length}</span>}
              </span>
              <span className="flex items-center justify-between gap-1 pl-4 text-muted-foreground">
                <Status value={goal.status} />
                <span className="text-[11px] tabular-nums" title={t("criteria")}>{progress(goal)}/{goal.criteria.length}</span>
              </span>
            </button>
            {goal.status === "active" && <button type="button" className={action + " mt-0.5 shrink-0 hover:bg-muted"}
              title={addTask} aria-label={addTask} onClick={create}>
              <Plus className="size-3.5" />
            </button>}
          </ContextMenuTrigger>
          <ContextMenuContent>
            <GoalMenu goal={goal} tasks={tasks} create={create} show={show} />
          </ContextMenuContent>
        </ContextMenu>
        {open && !!tasks.length && <div role="group" aria-label={title} className="ml-2.5 border-l pl-2">
          {tasks.map(task => taskRow(task, goal))}
        </div>}
      </div>;
    })}
  </SplitSectionPane>;
}
