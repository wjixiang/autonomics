import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Archive, ChevronRight, Folder, ListTree, Plus, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { gatewayRequest, GatewayHttpError } from "@/gateway";
import { ensureAcpLoaded, ensureAcpWorkspacesLoaded, refreshAcpOverview, refreshAcpWorkspaces, useAcpSelector, useAcpWorkspaces } from "@/features/acp";
import { taskControls, taskIndex, type TaskCommand, type Action, type Data, type Section } from "./model";
import { activeProjectId, useProjectIndex } from "@/app/workbench/workbench-store";
import { useWorkSnapshot } from "./work-snapshot";
import { ReportEditorId } from "./work-report";
import { ActionDialog } from "./action-dialog";
import { TaskExplorer } from "./task-explorer";
import "./task-center.css";

const sections = { tasks: ListTree, archives: Archive };
export type WorkRequest =
  | { section: "archives" }
  | { section: "tasks"; id?: string; rowKey?: string; action?: "create" | "attention" }
  | { section: "tasks"; id: string; version: number; action: "command"; command: TaskCommand };

export function TaskCenter({ active, onSetup, request, consume, sourceEditorId }: {
  sourceEditorId?: string;
  active: boolean; onSetup: () => void; request?: WorkRequest | null; consume: () => void;
}) {
  const { t } = useTranslation("work");
  // Each keep-alive editor stays with its original project when parked.
  const [projectId] = useState(activeProjectId);
  const project = useProjectIndex().projects.find(p => p.id === projectId);
  const [section, setSection] = useState<Section>("tasks");
  const [reveal, setReveal] = useState<{ id: string; rowKey?: string; attention?: boolean }>();
  const [action, setAction] = useState<Action>();
  const { snapshot, loadError, refresh } = useWorkSnapshot(projectId, active);
  const canCreate = !!project?.workspaceId && !project.archived;
  const [writing, setWriting] = useState(false);
  const writingRef = useRef(false);
  const { workspaces, error: workspaceError } = useAcpWorkspaces();
  const harnesses = useAcpSelector(s => s.harnesses);
  const harnessError = useAcpSelector(s => s.error);
  const data: Data = { ...(snapshot ?? { tasks: [] }), workspaces: workspaces ?? [], harnesses };
  useEffect(() => {
    if (!active) return;
    ensureAcpLoaded();
    void ensureAcpWorkspacesLoaded();
  }, [active]);

  const archived = section === "archives";
  const tree = useMemo(() => taskIndex(data.tasks, archived), [data.tasks, archived]);
  const archiveCount = data.tasks.filter(t => t.archived_by).length;
  async function write(method: string, path: string, body?: unknown) {
    if (writingRef.current) throw new Error(t("saving"));
    writingRef.current = true;
    setWriting(true);
    try {
      const result = await gatewayRequest(method, path, body);
      await refresh(true);
      return result;
    } catch (cause) {
      await refresh(true);
      if (cause instanceof GatewayHttpError && cause.status === 409) {
        throw new Error(t("conflict") + " " + cause.message);
      }
      throw cause;
    } finally {
      setWriting(false);
      writingRef.current = false;
    }
  }

  const empty = !tree.byId.size;
  const Icon = sections[section];
  const error = loadError || workspaceError || harnessError;
  const navigate = (next: Section, id = "", rowKey?: string) => {
    if (next === "tasks" && id && tree.all.get(id)?.archived_by && action?.kind !== "restore") next = "archives";
    setReveal(id ? { id, rowKey } : undefined);
    setSection(next);
  };

  function show(next: WorkRequest) {
    if (next.section !== "tasks") {
      navigate("archives");
      return;
    }
    navigate("tasks", next.id, "rowKey" in next ? next.rowKey : undefined);
    if (next.action === "attention") setReveal({ id: "", attention: true });
    if (next.action === "create" && canCreate) setAction({ kind: "newTask" });
    if (next.action === "command") {
      const activeTree = archived ? taskIndex(data.tasks) : tree;
      const task = activeTree.byId.get(next.id);
      const controls = task && taskControls(task, activeTree);
      if (!task || task.version !== next.version || !controls || controls.disabled(next.command)
        || ![...controls.primary, ...controls.more].includes(next.command)) return toast.error(t("stale"));
      setAction({ kind: next.command, task });
    }
  }
  useEffect(() => {
    if (!active || !request || (!snapshot && !loadError)) return;
    show(request);
    consume();
  }, [active, request, snapshot, loadError, consume]);

  const scope = project ? [project.name, workspaces?.find(w => w.id === project.workspaceId)?.name ?? project.workspaceId ?? t("bindFirst")].join(" · ") : t("projectWork");
  return <ReportEditorId.Provider value={sourceEditorId}><section className="work-center" aria-label={t("hub")} data-testid="task-center">
    <header className="work-bar">
      <nav aria-label={t("hub")}>
        {(Object.keys(sections) as Section[]).map(key => {
          const Tab = sections[key];
          const count = key === "archives" ? archiveCount : data.tasks.length - archiveCount;
          return <button key={key} aria-label={t(key)} aria-pressed={section === key} onClick={() => navigate(key)}>
            <Tab size={15} />{t(key)}{count > 0 && <span>{count}</span>}
          </button>;
        })}
      </nav>
      <div className="work-scope" title={scope}><Folder size={13} /><span>{scope}</span></div>
      <Button size="icon-sm" variant="ghost" aria-label={t("refresh")} title={t("refresh")} onClick={() => {
        void refresh(true);
        void refreshAcpOverview({ silent: true });
        void refreshAcpWorkspaces();
      }}><RefreshCw /></Button>
      {canCreate && !archived && <Button className="work-new" size="sm" variant="outline" aria-label={t("newTask")} title={t("newTask")}
        onClick={() => setAction({ kind: "newTask" })}><Plus /><span>{t("newTask")}</span></Button>}
    </header>
    {error && <p role="alert" className="border-b p-3 text-xs text-destructive">{error}</p>}
    {!snapshot ? <p role="status" className="p-6 text-sm text-muted-foreground">{error ? t("retryLoad") : t("loading")}</p>
      : empty ? <div className="work-empty">
        <span><Icon size={28} /></span>
        <h2>{t("empty." + section)}</h2><p>{canCreate ? t("hint." + section) : t(project ? "bindFirst" : "selectProject")}</p>
        {section !== "tasks"
          ? <Button variant="outline" onClick={() => navigate("tasks")}>{t("seeTasks")}<ChevronRight /></Button>
          : canCreate && <Button variant="outline" onClick={() => setAction({ kind: "newTask" })}><Plus />{t("newTask")}</Button>}
      </div>
      : <TaskExplorer key={section} tree={tree} projectId={projectId} data={data} reveal={reveal}
          open={setAction} navigate={navigate} />}
    {action && <ActionDialog projectId={project?.id} action={action} data={data} onSetup={onSetup} dismiss={() => setAction(undefined)}
      navigate={navigate} write={write} writing={writing} />}
  </section></ReportEditorId.Provider>;
}
