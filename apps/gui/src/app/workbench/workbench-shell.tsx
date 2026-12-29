import { ProjectDialog } from "./parts/project-dialog";
import { ProjectSidebar } from "./parts/project-sidebar";
import { useCallback, useEffect, useState } from "react";
import { Folder, Layers } from "lucide-react";
import { GLOBAL_PROJECT } from "./project-index";
import { useTranslation } from "react-i18next";
import { NewAcpSessionDialog, openAcpActivityTray } from "@/features/acp";
import { setBrowserTabFavicon } from "@/features/browser";
import { registerWikiSearchOpener } from "@/features/wiki/wiki-state";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useTheme } from "@/hooks/use-theme";
import { cn } from "@/lib/utils";
import { CommandPalette } from "./command-palette";
import { openPalette, registerCommands } from "./command-registry";
import { registerWorkbenchEditorKinds } from "./editor-kinds";
import { useWorkbenchKeybindings } from "./keybindings";
import { ActivityBar } from "./parts/activity-bar";
import { EditorArea } from "./parts/editor-area";
import { MobileAppBar, MobileMoreSheet, MobileNavBar, MobileTabSwitcher, useMobileSheets } from "./parts/mobile-shell";
import { StatusBar } from "./parts/status-bar";
import { WorkbenchRuntimeContext, type GatewayRuntime } from "./runtime-context";
import { openBibliographyEditor } from "./static-commands";
import "./static-commands";
import {
  cycleProject,
  switchProject,
  useActiveProject,
  watchProjects,
  useProjectIndex,
  openBrowserTab,
  openEditor,
  syncBrowserEditorState,
} from "./workbench-store";

// Editor kinds and wiki search bridge register once at module load.
registerWorkbenchEditorKinds();
registerWikiSearchOpener(() => openPalette("wiki"));

export function WorkbenchShell({ runtime }: { runtime: GatewayRuntime }) {
  const { t, i18n } = useTranslation(["workbench", "acp"]);
  const { mode } = useTheme();
  useEffect(() => window.autonomicsBrowser?.setTheme?.(mode), [mode]);
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const mobile = !isDesktop;
  const { collapsed, projects, active } = useProjectIndex();
  const project = useActiveProject();
  useEffect(watchProjects, []);
  const sheets = useMobileSheets();
  useEffect(() => {
    const browser = window.autonomicsBrowser;
    if (!browser) return;
    const unsubscribeOpen = browser.onOpen((request) => {
      openBrowserTab({
        tabId: request?.tabId,
        url: request?.url,
        profileId: request?.profileId,
        activate: request?.activate ?? true,
        sourceTabId: request?.sourceTabId ?? null,
      });
    });
    const unsubscribeState = browser.subscribe((tabId, next) => {
      syncBrowserEditorState(tabId, next);
      setBrowserTabFavicon(tabId, next.favicon);
    });
    function openWebLink(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)) return;
      const link = event.target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download")) return;
      if ((link.protocol !== "http:" && link.protocol !== "https:") ||
          link.origin === window.location.origin) return;
      event.preventDefault();
      window.open(link.href, "_blank", "noopener,noreferrer");
    }
    document.addEventListener("click", openWebLink);
    return () => {
      document.removeEventListener("click", openWebLink);
      unsubscribeOpen();
      unsubscribeState();
    };
  }, []);
  useWorkbenchKeybindings();

  const [spawnOpen, setSpawnOpen] = useState(false);
  const openSpawnDialog = useCallback(() => setSpawnOpen(true), []);

  useEffect(() => {
    const targets = [
      { id: GLOBAL_PROJECT, name: t("projects.global") },
      ...projects.filter(project => !project.archived),
    ];
    return registerCommands("project-switcher", targets
      .filter(target => target.id !== active)
      .map(({ id, name }) => ({
        id: `project.switch.${id}`,
        title: name,
        category: "project",
        keywords: "switch project 切换项目",
        icon: id === GLOBAL_PROJECT ? Layers : Folder,
        run: () => switchProject(id),
      })));
  }, [projects, active, t, i18n.language]);

  // Runtime-dependent commands (owner "shell-runtime").
  useEffect(
    () =>
      registerCommands("shell-runtime", [
        { id: "work.open", title: t("work:hubTitle"), category: "agent", keywords: "tasks subtasks 任务 子任务", run: () => { openEditor({ kind: "task-center" }); } },
        { id: "project.previous", title: t("projects.previous"), category: "view", shortcut: "Alt + Shift + ↑", run: () => cycleProject(-1) },
        { id: "project.next", title: t("projects.next"), category: "view", shortcut: "Alt + Shift + ↓", run: () => cycleProject(1) },
        { id: "acp.new", title: t("acp:sidebar.newSession"), category: "agent", keywords: "create start new ACP session", run: openSpawnDialog },
        { id: "acp.activityTray", title: t("acp:activity.openCommand"), category: "agent", keywords: "agent tasks status progress inbox running approvals", run: openAcpActivityTray },
        { id: "view.thinking", title: t("commands.toggleThinking"), category: "view", keywords: "collapse fold reasoning", run: () => void runtime.toggleDisplay("collapse_thinking") },
        { id: "view.tool-calls", title: t("commands.toggleToolCalls"), category: "view", keywords: "collapse fold function call", run: () => void runtime.toggleDisplay("collapse_tool_calls") },
        { id: "view.tool-results", title: t("commands.toggleToolResults"), category: "view", keywords: "collapse fold output", run: () => void runtime.toggleDisplay("collapse_tool_results") },
        { id: "go.library", title: t("commands.library"), category: "research", keywords: "papers articles fulltext collections", run: () => openBibliographyEditor("library") },
        { id: "go.discover", title: t("commands.discover"), category: "research", keywords: "federated search sources subscriptions", run: () => openBibliographyEditor("discover") },
        { id: "go.subscriptions", title: t("commands.subscriptions"), category: "research", keywords: "feeds rss atom inbox", run: () => openBibliographyEditor("subscriptions") },
      ]),
    [runtime, openSpawnDialog, t, i18n.language],
  );

  const logout = useCallback(() => void runtime.logout(), [runtime]);

  return (
    <WorkbenchRuntimeContext.Provider value={runtime}>
        <main
          data-workbench=""
          data-mobile={mobile || undefined}
          className="relative grid h-full w-full min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto] bg-background text-foreground"
        >
          <div className={cn("flex min-h-0 min-w-0", mobile && "flex-col")}>
            {mobile ? (
              <MobileAppBar onMore={() => sheets.setMoreOpen(true)} onOpenTabs={() => sheets.setTabsOpen(true)} />
            ) : (
              <ActivityBar mobile={false} onLogout={logout} />
            )}
            {!mobile && !collapsed && <ProjectSidebar />}
            <EditorArea />
          </div>

          {mobile ? <MobileNavBar onOpenTabs={() => sheets.setTabsOpen(true)} onNewSession={openSpawnDialog} /> : <StatusBar runtime={runtime} />}
          {mobile && (
            <>
              <MobileTabSwitcher open={sheets.tabsOpen} onOpenChange={sheets.setTabsOpen} />
              <MobileMoreSheet open={sheets.moreOpen} onOpenChange={sheets.setMoreOpen} onLogout={logout} />
            </>
          )}

          {project && !project.workspaceId && (
            <ProjectDialog key={project.id} project={project} onClose={() => switchProject("global")} onSaved={() => {}} />
          )}
          <NewAcpSessionDialog open={spawnOpen} onOpenChange={setSpawnOpen} />
          <CommandPalette />
        </main>
    </WorkbenchRuntimeContext.Provider>
  );
}
