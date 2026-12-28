import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ChevronRight, Inbox, ListChecks, Plus, RefreshCw, Search, Target } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { gatewayRequest, GatewayHttpError } from "@/gateway";
import { ensureAcpLoaded, ensureAcpWorkspacesLoaded, refreshAcpOverview, refreshAcpWorkspaces, useAcpSelector, useAcpWorkspaces } from "@/features/acp";
import { goalControls, taskControls, type TaskCommand, date, harnessName, itemKey, progress, workspaceName, type Action, type Data, type Item, type Navigate, type Section } from "./model";
import { activeProjectId, useProjectIndex } from "@/app/workbench/workbench-store";
import { useWorkSnapshot } from "./work-snapshot";
import { ActionDialog } from "./action-dialog";
import { GoalDetail, TaskDetail, Status } from "./details";
import "./task-center.css";

const sections = { goals: Target, tasks: ListChecks, inbox: Inbox };
type Row = { id: string; title: string; status: string; subtitle: string; updated: number; unread?: boolean; percent?: number };

function rowsFor(section: Section, data: Data): Row[] {
  if (section === "goals") return data.goals.map(g => ({
    id: g.id, title: g.original.objective, status: g.status, updated: g.updated_at,
    subtitle: `${progress(g)} / ${g.criteria.length}`, percent: 100 * progress(g) / g.criteria.length,
  }));
  const parents = new Map(data.goals.map(g => [g.id, g.original.objective]));
  const byId = new Map(data.tasks.map(task => [task.id, task]));
  return (section === "inbox" ? data.inbox : data.tasks).flatMap(entry => {
    const item = "task_id" in entry ? entry : null;
    const task = "task_id" in entry ? byId.get(entry.task_id) : entry;
    if (!task) return [];
    return [{
      id: item ? itemKey(item) : task.id,
      title: task.input.objective, status: item?.kind ?? task.status,
      updated: !item && task.status === "scheduled" ? task.input.scheduled_at! : entry.updated_at,
      unread: item && !item.read || undefined,
      subtitle: [parents.get(task.input.goal_id ?? "") ?? workspaceName(data, task), harnessName(data, task.current.harness_id ?? task.input.harness_id)].join(" · "),
    }];
  });
}

export type WorkRequest =
  | { section: "goals" | "tasks"; id?: string; action?: "create" }
  | { section: "goals"; id: string; action: "createTask" }
  | { section: "goals"; id: string; version: number; action: "command"; command: "deleteGoal" | "pause" | "resume" | "close" | "revise" | "verify"; criterionId?: string }
  | { section: "tasks"; id: string; version: number; action: "command"; command: TaskCommand };

// Resolve IDs against the current project. Never persist task output in editor navigation state.
function resolveCommand(request: Extract<WorkRequest, { action: "command" }>, data: Data): Action | undefined {
  if (request.section === "tasks") {
    const task = data.tasks.find(a => a.id === request.id && a.version === request.version);
    if (!task) return;
    const goal = data.goals.find(g => g.id === task.input.goal_id);
    const { commands } = taskControls(task, goal);
    if (commands.some(c => c.kind === request.command && !c.disabled)) return { kind: request.command, task };
    return;
  }
  const goal = data.goals.find(g => g.id === request.id && g.version === request.version);
  if (!goal) return;
  const { active, editable, canClose, canDelete } = goalControls(goal, data.tasks.filter(a => a.input.goal_id === goal.id));
  if (request.command === "deleteGoal") return canDelete ? { kind: "deleteGoal", goal } : undefined;
  if (!editable) return;
  const kind = request.command;
  if (kind === "revise" || kind === "verify") {
    const criterion = goal.criteria.find(c => c.id === request.criterionId);
    if (criterion && (kind === "revise" || criterion.accepted_at_version == null)) return { kind, goal, criterion };
    return;
  }
  if (kind === (active ? "pause" : "resume") || (kind === "close" && active && canClose)) return { kind, goal };
}

export function TaskCenter({ active, onSetup, request, consume }: {
  active: boolean; onSetup: () => void; request?: WorkRequest | null; consume: () => void;
}) {
  const { t } = useTranslation("work");
  // Each keep-alive editor stays with its original project when parked.
  const [projectId] = useState(activeProjectId);
  const project = useProjectIndex().projects.find(p => p.id === projectId);
  const [section, setSection] = useState<Section>("goals");
  const [selected, setSelected] = useState("");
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
  const data: Data = { ...(snapshot ?? { goals: [], tasks: [], inbox: [] }), workspaces: workspaces ?? [], harnesses };
  useEffect(() => {
    if (!active) return;
    ensureAcpLoaded();
    void ensureAcpWorkspacesLoaded();
  }, [active]);

  const navigate: Navigate = useCallback((next, id = "") => {
    setQuery("");
    setFilter("");
    setSection(next);
    setSelected(id);
  }, []);

  useEffect(() => {
    if (!active || !request || (!snapshot && !loadError)) return;
    navigate(request.section, request.id);
    if (snapshot && canCreate && request.action === "create") {
      setAction({ kind: request.section === "goals" ? "newGoal" : "newTask" });
    }
    if (request.action === "createTask") {
      const parent = data.goals.find(goal => goal.id === request.id && goal.status === "active");
      if (parent) setAction({ kind: "newTask", goal: parent });
    }
    if (request.action === "command") {
      const command = resolveCommand(request, data);
      if (command) setAction(command);
      else toast.error(t("stale"));
    }
    consume();
  }, [active, request, snapshot, loadError, navigate, consume, data, t, canCreate]);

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

  const rows = rowsFor(section, data);
  const visible = rows.filter(r => (filter === "unread" ? r.unread : !filter || filter === r.status)
    && [r.title, r.subtitle, t("status." + r.status)].join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const chosen = visible.find(r => r.id === selected) ?? visible[0];
  const item = section === "inbox" ? data.inbox.find(i => itemKey(i) === chosen?.id) : undefined;
  const goal = section === "goals" ? data.goals.find(g => g.id === chosen?.id) : undefined;
  const task = data.tasks.find(a => a.id === (section === "tasks" ? chosen?.id : item?.task_id));
  const unread = data.inbox.filter(i => !i.read).length;
  const Icon = sections[section];
  const create = section === "goals" || !data.goals.some(g => g.status === "active") ? "newGoal" : "newTask";
  const isDetail = chosen && selected === chosen.id;
  const error = loadError || workspaceError || harnessError;
  const openItem = (entry: Item) => navigate("inbox", itemKey(entry));

  return <section className="work-center" aria-label={t("hub")} data-testid="task-center">
    <div className="truncate border-b bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
      {project ? [project.name, workspaces?.find(w => w.id === project.workspaceId)?.name ?? project.workspaceId ?? t("bindFirst")].join(" · ") : t("legacyWork")}
    </div>
    <header className="work-bar">
      <nav aria-label={t("hub")}>
        {(Object.keys(sections) as Section[]).map(key => {
          const Tab = sections[key];
          const count = key === "inbox" ? unread : data[key].length;
          return <button key={key} aria-label={t(key)} aria-pressed={section === key} onClick={() => navigate(key)}>
            <Tab size={16} />{t(key)}{count > 0 && <span className={key === "inbox" ? "work-unread" : ""}>{count}</span>}
          </button>;
        })}
      </nav>
      <div className="flex items-center gap-2">
        <Button size="icon-sm" variant="ghost" aria-label={t("refresh")} title={t("refresh")} onClick={() => {
          void refresh(true);
          void refreshAcpOverview({ silent: true });
          void refreshAcpWorkspaces();
        }}><RefreshCw /></Button>
        {canCreate && <Button size="sm" aria-label={t(create)} onClick={() => setAction({ kind: create })}><Plus /><span>{t(create)}</span></Button>}
      </div>
    </header>
    {error && <p role="alert" className="border-b p-3 text-xs text-destructive">{error}</p>}
    {!snapshot ? <p role="status" className="p-6 text-sm text-muted-foreground">{error ? t("retryLoad") : t("loading")}</p>
      : !rows.length ? <div className="work-empty">
        <span><Icon size={28} /></span>
        <h2>{t("empty." + section)}</h2><p>{canCreate ? t("hint." + section) : t(project ? "bindFirst" : "selectProject")}</p>
        {section === "inbox"
          ? <Button variant="outline" onClick={() => navigate("tasks")}>{t("seeTasks")}<ChevronRight /></Button>
          : canCreate && <Button variant="outline" onClick={() => setAction({ kind: create })}><Plus />{t(create)}</Button>}
      </div>
      : <div className="work-split" data-detail={!!isDetail}>
        <aside>
          <div className="work-tools">
            <label><Search size={15} /><input value={query} placeholder={t("search")} aria-label={t("search")} onChange={e => {setQuery(e.target.value); setSelected("");}} /></label>
            <select aria-label={t("filter")} value={filter} onChange={e => {setFilter(e.target.value); setSelected("");}}>
              <option value="">{t("all")}</option>
              {section === "inbox" && <option value="unread">{t("unread")}</option>}
              {[...new Set([...rows.map(r => r.status), filter])].filter(k => k && k !== "unread").map(k => <option key={k} value={k}>{t("status." + k)}</option>)}
            </select>
          </div>
          <div className="work-list" key={section}>
            {!visible.length && <p className="p-4 text-sm text-muted-foreground">{t("noResults")}</p>}
            {visible.map(row => <button key={row.id} aria-current={chosen?.id === row.id} onClick={() => setSelected(row.id)}>
              <div className="flex items-center justify-between gap-2"><Status value={row.status} />
                {row.unread && <i aria-label={t("unread")} className="size-2 rounded-full bg-blue-500" />}
                <time className="ml-auto text-[11px] text-muted-foreground">{date(row.updated)}</time>
              </div>
              <strong className="line-clamp-2 font-medium">{row.title}</strong>
              <div className="flex items-center gap-3 text-xs text-muted-foreground">
                {row.percent != null && <div className="work-progress"><div style={{ width: row.percent + "%" }} /></div>}
                <span className="truncate">{row.subtitle}</span>
              </div>
            </button>)}
          </div>
        </aside>
        <div className="work-detail" key={chosen?.id}>
          <Button size="sm" className="work-back" variant="ghost" onClick={() => setSelected("")}><ArrowLeft />{t(section)}</Button>
          {goal && <GoalDetail goal={goal} data={data} navigate={navigate} open={setAction} />}
          {task && <TaskDetail task={task} data={data} item={item} navigate={navigate} openItem={openItem} open={setAction} write={write} writing={writing} />}
        </div>
      </div>}
    {action && <ActionDialog projectId={project?.id} action={action} data={data} onSetup={onSetup} dismiss={() => setAction(undefined)}
      navigate={navigate} write={write} writing={writing} />}
  </section>;
}
