import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ChevronRight, Inbox, ListChecks, Plus, RefreshCw, Search, Target } from "lucide-react";
import { Button } from "@/components/ui/button";
import { gatewayRequest, GatewayHttpError } from "@/gateway";
import { ensureAcpLoaded, ensureAcpWorkspacesLoaded, refreshAcpOverview, refreshAcpWorkspaces, useAcpSelector, useAcpWorkspaces } from "@/features/acp";
import { date, harnessName, itemKey, progress, workspaceName, type Action, type Data, type Item, type Navigate, type Section, type Task } from "./model";
import { ActionDialog } from "./action-dialog";
import { GoalDetail, TaskDetail, Status } from "./details";
import "./task-center.css";

const sections = { goals: Target, tasks: ListChecks, inbox: Inbox };
type Snapshot = Pick<Data, "tasks" | "inbox" | "goals">;
type Row = { id: string; title: string; status: string; subtitle: string; updated: number; unread?: boolean; percent?: number };

function rowsFor(section: Section, data: Data): Row[] {
  if (section === "goals") return data.goals.map(g => ({
    id: g.id, title: g.original.objective, status: g.status, updated: g.updated_at,
    subtitle: `${progress(g)} / ${g.criteria.length}`, percent: 100 * progress(g) / g.criteria.length,
  }));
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
      subtitle: [workspaceName(data, task), harnessName(data, task.current.harness_id ?? task.input.harness_id)].join(" · "),
    }];
  });
}

export function TaskCenter({ active, onSetup }: { active: boolean; onSetup: () => void }) {
  const { t } = useTranslation("work");
  const [section, setSection] = useState<Section>("goals");
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [action, setAction] = useState<Action>();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [loadError, setLoadError] = useState("");
  const [writing, setWriting] = useState(false);
  const loading = useRef<AbortController | null>(null);
  const writingRef = useRef(false);
  const { workspaces, error: workspaceError } = useAcpWorkspaces();
  const harnesses = useAcpSelector(s => s.harnesses);
  const harnessError = useAcpSelector(s => s.error);
  const data: Data = { goals: [], tasks: [], inbox: [], ...snapshot, workspaces: workspaces ?? [], harnesses };
  const refresh = useCallback(async (force = false) => {
    if (loading.current && !force) return;
    loading.current?.abort();
    const controller = new AbortController();
    loading.current = controller;
    try {
      const [goals, tasks, inbox] = await Promise.all(["/goals", "/tasks", "/inbox"].map(path =>
        gatewayRequest("GET", path, undefined, { signal: controller.signal })));
      if (!controller.signal.aborted) {
        // The lists are separate reads. Never present a decision against a different attempt.
        const current = new Map((tasks as Task[]).map(task => [task.id, task]));
        setSnapshot({ goals, tasks, inbox: inbox.filter((entry: Item) => {
          const task = current.get(entry.task_id);
          return task?.current.id === entry.run_id && task.version === entry.version;
        }) });
        setLoadError("");
      }
    } catch (cause) {
      if (!controller.signal.aborted) setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (loading.current === controller) loading.current = null;
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    ensureAcpLoaded();
    void ensureAcpWorkspacesLoaded();
    const poll = () => { if (!document.hidden && !writingRef.current) void refresh(); };
    poll();
    const timer = window.setInterval(poll, 5000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      loading.current?.abort();
      loading.current = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [active, refresh]);

  const navigate: Navigate = (next, id = "") => {
    setQuery("");
    setFilter("");
    setSection(next);
    setSelected(id);
  };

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
  const create = section === "goals" ? "newGoal" : "newTask";
  const isDetail = chosen && selected === chosen.id;
  const error = loadError || workspaceError || harnessError;
  const openItem = (entry: Item) => navigate("inbox", itemKey(entry));

  return <section className="work-center" aria-label={t("hub")} data-testid="task-center">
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
        <Button size="sm" aria-label={t(create)} onClick={() => setAction({ kind: create })}><Plus /><span>{t(create)}</span></Button>
      </div>
    </header>
    {error && <p role="alert" className="border-b p-3 text-xs text-destructive">{error}</p>}
    {!snapshot ? <p role="status" className="p-6 text-sm text-muted-foreground">{error ? t("retryLoad") : t("loading")}</p>
      : !rows.length ? <div className="work-empty">
        <span><Icon size={28} /></span>
        <h2>{t("empty." + section)}</h2><p>{t("hint." + section)}</p>
        {section === "inbox"
          ? <Button variant="outline" onClick={() => navigate("tasks")}>{t("seeTasks")}<ChevronRight /></Button>
          : <Button variant="outline" onClick={() => setAction({ kind: create })}><Plus />{t(create)}</Button>}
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
    {action && <ActionDialog action={action} data={data} onSetup={onSetup} dismiss={() => setAction(undefined)}
      navigate={navigate} write={write} writing={writing} />}
  </section>;
}
