import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type LucideIcon, ArrowUpRight, CalendarClock, Check, ChevronDown, ChevronRight, CircleCheck, Ellipsis, Flag, Folder, GitBranch, Mail, MailOpen, Play, Plus, RotateCcw } from "lucide-react";
import { Tabs } from "@base-ui/react/tabs";
import { CriteriaPanel } from "./criteria-panel";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { WorkReport } from "./work-report";
import { Button } from "@/components/ui/button";
import { AcpPermissionGate, AcpQuestionCard, ensureAcpLoaded, openAcpSessionTab, useAcpSelector, type PermissionDecision } from "@/features/acp";
import { type TaskCommand, type TaskIndex, taskControls, date, fields, harnessName, workspaceName, type Checkpoint, type Data, type Item, type Navigate, type Open, type Run, type Task, type Write } from "./model";

export function Status({ value }: { value: string }) {
  const { t } = useTranslation("work");
  return <span className="work-status" data-status={value}>{t("status." + value)}</span>;
}

type DetailProps = { data: Data; navigate: Navigate; open: Open };

export function CheckpointView({ value }: { value: Checkpoint }) {
  const { t } = useTranslation("work");
  return <dl className="work-facts">{fields.map(field => <div key={field}>
    <dt>{t(field)}</dt><dd>{value[field].join("\n") || "—"}</dd>
  </div>)}</dl>;
}

export function useSessionAvailable(sessionId?: string) {
  const available = useAcpSelector(s => {
    if (s.sessions.some(session => session.id === sessionId)) return true;
    return s.archivesLoaded ? false : null;
  });
  useEffect(() => {
    if (sessionId && available === null) ensureAcpLoaded({ includeArchived: true });
  }, [sessionId, available]);
  return available;
}

function RunView({ run, task, data }: { run: Run; task: Task; data: Data }) {
  const { t } = useTranslation("work");
  const context = run.task_context;
  const result = run.result;
  const review = run.review;
  const sessionId = run.binding?.session_id;
  const available = useSessionAvailable(sessionId);
  return <div className="work-run">
    <div className="work-actions">
      <Status value={run.status} />
      <span>{harnessName(data, run.harness_id ?? task.input.harness_id)} {run.model && " · " + run.model}</span>
      {sessionId && available && <Button size="xs" variant="ghost" className="ml-auto" onClick={() => openAcpSessionTab(sessionId)}>{t("session")}<ArrowUpRight /></Button>}
      {sessionId && available === false && <small className="ml-auto">{t("sessionUnavailable")}</small>}
    </div>
    <small className="block">{date(run.created_at)}{run.finished_at && " → " + date(run.finished_at)}</small>
    {result?.error && <p className="text-destructive">{result.error}</p>}
    {result?.stop_reason && !["end_turn", "cancelled"].includes(result.stop_reason) && <p>{result.stop_reason}</p>}
    {result?.assistant_text && <WorkReport key={run.id} text={result.assistant_text} />}
    {run.status === "succeeded" && !review && !result?.assistant_text && <p className="work-note">{t("missingEvidence")}</p>}
    {!!result?.touched_paths.length && <details><summary>{t("paths")}</summary><div className="work-output">{result.touched_paths.join("\n")}</div></details>}
    {run.reconciliation && <p>{run.reconciliation}</p>}
    {review && <div className="work-panel">
      <p><b>{t(review.decision === "accept" ? "accepted" : "returned")}</b> · {review.reviewer} <small>{date(review.at)}</small></p>
      <p>{review.note}</p>
      {review.evidence && <><WorkReport text={review.evidence} evidence initialOpen={false} />
        <small className="block font-mono">SHA-256 {review.evidence_sha256}</small></>}
    </div>}
    {context && <details>
      <summary>{t("dispatchedTask")} · v{context.task?.version ?? context.version}</summary>
      {context.ancestors?.length ? <small>{context.ancestors.map(p => p.title).join(" / ")}</small> : null}
      <p className="font-medium">{context.task?.title ?? context.objective}</p>
      {context.task?.description && <p className="whitespace-pre-wrap">{context.task.description}</p>}
      <ul className="list-disc pl-5">{(context.task?.criteria ?? context.criteria)?.map(c =>
        <li key={c.id}>{c.description} <small>v{c.revision}</small></li>)}</ul>
      {!!context.constraints?.length && <>
        <p>{t("constraints")}</p>
        <ul className="list-disc pl-5">{context.constraints.map((line, i) => <li key={i}>{line}</li>)}</ul>
      </>}
      {context.completed_children?.map(child => <p key={child.task_id}><b>{child.title}</b> {child.summary}</p>)}
    </details>}
    {run.context && <details><summary>{t("shared")}</summary><CheckpointView value={run.context} /></details>}
    {run.checkpoint && <details open><summary>{t("saved")}</summary><CheckpointView value={run.checkpoint} /></details>}
    <small className="block font-mono">Run {run.id}</small>
  </div>;
}

function InboxControls({ item, write, writing }: { item: Item; write: Write; writing: boolean }) {
  const { t } = useTranslation("work");
  const [error, setError] = useState("");
  const request = item.request;
  const path = `/inbox/${item.task_id}/${item.run_id}`;
  const identity = { version: item.version, request_id: request?.request_id };
  const decide = async (decision: PermissionDecision) => {
    setError("");
    try { await write("POST", path + "/decision", { ...identity, decision }); }
    catch (cause) { setError(String(cause)); throw cause; }
  };
  return <div className="work-panel">
    <div className="work-actions"><Status value={item.kind} />
      <Button className="ml-auto" size="sm" variant="ghost" disabled={writing} onClick={() => {
        setError("");
        void write("PUT", path + "/read", { ...identity, read: !item.read }).catch(cause => setError(String(cause)));
      }}>{item.read ? <Mail /> : <MailOpen />}{t(item.read ? "markUnread" : "markRead")}</Button>
    </div>
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {request && (request.question
      ? <AcpQuestionCard request={request} onDecision={decide} />
      : <AcpPermissionGate permission={request} sessionId={request.session_id} onDecision={decide} onResolved={() => {}} />)}
  </div>;
}

function TaskObjective({ text }: { text: string }) {
  const { t } = useTranslation("work");
  const id = useId();
  const body = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const node = body.current;
    if (!node || expanded) return;
    const observer = new ResizeObserver(() => setOverflows(node.scrollHeight > node.clientHeight + 1));
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, expanded]);

  return <div className="work-objective">
    <p ref={body} id={id} className={expanded ? undefined : "line-clamp-4"}>{text}</p>
    {(expanded || overflows) && <button type="button" className="work-link mt-1.5 text-xs"
      aria-controls={id} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {t(expanded ? "collapseObjective" : "expandObjective")}
      <ChevronDown size={14} className={expanded ? "rotate-180" : undefined} />
    </button>}
  </div>;
}

function DecisionHistory({ task, navigate }: { task: Task; navigate: Navigate }) {
  const { t } = useTranslation("work");
  return <div className="work-events">
    {[...task.decisions].reverse().map(record => {
      const change = record.action;
      const description = change.description ?? task.criteria.find(c => c.id === change.criterion_id)?.description;
      return <div className="work-event" key={record.version}>
        <b>{t(change.kind === "accept" ? "verify" : change.kind === "add_criterion" ? "addCriterion" : change.kind)}</b> · {record.reviewer} <small>{date(record.at)}</small>
        {description && <p>{description} {record.criterion_revision && " · v" + record.criterion_revision}</p>}
        {change.task_id ? <button className="work-link" onClick={() => navigate("tasks", change.task_id)}>{change.note}<ArrowUpRight size={13} /></button> : change.note}
        {change.evidence && <WorkReport text={change.evidence} evidence initialOpen={false} />}
        {record.evidence_sha256 && <small className="block font-mono">SHA-256 {record.evidence_sha256}</small>}
      </div>;
    })}
  </div>;
}

const commandIcons: Partial<Record<TaskCommand, LucideIcon>> = {
  start: Play, newChild: Plus, accept: Check, retry: RotateCcw, complete: CircleCheck, continue: Play, confirm: Play,
};

function TaskActions({ task, open, controls }: { task: Task; open: Open; controls: ReturnType<typeof taskControls> }) {
  const { t } = useTranslation("work");
  const { primary, more, disabled, deleteBlock } = controls;
  return <div className="work-actions">
    {primary.map((kind, i) => {
      const Icon = commandIcons[kind];
      return <Button key={kind} size="sm" variant={kind === "cancelRun" ? "destructive" : i === 0 ? "default" : "outline"}
        disabled={disabled(kind)} onClick={() => open({ kind, task })}>
        {Icon && <Icon />}{t(kind === "cancelRun" && disabled(kind) ? "cancelling" : kind)}
      </Button>;
    })}
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="icon-sm" aria-label={t("more")} title={t("more")} />}>
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto max-w-64">
        {more.map(kind => <DropdownMenuItem key={kind} disabled={disabled(kind)}
          variant={kind === "deleteTask" || kind === "cancel" ? "destructive" : "default"}
          onClick={() => open({ kind, task })}>{t(kind)}</DropdownMenuItem>)}
        {deleteBlock && <p className="px-2 py-1 text-xs text-muted-foreground">{t(deleteBlock)}</p>}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

type DetailSection = "children" | "criteria" | "constraints" | "runs" | "history";

export function TaskDetail({ task, tree, data, item, openItem, open, navigate, write, writing, navigation }: DetailProps & {
  task: Task; tree: TaskIndex; item?: Item; openItem: (item: Item) => void; write: Write; writing: boolean; navigation: ReactNode;
}) {
  const { t } = useTranslation("work");
  const parents = tree.ancestors(task);
  const children = tree.children.get(task.id) ?? [];
  const sources = [...parents, task].filter(node => node.constraints.length);
  const constraints = sources.reduce((sum, node) => sum + node.constraints.length, 0);
  const run = task.current;
  const controls = taskControls(task, tree);
  const sessions = useAcpSelector(s => s.sessions);
  const linked = sessions.filter(s => s.work_context?.task_id === task.id && s.id !== run?.binding?.session_id);
  const { done, total } = task.progress;
  const verified = task.criteria.filter(c => c.accepted_at_version != null).length;
  const available: { key: DetailSection; count: number | string }[] = [];
  if (total) available.push({ key: "children", count: done + " / " + total });
  if (task.criteria.length) available.push({ key: "criteria", count: verified + " / " + task.criteria.length });
  if (constraints) available.push({ key: "constraints", count: constraints });
  if (run) available.push({ key: "runs", count: 1 + task.history.length });
  if (task.decisions.length) available.push({ key: "history", count: task.decisions.length });

  // Prioritize the current attempt during execution and the checklist at handoff.
  const initial = run && (run.review?.decision !== "accept" || task.status === "done") ? "runs"
    : done === total && verified < task.criteria.length ? "criteria" : available[0]?.key;
  const [choice, setChoice] = useState<{ key: DetailSection; run?: string }>();
  const section = choice && choice.run === run?.id && available.some(a => a.key === choice.key) ? choice.key : initial;
  const tabs = useRef<HTMLDivElement>(null);
  function revealSections() {
    // Keep a sticky tab strip in view when leaving a long list halfway down.
    const node = tabs.current;
    const pane = node?.closest(".work-detail");
    if (node && pane) {
      const offset = node.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      if (offset < 0) pane.scrollTop += offset;
    }
  }

  const row = (node: Task) => <button key={node.id} className="work-row" onClick={() => navigate("tasks", node.id)}>
    <span className="min-w-0 flex-1 line-clamp-2">{node.title}</span>
    {node.progress.total > 0 && <small>{node.progress.done}/{node.progress.total}</small>}
    <Status value={node.paused ? "paused" : node.status} /><ChevronRight size={14} />
  </button>;
  const description = task.description.startsWith(task.title + "\n")
    ? task.description.slice(task.title.length + 1).trimStart() : task.description;

  return <article>
    {navigation}
    <div className="work-overview">
      <div className="work-meta">
        <Status value={task.paused ? "paused" : task.status} />
        {parents.length > 0 && <div className="work-path">
          {parents.map(p => <button key={p.id} title={p.title} className="work-link min-w-0" onClick={() => navigate("tasks", p.id)}>
            <ChevronRight size={13} /><span className="truncate">{p.title}</span>
          </button>)}
        </div>}
        {task.priority !== 0 && <span><Flag size={13} />{t("priority")} {task.priority}</span>}
        {run?.scheduled_at && <span><CalendarClock size={13} />{date(run.scheduled_at)}</span>}
        <span className="work-workspace"><Folder size={13} />{workspaceName(data, task)}</span>
      </div>
      <h1>{task.title}</h1>
      {description && description !== task.title && <TaskObjective text={description} />}
      <div className="work-commands">
        <TaskActions task={task} open={open} controls={controls} />
        <time dateTime={new Date(task.updated_at).toISOString()}>{t("updated", { date: date(task.updated_at) })}</time>
      </div>
      {item && <InboxControls item={item} write={write} writing={writing} />}
      {!item && data.inbox.filter(i => i.task_id === task.id && i.request).map(i =>
        <button key={i.request!.request_id} className="work-row" onClick={() => openItem(i)}>
          <Status value={i.kind} />{i.request!.title}<ChevronRight size={14} />
        </button>)}
      {parents.some(p => p.paused) && <p className="work-note">{t("inactiveParent")}</p>}
      {run?.status === "awaiting_claim" && <p className="work-note">{t("awaitClaimHint")}</p>}
      {run?.status === "needs_confirmation" && <p className="work-note">{t("missedHint")}</p>}
      {run?.status === "unknown" && <p className="work-note">{t("unknownHint")}</p>}
      {controls.canContinue && !run?.checkpoint && <p className="work-note">{t("checkpointHint")}</p>}
      {!!linked.length && <div className="work-actions">{linked.map(s =>
        <button className="work-link max-w-full" key={s.id} onClick={() => openAcpSessionTab(s.id)}>
          <ArrowUpRight size={13} /><span className="truncate">{s.title || t("session")}</span>
        </button>)}</div>}
      {!!task.depends_on.length && <details className="work-dependencies">
        <summary>{t("dependsOn")} · {task.depends_on.length}</summary>
        {task.depends_on.map(id => tree.byId.get(id)).map(n => n && row(n))}
      </details>}
      {!tree.ready(task) && <p className="work-note">{t("waitingDependencies")}</p>}
    </div>
    {section ? <Tabs.Root className="work-sections" value={section} ref={tabs}
      onValueChange={key => {
        if (!key) return;
        revealSections();
        setChoice({ key: key as DetailSection, run: run?.id });
      }}>
      <Tabs.List className="work-sections-bar" aria-label={t("taskDetails")}>
        {available.map(({ key, count }) => <Tabs.Tab key={key} value={key}>
          {t(key)}<span>{count}</span>
        </Tabs.Tab>)}
      </Tabs.List>
      {!!total && <Tabs.Panel value="children" className="work-children">
        <div className="work-child-meter">
          <GitBranch size={14} />{t("childProgress", { done, total })}
          <span className="work-progress"><span style={{ width: (100 * done / total) + "%" }} /></span>
        </div>
        {children.map(row)}
      </Tabs.Panel>}
      {!!task.criteria.length && <Tabs.Panel value="criteria" keepMounted>
        <CriteriaPanel task={task} open={open} active={controls.active} revealSections={revealSections} />
      </Tabs.Panel>}
      {!!constraints && <Tabs.Panel value="constraints">
        {sources.map(source => <section key={source.id} className="work-constraints">
          {parents.length > 0 && (source.id === task.id ? <h2>{t("ownConstraints")}</h2>
            : <button className="work-link" onClick={() => navigate("tasks", source.id)}>
              {t("inherited", { title: source.title })}<ArrowUpRight size={13} />
            </button>)}
          <ol>{source.constraints.map((line, i) => <li key={i}>{line}</li>)}</ol>
        </section>)}
      </Tabs.Panel>}
      {run && <Tabs.Panel value="runs" className="work-attempts">
        <h2>{t("attempt", { n: run.attempt })}</h2>
        <RunView task={task} run={run} data={data} />
        {!!task.history.length && <section>
          <h2>{t("previous")}</h2>
          {[...task.history].reverse().map(r => <details key={r.id}>
            <summary>{t("attempt", { n: r.attempt })} · {harnessName(data, r.harness_id ?? task.input.harness_id)} · {t("status." + r.status)}</summary>
            <RunView run={r} task={task} data={data} />
          </details>)}
        </section>}
      </Tabs.Panel>}
      {!!task.decisions.length && <Tabs.Panel value="history"><DecisionHistory task={task} navigate={navigate} /></Tabs.Panel>}
    </Tabs.Root> : controls.active && <div className="work-actions work-plan-options">
      {controls.more.includes("edit") && <Button variant="ghost" size="sm" onClick={() => open({ kind: "edit", task })}>{t("edit")}</Button>}
      <Button variant="ghost" size="sm" onClick={() => open({ kind: "addCriterion", task })}><Plus />{t("addCriterion")}</Button>
    </div>}
  </article>;
}
