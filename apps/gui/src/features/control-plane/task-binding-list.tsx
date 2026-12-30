import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, ClipboardCheck, ClipboardList, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Status } from "./details";
import { taskStatus, type TaskIndex } from "./model";
import "./task-binding-list.css";

export function TaskBindingList({ tree, selected, onSelect, query, onQueryChange, onBeforeFilter, inputRef }: {
  tree: TaskIndex;
  selected?: string;
  onSelect: (id: string) => void;
  query: string;
  onQueryChange: (query: string) => void;
  onBeforeFilter: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useTranslation("work");
  const list = useRef<HTMLDivElement>(null);
  const [folded, setFolded] = useState(new Set<string>());
  const needle = query.trim().toLowerCase();
  const rows = useMemo(() => needle
    ? tree.rows().filter(({ task }) => task.title.toLowerCase().includes(needle))
    : tree.rows(folded), [tree, folded, needle]);
  const hasBranches = tree.children.size > 1;
  const expanded = rows.some(({ task }) => tree.children.has(task.id) && !folded.has(task.id));
  const FoldIcon = expanded ? ChevronsDownUp : ChevronsUpDown;
  const foldLabel = t(expanded ? "collapseAll" : "expandAll");

  // Keep the selection in view when opening or clearing search, without scrolling the workbench.
  useLayoutEffect(() => {
    const viewport = list.current;
    if (!viewport) return;
    const frame = requestAnimationFrame(() => {
      const current = !needle && viewport.querySelector<HTMLElement>('[aria-pressed="true"]');
      viewport.scrollTop = current ? current.offsetTop - (viewport.clientHeight - current.offsetHeight) / 2 : 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [needle, selected]);

  function toggle(id: string) {
    onBeforeFilter();
    setFolded(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    onBeforeFilter();
    setFolded(expanded ? new Set([...tree.children.keys()].filter(id => id !== null)) : new Set());
  }

  function focusRow(index: number) {
    if (index < 0) inputRef.current?.focus();
    else list.current?.querySelectorAll<HTMLButtonElement>("[data-task-choice]")[index]?.focus();
  }

  function onRowKey(event: KeyboardEvent, index: number) {
    const { task, depth } = rows[index];
    switch (event.key) {
      case "ArrowUp": focusRow(index - 1); break;
      case "ArrowDown": focusRow(index + 1); break;
      case "Home": focusRow(0); break;
      case "End": focusRow(rows.length - 1); break;
      case "ArrowRight":
        if (needle || !tree.children.has(task.id)) return;
        if (folded.has(task.id)) toggle(task.id);
        else focusRow(index + 1);
        break;
      case "ArrowLeft":
        if (needle) return;
        if (tree.children.has(task.id) && !folded.has(task.id)) toggle(task.id);
        else if (depth) focusRow(rows.findIndex(row => row.task.id === task.parent_id));
        break;
      default: return;
    }
    event.preventDefault();
  }

  return <>
    <div className="flex shrink-0 items-center gap-1.5 border-t px-2.5 pt-2.5 pb-1.5">
      <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border bg-background px-2 focus-within:border-primary/70">
        <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <input type="search" ref={inputRef} aria-label={t("searchBinding")} placeholder={t("searchBinding")}
          className="min-w-0 flex-1 outline-none [&::-webkit-search-cancel-button]:hidden" value={query}
          onChange={event => { onBeforeFilter(); onQueryChange(event.target.value); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown") focusRow(0);
            else if (event.key === "ArrowUp") focusRow(rows.length - 1);
            else if (event.key === "Escape" && query) {
              event.stopPropagation();
              onQueryChange("");
            } else if (event.key === "Enter") {
              if (needle && rows.length === 1) onSelect(rows[0].task.id);
            } else return;
            event.preventDefault();
          }} />
        {query && <Button size="icon-xs" variant="ghost" aria-label={t("clearSearch")}
          onClick={() => { onQueryChange(""); inputRef.current?.focus(); }}><X /></Button>}
      </div>
      {!needle && hasBranches && <Button size="icon-sm" variant="ghost" className="text-muted-foreground"
        title={foldLabel} aria-label={foldLabel} onClick={toggleAll}>
        <FoldIcon />
      </Button>}
    </div>
    <div role="group" aria-label={t("taskList")} ref={list}
      className="task-binding-list relative min-h-12 flex-auto overflow-y-auto overscroll-contain px-1.5 pb-1.5">
      {rows.map(({ task, depth }, index) => {
        const current = task.id === selected;
        const branch = !needle && tree.children.has(task.id);
        const path = needle && depth ? tree.ancestors(task).map(p => p.title).join(" › ") : "";
        const Icon = current ? Check : task.status === "done" ? ClipboardCheck : ClipboardList;
        const toggleLabel = t("toggleBranch", { title: task.title });
        return <div key={task.id} className="task-binding-row" data-selected={current}>
          {!needle && depth > 0 && <span aria-hidden className="task-binding-indent" style={{ width: depth * 12 }} />}
          {branch ? <button type="button" className="task-binding-toggle" aria-label={toggleLabel}
            aria-expanded={!folded.has(task.id)} onClick={() => toggle(task.id)}><ChevronRight size={13} /></button>
            : <span aria-hidden className={needle ? "w-1.5" : "task-binding-spacer"} />}
          <button type="button" data-task-choice={task.id} aria-pressed={current} aria-label={task.title}
            title={path ? path + " › " + task.title : task.title}
            className="flex min-h-8 min-w-0 flex-1 items-center gap-2 py-1.5 pr-2 text-left"
            onClick={() => onSelect(task.id)} onKeyDown={event => onRowKey(event, index)}>
            <Icon className={current ? "size-3.5 shrink-0 text-primary" : "size-3.5 shrink-0 text-muted-foreground"} />
            <span className="min-w-0 flex-1">
              <span className="line-clamp-2 leading-[18px] [overflow-wrap:anywhere]">{task.title}</span>
              {path && <span dir="rtl" className="block truncate text-left text-[11px] text-muted-foreground">{path}</span>}
            </span>
            <Status value={taskStatus(task)} />
          </button>
        </div>;
      })}
      {!rows.length && <p role="status" className="px-3 py-4 text-center text-muted-foreground">
        {t(needle ? "noResults" : "empty.tasks")}
      </p>}
    </div>
  </>;
}
