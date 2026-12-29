import { useMemo } from "react";
import { taskIndex } from "./model";
import { Archive, ChevronsDownUp, ChevronsUpDown, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Project } from "@/app/workbench/project-index";
import { openEditor, patchEditorState } from "@/app/workbench/workbench-store";
import { SplitSectionPane } from "@/components/ui/split-sections";
import { TaskTree, useTaskDashboard } from "./task-tree";
import type { WorkRequest } from "./task-center";
import { useWorkSnapshot } from "./work-snapshot";
import "./task-center.css";

export function ProjectWorkSection({ project, height, collapsed, onToggle, stacked, onSelect }: {
  project: Project;
  height?: number;
  collapsed: boolean;
  onToggle: () => void;
  stacked: boolean;
  onSelect?: () => void;
}) {
  const { t } = useTranslation("work");
  const { snapshot, loadError } = useWorkSnapshot(project.id, true);
  const tree = useMemo(() => taskIndex(snapshot?.tasks ?? []), [snapshot?.tasks]);
  const count = tree.byId.size;
  const dashboard = useTaskDashboard(project.id, tree);
  const FoldIcon = dashboard.anyOpen ? ChevronsDownUp : ChevronsUpDown;
  const foldLabel = t(dashboard.anyOpen ? "collapseAll" : "expandAll");
  function show(request: WorkRequest) {
    const id = openEditor({ kind: "task-center" });
    patchEditorState(id, request);
    onSelect?.();
  }
  const create = () => show({ section: "tasks", action: "create" });
  return <SplitSectionPane id="tasks" label={t("tasks")} count={count} height={height}
    collapsed={collapsed} onToggle={onToggle} stacked={stacked}
    actions={<div className="task-dashboard-actions">
      {dashboard.canFold && !collapsed && <button aria-label={foldLabel} title={foldLabel} onClick={dashboard.toggleAll}>
        <FoldIcon size={14} />
      </button>}
      {snapshot?.tasks.some(task => task.archived_by) && <button title={t("archives")} aria-label={t("archives")}
        onClick={() => show({ section: "archives" })}><Archive size={14} /></button>}
      {tree.pendingCount > 0 && <button title={t("attention")} aria-label={t("attention")}
        onClick={() => show({ section: "tasks", action: "attention" })}>
        <span className="task-attention">{tree.pendingCount}</span>
      </button>}
      <button disabled={!project.workspaceId} title={t("newTask")} aria-label={t("newTask")} onClick={create}>
        <Plus size={14} />
      </button>
    </div>}>
    {loadError && <p className="px-2 py-1 text-xs text-destructive" title={loadError}>{t("retryLoad")}</p>}
    {!snapshot ? !loadError && <p className="px-2 py-1 text-xs text-muted-foreground">{t("loading")}</p>
      : count ? <TaskTree dashboard={dashboard} tree={tree} show={show} />
      : <button disabled={!project.workspaceId} className="w-full rounded-md px-2 py-2 text-left text-xs text-muted-foreground hover:bg-sidebar-accent"
          onClick={create}>{project.workspaceId ? t("newTask") : t("bindFirst")}</button>}
  </SplitSectionPane>;
}
