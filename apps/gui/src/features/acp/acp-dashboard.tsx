import { useAcpScope } from "./acp-project";
import { AcpProjectScope } from "./acp-project-scope";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity, Archive, ArrowUpRight, ChartColumn, CircleAlert, Clock3, Cpu,
  FolderOpen, MessagesSquare, Plus, ShieldAlert, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { AcpAgentIcon, resolveHarnessIconProps } from "./acp-agent-icon";
import { NewAcpSessionDialog } from "./acp-launch-dialog";
import { ensureAcpLoaded, isAcpSessionWorking, openAcpSessionTab, refreshAcpOverview, useAcpSelector } from "./acp-store";
import { ensureAcpWorkspacesLoaded, useAcpWorkspaces } from "./acp-workspace-store";
import type { SessionSummary } from "./acp-types";

const metrics = [
  ["current", MessagesSquare, "text-chart-1"],
  ["running", Activity, "text-chart-2"],
  ["waiting", ShieldAlert, "text-chart-4"],
  ["error", CircleAlert, "text-chart-5"],
  ["archived", Archive, "text-chart-3"],
] as const;
type Bucket = typeof metrics[number][0];
type Filter = Bucket | { day: number } | { harness: string };
const panel = "min-w-0 rounded-xl border bg-card";
const heading = "flex items-center gap-2 text-sm font-semibold";

function midnight(time: number) {
  return new Date(time).setHours(0, 0, 0, 0);
}

function shiftDay(time: number, offset: number) {
  const date = new Date(time);
  return date.setDate(date.getDate() + offset);
}

function SessionChart({ sessions, selected, select }: {
  sessions: SessionSummary[];
  selected?: number;
  select: (day?: number) => void;
}) {
  const { t } = useTranslation("acp");
  const [period, setPeriod] = useState(14);
  const [today, setToday] = useState(() => midnight(Date.now()));
  useEffect(() => {
    const timer = window.setTimeout(() => setToday(midnight(Date.now())), shiftDay(today, 1) - Date.now() + 50);
    return () => window.clearTimeout(timer);
  }, [today]);
  const counts = useMemo(() => {
    const result = new Map<number, number>();
    for (const session of sessions) {
      const day = midnight(session.created_at);
      result.set(day, (result.get(day) ?? 0) + 1);
    }
    return result;
  }, [sessions]);
  const days = Array.from({ length: period }, (_, i) => {
    const day = shiftDay(today, i - period + 1);
    const date = new Date(day);
    return { day, label: `${date.getMonth() + 1}/${date.getDate()}`, count: counts.get(day) ?? 0 };
  });
  const peak = Math.max(...days.map(d => d.count));
  return (
    <section className={cn(panel, "p-4")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={heading}><ChartColumn className="size-4 text-chart-1" />{t("dashboard.new")}</h2>
        <div className="flex rounded-lg bg-muted p-0.5">
          {[14, 30].map(value => (
            <button key={value} type="button" aria-pressed={period === value}
              onClick={() => { setPeriod(value); if (selected !== undefined) select(); }}
              className="rounded-md px-2 py-1 max-md:min-h-9 text-xs text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground">
              {t("dashboard.days", { count: value })}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{t("dashboard.total", { count: days.reduce((sum, d) => sum + d.count, 0) })}</p>
      {peak ? (
        <div className="relative mt-6 mb-6 ml-7 flex h-32 gap-0.5 @min-[620px]:h-40">
          {(peak > 1 ? [peak, Math.floor(peak / 2), 0] : [peak, 0]).map(value => (
            <div key={value} className="pointer-events-none absolute inset-x-0 border-t border-dashed" style={{ bottom: `${100 * value / peak}%` }}>
              <span className="absolute right-full -translate-y-1/2 pr-2 text-[10px] text-muted-foreground">{value}</span>
            </div>
          ))}
          {days.map(({ day, label, count }, index) => {
            const description = t("dashboard.day", { date: label, count });
            return (
              <button key={day} type="button" disabled={!count} title={description} aria-label={description}
                aria-pressed={selected === day} onClick={() => select(day === selected ? undefined : day)}
                className="group relative flex min-w-0 flex-1 items-end justify-center">
                <span className="w-4/5 max-w-12 rounded-t-sm bg-chart-1/75 group-hover:bg-chart-1 group-aria-pressed:bg-chart-3"
                  style={{ height: `${100 * count / peak}%` }} />
                <span className={cn("absolute top-full mt-2 text-[10px] tabular-nums text-muted-foreground",
                  ![0, Math.floor(period / 3), Math.floor(2 * period / 3), period - 1].includes(index) && "hidden",
                  period === 14 || index % 3 === 0 || index === period - 1 ? "@min-[680px]:block" : "@min-[680px]:hidden")}>
                  {label}
                </span>
              </button>
            );
          })}
        </div>
      ) : <p className="py-10 max-md:py-3 text-center text-sm text-muted-foreground">{t("dashboard.noNew")}</p>}
    </section>
  );
}

export function AcpDashboard({ onWorkspace }: { onWorkspace: (id: string) => void }) {
  const { t, i18n } = useTranslation("acp");
  const { scope } = useAcpScope();
  const { workspaces: allWorkspaces, error: workspaceError } = useAcpWorkspaces();
  const { sessions: allSessions, harnesses, loading, error } = useAcpSelector(
    s => ({ sessions: s.sessions, harnesses: s.harnesses, loading: s.loading, error: s.error }),
    (a, b) => a.sessions === b.sessions && a.harnesses === b.harnesses && a.loading === b.loading && a.error === b.error,
  );
  const sessions = useMemo(() => scope ? allSessions.filter(s => s.workspace_id && scope.workspaceIds?.includes(s.workspace_id)) : allSessions, [scope, allSessions]);
  const workspaces = scope ? allWorkspaces?.filter(w => scope.workspaceIds?.includes(w.id)) : allWorkspaces;
  const results = useRef<HTMLElement>(null);
  const [filter, setFilter] = useState<Filter>("current");
  const [limit, setLimit] = useState(8);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    ensureAcpLoaded({ includeArchived: true });
    void ensureAcpWorkspacesLoaded();
  }, []);
  function select(next: Filter) {
    setFilter(next);
    setLimit(8);
    if (next !== "current") {
      requestAnimationFrame(() => {
        const section = results.current;
        const viewport = section?.closest('[data-slot="scroll-area-viewport"]');
        if (section && viewport && section.getBoundingClientRect().top + 110 > viewport.getBoundingClientRect().bottom) {
          section.scrollIntoView({ block: "start" });
        }
      });
    }
  }

  // Subscribe to changes in working IDs without rerendering on each streamed token.
  const busy = useAcpSelector(s => {
    const ids = new Set(Object.keys(s.streaming));
    for (const [id, prompts] of Object.entries(s.pendingPrompts)) {
      if (prompts.some(item => item.status === "sending")) ids.add(id);
    }
    return ids;
  }, (a, b) => a.size === b.size && [...a].every(id => b.has(id)));
  const { buckets, byHarness, byWorkspace, sorted } = useMemo(() => {
    const buckets: Record<Bucket, SessionSummary[]> = { current: [], running: [], waiting: [], error: [], archived: [] };
    const byHarness = new Map<string, SessionSummary[]>();
    const byWorkspace = new Map<string, number>();
    const sorted = [...sessions].sort((a, b) => b.updated_at - a.updated_at);
    for (const session of sorted) {
      if (session.archived) {
        buckets.archived.push(session);
        continue;
      }
      buckets.current.push(session);
      if (session.pending_permissions_count || session.activity?.pending_question_count || session.status === "waiting_permission") buckets.waiting.push(session);
      else if (isAcpSessionWorking(session.status, { streaming: busy.has(session.id) })) buckets.running.push(session);
      else if (session.status === "error") buckets.error.push(session);
      const group = byHarness.get(session.harness_id) ?? [];
      group.push(session);
      byHarness.set(session.harness_id, group);
      if (session.workspace_id) byWorkspace.set(session.workspace_id, (byWorkspace.get(session.workspace_id) ?? 0) + 1);
    }
    return { buckets, byHarness, byWorkspace, sorted };
  }, [sessions, busy]);
  const workspaceNames = new Map(workspaces?.map(w => [w.id, w.name]));
  const rows = typeof filter === "string" ? buckets[filter]
    : "day" in filter ? sorted.filter(s => midnight(s.created_at) === filter.day)
    : byHarness.get(filter.harness) ?? [];
  const title = typeof filter === "string" ? t(`dashboard.${filter === "current" ? "recent" : filter}`)
    : "day" in filter ? t("dashboard.createdOn", { date: new Date(filter.day).toLocaleDateString(i18n.language) })
    : rows[0]?.harness_name ?? t("dashboard.harnesses");
  const time = new Intl.DateTimeFormat(i18n.language, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

  return (
    <ScrollArea className="@container min-h-0 flex-1" contentClassName="w-full" data-testid="acp-dashboard">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 p-3 pb-8 @min-[540px]:p-5 @min-[900px]:gap-5 @min-[900px]:p-7">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-semibold tracking-tight">{t("dashboard.title")}</h1>
          <AcpProjectScope />
          <Button size="sm" onClick={() => setCreating(true)}><Plus />{t("dashboard.launch")}</Button>
        </header>
        {(error || workspaceError) && <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
          {error || workspaceError}<Button variant="outline" size="xs" onClick={() => void refreshAcpOverview()}>{t("sidebar.refresh")}</Button>
        </div>}
        {loading && !sessions.length ? <Skeleton className="h-56" /> : <>
          <div className="grid grid-cols-2 gap-2 max-md:grid-cols-5 max-md:gap-1 @min-[640px]:grid-cols-5 @min-[840px]:gap-4">
            {metrics.map(([key, Icon, color]) => (
              <button key={key} type="button" aria-pressed={filter === key} onClick={() => select(filter === key ? "current" : key)}
                className={cn(panel, "flex min-w-0 flex-col gap-2 p-3 text-left max-md:items-center max-md:justify-between max-md:gap-1 max-md:px-0.5 max-md:py-2 max-md:text-center hover:bg-muted aria-pressed:border-primary/50 aria-pressed:bg-primary/5 @min-[740px]:p-4", key === "current" && "md:col-span-2 md:@min-[640px]:col-span-1")}>
                <span className="flex max-w-full items-center gap-2 text-xs text-muted-foreground max-md:flex-col max-md:gap-1 max-md:text-[11px] max-md:[overflow-wrap:anywhere]"><Icon className={cn("size-4", color)} />{t(`dashboard.${key}`)}</span>
                <span className="text-2xl font-semibold tabular-nums max-md:text-lg">{buckets[key].length}</span>
              </button>
            ))}
          </div>
          {sessions.length > 0 && <SessionChart sessions={sessions} selected={typeof filter === "object" && "day" in filter ? filter.day : undefined}
            select={day => select(day === undefined ? "current" : { day })} />}
          <div className="grid gap-4 max-md:order-last @min-[580px]:grid-cols-2">
            <section className={cn(panel, "p-4")}>
              <h2 className={cn(heading, "mb-2")}><FolderOpen className="size-4 text-chart-1" />{t("dashboard.workspaces")}</h2>
              <div className="max-h-44 overflow-y-auto">
                {workspaces?.map(w => (
                  <button key={w.id} type="button" title={w.root_path} onClick={() => onWorkspace(w.id)}
                    className="flex w-full items-center gap-2 rounded-md px-1 py-2 text-left text-xs hover:bg-muted">
                    <span className="flex-1 truncate">{w.name}</span>
                    <span className="tabular-nums text-muted-foreground">{byWorkspace.get(w.id) ?? 0}</span>
                    <ArrowUpRight className="size-3.5 text-muted-foreground" />
                  </button>
                ))}
                {!workspaces?.length && <p className="py-5 text-center text-xs text-muted-foreground">{t("dashboard.noWorkspaces")}</p>}
              </div>
            </section>
            <section className={cn(panel, "p-4")}>
              <h2 className={cn(heading, "mb-2")}><Cpu className="size-4 text-chart-3" />{t("dashboard.harnesses")}</h2>
              <div className="max-h-44 overflow-y-auto">
                {[...byHarness].sort((a, b) => b[1].length - a[1].length).map(([id, group]) => (
                  <button key={id} type="button" aria-pressed={typeof filter === "object" && "harness" in filter && filter.harness === id}
                    onClick={() => select(typeof filter === "object" && "harness" in filter && filter.harness === id ? "current" : { harness: id })}
                    className="flex w-full flex-col gap-1 py-1.5 text-xs hover:text-primary aria-pressed:text-primary">
                    <span className="flex w-full justify-between gap-2"><span className="truncate">{group[0].harness_name}</span>{group.length}</span>
                    <span className="h-1 w-full rounded-full bg-muted"><span className="block h-full rounded-full bg-chart-3/75" style={{ width: `${100 * group.length / buckets.current.length}%` }} /></span>
                  </button>
                ))}
                {!byHarness.size && <p className="py-5 text-center text-xs text-muted-foreground">{t("dashboard.empty")}</p>}
              </div>
            </section>
          </div>
          <section ref={results} className={cn(panel, "overflow-hidden")}>
            <div className="flex min-h-12 items-center justify-between gap-2 border-b px-4">
              <h2 className={cn(heading, "min-w-0")}><Clock3 className="size-4 shrink-0 text-muted-foreground" /><span className="truncate">{title}</span>
                {filter !== "current" && <Button size="icon-xs" variant="ghost" aria-label={t("dashboard.clear")} onClick={() => select("current")}><X /></Button>}
              </h2>
              {rows.length > limit && <Button size="xs" variant="ghost" onClick={() => setLimit(limit + 30)}>{t("dashboard.more")}</Button>}
            </div>
            {rows.slice(0, limit).map(session => {
              const updated = new Date(session.updated_at);
              const waiting = !session.archived && buckets.waiting.includes(session);
              const running = !session.archived && !waiting && isAcpSessionWorking(session.status, { streaming: busy.has(session.id) });
              const detail = waiting ? session.activity?.pending_attention_title : session.status === "error" ? session.last_error : session.activity?.current_step;
              return (
                <button key={session.id} type="button" onClick={() => openAcpSessionTab(session.id, session.title)}
                  className="flex w-full items-center gap-3 border-b border-border/60 px-4 py-3 text-left last:border-0 hover:bg-muted">
                  <AcpAgentIcon {...resolveHarnessIconProps(session, harnesses)} variant="inline" size={18} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium">{session.title || session.harness_name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{[session.harness_name, workspaceNames.get(session.workspace_id ?? ""), detail].filter(Boolean).join(" · ")}</span>
                  </span>
                  <span className={cn("shrink-0 text-xs text-muted-foreground", !session.archived && (waiting ? "text-chart-4" : running ? "text-chart-2" : session.status === "error" && "text-chart-5"))}>
                    {session.archived ? t("dashboard.archived") : waiting ? t("dashboard.waiting") : running && session.status !== "starting" ? t("dashboard.running") : t(`status.${session.status}`)}
                  </span>
                  <span className="hidden text-xs tabular-nums text-muted-foreground @min-[500px]:inline">{Number.isFinite(updated.getTime()) ? time.format(updated) : "—"}</span>
                </button>
              );
            })}
            {!rows.length && <p className="py-8 text-center text-sm text-muted-foreground">{t(sessions.length ? "dashboard.empty" : "sidebar.noSessionsTitle")}</p>}
          </section>
        </>}
      </div>
      {creating && <NewAcpSessionDialog open onOpenChange={setCreating} />}
    </ScrollArea>
  );
}
