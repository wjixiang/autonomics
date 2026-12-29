export type IndexSample = {
  at: number;
  items: number;
  chunks?: number;
};

const SPEED_WINDOW_MS = 30_000;
const ETA_WINDOW_MS = 120_000;
export const STALE_AFTER_MS = 15_000;

export function recordSample(samples: IndexSample[], next: IndexSample): IndexSample[] {
  const last = samples.at(-1);
  if (!last || next.at < last.at || next.at - last.at >= STALE_AFTER_MS ||
    next.items < last.items || (next.chunks ?? 0) < (last.chunks ?? 0)) {
    return [next];
  }
  // Don't let a burst of manual refreshes dominate the observations.
  if (next.at - last.at < 500) return samples;
  return [...samples.filter(s => next.at - s.at <= ETA_WINDOW_MS), next];
}

export function indexSpeed(samples: IndexSample[], total: number, batched: boolean) {
  const latest = samples.at(-1);
  if (!latest || latest.items >= total) return null;
  const recent = samples.find(s => latest.at - s.at <= SPEED_WINDOW_MS)!;
  const seconds = (latest.at - recent.at) / 1000;
  if (seconds < 1) return null;
  const chunks = latest.chunks != null && recent.chunks != null ? latest.chunks - recent.chunks : 0;
  const items = latest.items - recent.items;
  const byChunk = chunks > 0 || (latest.chunks != null && !items);
  const perSecond = (byChunk ? chunks : items) / seconds;

  // Article counts advance only at batch boundaries. If we joined mid-build,
  // the first increment may represent work done before the panel was opened.
  const first = samples[0];
  const start = batched && first.items > 0 && chunks > 0
    ? samples.find(s => s.items > first.items) ?? latest
    : first;
  let itemsPerSecond = 0;
  if (latest.items > start.items) {
    itemsPerSecond = (latest.items - start.items) * 1000 / (latest.at - start.at);
  } else if (chunks > 0 && latest.chunks && latest.items > 0) {
    // While a long batch is in flight, use the observed mean chunks per item.
    itemsPerSecond = perSecond * latest.items / latest.chunks;
  }
  const remaining = perSecond > 0 && itemsPerSecond > 0 ? (total - latest.items) / itemsPerSecond : null;
  return { byChunk, perSecond, remaining };
}

export function formatRemaining(seconds: number, locale?: string) {
  const units = [["day", 86400], ["hour", 3600], ["minute", 60], ["second", 1]] as const;
  let left = Math.max(1, Math.ceil(seconds));
  const first = units.findIndex(([, size]) => left >= size);
  return units.slice(first, first + 2).map(([unit, size]) => {
    const count = Math.floor(left / size);
    left %= size;
    return count ? count.toLocaleString(locale, { style: "unit", unit, unitDisplay: "short" }) : "";
  }).filter(Boolean).join(" ");
}
