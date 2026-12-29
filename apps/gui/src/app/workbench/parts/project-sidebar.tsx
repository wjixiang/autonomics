import "./project-sidebar.css";
import { gatewayRequest } from "@/gateway";
import { toast } from "sonner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ProjectDialog } from "./project-dialog";
import { ProjectWorkspaceTools } from "./project-workspace-tools";
import { ProjectWorkSection } from "@/features/control-plane";
import { ProjectAcp, ProjectActivity } from "./project-acp";
import { SidebarResizeHandle } from "@/components/ui/container-sidebar";
import { useEffect, useState } from "react";
import { Archive, ArchiveRestore, Folder, FolderOpen, FolderTree, GitBranch, Layers, Settings2, Plus, Target, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SplitSectionPane, SplitSections, type SplitSectionItem } from "@/components/ui/split-sections";
import { cn } from "@/lib/utils";
import { EditorTabIcon } from "./editor-tab-icon";
import { resolveEditorTitle, useEditorTitleVersion } from "../editor-tab-api";
import { GLOBAL_PROJECT } from "../project-index";
import {
  activateEditor, allGroups, archiveProject, openEditor, projectLayout, deleteArchivedProject, switchProject,
  useProjectIndex, useWorkbenchState,
} from "../workbench-store";

const action = "flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground";
const headerAction = "flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground";
const row = "flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-sidebar-accent";
const heading = "px-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase";

const COLLAPSED_SECTIONS_STORAGE_KEY = "autonomics.workbench.projectSidebarCollapsed.v1";
const SECTION_HEIGHTS_STORAGE_KEY = "autonomics.workbench.projectSidebarSectionHeights.v1";

function loadCollapsedSections(): ReadonlySet<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_SECTIONS_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return new Set();
  }
}

function saveCollapsedSections(sections: ReadonlySet<string>) {
  try {
    window.localStorage.setItem(COLLAPSED_SECTIONS_STORAGE_KEY, JSON.stringify([...sections]));
  } catch {
    // Persisting collapsed sections is a convenience only.
  }
}

const WIDTH_KEY = "autonomics.workbench.projectSidebarWidth.v1";
const MIN_WIDTH = 176;

function useProjectSidebarWidth(tools: boolean) {
  const [viewport, setViewport] = useState(window.innerWidth);
  const [preferred, setPreferred] = useState<number | null>(() => {
    try {
      const saved = Number(localStorage.getItem(WIDTH_KEY));
      if (Number.isFinite(saved) && saved >= MIN_WIDTH) return saved;
    } catch { /* Storage may be unavailable. */ }
    return null;
  });

  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);

  function saveWidth(next: number | null) {
    setPreferred(next);
    try {
      if (next === null) localStorage.removeItem(WIDTH_KEY);
      else localStorage.setItem(WIDTH_KEY, String(next));
    } catch { /* Resizing still works without storage. */ }
  }

  const maxWidth = Math.min(480, Math.floor(viewport / 2));
  const clampWidth = (next: number) => Math.round(Math.max(MIN_WIDTH, Math.min(maxWidth, next)));
  const width = clampWidth(preferred ?? (tools ? 288 : Math.min(256, viewport * 0.2)));
  return { width, maxWidth, clampWidth, saveWidth };
}

export function ProjectSidebar({ onSelect }: { onSelect?: () => void }) {
  const { t } = useTranslation("workbench");
  const { projects, active, syncError, base } = useProjectIndex();
  const { groups } = useWorkbenchState();
  useEditorTitleVersion();
  const [editing, setEditing] = useState<string | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(loadCollapsedSections);
  const current = projects.find(project => project.id === active);
  const activeProjects = projects.filter(p => !p.archived);
  const archived = projects.filter(p => p.archived);
  const tabs = allGroups(groups).flatMap(([groupId, group]) => group.editors.map(editor => ({
    editor, groupId, focused: groupId === groups.active && group.activeId === editor.id,
  })));
  const stacked = Boolean(onSelect);
  const [tab, setTab] = useState<"projects" | "files" | "git">("projects");
  const { width, maxWidth, clampWidth, saveWidth } = useProjectSidebarWidth(tab !== "projects");
  const views = [
    { id: "projects", label: t("projects.title"), icon: Layers },
    { id: "files", label: t("acp:globalSidebar.files"), icon: FolderTree },
    { id: "git", label: t("acp:globalSidebar.git"), icon: GitBranch },
  ] as const;

  function toggleSection(id: string) {
    setCollapsedSections(currentSet => {
      const next = new Set(currentSet);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      saveCollapsedSections(next);
      return next;
    });
  }

  function expandSection(id: string) {
    setCollapsedSections(currentSet => {
      if (!currentSet.has(id)) return currentSet;
      const next = new Set(currentSet);
      next.delete(id);
      saveCollapsedSections(next);
      return next;
    });
  }

  function select(id: string) {
    switchProject(id);
    setEditing(null);
    onSelect?.();
  }

  const sections: SplitSectionItem[] = [
    {
      id: "projects",
      collapsed: collapsedSections.has("projects"),
      render: (height) => (
        <SplitSectionPane
          id="projects"
          label={t("projects.title")}
          count={activeProjects.length + 1}
          height={height}
          collapsed={collapsedSections.has("projects")}
          onToggle={() => toggleSection("projects")}
          stacked={stacked}
          actions={
            <button
              type="button"
              className={headerAction}
              title={t("projects.new")}
              aria-label={t("projects.new")}
              onClick={() => setEditing("")}
            >
              <Plus className="size-3.5" />
            </button>
          }
        >
          {syncError && <p role="status" className="px-2 text-xs text-muted-foreground">{t("projects.syncError")}</p>}
          {[{ id: GLOBAL_PROJECT, name: t("projects.global") }, ...activeProjects].map(project => {
            const selected = active === project.id;
            const layout = projectLayout(project.id);
            const globalSessions = project.id === GLOBAL_PROJECT && layout
              ? allGroups(layout.groups).flatMap(([, group]) =>
                  group.editors.filter(editor => editor.kind === "acp-session").map(editor => String(editor.params.sessionId)))
              : undefined;
            const Icon = project.id === GLOBAL_PROJECT ? Layers : selected ? FolderOpen : Folder;
            return (
              <div key={project.id} className={cn("flex items-center rounded-md", selected && "bg-sidebar-accent text-sidebar-accent-foreground")}>
                <button className={cn(row, selected && "font-medium")} aria-label={project.name} title={project.name} aria-current={selected || undefined}
                  onClick={() => select(project.id)}>
                  <Icon className={cn("size-4 shrink-0", selected ? "text-primary" : "text-muted-foreground")} />
                  <span className="truncate">{project.name}</span>
                  {globalSessions
                    ? <ProjectActivity sessions={globalSessions} />
                    : <ProjectActivity workspaceId={project.workspaceId} />}
                </button>
                {selected && project.id !== GLOBAL_PROJECT && (
                  <>
                    <button className={action} title={t("work:projectWork")} aria-label={t("work:projectWork")} onClick={() => {
                      openEditor({ kind: "task-center" });
                      onSelect?.();
                    }}><Target className="size-3.5" /></button>
                    <button className={action} title={t("projects.settings")} aria-label={t("projects.settings")} onClick={() => setEditing(project.id)}><Settings2 className="size-3.5" /></button>
                    <button className={action} title={t("projects.archive")} aria-label={t("projects.archive")} onClick={() => {
                      setEditing(null);
                      archiveProject(project.id, true);
                    }}><Archive className="size-3.5" /></button>
                  </>
                )}
              </div>
            );
          })}
          {archived.length > 0 && (
            <details className="mt-2">
              <summary className={cn(heading, "cursor-pointer py-1")}>{t("projects.archived")} ({archived.length})</summary>
              {archived.map(project => (
                <div key={project.id} className="flex items-center">
                  <button className={row} title={t("projects.restore")} onClick={() => archiveProject(project.id, false)}>
                    <ArchiveRestore className="size-4 shrink-0" /><span className="truncate">{project.name}</span>
                  </button>
                  <button className={cn(action, "disabled:opacity-40")} disabled={!base.some(p => p.id === project.id && p.archived)}
                    title={t("projects.delete")} aria-label={t("projects.delete")} onClick={async () => {
                    if (!window.confirm(t("projects.confirmDelete", { name: project.name }))) return;
                    try {
                      const tasks = await gatewayRequest("GET", "/tasks?include_archived=true&project_id=" + encodeURIComponent(project.id));
                      if (tasks.length) toast.error(t("projects.hasTasks"));
                      else deleteArchivedProject(project.id);
                    } catch (error) {
                      toast.error(String(error));
                    }
                  }}><Trash2 className="size-4" /></button>
                </div>
              ))}
            </details>
          )}
        </SplitSectionPane>
      ),
    },
    ...(current
      ? [
          {
            id: "acp",
            collapsed: collapsedSections.has("acp"),
            render: (height: number | undefined) => (
              <ProjectAcp
                key={current.id}
                project={current}
                height={height}
                collapsed={collapsedSections.has("acp")}
                onToggle={() => toggleSection("acp")}
                onExpand={() => expandSection("acp")}
                stacked={stacked}
                onSelect={onSelect}
              />
            ),
          },
          {
            id: "tasks",
            collapsed: collapsedSections.has("tasks"),
            render: (height: number | undefined) => (
              <ProjectWorkSection key={current.id} project={current} height={height}
                collapsed={collapsedSections.has("tasks")} onToggle={() => toggleSection("tasks")}
                stacked={stacked} onSelect={onSelect} />
            ),
          },
        ]
      : []),
    ...(tabs.length > 0
      ? [
          {
            id: "open-tabs",
            collapsed: collapsedSections.has("open-tabs"),
            render: (height: number | undefined) => (
              <SplitSectionPane
                id="open-tabs"
                label={t("projects.openTabs")}
                count={tabs.length}
                height={height}
                collapsed={collapsedSections.has("open-tabs")}
                onToggle={() => toggleSection("open-tabs")}
                stacked={stacked}
              >
                {tabs.map(({ editor, groupId, focused }) => {
                  const title = resolveEditorTitle(editor);
                  return (
                    <button key={editor.id} className={cn(row, "project-open-tab relative w-full text-xs", !focused && "text-muted-foreground")}
                      title={title} onClick={() => { activateEditor(groupId, editor.id); onSelect?.(); }}>
                      <span className="flex size-[18px] shrink-0 items-center justify-center">
                        <EditorTabIcon editor={editor} />
                      </span>
                      <span className="truncate">{title}</span>
                    </button>
                  );
                })}
              </SplitSectionPane>
            ),
          },
        ]
      : []),
  ];

  return (
    <aside
      data-project-sidebar=""
      style={stacked ? undefined : { width }}
      aria-label={t("projects.title")}
      className={cn(
        "min-h-0 shrink-0 bg-sidebar text-sm text-sidebar-foreground",
        !stacked && "relative flex flex-col border-r",
      )}
    >
      <Tabs value={tab} onValueChange={value => setTab(value as typeof tab)} className="min-h-0 flex-1 gap-0">
        <TabsList activateOnFocus aria-label={t("acp:globalSidebar.title")}
          className="w-full shrink-0 gap-1 rounded-none border-b bg-transparent px-2 group-data-horizontal/tabs:h-(--workbench-tab-height)">
          {views.map(({ id, label, icon: Icon }) => (
            <TabsTrigger key={id} value={id} aria-label={label} title={label}
              className="h-full border-0 hover:bg-sidebar-accent data-active:bg-sidebar-accent data-active:text-sidebar-foreground data-active:shadow-none">
              <Icon aria-hidden />
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="projects" className="flex min-h-0 flex-col">
          <SplitSections
            sections={sections}
            storageKey={SECTION_HEIGHTS_STORAGE_KEY}
            sashLabel={t("projects.resizeSections")}
            sashTitle={t("projects.resizeSectionsHint")}
            stacked={stacked}
          />
        </TabsContent>
        {tab !== "projects" && <ProjectWorkspaceTools key={active} tab={tab} onFileOpened={onSelect} />}
      </Tabs>
      {editing !== null && <ProjectDialog project={projects.find(item => item.id === editing)}
        onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onSelect?.(); }} />}
      {!stacked && (
        <SidebarResizeHandle
          side="left"
          width={width}
          minWidth={MIN_WIDTH}
          maxWidth={maxWidth}
          clampWidth={clampWidth}
          onWidthChange={saveWidth}
          onReset={() => saveWidth(null)}
        />
      )}
    </aside>
  );
}
