import { useMemo } from "react";
import { taskIndex } from "./model";
import { Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Project } from "@/app/workbench/project-index";
import { openEditor, patchEditorState } from "@/app/workbench/workbench-store";
import { SplitSectionPane } from "@/components/ui/split-sections";
import { TaskTree } from "./task-tree";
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
  function show(request: WorkRequest) {
    const id = openEditor({ kind: "task-center" });
    patchEditorState(id, request);
    onSelect?.();
  }
  const create = () => show({ section: "tasks", action: "create" });
  return <SplitSectionPane id="tasks" label={t("tasks")} count={count} height={height}
    collapsed={collapsed} onToggle={onToggle} stacked={stacked}
    actions={<button disabled={!project.workspaceId} className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-sidebar-accent"
      title={t("newTask")} aria-label={t("newTask")} onClick={create}><Plus className="size-3.5" /></button>}>
    {loadError && <p className="px-2 py-1 text-xs text-destructive" title={loadError}>{t("retryLoad")}</p>}
    {!snapshot ? !loadError && <p className="px-2 py-1 text-xs text-muted-foreground">{t("loading")}</p>
      : count ? <TaskTree projectId={project.id} tree={tree} compact show={show} />
      : <button disabled={!project.workspaceId} className="w-full rounded-md px-2 py-2 text-left text-xs text-muted-foreground hover:bg-sidebar-accent"
          onClick={create}>{project.workspaceId ? t("newTask") : t("bindFirst")}</button>}
  </SplitSectionPane>;
}
