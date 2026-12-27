import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, CalendarClock, CheckCircle2, ChevronRight, Circle, Folder, History, Mail, MailOpen, Pause, Pencil, Play, Plus, Target } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AcpPermissionGate, AcpQuestionCard, ensureAcpLoaded, openAcpSessionTab, useAcpSelector, type PermissionDecision } from "@/features/acp";
import { date, fields, harnessName, progress, workspaceName, type Checkpoint, type Data, type Goal, type Item, type Navigate, type Open, type Run, type Task, type Write } from "./model";

export function Status({ value }: { value: string }) {
  const { t } = useTranslation("work");
  return <span className="work-status" data-status={value}>{t("status." + value)}</span>;
}

type DetailProps = { data: Data; navigate: Navigate; open: Open };

export function GoalDetail({ goal, data, navigate, open }: DetailProps & { goal: Goal }) {
  const { t } = useTranslation("work");
  const linked = data.tasks.filter(a => a.input.goal_id === goal.id);
  const count = progress(goal);
  const active = goal.status === "active";
  const editable = goal.status !== "closed";
  const canClose = count === goal.criteria.length && !linked.some(a => ["scheduled", "needs_confirmation", "executing", "needs_reconciliation"].includes(a.status));
  return <article>
    <div className="work-actions">
      <Status value={goal.status} />
      <div className="flex-1" />
      {editable && <Button variant="outline" size="sm" onClick={() => open({ kind: active ? "pause" : "resume", goal })}>
        {active ? <Pause /> : <Play />}{t(active ? "pause" : "resume")}
      </Button>}
      {active && <Button size="sm" disabled={!canClose} title={canClose ? undefined : t("closeHint")} onClick={() => open({ kind: "close", goal })}><CheckCircle2 />{t("close")}</Button>}
    </div>
    <h1>{goal.original.objective}</h1>
    {!!goal.original.constraints.length && <section>
      <h2>{t("constraints")}</h2>
      <ul className="list-disc space-y-1 pl-5">{goal.original.constraints.map((line, i) => <li key={i}>{line}</li>)}</ul>
    </section>}
    <section>
      <h2>{t("criteria")}<small>{count} / {goal.criteria.length}</small></h2>
      <div className="work-progress mb-3"><div style={{ width: 100 * count / goal.criteria.length + "%" }} /></div>
      {goal.criteria.map(c => {
        const record = goal.history.find(h => h.version === c.accepted_at_version);
        return <div className="work-criterion" key={c.id}>
          {record ? <CheckCircle2 className="text-emerald-600" /> : <Circle className="text-muted-foreground" />}
          <div className="min-w-0 flex-1">
            <p>{c.description} <small>v{c.revision}</small></p>
            {record && <button className="work-link" onClick={() => navigate("tasks", record.action.task_id)}>{record.reviewer} · {record.action.note}<ArrowUpRight size={13} /></button>}
          </div>
          {editable && <>
            <Button size="icon-sm" variant="ghost" aria-label={t("revise")} title={t("revise")} onClick={() => open({ kind: "revise", goal, criterion: c })}><Pencil /></Button>
            {!record && <Button variant="outline" size="sm" onClick={() => open({ kind: "verify", goal, criterion: c })}>{t("verify")}</Button>}
          </>}
        </div>;
      })}
      {active && !canClose && <p className="work-note">{t("closeHint")}</p>}
    </section>
    <section>
      <h2>{t("linked")}<small>{linked.length}</small>
        {active && <Button className="ml-auto" size="sm" variant="outline" onClick={() => open({ kind: "newTask", goal })}><Plus />{t("newTask")}</Button>}
      </h2>
      {!linked.length && <p className="work-note">{t(active ? "linkHint" : "noLinked")}</p>}
      {linked.map(task => <button key={task.id} className="work-row" onClick={() => navigate("tasks", task.id)}>
        <span className="min-w-0 flex-1">{task.input.objective}<small className="block">{workspaceName(data, task)}</small></span>
        <Status value={task.status} /><ChevronRight size={15} />
      </button>)}
    </section>
    {!!goal.history.length && <section>
      <h2><History />{t("history")}</h2>
      {[...goal.history].reverse().map(record => {
        const change = record.action;
        const source = [...goal.history].reverse().find(h => h.version <= record.version && h.action.criterion_id === change.criterion_id && h.action.kind === "revise");
        const description = source?.action.description ?? goal.original.criteria.find(c => c.id === change.criterion_id)?.description;
        return <div className="work-event" key={record.version}>
          <b>{t(change.kind === "accept" ? "verify" : change.kind)}</b> · {record.reviewer} <small>{date(record.at)}</small>
          {description && <p>{description} · v{record.criterion_revision}</p>}
          {change.task_id && <button className="work-link" onClick={() => navigate("tasks", change.task_id)}>{change.note}<ArrowUpRight size={13} /></button>}
          {record.evidence_sha256 && <small className="block font-mono">SHA-256 {record.evidence_sha256}</small>}
        </div>;
      })}
    </section>}
  </article>;
}

export function CheckpointView({ value }: { value: Checkpoint }) {
  const { t } = useTranslation("work");
  return <dl className="work-facts">{fields.map(field => <div key={field}>
    <dt>{t(field)}</dt><dd>{value[field].join("\n") || "—"}</dd>
  </div>)}</dl>;
}

function RunView({ run, task, data }: { run: Run; task: Task; data: Data }) {
  const { t } = useTranslation("work");
  const result = run.result;
  const review = run.review;
  const sessionId = run.binding?.session_id;
  const available = useAcpSelector(s => {
    if (s.sessions.some(session => session.id === sessionId)) return true;
    return s.archivesLoaded ? false : null;
  });
  useEffect(() => {
    if (sessionId && available === null) ensureAcpLoaded({ includeArchived: true });
  }, [sessionId, available]);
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
    {result?.assistant_text && <div className="work-output">{result.assistant_text}</div>}
    {run.status === "succeeded" && !review && !result?.assistant_text && <p className="work-note">{t("missingEvidence")}</p>}
    {!!result?.touched_paths.length && <details><summary>{t("paths")}</summary><div className="work-output">{result.touched_paths.join("\n")}</div></details>}
    {run.reconciliation && <p>{run.reconciliation}</p>}
    {review && <div className="work-panel">
      <p><b>{t(review.decision === "accept" ? "accepted" : "returned")}</b> · {review.reviewer} <small>{date(review.at)}</small></p>
      <p>{review.note}</p>
      {review.evidence && <details><summary>{t("evidence")}</summary><div className="work-output">{review.evidence}</div>
        <small className="block font-mono">SHA-256 {review.evidence_sha256}</small></details>}
    </div>}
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

export function TaskDetail({ task, data, item, openItem, open, navigate, write, writing }: DetailProps & {
  task: Task; item?: Item; openItem: (item: Item) => void; write: Write; writing: boolean;
}) {
  const { t } = useTranslation("work");
  const goal = data.goals.find(g => g.id === task.input.goal_id);
  const active = !task.input.goal_id || goal?.status === "active";
  const run = task.current;
  const canRetry = ["failed", "cancelled"].includes(task.status);
  const canContinue = canRetry || task.status === "changes_requested";
  const canCancel = ["scheduled", "needs_confirmation", "executing"].includes(task.status);
  return <article>
    <div className="work-actions"><Status value={task.status} />
      {goal && <button className="work-link min-w-0" onClick={() => navigate("goals", goal.id)}><Target size={14} /><span className="truncate">{goal.original.objective}</span></button>}
    </div>
    <h1>{task.input.objective}</h1>
    <div className="work-actions text-muted-foreground"><Folder size={15} />{workspaceName(data, task)}
      {task.input.scheduled_at && <><CalendarClock size={15} />{date(task.input.scheduled_at)}</>}
    </div>
    {item && <InboxControls item={item} write={write} writing={writing} />}
    {!item && data.inbox.filter(i => i.task_id === task.id && i.request).map(i =>
      <button key={i.request!.request_id} className="work-row" onClick={() => openItem(i)}><Status value={i.kind} />{i.request!.title}<ChevronRight size={14} /></button>)}
    {!active && task.status !== "accepted" && <p className="work-note">{t("inactiveGoal")}</p>}
    {task.status === "needs_confirmation" && <p className="work-note">{t("missedHint")}</p>}
    {task.status === "needs_reconciliation" && <p className="work-note">{t("unknownHint")}</p>}
    {canContinue && !run.checkpoint && <p className="work-note">{t("checkpointHint")}</p>}
    <div className="work-actions">
      {task.status === "needs_review" && <>
        <Button size="sm" onClick={() => open({ kind: "accept", task })}>{t("accept")}</Button>
        <Button size="sm" variant="outline" onClick={() => open({ kind: "return", task })}>{t("return")}</Button>
      </>}
      {task.status === "needs_confirmation" && <Button size="sm" disabled={!active} onClick={() => open({ kind: "confirm", task })}>{t("confirm")}</Button>}
      {task.status === "needs_reconciliation" && <Button size="sm" onClick={() => open({ kind: "reconcile", task })}>{t("reconcile")}</Button>}
      {canRetry && <Button size="sm" disabled={!active} onClick={() => open({ kind: "retry", task })}>{t("retry")}</Button>}
      {canContinue && run.checkpoint && <Button size="sm" disabled={!active} onClick={() => open({ kind: "continue", task })}>{t("continue")}</Button>}
      {task.status !== "accepted" && <Button variant="outline" size="sm" onClick={() => open({ kind: "checkpoint", task })}>{t("checkpoint")}</Button>}
      {canCancel && <Button size="sm" variant="destructive" disabled={!!run.cancel_requested_at} onClick={() => open({ kind: "cancelRun", task })}>{t(run.cancel_requested_at ? "cancelling" : "cancelRun")}</Button>}
    </div>
    <section><h2>{t("attempt", { n: run.attempt })}</h2><RunView task={task} run={run} data={data} /></section>
    {!!task.history.length && <section><h2><History />{t("previous")}</h2>
      {[...task.history].reverse().map(r => <details key={r.id}><summary>{t("attempt", { n: r.attempt })} · {harnessName(data, r.harness_id ?? task.input.harness_id)} · {t("status." + r.status)}</summary>
        <RunView run={r} task={task} data={data} /></details>)}
    </section>}
  </article>;
}
