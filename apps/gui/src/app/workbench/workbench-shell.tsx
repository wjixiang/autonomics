/**
 * Workbench shell: activity bar / editor area / bottom panel / status bar.
 *
 * Every workspace (bibliography, manuscripts, reader, wiki, VFS, agent chat,
 * ACP, config) lives in the editor area as tabs and independently maintains
 * its own sidebar on demand — there is no global workbench sidebar or
 * container-binding mechanism.
 *
 * Panel-count stability: the center ResizablePanelGroup always mounts its
 * two panels; hiding the bottom panel collapses it to 0% (collapse →
 * expand, never unmount), so editor bodies never churn.
 *
 * Agent tab sync: the runtime's openTabs/activeAgent (persisted view
 * windows) mirror the workbench agent tabs — opening/selecting in one
 * place converges in the other.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";
import { useTranslation } from "react-i18next";
import { NewAcpSessionDialog } from "@/features/acp";
import { setBrowserTabFavicon } from "@/features/browser";
import { SelectionAssistant } from "@/features/selection-assistant";
import { registerWikiSearchOpener } from "@/features/wiki/wiki-state";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useTheme } from "@/hooks/use-theme";
import { cn } from "@/lib/utils";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { CommandPalette } from "./command-palette";
import { openPalette, registerCommands } from "./command-registry";
import { registerWorkbenchEditorKinds } from "./editor-kinds";
import { useWorkbenchKeybindings } from "./keybindings";
import { ActivityBar } from "./parts/activity-bar";
import { BottomPanel } from "./parts/bottom-panel";
import { EditorArea } from "./parts/editor-area";
import { MobileAppBar, MobileMoreSheet, MobileNavBar, MobilePanelSheet, MobileTabSwitcher, useMobileSheets } from "./parts/mobile-shell";
import { StatusBar } from "./parts/status-bar";
import { WorkbenchRuntimeContext, type GatewayRuntime } from "./runtime-context";
import { openBibliographyEditor } from "./static-commands";
import "./static-commands";
import {
  bumpUnreadNotices,
  clearUnreadNotices,
  getGroup,
  getWorkbenchState,
  openAgentEditor,
  openBrowserTab,
  setPanelHeight,
  setPanelVisible,
  syncBrowserEditorState,
  togglePanel,
  useWorkbenchState,
} from "./workbench-store";

// Editor kinds and wiki search bridge register once at module load.
registerWorkbenchEditorKinds();
registerWikiSearchOpener(() => openPalette("wiki"));

export function WorkbenchShell({ runtime }: { runtime: GatewayRuntime }) {
  const { t, i18n } = useTranslation(["workbench", "acp"]);
  const { mode } = useTheme();
  useEffect(() => window.autonomicsBrowser?.setTheme?.(mode), [mode]);
  const state = useWorkbenchState();
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const mobile = !isDesktop;
  const sheets = useMobileSheets();
  useEffect(() => {
    const browser = window.autonomicsBrowser;
    if (!browser) return;
    const unsubscribeOpen = browser.onOpen((request) => {
      openBrowserTab({
        tabId: request?.tabId,
        url: request?.url,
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
  // Entering the phone layout starts with the content: a panel left open on
  // desktop must not greet a phone user as a modal sheet.
  useEffect(() => {
    if (mobile && getWorkbenchState().panel.visible) setPanelVisible(false);
  }, [mobile]);
  useWorkbenchKeybindings();

  const [spawnOpen, setSpawnOpen] = useState(false);
  const openSpawnDialog = useCallback(() => setSpawnOpen(true), []);

  // Mirror the bottom-panel visibility onto its collapsible panel
  // (collapse → 0%, expand — never unmount, so editor bodies keep their
  // DOM and state). On phones the panel is a bottom sheet instead, so the
  // split stays collapsed.
  const bottomPanelRef = useRef<PanelImperativeHandle | null>(null);
  useEffect(() => {
    const panel = bottomPanelRef.current;
    if (!panel) return;
    if (state.panel.visible && !mobile) {
      if (panel.isCollapsed()) panel.expand();
    } else if (!panel.isCollapsed()) {
      panel.collapse();
    }
  }, [state.panel.visible, mobile]);

  // Unread notice badge: count notices that arrived while the notices tab
  // was not in front.
  const seenNoticesRef = useRef(0);
  const noticesVisible = state.panel.visible && state.panel.tab === "notices";
  useEffect(() => {
    const count = runtime.notices.length;
    if (count > seenNoticesRef.current) {
      const hiddenCount = count - seenNoticesRef.current;
      if (!noticesVisible) bumpUnreadNotices(hiddenCount);
    }
    seenNoticesRef.current = Math.max(count, seenNoticesRef.current);
    if (noticesVisible) clearUnreadNotices();
  }, [runtime.notices.length, noticesVisible]);

  // Runtime-dependent commands (owner "shell-runtime").
  useEffect(
    () =>
      registerCommands("shell-runtime", [
        { id: "acp.new", title: t("acp:sidebar.newSession"), category: "agent", keywords: "create start new ACP session", run: openSpawnDialog },
        { id: "view.thinking", title: t("commands.toggleThinking"), category: "view", keywords: "collapse fold reasoning", run: () => void runtime.toggleDisplay("collapse_thinking") },
        { id: "view.tool-calls", title: t("commands.toggleToolCalls"), category: "view", keywords: "collapse fold function call", run: () => void runtime.toggleDisplay("collapse_tool_calls") },
        { id: "view.tool-results", title: t("commands.toggleToolResults"), category: "view", keywords: "collapse fold output", run: () => void runtime.toggleDisplay("collapse_tool_results") },
        { id: "go.manuscripts", title: t("commands.manuscripts"), category: "research", keywords: "manuscript latex writing overleaf 手稿 写作", run: () => openBibliographyEditor("manuscripts") },
        { id: "go.library", title: t("commands.library"), category: "research", keywords: "papers articles fulltext collections", run: () => openBibliographyEditor("library") },
        { id: "go.discover", title: t("commands.discover"), category: "research", keywords: "federated search sources subscriptions", run: () => openBibliographyEditor("discover") },
        { id: "go.subscriptions", title: t("commands.subscriptions"), category: "research", keywords: "feeds rss atom inbox", run: () => openBibliographyEditor("subscriptions") },
      ]),
    [runtime, openSpawnDialog, t, i18n.language],
  );

  const logout = useCallback(() => void runtime.logout(), [runtime]);

  const handleCenterLayout = useCallback(
    (layout: Record<string, number>) => {
      const size = layout["workbench-panel"];
      if (state.panel.visible && size >= 15 && size <= 70) setPanelHeight(size);
    },
    [state.panel.visible],
  );

  return (
    <WorkbenchRuntimeContext.Provider value={runtime}>
        <main
          data-workbench=""
          data-mobile={mobile || undefined}
          className="relative grid h-full w-full min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto] bg-background text-foreground"
        >
          <SelectionAssistant viewKey={getGroup(state.groups, state.groups.active)?.activeId ?? ""} />
          <div className={cn("flex min-h-0 min-w-0", mobile && "flex-col")}>
            {mobile ? (
              <MobileAppBar onOpenTabs={() => sheets.setTabsOpen(true)} />
            ) : (
              <ActivityBar mobile={false} onTogglePanel={togglePanel} onLogout={logout} />
            )}
            <ResizablePanelGroup
              orientation="vertical"
              onLayoutChanged={handleCenterLayout}
              className="min-h-0 min-w-0 flex-1"
            >
              <ResizablePanel id="workbench-editors" minSize="30%" className="flex min-w-0">
                <EditorArea />
              </ResizablePanel>
              <ResizableHandle
                aria-label={t("shell.resizePanel")}
                className={cn((!state.panel.visible || mobile) && "pointer-events-none w-0 opacity-0")}
              />
              <ResizablePanel
                id="workbench-panel"
                panelRef={bottomPanelRef}
                defaultSize={`${state.panel.heightPercent}%`}
                minSize="80px"
                maxSize="70%"
                collapsible
                collapsedSize="0%"
                className="flex min-h-0 min-w-0 flex-col"
              >
                {!mobile && <BottomPanel />}
              </ResizablePanel>
            </ResizablePanelGroup>
          </div>

          {mobile ? <MobileNavBar onMore={() => sheets.setMoreOpen(true)} /> : <StatusBar runtime={runtime} />}
          {mobile && (
            <>
              <MobileTabSwitcher open={sheets.tabsOpen} onOpenChange={sheets.setTabsOpen} />
              <MobileMoreSheet open={sheets.moreOpen} onOpenChange={sheets.setMoreOpen} onLogout={logout} />
              <MobilePanelSheet />
            </>
          )}

          <NewAcpSessionDialog open={spawnOpen} onOpenChange={setSpawnOpen} />
          <CommandPalette
            onOpenAgent={(agent) => openAgentEditor(agent.name)}
          />
        </main>
    </WorkbenchRuntimeContext.Provider>
  );
}
