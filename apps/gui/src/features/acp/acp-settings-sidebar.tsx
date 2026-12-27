// Right-hand sidebar of the ACP session tab. Session settings, the workspace
// file browser, Git changes and session skill history live in separate icon tabs; the left sidebar
// stays navigation-only (workspace tree + session list).
import { useContext, useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderTree, GitBranch, Puzzle, SlidersHorizontal } from "lucide-react";
import { SidebarHostActiveContext, useContainerSidebar } from "@/components/ui/container-sidebar";
import { cn } from "@/lib/utils";
import { AcpInspector } from "./acp-inspector";
import { AcpSessionSkillHistory } from "./acp-skill-history";
import { useAcpSelector } from "./acp-store";
import { ensureAcpWorkspacesLoaded, useAcpWorkspaces } from "./acp-workspace-store";
import { AcpWorkspaceGit } from "./acp-workspace-git";
import { AcpWorkspacePanel } from "./acp-workspace-panel";

type SettingsTab = "settings" | "skills" | "files" | "git";

const SETTINGS_TABS = [
  { id: "settings", labelKey: "rightSidebar.tabs.settings", icon: SlidersHorizontal },
  { id: "files", labelKey: "rightSidebar.tabs.files", icon: FolderTree },
  { id: "git", labelKey: "rightSidebar.tabs.git", icon: GitBranch },
  { id: "skills", labelKey: "rightSidebar.tabs.skills", icon: Puzzle },
] as const;

export function AcpSettingsSidebar({ sessionId, sourceEditorId }: { sessionId: string; sourceEditorId?: string }) {
  const { t } = useTranslation("acp");
  const { open } = useContainerSidebar();
  const hostActive = useContext(SidebarHostActiveContext);
  const detail = useAcpSelector((snap) => snap.details[sessionId]);
  const workspaceState = useAcpWorkspaces();
  const [selected, setSelected] = useState<SettingsTab>("files");
  const panelId = `acp-settings-${useId().replaceAll(":", "")}`;
  // The panel reloads when a recommendation or observation lands, like the
  // former header button, which only appeared once such an event existed.
  const latestSkillEvent = useMemo(() => {
    for (let i = (detail?.events.length ?? 0) - 1; i >= 0; i--) {
      const event = detail?.events[i];
      if (event?.kind === "skill_recommendations" || event?.kind === "skill_observation") return event.seq;
    }
    return undefined;
  }, [detail?.events]);
  const workspace = detail?.workspace_id
    ? (workspaceState.workspaces ?? []).find((item) => item.id === detail.workspace_id)
    : undefined;
  const tabs = SETTINGS_TABS;
  const activeTab = selected;
  // A harness changes files while it runs: the listing follows each finished
  // tool call, each status change, and every change made from this panel.
  const toolCalls = detail?.events.filter((event) => event.kind === "tool_call").length ?? 0;
  const filesKey = `${workspaceState.filesRevision[detail?.workspace_id ?? ""] ?? 0}:${detail?.status}:${toolCalls}`;

  useEffect(() => {
    void ensureAcpWorkspacesLoaded();
  }, []);

  return (
    <div
      role="group"
      aria-label={t("rightSidebar.title")}
      className="flex min-h-0 flex-1 flex-col"
      data-acp-settings-sidebar=""
    >
      <div className="tab-header flex items-center gap-0.5 border-b px-2">
        <div role="tablist" aria-label={t("rightSidebar.title")} className="flex items-center gap-0.5">
          {tabs.map((tab) => {
            const label = t(tab.labelKey);
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`${panelId}-tab-${tab.id}`}
                aria-selected={activeTab === tab.id}
                aria-controls={`${panelId}-panel-${tab.id}`}
                tabIndex={activeTab === tab.id ? 0 : -1}
                aria-label={label}
                title={label}
                data-acp-settings-tab={tab.id}
                className={cn(
                  "grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
                  activeTab === tab.id && "bg-secondary text-secondary-foreground",
                )}
                onClick={() => setSelected(tab.id)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                  event.preventDefault();
                  const step = event.key === "ArrowRight" ? 1 : tabs.length - 1;
                  const index = tabs.findIndex((item) => item.id === tab.id);
                  const next = tabs[(index + step) % tabs.length];
                  setSelected(next.id);
                  event.currentTarget.parentElement
                    ?.querySelector<HTMLButtonElement>(`[data-acp-settings-tab="${next.id}"]`)
                    ?.focus();
                }}
              >
                <tab.icon className="size-4" />
              </button>
            );
          })}
        </div>
      </div>

      <div
        id={`${panelId}-panel-settings`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-settings`}
        hidden={activeTab !== "settings"}
        className={cn("min-h-0 flex-1 flex-col overflow-hidden", activeTab === "settings" ? "flex" : "hidden")}
      >
        <AcpInspector sessionId={sessionId} workspacePanelSection="settings" />
      </div>

      <div
        id={`${panelId}-panel-skills`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-skills`}
        hidden={activeTab !== "skills"}
        className={cn("min-h-0 flex-1 flex-col overflow-y-auto", activeTab === "skills" ? "flex" : "hidden")}
      >
        <AcpSessionSkillHistory key={sessionId} sessionId={sessionId} latestEvent={latestSkillEvent} />
      </div>

      <div
        id={`${panelId}-panel-files`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-files`}
        hidden={activeTab !== "files"}
        className={cn("min-h-0 flex-1 flex-col overflow-hidden", activeTab === "files" ? "flex" : "hidden")}
      >
        {workspace ? (
          <div className="flex min-h-0 flex-1 flex-col p-3">
            <AcpWorkspacePanel key={workspace.id} section="files" includeGit={false} workspace={workspace} reloadKey={filesKey} sourceEditorId={sourceEditorId} />
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 place-items-center p-6 text-center">
            <div className="max-w-xs space-y-2">
              <FolderTree aria-hidden className="mx-auto size-5 text-muted-foreground" />
              <p className="text-xs text-muted-foreground">{t("rightSidebar.noWorkspace")}</p>
            </div>
          </div>
        )}
      </div>

      <div
        id={`${panelId}-panel-git`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-git`}
        hidden={activeTab !== "git"}
        className={cn("min-h-0 flex-1 flex-col overflow-hidden", activeTab === "git" ? "flex" : "hidden")}
      >
        {workspace ? (
          <AcpWorkspaceGit workspaceId={workspace.id} reloadKey={filesKey} enabled={hostActive && open && activeTab === "git"} />
        ) : (
          <div className="grid min-h-0 flex-1 place-items-center p-6 text-center">
            <div className="max-w-xs space-y-2">
              <GitBranch aria-hidden className="mx-auto size-5 text-muted-foreground" />
              <p className="text-xs text-muted-foreground">{t("rightSidebar.noWorkspace")}</p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
