import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { GitBranch, Pause, Play, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { activeSubtree, date, taskIndex, taskStatus, type SubtreeOptions, type Task } from "./model";

export function SubtreeFields({ value, onChange, count }: {
  value: SubtreeOptions; onChange: (value: SubtreeOptions) => void; count: number;
}) {
  const { t } = useTranslation("work");
  return <section className="grid min-w-0 gap-3 rounded-lg border bg-muted/20 p-3" data-testid="subtree-fields">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="flex items-center gap-2 text-sm"><GitBranch size={15} />{t("subtree.budget")}</strong>
      <select aria-label={t("subtree.parents")} name="parent_mode" value={value.parent_mode}
        className="max-w-full sm:!w-auto" onChange={e => onChange({ ...value, parent_mode: e.target.value as SubtreeOptions["parent_mode"] })}>
        <option value="rollup">{t("subtree.rollup")}</option>
        <option value="summarize">{t("subtree.summarize")}</option>
      </select>
    </div>
    <div className="grid grid-cols-3 gap-2">
      {(["max_turns", "window_minutes", "max_parallel"] as const).map((key, i) => <label key={key}>
        {t("subtree." + key)}
        <Input type="number" required min={1} max={[10000, 10080, 32][i]} name={"shared_" + key} value={value[key] || ""}
          onChange={e => onChange({ ...value, [key]: Number(e.target.value) })} />
      </label>)}
    </div>
    <p className="work-note">{t("subtree.hint")}</p>
    {count > value.max_turns && <p className="text-xs text-amber-600 dark:text-amber-400">{t("subtree.low", { count })}</p>}
  </section>;
}

export function SubtreePanel({ root, tasks, control }: {
  root: Task; tasks: Task[]; control: (body: object) => Promise<void>;
}) {
  const { t } = useTranslation("work");
  const group = root.subtree_goal!;
  const { options, used_turns: used, state, members } = group;
  const [turns, setTurns] = useState(0);
  const [minutes, setMinutes] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const tree = useMemo(() => taskIndex(tasks), [tasks]);
  const selection = new Map(members.map(member => [member.task_id, member]));
  const live = tree.branch(root);
  const policy = live.find(({ task }) => task.current?.subtree?.id === group.id)?.task.current?.execution_policy;
  const scopeChanged = live.some(({ task }) => task.subtree_wait === "scope_changed");
  const additions = live.filter(({ task }) => !selection.has(task.id));
  const ended = !activeSubtree(root);
  const resume = ["paused", "turn_limit", "time_limit"].includes(state);
  const canResume = used < options.max_turns + turns && (group.deadline > Date.now() || minutes > 0);
  const update = async (action: "resume" | "pause" | "stop") => {
    await control({ id: group.id, revision: group.revision, action,
      ...(action === "resume" ? { add_turns: turns, add_minutes: minutes } : {}) });
    setTurns(0);
    setMinutes(0);
    setConfirm(false);
  };
  return <section className="grid min-w-0 gap-3 rounded-lg border bg-muted/20 p-3 text-sm" data-testid="subtree-panel">
    <div className="flex items-center gap-2">
      <GitBranch size={15} className="shrink-0 text-primary" />
      <strong className="min-w-0 flex-1 truncate">{t("subtree.title")}</strong>
      <span className="text-xs text-muted-foreground">{t("subtree.state." + state)}</span>
    </div>
    <div className="grid min-w-0 gap-1.5">
      <div className="flex flex-wrap justify-between gap-1 text-xs">
        <span>{t("subtree.budget")} · <b className="tabular-nums">{used} / {options.max_turns}</b> {t("goalRounds")}</span>
        <span>{t("subtree.max_parallel")} · {options.max_parallel}</span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={t("subtree.budget")}
        aria-valuenow={used} aria-valuemin={0} aria-valuemax={options.max_turns}>
        <div className="h-full bg-primary" style={{ width: 100 * used / options.max_turns + "%" }} />
      </div>
      <span className="work-note">{t("goalDeadline")} · {date(group.deadline)}</span>
    </div>
    {policy && <details>
      <summary>{t("subtree.criteria")}</summary>
      <p className="work-note whitespace-pre-wrap">{policy.done_when}</p>
    </details>}
    <div className="grid max-h-[26dvh] divide-y overflow-y-auto text-xs">
      {live.map(({ task, depth }) => {
        const m = selection.get(task.id);
        if (!m) return null;
        const prev = tree.orderBlocker(task) ?? task.depends_on.map(id => tree.all.get(id)).find(n => n && n.status !== "done");
        const child = task.subtree_wait === "children" ? task.current?.subtree?.children.map(id => tree.all.get(id)).find(n => n && n.status !== "done") : undefined;
        const blocker = prev ?? child;
        const status = t("status." + taskStatus(task));
        return <div className="grid min-w-0 gap-1 py-2" key={task.id} style={{ paddingInlineStart: Math.min(6, depth - live[0].depth) * 12 }}>
          <div className="grid grid-cols-[minmax(0,1fr)_5em_7em] items-center gap-2">
            <span className="min-w-0 flex-1 truncate" title={task.title}>{task.title}</span>
            <span className="text-right text-muted-foreground">{t("subtree.role." + m.role)}</span>
            <span className="work-status justify-self-end" data-status={taskStatus(task)} title={status}>{status}</span>
          </div>
          {blocker && task.subtree_wait && <span className="truncate text-muted-foreground" title={blocker.title}>{t("subtree.waitFor", { title: blocker.title })}</span>}
        </div>;
      })}
    </div>
    {scopeChanged && <p className="work-note">{t("subtree.changed")}</p>}
    {!!additions.length && <p className="work-note">{t("subtree.added", { count: additions.length })} · {additions.map(row => row.task.title).join("、")}</p>}
    {!ended && <>
      <details key={String(resume)} open={resume || undefined}>
        <summary>{t("subtree.extend")}</summary>
        <div className="grid grid-cols-2 gap-2 py-1">
          <label>{t("subtree.addTurns")}<Input type="number" name="add_turns" min={0} max={10000 - options.max_turns}
            value={turns || ""} placeholder="0" onChange={e => setTurns(Number(e.target.value))} /></label>
          <label>{t("subtree.addTime")}<Input type="number" name="add_minutes" min={0} max={10080}
            value={minutes || ""} placeholder="0" onChange={e => setMinutes(Number(e.target.value))} /></label>
        </div>
      </details>
      {confirm && <p role="alert" className="work-note">{t("subtree.stopHint")}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {confirm ? <>
          <Button size="sm" variant="outline" onClick={() => setConfirm(false)}>{t("back")}</Button>
          <Button size="sm" variant="destructive" onClick={() => void update("stop")}>{t("subtree.stop")}</Button>
        </> : <>
          <Button size="sm" className="mr-auto text-destructive" variant="ghost" onClick={() => setConfirm(true)}><Square />{t("subtree.stop")}</Button>
          {!resume && <Button size="sm" variant="outline" onClick={() => void update("pause")}><Pause />{t("subtree.pause")}</Button>}
          {(resume || turns || minutes) ? <Button size="sm" disabled={!canResume || turns < 0 || minutes < 0 || turns + options.max_turns > 10000
            || minutes > 10080 || !Number.isInteger(turns) || !Number.isInteger(minutes)}
            onClick={() => void update("resume")}><Play />{t(resume ? "subtree.resume" : "subtree.extend")}</Button> : null}
        </>}
      </div>
    </>}
  </section>;
}
