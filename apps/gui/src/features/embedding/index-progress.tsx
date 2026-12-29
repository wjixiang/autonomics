import { useEffect, useState } from "react";
import { Clock3, Gauge } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Progress } from "@/components/ui/progress";
import type { BibIndexStatus } from "@/features/bibliography";
import type { WikiIndexStatus } from "@/features/wiki";
import { cn } from "@/lib/utils";
import { formatRemaining, indexSpeed, recordSample, STALE_AFTER_MS, type IndexSample } from "./index-speed";

type IndexStatus = WikiIndexStatus | BibIndexStatus;
type ProgressSnapshot = WikiIndexStatus | NonNullable<BibIndexStatus["progress"]>;

function formatPercent(fraction: number, locale?: string) {
  // Rounding must not make a nonempty queue look finished.
  if (fraction > 0 && fraction < 0.001) return "<0.1%";
  if (fraction < 1 && fraction > 0.999) return ">99.9%";
  return fraction.toLocaleString(locale, { style: "percent", maximumFractionDigits: 1 });
}

export function IndexTiming({ snapshot, done, total }: { snapshot: ProgressSnapshot; done: number; total: number }) {
  const { t, i18n } = useTranslation("system");
  const locale = i18n.resolvedLanguage;
  const wiki = "total_entries" in snapshot;
  // Updating an existing wiki entry can replace chunks without increasing their count.
  const chunks = wiki ? (snapshot.phase === "indexing" ? snapshot.indexed_chunks : undefined) : snapshot.processed_chunks;
  const [samples, setSamples] = useState<IndexSample[]>([]);
  useEffect(() => {
    // Every successful poll is a sample, including polls with unchanged counters.
    const sample = { at: performance.now(), items: done, chunks };
    setSamples(previous => recordSample(previous, sample));
    const timer = window.setTimeout(() => setSamples([]), STALE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [snapshot, done, chunks]);

  const rate = indexSpeed(samples, total, !wiki);
  let speed = t("indexStatus.sampling");
  if (rate) {
    const unit = rate.byChunk ? "indexStatus.chunksPerSecond" : wiki ? "indexStatus.entriesPerMinute" : "indexStatus.articlesPerMinute";
    const value = rate.perSecond * (rate.byChunk ? 1 : 60);
    speed = t(unit, { value: value > 0 && value < 0.1 ? "<0.1" : value.toLocaleString(locale, { maximumFractionDigits: 1 }) });
  }
  return <div data-index-timing="" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
    <span className="inline-flex items-center gap-1.5" title={t("indexStatus.speedHint")}>
      <Gauge className="size-3.5 shrink-0" aria-hidden />
      <span className="sr-only">{t("indexStatus.speed")}</span>
      <span className="font-medium text-foreground">{speed}</span>
    </span>
    <span className="inline-flex items-center gap-1.5" title={t("indexStatus.remainingHint")}>
      <Clock3 className="size-3.5 shrink-0" aria-hidden />
      {t("indexStatus.remaining")}
      <span className="font-medium text-foreground">{rate?.remaining ? formatRemaining(rate.remaining, locale) : "—"}</span>
    </span>
  </div>;
}

export function IndexProgress({ status }: { status: IndexStatus }) {
  const { t, i18n } = useTranslation("system");
  if (status.phase !== "indexing" && status.phase !== "catching_up") return null;

  // A document can produce many chunks. Count source items on both sides
  // of the fraction, including when a new index replaces a searchable one.
  const wiki = "total_entries" in status;
  const total = wiki ? status.total_entries : status.progress?.target_articles;
  const processed = wiki ? status.total_entries - status.pending_entries : status.progress?.processed_articles;
  const stage = wiki ? undefined : status.progress?.stage;
  const label = t(wiki ? "indexStatus.processedEntries" : "indexStatus.processed");
  const locale = i18n.resolvedLanguage;
  const known = total != null && total > 0 && Number.isFinite(total) && processed != null && Number.isFinite(processed);
  const done = known ? Math.min(total, Math.max(0, processed)) : 0;
  const percent = known ? formatPercent(done / total, locale) : null;
  const message = stage === "publishing" || stage === "complete" || (known && done === total)
    ? t("indexStatus.publishing")
    : stage === "copying_bindings" ? t("indexStatus.copying")
    : !known ? t("indexStatus.preparing") : null;
  const doneText = done.toLocaleString(locale);
  const totalText = total?.toLocaleString(locale);
  const snapshot = wiki ? status : status.progress;
  const generation = wiki ? (status.target ?? status.active)?.generation : (status.target ?? status.active)?.id;
  const task = [generation, status.phase, status.revision, wiki ? null : status.progress?.target_revision, total].join("/");

  return <div className="space-y-1.5">
    <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs tabular-nums">
      {known ? <>
        <span className="flex flex-wrap items-baseline gap-x-2 text-muted-foreground">
          {label}
          <span className="whitespace-nowrap">
            <strong className="text-sm font-semibold text-foreground">{doneText}</strong>
            {" / "}{totalText}
          </span>
        </span>
        <span className="text-sm font-semibold text-primary">{percent}</span>
      </> : <span className="text-muted-foreground">{message}</span>}
    </div>
    <Progress
      aria-label={label}
      value={known ? done : null}
      max={known ? total : 100}
      getAriaValueText={() => known ? `${doneText} / ${totalText} (${percent})` : message ?? label}
      className={cn(
        "[&_[data-slot=progress-track]]:h-1.5 [&_[data-slot=progress-track]]:bg-foreground/10",
        "[&_[data-slot=progress-indicator]]:rounded-full [&_[data-slot=progress-indicator]]:duration-500 motion-reduce:[&_[data-slot=progress-indicator]]:transition-none",
        !known && "[&_[data-slot=progress-indicator]]:w-1/3 motion-safe:[&_[data-slot=progress-indicator]]:animate-pulse",
      )}
    />
    {known && !message && snapshot && <IndexTiming key={task} snapshot={snapshot} done={done} total={total} />}
    {known && message && <p className="text-xs text-muted-foreground">{message}</p>}
  </div>;
}
