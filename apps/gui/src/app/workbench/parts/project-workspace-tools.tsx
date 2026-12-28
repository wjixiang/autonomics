import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SplitSectionPane, SplitSections } from "@/components/ui/split-sections";
import { TabsContent } from "@/components/ui/tabs";
import {
  AcpWorkspaceGit, AcpWorkspacePanel, ensureAcpWorkspacesLoaded, useAcpSelector, useAcpWorkspaces,
  type AcpWorkspace,
} from "@/features/acp";
import { useActiveEditorContext } from "../active-editor-context";
import { GLOBAL_PROJECT } from "../project-index";
import { useActiveProject } from "../workbench-store";

type Tool = "files" | "git";

function loadExpanded(key: string, initial: string) {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (Array.isArray(saved)) return new Set(saved.filter((id): id is string => typeof id === "string"));
  } catch { /* Persisting the layout is optional. */ }
  return new Set([initial]);
}

function WorkspaceSections({ tool, active, workspaces, focused, sessionRevision, sourceEditorId, onFileOpened }: {
  tool: Tool;
  active: boolean;
  workspaces: AcpWorkspace[];
  focused?: string | null;
  sessionRevision: string;
  sourceEditorId?: string;
  onFileOpened?: () => void;
}) {
  const { t } = useTranslation("workbench");
  const project = useActiveProject();
  const { filesRevision } = useAcpWorkspaces();
  const prefix = `autonomics.workbench.${tool}.${project?.id ?? GLOBAL_PROJECT}`;
  const [expanded, setExpanded] = useState(() => loadExpanded(`${prefix}.expanded`, focused ?? workspaces[0].id));
  const [visited, setVisited] = useState(active);
  useEffect(() => {
    if (active) setVisited(true);
  }, [active]);

  // Reveal the focused workspace without closing any other open pane.
  useEffect(() => {
    if (focused) setExpanded(previous => previous.has(focused) ? previous : new Set(previous).add(focused));
  }, [focused]);

  function toggle(id: string) {
    const next = new Set(expanded);
    if (!next.delete(id)) next.add(id);
    setExpanded(next);
    try {
      localStorage.setItem(`${prefix}.expanded`, JSON.stringify([...next]));
    } catch { /* The live layout still works without storage. */ }
  }

  if (!visited && !active) return null;
  const stacked = Boolean(onFileOpened);
  return (
    <TabsContent value={tool} keepMounted className="flex min-h-0 flex-col data-[hidden]:hidden">
      <SplitSections
        stacked={stacked}
        storageKey={`${prefix}.heights`}
        minBodyHeight={tool === "files" ? 240 : 380}
        sashLabel={t("projects.resizeSections")}
        sashTitle={t("projects.resizeSectionsHint")}
        sections={workspaces.map(workspace => {
          const { id, name } = workspace;
          const collapsed = !expanded.has(id);
          const reloadKey = `${filesRevision[id] ?? 0}:${id === focused ? sessionRevision : ""}`;
          return {
            id, collapsed,
            render: height => (
              <SplitSectionPane id={id} label={name} collapsed={collapsed} onToggle={() => toggle(id)}
                height={height} stacked={stacked} dataAttrs={{ "data-sidebar-workspace": id }}
                bodyClassName={stacked ? "flex h-[60dvh] flex-col p-0" : "flex h-full flex-col p-0"}>
                {!collapsed && (tool === "files" ? (
                  <div className="flex min-h-0 flex-1 flex-col px-2 pb-2">
                    <AcpWorkspacePanel section="files" includeGit={false} workspace={workspace}
                      reloadKey={reloadKey} sourceEditorId={sourceEditorId} onFileOpened={onFileOpened} />
                  </div>
                ) : (
                  <AcpWorkspaceGit workspaceId={id} enabled={active} reloadKey={reloadKey} />
                ))}
              </SplitSectionPane>
            ),
          };
        })}
      />
    </TabsContent>
  );
}

export function ProjectWorkspaceTools({ tab, onFileOpened }: { tab: Tool; onFileOpened?: () => void }) {
  const { t } = useTranslation("acp");
  const { editor } = useActiveEditorContext();
  const project = useActiveProject();
  const { workspaces, filesRevision, error } = useAcpWorkspaces();
  const sessionId = editor?.kind === "acp-session" ? String(editor.params.sessionId) : null;
  const detail = useAcpSelector(state => sessionId ? state.details[sessionId] : undefined);
  const calls = detail?.events.filter(event => event.kind === "tool_call").length ?? 0;
  const sessionRevision = `${detail?.status}:${calls}`;
  const focused = detail?.workspace_id
    ?? (editor?.kind === "acp-workspace-file" ? String(editor.params.workspaceId)
      : editor?.kind === "acp" ? (editor.state as { workspaceId?: string } | null)?.workspaceId : undefined);

  useEffect(() => { void ensureAcpWorkspacesLoaded(); }, []);

  const choices = (workspaces ?? []).filter(item => !item.archived && (!project || project.workspaceId === item.id));
  if (!choices.length) {
    return (
      <TabsContent value={tab} key={tab} className="p-4 text-center text-xs text-muted-foreground">
        {error || (workspaces ? t("dashboard.noWorkspaces") : t("session.loading"))}
      </TabsContent>
    );
  }
  if (project) {
    const workspace = choices[0];
    const reloadKey = `${filesRevision[workspace.id] ?? 0}:${sessionRevision}`;
    return (
      <div key={workspace.id} className={onFileOpened ? "flex h-[65dvh] flex-col" : "flex min-h-0 flex-1 flex-col"}>
        <TabsContent value="files" keepMounted className="flex min-h-0 flex-col p-2 data-[hidden]:hidden">
          <AcpWorkspacePanel section="files" includeGit={false} workspace={workspace} reloadKey={reloadKey}
            sourceEditorId={sessionId && !onFileOpened ? editor?.id : undefined} onFileOpened={onFileOpened} />
        </TabsContent>
        <TabsContent value="git" keepMounted className="flex min-h-0 flex-col data-[hidden]:hidden">
          <AcpWorkspaceGit workspaceId={workspace.id} enabled={tab === "git"} reloadKey={reloadKey} />
        </TabsContent>
      </div>
    );
  }
  return (["files", "git"] as const).map(tool => (
    <WorkspaceSections key={tool} tool={tool} active={tool === tab} focused={focused} workspaces={choices} sessionRevision={sessionRevision}
      sourceEditorId={sessionId && !onFileOpened ? editor?.id : undefined} onFileOpened={onFileOpened} />
  ));
}
