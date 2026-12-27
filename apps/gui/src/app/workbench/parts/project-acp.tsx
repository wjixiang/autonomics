import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link2, Plus } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SplitSectionPane } from "@/components/ui/split-sections";
import {
  AcpHarnessPicker,
  AcpSidebarSessionRow,
  AcpWorkspaceTree,
  useAcpWorkspaceActions,
  ensureAcpLoaded,
  ensureAcpWorkspacesLoaded,
  isAcpSessionWorking,
  NewAcpSessionDialog,
  openAcpWorkspaceTab,
  useAcpSelector,
  useAcpWorkspaces,
  type SessionSummary,
} from "@/features/acp";
import { cn } from "@/lib/utils";
import type { Project } from "../project-index";
import { allGroups, updateProjectAcp, useWorkbenchState } from "../workbench-store";

type Resource = { id: string; name: string; detail?: string; archived?: boolean };

const WORKSPACE_TOGGLE_STORAGE_PREFIX = "autonomics.workbench.projectAcpWorkspaces.v1:";

function loadWorkspaceToggles(projectId: string): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(`${WORKSPACE_TOGGLE_STORAGE_PREFIX}${projectId}`);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
    );
  } catch {
    return {};
  }
}

/** Aggregated status dot for a set of ACP sessions (approval > unread > running). */
export function ProjectActivity(props: { workspaceIds: string[] } | { sessions: string[] }) {
  const { t } = useTranslation("workbench");
  const status = useAcpSelector(snapshot => {
    let running = false;
    let unread = false;
    const ids = "workspaceIds" in props
      ? snapshot.sessions.filter(s => s.workspace_id && props.workspaceIds.includes(s.workspace_id)).map(s => s.id)
      : props.sessions;
    if (!ids.length) return null;
    const summaries = new Map(snapshot.sessions.map(session => [session.id, session]));
    for (const id of ids) {
      const session = summaries.get(id) ?? snapshot.details[id];
      if (session?.archived) continue;
      if (
        session?.activity?.pending_question_count ||
        session?.pending_permissions_count ||
        snapshot.pendingPermissions[id]?.length ||
        session?.status === "waiting_permission"
      ) {
        return "approval";
      }
      running ||= isAcpSessionWorking(session?.status, { streaming: Boolean(snapshot.streaming[id]) });
      unread ||= Boolean(snapshot.unreadCompletions[id]);
    }
    return unread ? "unread" : running ? "running" : null;
  });
  if (!status) return null;
  return (
    <span
      title={t(`projects.${status}`)}
      role="img"
      aria-label={t(`projects.${status}`)}
      className={cn(
        "ml-auto size-2 shrink-0 rounded-full",
        status === "approval"
          ? "bg-amber-500"
          : status === "running"
            ? "motion-safe:animate-pulse bg-primary"
            : "bg-emerald-500",
      )}
    />
  );
}

export function ProjectAcp({
  project,
  height,
  collapsed,
  onToggle,
  onExpand,
  stacked,
  onSelect,
}: {
  project: Project;
  height?: number;
  collapsed: boolean;
  onToggle: () => void;
  onExpand?: () => void;
  stacked?: boolean;
  onSelect?: () => void;
}) {
  const { t } = useTranslation("workbench");
  const [manage, setManage] = useState(false);
  const [query, setQuery] = useState("");
  const harnesses = useAcpSelector(state => state.harnesses);
  const [creatingHarnessId, setCreatingHarnessId] = useState<string | null>(null);
  const [launch, setLaunch] = useState<string>();
  const [workspaceToggled, setWorkspaceToggled] = useState<Record<string, boolean>>(() =>
    loadWorkspaceToggles(project.id),
  );
  const workspaceState = useAcpWorkspaces();
  const sessions = useAcpSelector(state => state.sessions);
  const { groups } = useWorkbenchState();
  useEffect(() => {
    ensureAcpLoaded();
    void ensureAcpWorkspacesLoaded();
  }, []);

  const activeGroup = allGroups(groups).find(([id]) => id === groups.active)?.[1];
  const activeEditor = activeGroup?.editors.find(editor => editor.id === activeGroup.activeId);
  const activeSessionId =
    activeEditor?.kind === "acp-session" ? String(activeEditor.params.sessionId ?? "") : null;
  const activeWorkspaceId =
    activeEditor?.kind === "acp"
      ? ((activeEditor.state as { workspaceId?: string } | null)?.workspaceId ?? null)
      : null;

  const rawWorkspaces = workspaceState.workspaces ?? [];
  const workspaces = rawWorkspaces.map(w => ({
    id: w.id,
    name: w.name,
    detail: w.root_path,
    archived: w.archived,
  }));
  const ids = project.workspaceIds ?? [];
  const known = new Set(workspaces.map(item => item.id));
  const rows: Resource[] = [
    ...workspaces.filter(item => !item.archived || ids.includes(item.id)),
    ...ids.filter(id => !known.has(id)).map(id => ({ id, name: id, detail: t("projects.unavailable") })),
  ].filter(item =>
    [item.name, item.detail, item.id].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  const workspaceGroups = rawWorkspaces
    .filter(w => ids.includes(w.id) && !w.archived)
    .map(workspace => {
      const children = sessions.filter(s => s.workspace_id === workspace.id);
      return {
        workspace,
        sessions: children.filter(s => !s.archived),
        archivedSessions: children.filter(s => s.archived),
      };
    });
  const [archivedToggled, setArchivedToggled] = useState<Record<string, boolean>>({});
  const selectWorkspace = (id: string) => {
    onExpand?.();
    openAcpWorkspaceTab(id);
    onSelect?.();
  };
  const workspaceActions = useAcpWorkspaceActions(selectWorkspace);

  const persistWorkspaceToggle = (workspaceId: string, nextOpen: boolean) => {
    setWorkspaceToggled(current => {
      const next = { ...current, [workspaceId]: nextOpen };
      try {
        window.localStorage.setItem(
          `${WORKSPACE_TOGGLE_STORAGE_PREFIX}${project.id}`,
          JSON.stringify(next),
        );
      } catch {
        // Ignore storage quota or access errors.
      }
      return next;
    });
  };

  const headerButton =
    "flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground";
  const rowButton =
    "flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground";

  const renderSessionRow = (session: SessionSummary) => (
    <AcpSidebarSessionRow
      key={session.id}
      session={session}
      nested
      active={activeSessionId === session.id}
      harnesses={harnesses}
      onSelect={onSelect}
    />
  );

  const workspaceCount = workspaceGroups.length;

  return (
    <>
      <SplitSectionPane
        id="acp"
        dataAttrs={{ "data-project-acp": "" }}
        label="ACP"
        count={workspaceCount}
        height={height}
        collapsed={collapsed}
        onToggle={onToggle}
        stacked={stacked}
        actions={
          <>
            {workspaceActions.buttons}
            <button
              type="button"
              className={headerButton}
              title={t("projects.manage")}
              aria-label={t("projects.manage")}
              onClick={() => {
                setQuery("");
                setManage(true);
              }}
            >
              <Link2 className="size-3.5" />
            </button>
            <button
              type="button"
              className={headerButton}
              title={t("projects.launch")}
              aria-label={t("projects.launch")}
              onClick={() => {
                onExpand?.();
                setLaunch("");
              }}
            >
              <Plus className="size-3.5" />
            </button>
          </>
        }
      >
        {workspaceCount === 0 ? (
          <button
            type="button"
            onClick={() => {
              setQuery("");
              setManage(true);
            }}
            className="w-full rounded-md px-2 py-2 text-left text-xs text-muted-foreground hover:bg-sidebar-accent"
          >
            {t("projects.addLinks")}
          </button>
        ) : (
          <AcpWorkspaceTree
            groups={workspaceGroups}
            toggled={workspaceToggled}
            onToggle={persistWorkspaceToggle}
            archivedToggled={archivedToggled}
            onToggleArchived={id => setArchivedToggled(current => ({ ...current, [id]: !current[id] }))}
            inspectedWorkspaceId={activeWorkspaceId}
            onInspect={selectWorkspace}
            onNewWorktree={workspaceActions.onNewWorktree}
            onDelete={workspaceActions.onDelete}
            emptyLabel={t("projects.noLinkedSessions")}
            renderCollapsedStatus={children => <ProjectActivity sessions={children.map(s => s.id)} />}
            renderSession={renderSessionRow}
            renderNewSessionPicker={workspace => (
              <AcpHarnessPicker
                harnesses={harnesses}
                workspace={workspace}
                creatingHarnessId={creatingHarnessId}
                onCreatingChange={setCreatingHarnessId}
                onLaunched={() => {
                  persistWorkspaceToggle(workspace.id, true);
                  onSelect?.();
                }}
                onCustom={() => setLaunch(workspace.id)}
                label={t("projects.launchIn", { name: workspace.name })}
                className={rowButton}
                iconClassName="size-3.5"
              />
            )}
          />
        )}
      </SplitSectionPane>
      {workspaceActions.dialogs}
      <Dialog open={manage} onOpenChange={setManage}>
        <DialogContent className="min-w-0 sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("projects.manage")} · {project.name}</DialogTitle>
            <DialogDescription>{t("projects.linkHint")}</DialogDescription>
          </DialogHeader>
          <Input
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={t("projects.search")}
            aria-label={t("projects.search")}
          />
          {workspaceState.error && <p role="alert">{workspaceState.error}</p>}
          <div className="max-h-[50dvh] min-w-0 overflow-y-auto">
            <fieldset className="min-w-0">
              <legend className="px-2 py-1 text-xs font-medium text-muted-foreground">
                {t("projects.workspaceIds")} · {ids.length}
              </legend>
              {!rows.length && (
                <p className="px-2 py-1 text-xs text-muted-foreground">{t("projects.empty")}</p>
              )}
              {rows.map(item => (
                <label
                  key={item.id}
                  className="flex min-w-0 cursor-pointer items-center gap-3 rounded-md p-2 hover:bg-accent"
                >
                  <input
                    type="checkbox"
                    aria-label={item.name}
                    checked={ids.includes(item.id)}
                    onChange={event =>
                      updateProjectAcp(project.id, {
                        workspaceIds: event.target.checked
                          ? [...ids, item.id]
                          : ids.filter(id => id !== item.id),
                      })
                    }
                  />
                  <span className="min-w-0">
                    <span className="block truncate">
                      {item.name}
                      {item.archived && ` · ${t("projects.archived")}`}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {item.detail}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
          </div>
        </DialogContent>
      </Dialog>
      {launch !== undefined && (
        <NewAcpSessionDialog
          open
          onOpened={() => {
            if (launch) persistWorkspaceToggle(launch, true);
            onSelect?.();
          }}
          initialWorkspaceId={launch || undefined}
          onOpenChange={open => {
            if (!open) setLaunch(undefined);
          }}
        />
      )}
    </>
  );
}
