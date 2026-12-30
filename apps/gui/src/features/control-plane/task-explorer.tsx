import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle, ArchiveRestore, Bookmark, Braces, ClipboardCheck, ClipboardList, Files, Import, ChevronRight, ChevronsDownUp, ChevronsUpDown, FileText,
  History, Info, MessagesSquare, Play, Plus, ScrollText, Search, SquareTerminal, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContextMenuTrigger } from "@/components/ui/context-menu";
import { AcpAgentIcon, openAcpSessionTab, resolveHarnessIconProps } from "@/features/acp";
import { SubtreeBadge, DecisionHistory, Status, TaskAcceptanceProvider, TaskActions, TaskConstraints, TaskOrder, TaskOverview, TaskStatusControl } from "./details";
import { explorerRows, filterRows, liveRun, visibleRows, type ExplorerRow, type RunPart } from "./explorer-rows";
import { DiscussionBody, ReviseButton, TurnBody, turnLabel } from "./task-turn";
import { RunActivity, RunPartBody, RunSessionButton } from "./run-record";
import { date, harnessName, taskControls, pendingSession, taskStatus, type Data, type Navigate, type Open, type Task, type TaskCommand, type TaskIndex } from "./model";
import { TaskMenu, useTaskDrag } from "./task-tree";
import "./task-explorer.css";

type Props = {
  projectId: string; tree: TaskIndex; data: Data; reveal?: { id: string; rowKey?: string; attention?: boolean };
  open: Open; navigate: Navigate;
};

const files = { runs: SquareTerminal, discussions: MessagesSquare, constraints: ScrollText, history: History };

const runFiles = {
  runOutput: FileText, paths: Files, reviewRecord: ClipboardCheck, dispatchedTask: Braces,
  shared: Import, saved: Bookmark, runInfo: Info,
} satisfies Record<RunPart, typeof FileText>;

function Entry({ row, expanded, data }: { row: ExplorerRow; expanded: boolean; data: Data }) {
  const { t } = useTranslation("work");
  const { kind, task, progress } = row;
  if (kind === "discussion") {
    const { discussion, run } = row;
    const time = discussion.finished_at ?? discussion.started_at;
    return <>
      <span className="explorer-name">
        <span className="explorer-count">{t("attempt", { n: run.attempt })}</span>
        <span className="explorer-label">{row.name}</span>
      </span>
      <span className="explorer-progress" />
      <span className="explorer-status">
        {discussion.status === "succeeded" || discussion.status === "running"
          ? <span className="work-status" data-status={discussion.status}>{t(discussion.status === "succeeded" ? "discussionAnswered" : "discussionPending")}</span>
          : <Status value={discussion.status} />}
      </span>
      <time className="explorer-date" dateTime={new Date(time).toISOString()}>{date(time)}</time>
    </>;
  }
  if (kind === "turn") {
    const { turn, run, index } = row;
    const time = turn.finished_at ?? turn.started_at;
    const label = turnLabel(run, turn.turn_id, t);
    return <>
      <span className="explorer-name">
        <span className="font-mono text-xs text-muted-foreground">{String(index + 1).padStart(2, "0")}</span>
        {label && <span className="explorer-count explorer-result">{label}</span>}
        <span className="explorer-label">{row.name}</span>
      </span>
      <span className="explorer-progress">{turn.files > 0 && <><Files size={13} /> {turn.files}</>}</span>
      <span className="explorer-status"><Status value={turn.status} /></span>
      <time className="explorer-date" dateTime={new Date(time).toISOString()}>{date(time)}</time>
    </>;
  }
  if (kind === "attempt") {
    const { run } = row;
    const id = run.harness_id || task.input.harness_id || "";
    const name = harnessName(data, id);
    const icon = resolveHarnessIconProps({ harness_id: id, harness_name: name }, data.harnesses);
    const agent = [name, run.model].filter(Boolean).join(" · ");
    const time = run.finished_at ?? run.created_at;
    const last = run.turns?.at(-1);
    const warning = run.status === "succeeded" && last && last.status !== "succeeded";
    return <>
      <span className="explorer-name">
        <AcpAgentIcon {...icon} variant="inline" size={15} />
        <span className="explorer-label">
          {row.name}{!!run.turns?.length && " · " + t("turnCount", { count: run.turns.length })}
          {warning && <span className="explorer-warning" title={t("turnFailed")}><AlertTriangle size={14} aria-label={t("turnFailed")} /></span>}
        </span>
        {agent && <span className="explorer-meta" title={agent}>{agent}</span>}
      </span>
      <span className="explorer-progress">{run.review && t(run.review.decision === "accept" ? "accepted" : "returned")}</span>
      <span className="explorer-status"><Status value={run.status} /></span>
      <time className="explorer-date" dateTime={new Date(time).toISOString()}>{date(time)}</time>
    </>;
  }
  const accepted = kind === "task" && task.status === "done";
  const Icon = kind === "runPart" ? runFiles[row.part]
    : kind === "task" ? accepted ? ClipboardCheck : ClipboardList : files[kind];
  const isTask = kind === "task";
  const label = t("children");
  return <>
    <span className="explorer-name">
      <Icon className="explorer-icon" size={16} data-accepted={accepted} />
      {isTask && row.depth > 5 && <span className="explorer-count" title={t("level", { n: row.depth + 1 })}>{row.depth + 1}</span>}
      <span className="explorer-label">{row.name}</span>
      {isTask && <SubtreeBadge task={task} />}
      {isTask && <TaskOrder task={task} blocker={row.orderBlocker} />}
      {!!row.pendingChildren && <span className="task-attention" title={t("pendingChildren", { n: row.pendingChildren })}>{row.pendingChildren}</span>}
      {row.count != null && <span className="explorer-count">{row.count}</span>}
    </span>
    <span className="explorer-progress">
      {progress && progress.total > 0 && <span title={label}>
        <span className="work-progress"><span style={{ width: progress.done / progress.total * 100 + "%" }} /></span>
        {progress.done} / {progress.total}
      </span>}
    </span>
    <span className="explorer-status">
      {isTask && <TaskStatusControl task={task} />}
      {kind === "runs" && !expanded && task.current && <Status value={task.current.status} />}
    </span>
    <span className="explorer-date">
      {isTask && <time dateTime={new Date(task.updated_at).toISOString()}>{date(task.updated_at)}</time>}
    </span>
  </>;
}

export function TaskExplorer({ projectId, tree, data, reveal, open, navigate }: Props) {
  const { t } = useTranslation("work");
  const list = useRef<HTMLDivElement>(null);
  const storageKey = (tree.archived ? "autonomics.tasks.archives." : "autonomics.tasks.explorer.") + projectId;
  const [folds, setFolds] = useState<Map<string, boolean>>(() => {
    try { return new Map(JSON.parse(localStorage.getItem(storageKey) ?? "[]")); }
    catch { return new Map(); }
  });
  const [searchFolds, setSearchFolds] = useState(new Map<string, boolean>());
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [cursor, setCursor] = useState("");
  const [searchCursor, setSearchCursor] = useState("");
  const [opened, setOpened] = useState<string | null>();
  const [info, setInfo] = useState(false);
  const searching = !!(query.trim() || filter);
  const rows = useMemo(() => explorerRows(tree, t), [tree, t]);
  const { rows: filtered, firstMatch } = useMemo(() => filterRows(rows, query, filter, t), [rows, query, filter, t]);
  const folderState = searching ? searchFolds : folds;
  const visible = useMemo(() => visibleRows(filtered, folderState, searching), [filtered, folderState, searching]);
  // Ancestors provide context. Actions belong to a matching row until the user picks another one.
  const current = visible.find(v => v.row.key === (searching ? searchCursor : cursor))
    ?? visible.find(v => v.row.key === firstMatch) ?? visible[0];
  const selected = current?.row.task;
  const openKey = opened;
  const statuses = new Set([...tree.byId.values()].map(taskStatus));
  if (filter && filter !== "attention") statuses.add(filter);
  const command = (task: Task, kind: TaskCommand) => open({ kind, task });

  function saveFolds(next: Map<string, boolean>) {
    setFolds(next);
    try { localStorage.setItem(storageKey, JSON.stringify([...next])); } catch { /* Keep the in-memory state. */ }
  }

  const selectKey = searching ? setSearchCursor : setCursor;
  function setFolder(row: ExplorerRow, expanded: boolean) {
    const next = new Map(folderState).set(row.key, expanded);
    // A live folder opens by default. Keep any attempt the user expanded
    // visible when the run finishes in the background.
    if (row.kind === "attempt" && expanded) next.set(row.task.id + "/runs", true);
    if (searching) setSearchFolds(next);
    else saveFolds(next);
  }

  function expandAll(expanded: boolean) {
    const next = new Map<string, boolean>();
    filtered.forEach((row, i) => {
      if (filtered[i + 1]?.depth > row.depth) next.set(row.key, expanded);
    });
    if (searching) setSearchFolds(next);
    else saveFolds(next);
    if (!expanded) {
      setInfo(false);
      setOpened(null);
      selectKey(selected ? (tree.ancestors(selected)[0] ?? selected).id : "");
      if (list.current) list.current.scrollTop = 0;
    }
  }

  function search(text: string, status: string) {
    setQuery(text);
    setFilter(status);
    setSearchFolds(new Map());
    setSearchCursor("");
    setOpened(undefined);
    setInfo(false);
    if (list.current) list.current.scrollTop = 0;
  }

  // A sidebar link, a newly created task or a move can target a closed branch.
  // A background refresh must never reopen it or reset the reader's scroll.
  const lastReveal = useRef<Props["reveal"]>(undefined);
  const scrollTo = useRef("");
  const { dragSource, dropZone, root } = useTaskDrag(tree, projectId, (task, parent) => {
    if (parent && !folderState.get(parent.id)) {
      const next = new Map(folderState).set(parent.id, true);
      if (searching) setSearchFolds(next);
      else saveFolds(next);
    }
    setInfo(false);
    selectKey(task.id);
    scrollTo.current = task.id;
  });
  useLayoutEffect(() => {
    if (!reveal || reveal === lastReveal.current) return;
    if (reveal.attention) {
      lastReveal.current = reveal;
      search("", "attention");
      return;
    }
    const task = tree.byId.get(reveal.id);
    if (!task) return;
    lastReveal.current = reveal;
    search("", "");
    const next = new Map(folds);
    const target = rows.findIndex(row => row.task.id === task.id && row.key === reveal.rowKey);
    const index = target < 0 ? rows.findIndex(row => row.key === task.id) : target;
    const row = rows[index];
    if (!row) return;
    for (let i = index, depth = row.depth; i >= 0 && depth >= 0; i--) {
      if (rows[i].depth === depth) {
        next.set(rows[i].key, true);
        depth--;
      }
    }
    if (row.kind === "task" && task.current) next.set(task.id + "/runs", true);
    saveFolds(next);
    setCursor(row.key);
    setOpened(row.kind === "turn" || row.kind === "discussion" ? row.key : null);
    scrollTo.current = row.key;
  }, [reveal, rows, tree]);
  useLayoutEffect(() => {
    if (!scrollTo.current || current?.row.key !== scrollTo.current) return;
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    scrollTo.current = "";
  }, [visible, current]);

  function select(row: ExplorerRow) {
    selectKey(row.key);
    if (row.kind !== "task" || row.task !== selected) setInfo(false);
  }
  function activate(index: number) {
    const { row, folder, expanded } = visible[index];
    select(row);
    if (row.kind === "task") {
      if (folder && !expanded) setFolder(row, true);
    } else if (folder) setFolder(row, !expanded);
    else setOpened(openKey === row.key ? null : row.key);
  }
  function keyDown(event: KeyboardEvent, index: number) {
    if (event.target !== event.currentTarget) return;
    const { row, folder, expanded } = visible[index];
    const session = row.kind === "task" && pendingSession(row.task);
    let next = index;
    switch (event.key) {
      case " ":
        if (row.kind !== "task") return;
        setInfo(!info);
        break;
      case "Enter":
        if (session) {
          openAcpSessionTab(session);
          break;
        }
        if (row.kind !== "task") return;
        if (folder) setFolder(row, !expanded);
        else activate(index);
        break;
      case "ArrowDown": next++; break;
      case "ArrowUp": next--; break;
      case "Home": next = 0; break;
      case "End": next = visible.length - 1; break;
      case "ArrowRight":
        if (folder && expanded) next++;
        else if (folder) setFolder(row, true);
        else if (row.kind !== "task") setOpened(row.key);
        else setInfo(true);
        break;
      case "ArrowLeft":
        if (row.kind === "task" && info) setInfo(false);
        else if (folder && expanded) setFolder(row, false);
        else if (openKey === row.key) setOpened(null);
        else if (row.depth) while (next && visible[next].row.depth >= row.depth) next--;
        break;
      default: return;
    }
    event.preventDefault();
    if (next !== index && visible[next]) {
      select(visible[next].row);
      list.current?.querySelectorAll<HTMLElement>(".explorer-node")[next]?.focus();
    }
  }

  return <TaskAcceptanceProvider tree={tree}><article className="task-explorer">
    <div className="work-tools">
      <div className="work-search">
        <Search size={14} />
        <input value={query} aria-label={t("search")} placeholder={t("searchTasks")} onChange={e => search(e.target.value, filter)} />
        {query && <button aria-label={t("clearSearch")} onClick={() => search("", filter)}><X size={14} /></button>}
      </div>
      <select aria-label={t("filter")} value={filter} onChange={e => search(query, e.target.value)}>
        <option value="">{t("all")}</option>
        {!tree.archived && <option value="attention">{t("attention")} ({tree.pendingCount})</option>}
        <optgroup label={t("taskStatus")}>
          {[...statuses].map(status => <option key={status} value={status}>{t("status." + status)}</option>)}
        </optgroup>
      </select>
      <Button size="icon-sm" variant="ghost" title={t("expandAll")} aria-label={t("expandAll")} onClick={() => expandAll(true)}><ChevronsUpDown /></Button>
      <Button size="icon-sm" variant="ghost" title={t("collapseAll")} aria-label={t("collapseAll")} onClick={() => expandAll(false)}><ChevronsDownUp /></Button>
    </div>
    <div className="explorer-columns" aria-hidden="true">
      <span>{t("columnName")}</span>
      <span className="explorer-progress">{t("columnProgress")}</span>
      <span>{t("columnStatus")}</span>
      <span className="explorer-date">{t("columnUpdated")}</span>
    </div>
    <div className="explorer-list" ref={list} role="tree" aria-label={t("taskList")}>
      {!visible.length && <div className="work-no-results">{t("noResults")}
        <Button variant="link" size="sm" onClick={() => search("", "")}>{t("resetFilters")}</Button>
      </div>}
      {visible.map(({ row, folder, expanded }, index) => {
        const { key, task, depth, kind } = row;
        const chosen = row === current.row;
        const shown = folder ? expanded : openKey === key;
        const isTask = kind === "task";
        const TreeItem = isTask ? "div" : "button";
        // Keep the live action on just the deepest visible row of this run.
        const showActivity = task.current && liveRun(task.current) && (kind === "attempt"
          ? row.run === task.current : (isTask || kind === "runs") && !expanded);
        const controls = isTask && taskControls(task, tree);
        const session = isTask && pendingSession(task);
        const add = isTask ? t("addChildFor", { title: task.title }) : undefined;
        const dispatch = isTask ? t("dispatchFor", { title: task.title }) : undefined;
        const content = <>
          {isTask && folder ? <button className="explorer-caret" tabIndex={-1} aria-label={t("toggleChildren", { title: task.title })} aria-expanded={expanded}
            onClick={() => { select(row); setFolder(row, !expanded); }}><ChevronRight size={15} /></button>
            : isTask && <span className="explorer-caret" />}
          <TreeItem className="explorer-node" role="treeitem" tabIndex={chosen ? 0 : -1} aria-level={depth + 1}
            aria-selected={chosen} aria-expanded={folder || !isTask ? shown : undefined}
            title={row.name}
            {...(controls && dragSource(task, controls.more.includes("move")))}
            onClick={event => {
              if (session && (event.target as Element).closest(".explorer-status")) openAcpSessionTab(session);
              else activate(index);
            }} onKeyDown={event => keyDown(event, index)}
            onDoubleClick={isTask ? () => setInfo(!info) : undefined}>
            {!isTask && <span className="explorer-caret" aria-hidden="true"><ChevronRight size={14} /></span>}
            <Entry row={row} expanded={shown} data={data} />
            {showActivity && task.current && <RunActivity task={task} run={task.current} />}
          </TreeItem>
          {(kind === "attempt" || kind === "turn" || kind === "discussion") && <RunSessionButton run={row.run}
            turnId={kind === "turn" ? row.turn.turn_id : kind === "discussion" ? row.discussion.turn_id : undefined} compact />}
          {controls && controls.primary.includes("restore") && <button className="explorer-add" title={t("restore")} aria-label={t("restore")}
            onClick={() => command(task, "restore")}><ArchiveRestore size={15} /></button>}
          {controls && controls.primary.includes("start") && <button className="explorer-dispatch" title={dispatch} aria-label={dispatch}
            onClick={() => { select(row); command(task, "start"); }}><Play size={13} /></button>}
          {controls && controls.primary.includes("newTask") && <button className="explorer-add" title={add} aria-label={add}
            onClick={() => command(task, "newTask")}><Plus size={15} /></button>}
        </>;
        return <div key={key} className="explorer-entry" data-kind={kind} data-selected={chosen} data-open={shown}
          data-task-id={task.id} data-run-id={"run" in row ? row.run.id : undefined}
          data-turn-id={kind === "turn" ? row.turn.turn_id : kind === "discussion" ? row.discussion.turn_id : undefined}
          data-part={kind === "runPart" ? row.part : kind === "turn" ? "runOutput" : undefined}
          style={{ "--level": depth } as CSSProperties}>
          {controls ? <TaskMenu task={task} tree={tree} controls={controls} command={command} onNewRoot={() => open({ kind: "newTask" })} onOpen={() => {
            select(row);
            setInfo(true);
            if (folder) setFolder(row, true);
          }}>
            <ContextMenuTrigger className="explorer-line" data-task-node={task.id} onContextMenu={() => select(row)}
              {...dropZone(task)}>{content}</ContextMenuTrigger>
          </TaskMenu> : <div className="explorer-line">{content}</div>}
          {controls && chosen && info && <section className="explorer-body" aria-label={t("taskDetails")}>
            <TaskOverview task={task} data={data} tree={tree} navigate={navigate}
              commands={<TaskActions task={task} open={open} controls={controls} />} />
          </section>}
          {shown && !folder && !isTask && <div className="explorer-body">
            {kind === "constraints" && <TaskConstraints task={task} tree={tree} navigate={navigate} />}
            {kind === "turn" && <TurnBody task={task} run={row.run} turn={row.turn} />}
            {kind === "discussion" && <DiscussionBody task={task} discussion={row.discussion} run={row.run}
              canRevise={tree.expandable(task) && tree.ready(task)} />}
            {kind === "runPart" && row.part === "reviewRecord" && tree.expandable(task) && tree.ready(task)
              && <ReviseButton task={task} run={row.run} />}
            {kind === "runPart" && <div className="work-run"><RunPartBody taskId={task.id} workspaceId={task.input.workspace_id} run={row.run} part={row.part} inline /></div>}
            {kind === "history" && <DecisionHistory task={task} navigate={navigate} />}
          </div>}
        </div>;
      })}
      {root}
    </div>
  </article></TaskAcceptanceProvider>;
}
