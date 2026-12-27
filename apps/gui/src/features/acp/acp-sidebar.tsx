import { useAcpScope } from "./acp-project";
import { AcpProjectScope } from "./acp-project-scope";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  List,
  FolderTree,
  RefreshCw,
  Settings2,
  ShieldAlert,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useActiveEditorContext } from "@/app/workbench/active-editor-context";
import { useContainerSidebar } from "@/components/ui/container-sidebar";
import { cn } from "@/lib/utils";
import { archiveAcpSession, deleteAcpSession, stopAcpSession } from "./acp-api";
import {
  applyAcpEvent,
  closeAcpSessionTab,
  ensureAcpLoaded,
  openAcpHarnessesTab,
  openAcpSessionTab,
  openAcpWorkspaceTab,
  refreshAcpOverview,
  useAcpSelector,
} from "./acp-store";
import { reportAcpError, reportAcpSessionError } from "./acp-inspector";
import { AcpSessionRow, AcpWorkspaceTree, type AcpHarnessLookup } from "./acp-workspace-tree";
import type { SessionSummary } from "./acp-types";
import { useAcpWorkspaceActions } from "./acp-workspace-actions";
import { AcpHarnessPicker } from "./acp-harness-picker";
import { ensureAcpWorkspacesLoaded, useAcpWorkspaces } from "./acp-workspace-store";


type SidebarView = "list" | "workspaces";

const SIDEBAR_TABS = [
  { id: "workspaces", labelKey: "sidebar.tabs.workspaces", icon: FolderTree },
  { id: "list", labelKey: "sidebar.tabs.list", icon: List },
] as const;

import { NewAcpSessionDialog } from "./acp-launch-dialog";

export { NewAcpSessionDialog };

/** Shared session actions for the project sidebar and the ACP sidebar. */
export function AcpSidebarSessionRow(props: {
  session: SessionSummary;
  active: boolean;
  nested?: boolean;
  harnesses: AcpHarnessLookup;
  onSelect?: () => void;
}) {
  const handleArchiveSession = (target: SessionSummary) => {
    const nextArchived = !target.archived;
    void archiveAcpSession(target.id, nextArchived)
      .then((summary) => {
        applyAcpEvent({ kind: "session_updated", session: summary });
        return refreshAcpOverview({ silent: true });
      })
      .catch((cause) => reportAcpSessionError(target.id, cause));
  };

  return (
    <AcpSessionRow
      session={props.session}
      active={props.active}
      nested={props.nested}
      harnesses={props.harnesses}
      onOpen={target => {
        openAcpSessionTab(target.id, target.title || target.id);
        props.onSelect?.();
      }}
      onStop={target => {
        void stopAcpSession(target.id)
          .then(() => refreshAcpOverview())
          .catch(cause => reportAcpSessionError(target.id, cause));
      }}
      onArchive={handleArchiveSession}
      onDelete={target => {
        void deleteAcpSession(target.id)
          .then(() => {
            closeAcpSessionTab(target.id);
            return refreshAcpOverview();
          })
          .catch(reportAcpError);
      }}
    />
  );
}

export function AcpSidebar(props: {
  headerEnd?: ReactNode;
  sessionId?: string | null;
  /** The workspace whose settings the tab's main area shows. */
  selectedWorkspaceId?: string | null;
  /** Asks the tab to show one workspace's settings (non-session scope only). */
  onSelectWorkspace?: (workspaceId: string) => void;
}) {
  const { t } = useTranslation("acp");
  const acp = useAcpSelector(
    (snap) => ({
      sessions: snap.sessions,
      archivesLoaded: snap.archivesLoaded,
      harnesses: snap.harnesses,
      loading: snap.loading,
      error: snap.error,
    }),
    (a, b) =>
      a.sessions === b.sessions &&
      a.archivesLoaded === b.archivesLoaded &&
      a.harnesses === b.harnesses &&
      a.loading === b.loading &&
      a.error === b.error,
  );
  const { editor } = useActiveEditorContext();
  const { closeIfDrawer } = useContainerSidebar();
  const [view, setView] = useState<SidebarView>("workspaces");
  const [newOpen, setNewOpen] = useState(false);
  const [creatingHarnessId, setCreatingHarnessId] = useState<string | null>(null);
  const [toggled, setToggled] = useState<Record<string, boolean | undefined>>({});
  const [archivedToggled, setArchivedToggled] = useState<Record<string, boolean | undefined>>({});
  const [listArchivedOpen, setListArchivedOpen] = useState(false);
  const [newWorkspaceId, setNewWorkspaceId] = useState<string | undefined>(undefined);
  const workspaceState = useAcpWorkspaces();
  const { scope } = useAcpScope();
  const inspectedSessionId =
    props.sessionId !== undefined
      ? props.sessionId
      : editor?.kind === "acp-session"
        ? String(editor.params.sessionId ?? "") || null
        : null;
  // Navigation only: the workspace tree and the session list. A session's
  // settings live in the right-hand sidebar; a workspace's settings fill the
  // ACP tab's main area, and in a session tab they open in that tab.
  const sessionScoped = props.sessionId !== undefined;
  const tabs = SIDEBAR_TABS;
  const selectWorkspace = (workspaceId: string) => {
    if (sessionScoped || !props.onSelectWorkspace) openAcpWorkspaceTab(workspaceId);
    else props.onSelectWorkspace(workspaceId);
  };

  const workspaceActions = useAcpWorkspaceActions(selectWorkspace);

  useEffect(() => {
    ensureAcpLoaded();
    void ensureAcpWorkspacesLoaded();
  }, []);

  const activeSessionId = editor?.kind === "acp-session" ? String(editor.params.sessionId ?? "") : null;
  const { activeSessions, archivedSessions } = useMemo(() => {
    const active: SessionSummary[] = [];
    const archived: SessionSummary[] = [];
    for (const session of acp.sessions) {
      if (scope && !scope.workspaceIds?.includes(session.workspace_id ?? "")) continue;
      if (session.archived) archived.push(session);
      else active.push(session);
    }
    return { activeSessions: active, archivedSessions: archived };
  }, [acp.sessions, scope]);

  // The workspace tab hangs each workspace's sessions under it.
  const groups = useMemo(
    () =>
      (workspaceState.workspaces ?? []).filter(w => !scope || scope.workspaceIds?.includes(w.id)).map((workspace) => ({
        workspace,
        sessions: activeSessions.filter((session) => session.workspace_id === workspace.id),
        archivedSessions: archivedSessions.filter((session) => session.workspace_id === workspace.id),
      })),
    [workspaceState.workspaces, activeSessions, archivedSessions, scope],
  );

  // A one-click session runs where the user is: the active session's workspace, else the harness default.
  const activeWorkspace = useMemo(() => {
    const session = acp.sessions.find((item) => item.id === activeSessionId);
    if (session?.workspace_id) {
      const bound = (workspaceState.workspaces ?? []).find((item) => item.id === session.workspace_id);
      if (bound) return bound;
    }
    const linked = scope && groups.filter(group => !group.workspace.archived);
    return linked?.length === 1 ? linked[0].workspace : undefined;
  }, [acp.sessions, activeSessionId, workspaceState.workspaces, groups, scope]);

  const openCustomDialog = (workspaceId?: string) => {
    setNewWorkspaceId(workspaceId);
    setNewOpen(true);
  };

  const totalPending = activeSessions.reduce(
    (sum, s) => sum + (s.pending_permissions_count || 0),
    0,
  );

  return (
    <div
      role="group"
      aria-label={t("sidebar.title")}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* Same tab strip as the agent sidebar: workspace tree / session list. */}
      <div className="tab-header flex items-center gap-0.5 border-b px-2">
        <div role="tablist" aria-label={t("sidebar.tabsAria")} className="flex items-center gap-0.5">
          {tabs.map(tab => {
            const label = t(tab.labelKey);
            return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={view === tab.id}
              aria-controls={`acp-sidebar-${tab.id}`}
              tabIndex={view === tab.id ? 0 : -1}
              aria-label={label}
              title={label}
              data-acp-sidebar-tab={tab.id}
              className={cn("grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground", view === tab.id && "bg-secondary text-secondary-foreground")}
              onClick={() => setView(tab.id)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                const step = event.key === "ArrowRight" ? 1 : tabs.length - 1;
                const index = (tabs.findIndex((item) => item.id === tab.id) + step) % tabs.length;
                const next = tabs[index];
                setView(next.id);
                event.currentTarget.parentElement
                  ?.querySelector<HTMLButtonElement>(`[aria-controls="acp-sidebar-${next.id}"]`)
                  ?.focus();
              }}
            >
              <tab.icon className="size-4" />
            </button>
            );
          })}
        </div>
        <span className="flex-1" />
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("sidebar.manageHarnesses")}
          title={t("sidebar.manageHarnesses")}
          onClick={() => {
            openAcpHarnessesTab();
            closeIfDrawer();
          }}
        >
          <Settings2 className="size-4" />
        </Button>
        <AcpHarnessPicker
          harnesses={acp.harnesses}
          workspace={activeWorkspace}
          creatingHarnessId={creatingHarnessId}
          onCreatingChange={setCreatingHarnessId}
          onLaunched={closeIfDrawer}
          onCustom={() => openCustomDialog(activeWorkspace?.id)}
          label={t("sidebar.newSession")}
          iconClassName="size-4"
          className="size-8 [&_svg]:size-4"
        />
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("sidebar.refresh")}
          title={t("sidebar.refresh")}
          onClick={() => void refreshAcpOverview()}
        >
          <RefreshCw className={cn("size-3.5", acp.loading && "animate-spin")} />
        </Button>
        {props.headerEnd}
      </div>

      <AcpProjectScope />
      {totalPending > 0 && (
        <div className="shrink-0 border-b bg-amber-500/10 px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-300">
            <ShieldAlert className="size-3.5 shrink-0" />
            <span>{t("sidebar.pendingPermissions", { count: totalPending })}</span>
          </div>
        </div>
      )}

      <div
        id="acp-sidebar-list"
        role="tabpanel"
        aria-label={t("sidebar.tabs.list")}
        hidden={view !== "list"}
        className={cn("min-h-0 flex-1 flex-col", view === "list" ? "flex" : "hidden")}
      >
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-3 p-2">
            {acp.error && (
              <p className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                {acp.error}
              </p>
            )}

            <div>
              <div className="mb-1 flex items-center justify-between px-1">
                <span className="text-[11px] font-medium text-muted-foreground uppercase">
                  {t("sidebar.sessionsSection")} ({activeSessions.length})
                </span>
              </div>
              {acp.archivesLoaded && activeSessions.length === 0 && archivedSessions.length === 0 ? (
                <div className="rounded-lg border border-dashed p-3 text-xs">
                  <p className="font-medium">{t("sidebar.noSessionsTitle")}</p>
                  <p className="mt-1 text-muted-foreground">{t("sidebar.noSessionsDesc")}</p>
                </div>
              ) : (
                <>
                  {activeSessions.length > 0 && (
                    // Same row shape and context menu as the agent list.
                    <div role="list" aria-label={t("sidebar.sessionsSection")}>
                      {activeSessions.map((session) => (
                        <AcpSidebarSessionRow
                          key={session.id}
                          session={session}
                          active={activeSessionId === session.id}
                          harnesses={acp.harnesses}
                        />
                      ))}
                    </div>
                  )}
                  {(!acp.archivesLoaded || archivedSessions.length > 0) && (
                    <div
                      className={cn(activeSessions.length > 0 && "mt-2 border-t border-border/50 pt-2")}
                      data-acp-list-archived=""
                    >
                      <button
                        type="button"
                        aria-expanded={listArchivedOpen}
                        data-acp-list-archived-toggle=""
                        className="flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
                        onClick={() => {
                          if (!listArchivedOpen) ensureAcpLoaded({ includeArchived: true });
                          setListArchivedOpen((open) => !open);
                        }}
                      >
                        {listArchivedOpen ? (
                          <ChevronDown className="size-3 shrink-0" />
                        ) : (
                          <ChevronRight className="size-3 shrink-0" />
                        )}
                        <Archive aria-hidden className="size-3 shrink-0" />
                        <span className="min-w-0 flex-1 truncate">{t("sidebar.archivedSection")}</span>
                        <span className="shrink-0 text-[10px] tabular-nums">{acp.archivesLoaded ? archivedSessions.length : "…"}</span>
                      </button>
                      {listArchivedOpen && (
                        <div role="list" aria-label={t("sidebar.archivedSection")} className="mt-0.5">
                          {archivedSessions.map((session) => (
                            <AcpSidebarSessionRow
                              key={session.id}
                              session={session}
                              active={activeSessionId === session.id}
                              harnesses={acp.harnesses}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </ScrollArea>
      </div>

      {/* Workspaces have their own tab: the sessions of each hang under it. */}
      <div
        id="acp-sidebar-workspaces"
        role="tabpanel"
        aria-label={t("sidebar.tabs.workspaces")}
        hidden={view !== "workspaces"}
        className={cn("min-h-0 flex-1 flex-col", view === "workspaces" ? "flex" : "hidden")}
      >
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-3 p-2">
            {acp.error && (
              <p className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                {acp.error}
              </p>
            )}

            <AcpWorkspaceTree
              groups={groups}
              toggled={toggled}
              onToggle={(id, open) => setToggled(current => ({ ...current, [id]: open }))}
              archivedToggled={archivedToggled}
              onToggleArchived={(id) =>
                setArchivedToggled((current) => ({ ...current, [id]: !current[id] }))
              }
              onInspect={selectWorkspace}
              inspectedWorkspaceId={inspectedSessionId || sessionScoped ? null : (props.selectedWorkspaceId ?? null)}
              renderSession={(session) => (
                <AcpSidebarSessionRow
                  session={session}
                  nested
                  active={activeSessionId === session.id}
                  harnesses={acp.harnesses}
                />
              )}
              renderNewSessionPicker={(workspace) => (
                <AcpHarnessPicker
                  harnesses={acp.harnesses}
                  workspace={workspace}
                  creatingHarnessId={creatingHarnessId}
                  onCreatingChange={setCreatingHarnessId}
                  onLaunched={closeIfDrawer}
                  onCustom={() => openCustomDialog(workspace.id)}
                  label={t("workspace.newSession")}
                  className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100 hover:bg-transparent aria-expanded:bg-transparent dark:hover:bg-transparent"
                />
              )}
              onNewWorktree={workspaceActions.onNewWorktree}
              onDelete={workspaceActions.onDelete}
              actions={workspaceActions.buttons}
            />

            {groups.length === 0 && (
              <div className="rounded-lg border border-dashed p-3 text-xs">
                <p className="font-medium">{t("sidebar.noWorkspacesTitle")}</p>
                <p className="mt-1 text-muted-foreground">{t("sidebar.noWorkspacesDesc")}</p>
              </div>
            )}
          </div>
        </ScrollArea>
      </div>

      {workspaceActions.dialogs}
      <NewAcpSessionDialog
        open={newOpen}
        onOpenChange={(open) => {
          setNewOpen(open);
          if (!open) {
            setCreatingHarnessId(null);
            setNewWorkspaceId(undefined);
          }
        }}
        initialWorkspaceId={newWorkspaceId}
        onCreatingChange={setCreatingHarnessId}
      />
    </div>
  );
}
