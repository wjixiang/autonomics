import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowUpRight, BookOpen, CalendarPlus, ChartColumn, ChevronRight, Clock3,
  FileText, Hash, History, Plus, Search, Tag, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { formatTime, listEntries } from "./wiki-api";
import { createWikiEntry } from "./wiki-new-entry";
import { openWikiSearch, useWikiRevision } from "./wiki-state";
import type { EntrySummary } from "./wiki-types";

export const PAGE_SIZE = 200;
const RECENT_LIMIT = 8;

// The API count describes one page. Publish the first page immediately, then
// aggregate the remaining summaries without fetching any entry bodies.
function useDashboardEntries() {
  const revision = useWikiRevision();
  const [retry, setRetry] = useState(0);
  const [entries, setEntries] = useState<EntrySummary[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "partial">("loading");

  useEffect(() => {
    let active = true;
    const byId = new Map<string, EntrySummary>();
    async function load() {
      setStatus("loading");
      for (let offset = 0; active; offset += PAGE_SIZE) {
        const page = await listEntries({ limit: PAGE_SIZE, offset });
        if (!active) return;
        const before = byId.size;
        for (const entry of page) byId.set(entry.id, entry);
        if (page.length < PAGE_SIZE || byId.size === before) {
          setEntries([...byId.values()]);
          setStatus(page.length < PAGE_SIZE ? "ready" : "partial");
          return;
        }
        if (!offset) setEntries([...byId.values()]);
      }
    }
    void load().catch(() => {
      if (!active) return;
      if (byId.size) setEntries([...byId.values()]);
      setStatus("partial");
    });
    return () => { active = false; };
  }, [revision, retry]);

  return { entries, status, reload: () => setRetry(value => value + 1) };
}

function localDay(seconds: number) {
  return new Date(seconds * 1000).setHours(0, 0, 0, 0);
}

function dayOffset(today: number, offset: number) {
  const date = new Date(today);
  return date.setDate(date.getDate() + offset);
}

type Filter = "all" | "created" | "updated" | "untagged" | { tag: string } | { day: number };

const panel = "min-w-0 rounded-xl border bg-card";
const heading = "flex items-center gap-2 text-sm font-semibold";

function CreationChart({ today, dates, selectedDay, onSelect }: {
  today: number;
  dates: Map<number, number>;
  selectedDay?: number;
  onSelect: (day?: number) => void;
}) {
  const { t } = useTranslation("wiki");
  const [period, setPeriod] = useState(14);
  const days = Array.from({ length: period }, (_, index) => {
    const day = dayOffset(today, index + 1 - period);
    const date = new Date(day);
    return { day, count: dates.get(day) ?? 0, label: `${date.getMonth() + 1}/${date.getDate()}` };
  });
  const peak = Math.max(...days.map(d => d.count));
  const ticks = peak > 1 ? [peak, Math.floor(peak / 2), 0] : [peak, 0];
  return (
    <section className={cn(panel, "flex flex-col p-4")}>
      <div className="flex items-center justify-between gap-1">
        <h2 className={heading}><ChartColumn className="size-4 text-chart-1" />{t("home.growth")}</h2>
        <div className="flex rounded-lg bg-muted p-0.5">
          {[14, 30].map(value => (
            <button key={value} type="button" aria-pressed={period === value}
              onClick={() => { setPeriod(value); if (selectedDay !== undefined) onSelect(); }}
              className="rounded-md px-2 py-1 text-xs text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm">
              {t("home.days", { count: value })}
            </button>
          ))}
        </div>
      </div>
      <div className="relative mt-6 mb-5 ml-7 flex min-h-32 flex-1 items-end gap-0.5">
        {!peak ? (
          <p className="m-auto pr-7 text-center text-sm text-muted-foreground">{t("home.noGrowth")}</p>
        ) : <>
          {ticks.map(value => (
            <div key={value} style={{ bottom: `${100 * value / peak}%` }} className="pointer-events-none absolute inset-x-0 border-t border-dashed">
              <span className="absolute right-full -translate-y-1/2 pr-2 text-[10px] tabular-nums text-muted-foreground">{value}</span>
            </div>
          ))}
          {days.map(({ day, count, label }, index) => {
            const description = t("home.dayCount", { date: label, count });
            return (
              <button key={day} type="button" disabled={!count} aria-label={description}
                aria-pressed={selectedDay === day}
                onClick={() => onSelect(selectedDay === day ? undefined : day)} className="group relative flex h-full min-w-0 flex-1 items-end justify-center">
                {count > 0 && <span aria-hidden style={{ bottom: `${100 * count / peak}%` }}
                  className="pointer-events-none absolute mb-1 hidden rounded bg-foreground px-1.5 text-xs tabular-nums text-background group-hover:block group-focus-visible:block">{count}</span>}
                <span className="w-4/5 max-w-8 rounded-t-sm bg-chart-1/75 transition-colors group-hover:bg-chart-1 group-aria-pressed:bg-chart-3"
                  style={{ height: `${100 * count / peak}%` }} />
                {[0, Math.floor(period / 3), Math.floor(2 * period / 3), period - 1].includes(index) && (
                  <span className="absolute top-full mt-2 text-[10px] tabular-nums text-muted-foreground">{label}</span>
                )}
              </button>
            );
          })}
        </>}
      </div>
    </section>
  );
}

export function HomeView({ onOpen }: { onOpen: (id: string, title: string) => void }) {
  const { t, i18n } = useTranslation("wiki");
  const { entries, status, reload } = useDashboardEntries();
  const [filter, setFilter] = useState<Filter>("all");
  const [limit, setLimit] = useState(RECENT_LIMIT);
  const [today, setToday] = useState(() => localDay(Date.now() / 1000));
  useEffect(() => {
    const timer = window.setTimeout(() => setToday(localDay(Date.now() / 1000)), dayOffset(today, 1) - Date.now() + 50);
    return () => window.clearTimeout(timer);
  }, [today]);

  const weekStart = dayOffset(today, -6) / 1000;
  const tomorrow = dayOffset(today, 1) / 1000;
  const summary = useMemo(() => {
    const tags = new Map<string, number>();
    const dates = new Map<number, number>();
    const created: EntrySummary[] = [];
    const updated: EntrySummary[] = [];
    const untagged: EntrySummary[] = [];
    for (const entry of entries) {
      if (entry.ctime >= weekStart && entry.ctime < tomorrow) created.push(entry);
      if (entry.mtime >= weekStart && entry.mtime < tomorrow) updated.push(entry);
      if (!entry.tags?.length) untagged.push(entry);
      for (const tag of new Set(entry.tags)) tags.set(tag, (tags.get(tag) ?? 0) + 1);
      if (entry.ctime) {
        const day = localDay(entry.ctime);
        dates.set(day, (dates.get(day) ?? 0) + 1);
      }
    }
    return { all: entries, created, updated, untagged, dates, tags: [...tags].sort((a, b) => b[1] - a[1]) };
  }, [entries, weekStart, tomorrow]);

  const rows = typeof filter === "string" ? summary[filter]
    : "tag" in filter ? entries.filter(entry => entry.tags?.includes(filter.tag))
    : entries.filter(entry => localDay(entry.ctime) === filter.day);
  const activeLabel = typeof filter === "string" ? t(`home.${filter}`)
    : "tag" in filter ? `# ${filter.tag}` : `${t("home.day")} ${new Date(filter.day).toLocaleDateString(i18n.language)}`;
  function select(next: Filter) {
    setFilter(next);
    setLimit(RECENT_LIMIT);
  }
  const metrics = [
    ["all", BookOpen, "text-chart-1"],
    ["created", CalendarPlus, "text-chart-2"],
    ["updated", History, "text-chart-3"],
    ["untagged", Tag, "text-chart-4"],
  ] as const;
  const timeFormat = new Intl.DateTimeFormat(i18n.language, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  return (
    <ScrollArea className="@container min-h-0 flex-1" contentClassName="w-full" data-testid="wiki-dashboard">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 p-3 pb-8 @min-[540px]:p-5 @min-[900px]:gap-5 @min-[900px]:p-7">
        <header className="flex items-center justify-between gap-2">
          <h1 className="text-xl font-semibold tracking-tight">{t("home.overview")}</h1>
          <Button variant="outline" size="sm" onClick={openWikiSearch} title={t("home.searchHint")}>
            <Search />{t("sidebar.searchEntries")}<kbd className="ml-2 hidden text-xs text-muted-foreground @min-[480px]:inline">Ctrl K</kbd>
          </Button>
        </header>
        {status !== "ready" && (
          <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
            {status === "loading" ? t("home.loading") : <>{t("home.partial")}<Button size="xs" variant="outline" onClick={reload}>{t("home.retry")}</Button></>}
          </div>
        )}
        {!entries.length ? status === "loading" ? <Skeleton className="h-64" /> : status === "ready" && (
          <div className="flex flex-col items-center gap-4 py-16 text-sm text-muted-foreground">
            <BookOpen className="size-9" />{t("common.noEntries")}
            <Button onClick={() => void createWikiEntry()}><Plus />{t("home.create")}</Button>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 @min-[570px]:grid-cols-4 @min-[740px]:gap-4">
              {metrics.map(([key, Icon, color]) => (
                <button type="button" key={key} aria-pressed={filter === key} onClick={() => select(filter === key ? "all" : key)}
                  className={cn(panel, "flex flex-col gap-2 p-3 text-left transition-colors hover:bg-muted @min-[740px]:p-4", filter === key && "border-primary/50 bg-primary/5")}>
                  <span className="flex items-center gap-2 text-xs text-muted-foreground"><Icon className={cn("size-4", color)} />{t(`home.${key}`)}</span>
                  <span className="text-2xl font-semibold tabular-nums">{summary[key].length.toLocaleString(i18n.language)}</span>
                </button>
              ))}
            </div>
            <div className="grid gap-4 @min-[620px]:grid-cols-[1.55fr_1fr]">
              <CreationChart today={today} dates={summary.dates}
              selectedDay={typeof filter !== "string" && "day" in filter ? filter.day : undefined}
              onSelect={day => select(day === undefined ? "all" : { day })} />
            <section className={cn(panel, "p-4")}>
                <div className="mb-3 flex h-7 items-center justify-between gap-1">
                  <h2 className={heading}><Hash className="size-4 text-chart-3" />{t("home.tags")}</h2>
                  <span className="text-xs text-muted-foreground">{t("home.tagCount", { count: summary.tags.length })}</span>
                </div>
                {!summary.tags.length && <p className="py-8 text-center text-sm text-muted-foreground">{t("home.noTags")}</p>}
                {summary.tags.slice(0, 5).map(([tag, count]) => (
                  <button type="button" key={tag} title={tag} aria-pressed={typeof filter !== "string" && "tag" in filter && filter.tag === tag}
                    className="group flex w-full flex-col gap-1 py-1 text-xs hover:text-primary aria-pressed:text-primary" onClick={() => select(typeof filter !== "string" && "tag" in filter && filter.tag === tag ? "all" : { tag })}>
                    <span className="flex w-full justify-between gap-2"><span className="truncate">{tag}</span><span className="tabular-nums text-muted-foreground">{count}</span></span>
                    <span className="h-1 w-full rounded-full bg-muted"><span className="block h-full rounded-full bg-chart-3/70 group-hover:bg-chart-3 group-aria-pressed:bg-primary"
                      style={{ width: `${100 * count / summary.tags[0][1]}%` }} /></span>
                  </button>
                ))}
              </section>
            </div>
            <section className={cn(panel, "overflow-hidden")}>
              <div className="flex min-h-12 items-center justify-between gap-2 border-b px-4">
                <h2 className={cn(heading, "min-w-0")}><Clock3 className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate">{filter === "all" && limit === RECENT_LIMIT ? t("home.recent") : activeLabel}</span>
                  {filter !== "all" && <><span className="text-xs text-muted-foreground">{rows.length}</span><Button variant="ghost" size="icon-xs" aria-label={t("home.clear")} onClick={() => select("all")}><X /></Button></>}
                </h2>
                {rows.length > RECENT_LIMIT && <Button variant="ghost" size="xs" onClick={() => setLimit(limit === RECENT_LIMIT ? PAGE_SIZE : RECENT_LIMIT)}>
                  {t(limit === RECENT_LIMIT ? "home.viewAll" : "home.less")}<ChevronRight />
                </Button>}
              </div>
              <div role="list" aria-label={t("home.listAria")}>
                {rows.slice(0, limit).map(item => (
                  <div key={item.id} role="listitem" className="border-b border-border/60 last:border-0">
                    <button type="button" title={item.title} onClick={() => onOpen(item.id, item.title)}
                      onAuxClick={event => { if (event.button === 1) { event.preventDefault(); onOpen(item.id, item.title); } }}
                      className="group flex w-full items-center gap-2.5 px-4 py-3 text-left text-[13px] hover:bg-muted/70">
                      <FileText className="size-4 shrink-0 text-muted-foreground group-hover:text-primary" />
                      <span className="min-w-0 flex-1 truncate">{item.title}</span>
                      {item.tags?.slice(0, 2).map((tag, index) => (
                        <span key={tag} className={cn("hidden max-w-24 truncate rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground", index ? "@min-[800px]:inline" : "@min-[560px]:inline")}>{tag}</span>
                      ))}
                      <span title={formatTime(item.mtime)} className="shrink-0 text-xs tabular-nums text-muted-foreground">{item.mtime ? timeFormat.format(item.mtime * 1000) : "—"}</span>
                      <ArrowUpRight className="hidden size-3.5 shrink-0 text-muted-foreground @min-[480px]:block" />
                    </button>
                  </div>
                ))}
              </div>
              {!rows.length && <p className="py-6 text-center text-sm text-muted-foreground">{t("common.noMatches")}</p>}
              {limit < rows.length && limit !== RECENT_LIMIT && (
                <div className="border-t p-2 text-center"><Button variant="ghost" size="sm" onClick={() => setLimit(limit + PAGE_SIZE)}>{t("common.loadMore", { count: limit })}</Button></div>
              )}
            </section>
          </>
        )}
      </div>
    </ScrollArea>
  );
}
