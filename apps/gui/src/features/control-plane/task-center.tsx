import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Archive, ArrowLeft, ChevronDown, ChevronRight, ChevronUp, Folder, Inbox, ListTree, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Search, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { gatewayRequest, GatewayHttpError } from "@/gateway";
import { ensureAcpLoaded, ensureAcpWorkspacesLoaded, refreshAcpOverview, refreshAcpWorkspaces, useAcpSelector, useAcpWorkspaces } from "@/features/acp";
import { taskControls, taskIndex, type TaskCommand, date, itemKey, workspaceName, type Action, type Data, type Item, type Section } from "./model";
import { activeProjectId, useProjectIndex } from "@/app/workbench/workbench-store";
import { useWorkSnapshot } from "./work-snapshot";
import { ReportEditorId } from "./work-report";
import { ActionDialog } from "./action-dialog";
import { TaskExplorer } from "./task-explorer";
import { TaskDetail, Status } from "./details";
import "./task-center.css";

const sections = { tasks: ListTree, inbox: Inbox, archives: Archive };
export type WorkRequest =
  | { section: "inbox" | "archives" }
  | { section: "tasks"; id?: string; rowKey?: string; action?: "create" }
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
  const [reveal, setReveal] = useState<{ id: string; rowKey?: string }>();
  const [selected, setSelected] = useState("");
  const [focused, setFocused] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [action, setAction] = useState<Action>();
  const { snapshot, loadError, refresh } = useWorkSnapshot(projectId, active);
  const canCreate = !!project?.workspaceId && !project.archived;
  const [writing, setWriting] = useState(false);
  const writingRef = useRef(false);
  const { workspaces, error: workspaceError } = useAcpWorkspaces();
  const harnesses = useAcpSelector(s => s.harnesses);
  const harnessError = useAcpSelector(s => s.error);
  const data: Data = { ...(snapshot ?? { tasks: [], inbox: [] }), workspaces: workspaces ?? [], harnesses };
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

  const rows = data.inbox.flatMap(item => {
    const task = tree.byId.get(item.task_id);
    return task ? [{ id: itemKey(item), title: task.title, description: task.description, status: item.kind, updated: item.updated_at,
      subtitle: workspaceName(data, task), unread: !item.read }] : [];
  });
  const visible = rows.filter(r => (filter === "unread" ? r.unread : !filter || filter === r.status)
    && [r.title, r.description, r.subtitle, t("status." + r.status)].join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const index = Math.max(0, visible.findIndex(r => r.id === selected));
  const chosen = visible[index];
  const item = section === "inbox" ? data.inbox.find(i => itemKey(i) === chosen?.id) : undefined;
  const task = item && tree.byId.get(item.task_id);
  const empty = section === "inbox" ? !rows.length : !tree.byId.size;
  const unread = data.inbox.filter(i => !i.read).length;
  const Icon = sections[section];
  const isDetail = chosen && selected === chosen.id;
  const error = loadError || workspaceError || harnessError;
  const navigate = (next: Section, id = "", rowKey?: string) => {
    if (next === "tasks" && id && tree.all.get(id)?.archived_by && action?.kind !== "restore") next = "archives";
    if (next !== "inbox") setReveal(id ? { id, rowKey } : undefined);
    if (next !== section || !id || !visible.some(row => row.id === id)) {
      setQuery("");
      setFilter("");
    }
    if (!id) setFocused(false);
    setSection(next);
    setSelected(next === "inbox" ? id : "");
  };

  function show(next: WorkRequest) {
    if (next.section !== "tasks") {
      navigate(next.section);
      return;
    }
    navigate("tasks", next.id, "rowKey" in next ? next.rowKey : undefined);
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

  const openItem = (entry: Item) => navigate("inbox", itemKey(entry));
  const scope = project ? [project.name, workspaces?.find(w => w.id === project.workspaceId)?.name ?? project.workspaceId ?? t("bindFirst")].join(" · ") : t("projectWork");
  const singlePane = focused && !!isDetail;
  const toggle = t(singlePane ? "showList" : "hideList");
  const resetFilters = () => { setQuery(""); setFilter(""); };

  return <ReportEditorId.Provider value={sourceEditorId}><section className="work-center" aria-label={t("hub")} data-testid="task-center">
    <header className="work-bar">
      {section === "inbox" && rows.length > 0 && <Button className="work-focus" variant="ghost" size="icon-sm" aria-label={toggle}
        title={toggle} onClick={() => {
          if (!singlePane && chosen) setSelected(chosen.id);
          setFocused(!singlePane);
        }}>{singlePane ? <PanelLeftOpen /> : <PanelLeftClose />}</Button>}
      <nav aria-label={t("hub")}>
        {(Object.keys(sections) as Section[]).map(key => {
          const Tab = sections[key];
          const count = key === "inbox" ? unread : key === "archives" ? archiveCount : data.tasks.length - archiveCount;
          return <button key={key} aria-label={t(key)} aria-pressed={section === key} onClick={() => navigate(key)}>
            <Tab size={15} />{t(key)}{count > 0 && <span className={key === "inbox" ? "work-unread" : ""}>{count}</span>}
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
      : section !== "inbox" ? <TaskExplorer key={section} tree={tree} projectId={projectId} data={data} reveal={reveal}
          open={setAction} navigate={navigate} openItem={openItem} />
      : <div className="work-split" data-detail={!!isDetail} data-focus={singlePane}>
        <aside>
          <div className="work-tools">
            <div className="work-search">
              <Search size={14} /><input value={query} placeholder={t("searchInbox")}
                aria-label={t("search")} onChange={e => { setQuery(e.target.value); setSelected(""); }} />
              {query && <button aria-label={t("clearSearch")} onClick={() => setQuery("")}><X size={14} /></button>}
            </div>
            <select aria-label={t("filter")} value={filter} onChange={e => {setFilter(e.target.value); setSelected("");}}>
              <option value="">{t("all")}</option>
              <option value="unread">{t("unread")}</option>
              {[...new Set([...rows.map(r => r.status), filter])].filter(k => k && k !== "unread").map(k => <option key={k} value={k}>{t("status." + k)}</option>)}
            </select>
          </div>
          <div className="work-list" key={section}>
            {!visible.length && <div className="work-no-results">{t("noResults")}
              <Button variant="link" size="sm" onClick={resetFilters}>{t("resetFilters")}</Button>
            </div>}
            {visible.map(row => <button key={row.id} aria-current={chosen?.id === row.id} onClick={() => setSelected(row.id)}>
              <div className="flex items-center justify-between gap-2"><Status value={row.status} />
                {row.unread && <i aria-label={t("unread")} className="size-2 rounded-full bg-blue-500" />}
                <time className="ml-auto text-[11px] text-muted-foreground">{date(row.updated)}</time>
              </div>
              <strong className="line-clamp-2 font-medium">{row.title}</strong>
              <div className="flex items-center gap-3 text-xs text-muted-foreground">
                <span className="truncate">{row.subtitle}</span>
              </div>
            </button>)}
          </div>
        </aside>
        <div className="work-detail" key={chosen?.id} onClickCapture={event => {
          // Opening a file beside the inbox can shrink it into single-pane mode.
          if (chosen && event.target instanceof Element && event.target.closest("a[data-agent-file-link]")) {
            setSelected(chosen.id);
          }
        }}>
          {task && <TaskDetail task={task} tree={tree} data={data} item={item} navigate={navigate} openItem={openItem}
            open={setAction} write={write} writing={writing}
            navigation={<div className="work-jump">
              <button className="work-back" onClick={() => { setSelected(""); setFocused(false); }}>
                <ArrowLeft size={15} />{t("inbox")}
              </button>
              {visible.length > 1 && <>
                <span>{index + 1} / {visible.length}</span>
                <Button variant="ghost" size="icon-xs" title={t("prevItem")} aria-label={t("prevItem")} disabled={index === 0}
                  onClick={() => setSelected(visible[index - 1].id)}><ChevronUp /></Button>
                <Button variant="ghost" size="icon-xs" title={t("nextItem")} aria-label={t("nextItem")} disabled={index === visible.length - 1}
                  onClick={() => setSelected(visible[index + 1].id)}><ChevronDown /></Button>
              </>}
            </div>}
          />}
        </div>
      </div>}
    {action && <ActionDialog projectId={project?.id} action={action} data={data} onSetup={onSetup} dismiss={() => setAction(undefined)}
      navigate={navigate} write={write} writing={writing} />}
  </section></ReportEditorId.Provider>;
}
