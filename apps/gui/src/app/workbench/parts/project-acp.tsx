import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { SplitSectionPane } from "@/components/ui/split-sections";
import {
  AcpHarnessPicker, AcpSidebarSessionRow, ensureAcpLoaded, ensureAcpWorkspacesLoaded,
  isAcpSessionWorking, NewAcpSessionDialog, useAcpSelector, useAcpWorkspaces, type SessionSummary,
} from "@/features/acp";
import { cn } from "@/lib/utils";
import { useActiveEditorContext } from "../active-editor-context";
import type { Project } from "../project-index";

/** Aggregated status dot for a set of ACP sessions (approval > unread > running). */
export function ProjectActivity(props: { workspaceId?: string } | { sessions: string[] }) {
  const { t } = useTranslation("workbench");
  const status = useAcpSelector(snapshot => {
    let running = false;
    let unread = false;
    const ids = !("sessions" in props)
      ? snapshot.sessions.filter(s => s.workspace_id && props.workspaceId === s.workspace_id).map(s => s.id)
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
  const [launch, setLaunch] = useState(false);
  const [creating, setCreating] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [search, setSearch] = useState("");
  const harnesses = useAcpSelector(state => state.harnesses);
  const sessions = useAcpSelector(state => state.sessions);
  const { workspaces } = useAcpWorkspaces();
  const { editor } = useActiveEditorContext();
  useEffect(() => {
    ensureAcpLoaded({ includeArchived: true });
    void ensureAcpWorkspacesLoaded();
  }, []);
  const workspace = workspaces?.find(w => w.id === project.workspaceId && !w.archived);
  const linked = sessions.filter(s => s.workspace_id && s.workspace_id === project.workspaceId);
  const current = linked.filter(s => !s.archived);
  const archived = linked.filter(s => s.archived);
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtering = terms.length > 0;
  const matches = (session: SessionSummary) => {
    const fields = [session.title, session.harness_name, workspace?.name].join(" ").toLowerCase();
    return terms.every(term => fields.includes(term));
  };
  const visibleCurrent = current.filter(matches);
  const visibleArchived = archived.filter(matches);
  const renderSession = (session: SessionSummary) => (
    <AcpSidebarSessionRow key={session.id} session={session} harnesses={harnesses}
      active={editor?.kind === "acp-session" && editor.params.sessionId === session.id}
      onSelect={onSelect} />
  );
  return (
    <>
      <SplitSectionPane
        id="acp" dataAttrs={{ "data-project-acp": "" }} label={t("projects.sessions")}
        count={current.length} height={height} collapsed={collapsed} onToggle={onToggle} stacked={stacked}
        actions={workspace && (
          <AcpHarnessPicker harnesses={harnesses} workspace={workspace}
            creatingHarnessId={creating} onCreatingChange={setCreating}
            onLaunched={() => { onExpand?.(); onSelect?.(); }}
            onCustom={() => setLaunch(true)}
            label={t("projects.launchIn", { name: workspace.name })}
            className="size-6 hover:bg-sidebar-accent" iconClassName="size-3.5" />
        )}
      >
        <div className="sticky top-0 z-10 bg-sidebar pb-1.5">
          <div className="relative">
            <Search aria-hidden className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input type="search" className="h-7 pl-7 text-xs" value={search}
              aria-label={t("projects.searchSessions")} placeholder={t("projects.searchSessions")}
              onChange={event => setSearch(event.target.value)} />
          </div>
        </div>
        <div role="list">{visibleCurrent.map(renderSession)}</div>
        {(!visibleCurrent.length && (!filtering || !visibleArchived.length)) && <p className="px-2 py-2 text-xs text-muted-foreground">
          {filtering ? t("projects.noMatchingSessions")
            : workspaces && !workspace ? t("projects.unavailable") : t("projects.noLinkedSessions")}
        </p>}
        {visibleArchived.length > 0 && <>
          {filtering ? <p className="px-2 py-1 text-xs text-muted-foreground">
            {t("acp:sidebar.archivedSection")} ({visibleArchived.length})
          </p> :
          <button type="button" data-acp-workspace-archived-toggle={project.workspaceId}
            className="flex w-full items-center gap-1 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-sidebar-accent"
            aria-expanded={showArchived} onClick={() => setShowArchived(value => !value)}>
            <ChevronDown className={cn("size-3", !showArchived && "-rotate-90")} />
            {t("acp:sidebar.archivedSection")} ({archived.length})
          </button>}
          {(filtering || showArchived) && <div role="list">{visibleArchived.map(renderSession)}</div>}
        </>}
      </SplitSectionPane>
      {launch && <NewAcpSessionDialog open onOpenChange={setLaunch} initialWorkspaceId={project.workspaceId}
        onOpened={() => { onExpand?.(); onSelect?.(); }} />}
    </>
  );
}
