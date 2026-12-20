import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileDiff,
  FileText,
  Folder,
  FolderInput,
  GitCompareArrows,
  Loader2,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { applyAcpBulkSkillAdoption, previewAcpBulkSkillAdoption } from "./acp-api";
import type {
  BulkSkillAdoptionGroup,
  BulkSkillAdoptionItem,
  BulkSkillAdoptionPreview,
  BulkSkillAdoptionResult,
} from "./acp-types";

const GROUPS_PER_PAGE = 20;
const DIFF_CONTEXT_LINES = 2;

type ChoiceFilter = "all" | "unresolved" | "selected";

type DiffEntry =
  | { kind: "context" | "add" | "remove"; text: string }
  | { kind: "skip"; count: number };

type LineDiffSummary = {
  entries: DiffEntry[];
  added: number;
  removed: number;
};

type BatchRootOption = {
  root: string;
  label: string;
  matches: Map<string, string>;
};

function parentDirectory(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index > 0 ? trimmed.slice(0, index) : trimmed;
}

function shortenHomePath(path: string): string {
  return path
    .replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");
}

function extractBatchRoots(groups: BulkSkillAdoptionGroup[]): BatchRootOption[] {
  const allRoots = new Set<string>();
  for (const group of groups) {
    for (const version of group.versions) {
      for (const path of version.source_paths) {
        const root = parentDirectory(path);
        if (root) allRoots.add(root);
      }
    }
  }

  const options: BatchRootOption[] = [];
  for (const root of allRoots) {
    const matches = new Map<string, string>();
    for (const group of groups) {
      const matchingVersions = group.versions.filter(version =>
        version.source_paths.some(path => parentDirectory(path) === root),
      );
      if (matchingVersions.length === 1) {
        matches.set(group.name, matchingVersions[0].digest);
      }
    }
    if (matches.size > 0) {
      options.push({ root, label: shortenHomePath(root), matches });
    }
  }

  return options.sort((left, right) => right.matches.size - left.matches.size || left.root.localeCompare(right.root));
}

function computeLineDiff(leftText: string, rightText: string): LineDiffSummary {
  const left = leftText.split(/\r?\n/);
  const right = rightText.split(/\r?\n/);
  const raw: { kind: "context" | "add" | "remove"; text: string }[] = [];

  if (left.length * right.length <= 250_000) {
    const cols = right.length + 1;
    const dp = new Int32Array((left.length + 1) * cols);
    for (let i = left.length - 1; i >= 0; i--) {
      for (let j = right.length - 1; j >= 0; j--) {
        if (left[i] === right[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * cols + j];
          const next = dp[i * cols + (j + 1)];
          dp[i * cols + j] = down >= next ? down : next;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < left.length && j < right.length) {
      if (left[i] === right[j]) {
        raw.push({ kind: "context", text: left[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        raw.push({ kind: "remove", text: left[i] });
        i++;
      } else {
        raw.push({ kind: "add", text: right[j] });
        j++;
      }
    }
    while (i < left.length) raw.push({ kind: "remove", text: left[i++] });
    while (j < right.length) raw.push({ kind: "add", text: right[j++] });
  } else {
    let prefix = 0;
    while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
    let suffix = 0;
    while (
      suffix < left.length - prefix &&
      suffix < right.length - prefix &&
      left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
    ) {
      suffix++;
    }
    for (let i = 0; i < prefix; i++) raw.push({ kind: "context", text: left[i] });
    for (let i = prefix; i < left.length - suffix; i++) raw.push({ kind: "remove", text: left[i] });
    for (let j = prefix; j < right.length - suffix; j++) raw.push({ kind: "add", text: right[j] });
    for (let i = left.length - suffix; i < left.length; i++) raw.push({ kind: "context", text: left[i] });
  }

  let added = 0;
  let removed = 0;
  const keep = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index++) {
    if (raw[index].kind === "add") added++;
    if (raw[index].kind === "remove") removed++;
    if (raw[index].kind !== "context") {
      const start = Math.max(0, index - DIFF_CONTEXT_LINES);
      const end = Math.min(raw.length - 1, index + DIFF_CONTEXT_LINES);
      for (let k = start; k <= end; k++) keep[k] = 1;
    }
  }

  const entries: DiffEntry[] = [];
  let index = 0;
  while (index < raw.length) {
    if (keep[index]) {
      entries.push(raw[index]);
      index++;
    } else {
      let skipped = 0;
      while (index < raw.length && !keep[index]) {
        skipped++;
        index++;
      }
      entries.push({ kind: "skip", count: skipped });
    }
  }

  return { entries, added, removed };
}

function versionRootLabel(paths: string[]): string | null {
  const first = paths[0];
  if (!first) return null;
  const root = parentDirectory(first);
  return root ? shortenHomePath(root) : null;
}

const RADIO_CLASS =
  "mt-0.5 size-4 shrink-0 cursor-pointer appearance-none rounded-full bg-background ring-1 ring-inset ring-muted-foreground/60 transition-[box-shadow,background-color] checked:bg-primary-foreground checked:ring-[5px] checked:ring-inset checked:ring-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-50";

function SkillDisambiguationCard({
  group,
  preview,
  selectedDigest,
  disabled,
  onSelect,
  onLeaveUnchanged,
}: {
  group: BulkSkillAdoptionGroup;
  preview: BulkSkillAdoptionPreview;
  selectedDigest: string | undefined;
  disabled: boolean;
  onSelect: (digest: string) => void;
  onLeaveUnchanged: () => void;
}) {
  const { t } = useTranslation("acp");
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffPair, setDiffPair] = useState<[number, number]>([0, 1]);

  const selectedIndex = selectedDigest
    ? group.versions.findIndex(version => version.digest === selectedDigest)
    : -1;

  const sharedDescription = useMemo(() => {
    const first = group.versions[0]?.description?.trim();
    if (!first) return null;
    return group.versions.every(version => version.description?.trim() === first) ? first : null;
  }, [group.versions]);

  const manifestComparison = useMemo(() => {
    const manifests = group.versions.map(version => preview.manifest_previews[version.digest] ?? null);
    const present = manifests.filter((item): item is { text: string; truncated: boolean } => item !== null);
    if (present.length < 2) {
      return { canDiff: false, allSameText: false };
    }
    const firstText = present[0].text;
    const allSame = present.length === group.versions.length && present.every(item => item.text === firstText);
    const anyTruncated = present.some(item => item.truncated);
    return {
      canDiff: !allSame,
      allSameText: allSame && !anyTruncated,
    };
  }, [group.versions, preview.manifest_previews]);

  const leftIndex = Math.min(diffPair[0], group.versions.length - 1);
  const rightIndex = Math.min(diffPair[1], group.versions.length - 1);
  const leftManifest = preview.manifest_previews[group.versions[leftIndex]?.digest ?? ""];
  const rightManifest = preview.manifest_previews[group.versions[rightIndex]?.digest ?? ""];

  const diffSummary = useMemo(() => {
    if (!diffOpen || !leftManifest || !rightManifest) return null;
    return computeLineDiff(leftManifest.text, rightManifest.text);
  }, [diffOpen, leftManifest, rightManifest]);

  return (
    <fieldset
      disabled={disabled}
      className={cn(
        "overflow-hidden rounded-xl border transition-colors",
        selectedIndex >= 0
          ? "bg-card ring-1 ring-primary/40 shadow-2xs"
          : "bg-card/65",
      )}
    >
      <legend className="sr-only">{group.name}</legend>

      {/* Card Header */}
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/60 bg-muted/25 px-3.5 py-2.5">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="break-words font-mono text-xs font-semibold text-foreground">
              {group.name}
            </span>
            <Badge variant="secondary" className="h-4.5 px-1.5 font-mono text-[10px] font-medium">
              {t("skills.adoption.bulk.versionCount", { count: group.versions.length })}
            </Badge>
            {selectedIndex >= 0 ? (
              <Badge className="h-4.5 gap-1 border border-primary/30 bg-primary/12 px-1.5 text-[10px] font-medium text-primary hover:bg-primary/12">
                <Check className="size-2.5" aria-hidden="true" />
                {t("skills.adoption.bulk.selectedBadge", { number: selectedIndex + 1 })}
              </Badge>
            ) : (
              <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                {t("skills.adoption.bulk.unchangedBadge")}
              </Badge>
            )}
            {manifestComparison.allSameText && (
              <Badge variant="outline" className="h-4.5 border-warning/40 bg-warning/10 px-1.5 text-[10px] font-normal text-warning-foreground dark:text-warning">
                {t("skills.adoption.bulk.sameManifestHint")}
              </Badge>
            )}
          </div>
          {sharedDescription && (
            <p
              className="line-clamp-2 break-words text-[11px] leading-relaxed text-muted-foreground"
              title={sharedDescription}
            >
              {sharedDescription}
            </p>
          )}
        </div>

        {manifestComparison.canDiff && (
          <Button
            type="button"
            size="xs"
            variant={diffOpen ? "secondary" : "outline"}
            className="shrink-0 text-[11px]"
            onClick={() => setDiffOpen(previous => !previous)}
          >
            <FileDiff className="size-3" aria-hidden="true" />
            {t(diffOpen ? "skills.adoption.bulk.hideDiff" : "skills.adoption.bulk.compareDiff")}
          </Button>
        )}
      </div>

      {/* Optional Inline SKILL.md Diff */}
      {diffOpen && diffSummary && (
        <div className="border-b border-border/60 bg-muted/20 px-3.5 py-2.5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">
                {t("skills.adoption.bulk.diffHeading", { left: leftIndex + 1, right: rightIndex + 1 })}
              </span>
              <span className="font-mono text-[10px] text-success">+{diffSummary.added}</span>
              <span className="font-mono text-[10px] text-destructive">-{diffSummary.removed}</span>
            </div>
            {group.versions.length > 2 && (
              <div className="flex items-center gap-1.5">
                <select
                  aria-label="Left version"
                  value={leftIndex}
                  onChange={event => setDiffPair([Number(event.target.value), rightIndex])}
                  className="h-6 rounded-md border border-border bg-background px-1.5 text-[11px] text-foreground"
                >
                  {group.versions.map((version, idx) => (
                    <option key={version.digest} value={idx}>
                      {t("skills.adoption.bulk.selectedBadge", { number: idx + 1 })}
                    </option>
                  ))}
                </select>
                <ArrowRight className="size-3 text-muted-foreground" aria-hidden="true" />
                <select
                  aria-label="Right version"
                  value={rightIndex}
                  onChange={event => setDiffPair([leftIndex, Number(event.target.value)])}
                  className="h-6 rounded-md border border-border bg-background px-1.5 text-[11px] text-foreground"
                >
                  {group.versions.map((version, idx) => (
                    <option key={version.digest} value={idx}>
                      {t("skills.adoption.bulk.selectedBadge", { number: idx + 1 })}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          <div className="max-h-56 overflow-auto rounded-lg border border-border/60 bg-background/80 font-mono text-[11px] leading-relaxed">
            {diffSummary.entries.map((entry, idx) => {
              if (entry.kind === "skip") {
                return (
                  <div
                    key={`skip-${idx}`}
                    className="border-y border-border/40 bg-muted/40 px-2.5 py-0.5 text-[10px] text-muted-foreground select-none"
                  >
                    {t("skills.adoption.bulk.diffUnchangedLines", { count: entry.count })}
                  </div>
                );
              }
              return (
                <div
                  key={`line-${idx}`}
                  className={cn(
                    "whitespace-pre-wrap break-words px-2.5 py-0.5",
                    entry.kind === "add" && "bg-success/12 text-foreground",
                    entry.kind === "remove" && "bg-destructive/12 text-foreground",
                    entry.kind === "context" && "text-muted-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "mr-2 inline-block w-3 select-none font-semibold",
                      entry.kind === "add" && "text-success",
                      entry.kind === "remove" && "text-destructive",
                      entry.kind === "context" && "opacity-40",
                    )}
                  >
                    {entry.kind === "add" ? "+" : entry.kind === "remove" ? "-" : " "}
                  </span>
                  {entry.text || " "}
                </div>
              );
            })}
          </div>
          {(leftManifest?.truncated || rightManifest?.truncated) && (
            <p className="mt-1.5 text-[10px] text-muted-foreground">
              {t("skills.adoption.bulk.truncatedManifest")}
            </p>
          )}
        </div>
      )}

      {/* Version Options */}
      <div className="space-y-2.5 p-3">
        <div className={cn("grid grid-cols-1 gap-2", group.versions.length >= 2 && "md:grid-cols-2")}>
          {group.versions.map((version, index) => {
            const manifest = preview.manifest_previews[version.digest];
            const isSelected = selectedDigest === version.digest;
            const rootLabel = versionRootLabel(version.source_paths);

            return (
              <div
                key={version.digest}
                className={cn(
                  "flex flex-col gap-2 rounded-lg border p-2.5 transition-colors",
                  isSelected
                    ? "bg-primary/10 ring-1 ring-primary/55 shadow-2xs"
                    : "bg-background/50 hover:bg-accent/30",
                )}
              >
                <label className="flex cursor-pointer items-start gap-2.5">
                  <input
                    type="radio"
                    name={group.name}
                    className={RADIO_CLASS}
                    checked={isSelected}
                    onChange={() => onSelect(version.digest)}
                  />
                  <span className="min-w-0 flex-1 space-y-1.5">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-foreground">
                        {t("skills.adoption.bulk.keepVersion", { number: index + 1 })}
                      </span>
                      {rootLabel && (
                        <span
                          className="max-w-full truncate rounded border border-border/60 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                          title={parentDirectory(version.source_paths[0])}
                        >
                          {rootLabel}
                        </span>
                      )}
                      <span className="font-mono text-[10px] text-muted-foreground/75">
                        #{version.digest.slice(0, 8)}
                      </span>
                    </span>

                    <span className="block space-y-1">
                      {version.source_paths.map(path => (
                        <span key={path} className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
                          <Folder className="mt-0.5 size-3 shrink-0 opacity-65" aria-hidden="true" />
                          <code className="min-w-0 break-all font-mono leading-snug">{path}</code>
                        </span>
                      ))}
                    </span>

                    {!sharedDescription && version.description && (
                      <span
                        className="line-clamp-3 block break-words text-[11px] leading-relaxed text-muted-foreground"
                        title={version.description}
                      >
                        {version.description}
                      </span>
                    )}
                  </span>
                </label>

                {manifest && (
                  <details className="group/manifest rounded-md border border-border/50 bg-muted/25">
                    <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
                      <ChevronRight
                        className="size-3 shrink-0 transition-transform group-open/manifest:rotate-90"
                        aria-hidden="true"
                      />
                      <FileText className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                      <span>{t("skills.adoption.bulk.showManifest")}</span>
                    </summary>
                    <div className="border-t border-border/50 p-2">
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground/90">
                        {manifest.text}
                      </pre>
                      {manifest.truncated && (
                        <p className="mt-1.5 text-[10px] text-muted-foreground">
                          {t("skills.adoption.bulk.truncatedManifest")}
                        </p>
                      )}
                    </div>
                  </details>
                )}
              </div>
            );
          })}
        </div>

        <label
          className={cn(
            "flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] transition-colors",
            selectedIndex < 0
              ? "border-border bg-muted/45 font-medium text-foreground"
              : "border-transparent text-muted-foreground hover:border-border/60 hover:bg-muted/25 hover:text-foreground",
          )}
        >
          <input
            type="radio"
            name={group.name}
            className={cn(RADIO_CLASS, "mt-0")}
            checked={selectedIndex < 0}
            onChange={onLeaveUnchanged}
          />
          <span>{t("skills.adoption.bulk.leaveUnchanged")}</span>
        </label>
      </div>
    </fieldset>
  );
}

export function AcpBulkSkillAdoptionDialog({ onClose, onApplied }: {
  onClose: () => void;
  onApplied: () => void;
}) {
  const { t } = useTranslation("acp");
  const [preview, setPreview] = useState<BulkSkillAdoptionPreview | null>(null);
  const [result, setResult] = useState<BulkSkillAdoptionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<ChoiceFilter>("all");
  const [page, setPage] = useState(0);
  const [readyExpanded, setReadyExpanded] = useState(true);
  const [skippedExpanded, setSkippedExpanded] = useState(true);
  const skippedSectionRef = useRef<HTMLElement | null>(null);

  const groupsNeedingChoice = preview?.needs_choice ?? [];
  const resolvedCount = useMemo(
    () => groupsNeedingChoice.filter(group => Object.hasOwn(selections, group.name)).length,
    [groupsNeedingChoice, selections],
  );
  const unresolved = groupsNeedingChoice.length - resolvedCount;
  const selectedCount = (preview?.ready.length ?? 0) + resolvedCount;
  const skipped = [...(preview?.skipped ?? []), ...(result?.skipped ?? [])];

  const filteredGroups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return groupsNeedingChoice.filter(group => {
      const hasSelection = Object.hasOwn(selections, group.name);
      if (statusFilter === "unresolved" && hasSelection) return false;
      if (statusFilter === "selected" && !hasSelection) return false;
      if (!needle) return true;
      if (group.name.toLowerCase().includes(needle)) return true;
      return group.versions.some(version =>
        (version.description?.toLowerCase().includes(needle) ?? false)
        || version.source_paths.some(path => path.toLowerCase().includes(needle)),
      );
    });
  }, [groupsNeedingChoice, query, selections, statusFilter]);

  const batchRoots = useMemo(() => extractBatchRoots(filteredGroups), [filteredGroups]);
  const isFiltered = filteredGroups.length < groupsNeedingChoice.length;
  const allVersion1Selected = useMemo(
    () =>
      filteredGroups.length > 0
      && filteredGroups.every(group => group.versions[0] && selections[group.name] === group.versions[0].digest),
    [filteredGroups, selections],
  );
  const hasSelectedInScope = useMemo(
    () => filteredGroups.some(group => Object.hasOwn(selections, group.name)),
    [filteredGroups, selections],
  );

  const pageCount = Math.max(1, Math.ceil(filteredGroups.length / GROUPS_PER_PAGE));
  const currentPage = Math.min(page, pageCount - 1);
  const pageStart = currentPage * GROUPS_PER_PAGE;
  const visibleGroups = filteredGroups.slice(pageStart, pageStart + GROUPS_PER_PAGE);

  useEffect(() => {
    const controller = new AbortController();
    void previewAcpBulkSkillAdoption(controller.signal).then(setPreview, cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => controller.abort();
  }, []);

  async function apply() {
    if (!preview || !selectedCount || applying || result) return;
    const items: BulkSkillAdoptionItem[] = preview.ready.map(group => ({
      group,
      selected_digest: group.versions[0].digest,
    }));
    for (const group of preview.needs_choice) {
      if (Object.hasOwn(selections, group.name)) {
        items.push({ group, selected_digest: selections[group.name] });
      }
    }
    setApplying(true);
    setError(null);
    try {
      setResult(await applyAcpBulkSkillAdoption(items));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      onApplied();
      setApplying(false);
    }
  }

  function applyVersion1All() {
    setSelections(previous => {
      const next = { ...previous };
      for (const group of filteredGroups) {
        const first = group.versions[0];
        if (first) next[group.name] = first.digest;
      }
      return next;
    });
  }

  function applyBatchRoot(option: BatchRootOption) {
    setSelections(previous => {
      const next = { ...previous };
      for (const [name, digest] of option.matches) {
        next[name] = digest;
      }
      return next;
    });
  }

  function resetFilteredSelections() {
    if (!isFiltered) {
      setSelections({});
      return;
    }
    const targetNames = new Set(filteredGroups.map(group => group.name));
    setSelections(previous => {
      const next: Record<string, string> = {};
      for (const [name, digest] of Object.entries(previous)) {
        if (!targetNames.has(name)) next[name] = digest;
      }
      return next;
    });
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !applying) onClose(); }}>
      <DialogContent
        className="flex max-h-[88vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl"
        data-testid="acp-bulk-skill-adoption"
      >
        {/* Fixed Header */}
        <DialogHeader className="shrink-0 border-b border-border/60 px-5 py-4 pr-12">
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/50 text-foreground dark:bg-secondary/80">
              <FolderInput className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0 space-y-1">
              <DialogTitle className="text-sm font-semibold">{t("skills.adoption.bulk.action")}</DialogTitle>
              <DialogDescription className="text-xs leading-relaxed">
                {t("skills.adoption.bulk.description")}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {/* Scrollable Body */}
        <div
          className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs"
          aria-live="polite"
          aria-busy={applying || (!preview && !error)}
        >
          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <p className="break-words">{error}</p>
            </div>
          )}

          {!preview && !error && (
            <div className="flex items-center justify-center gap-2 rounded-xl border border-border/60 bg-muted/20 px-4 py-10 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              <span>{t("skills.adoption.bulk.scanning")}</span>
            </div>
          )}

          {result && (
            <div className="flex items-center gap-2.5 rounded-xl border border-success/35 bg-success/10 px-3.5 py-3 text-foreground">
              <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
              <p className="font-medium">{t("skills.adoption.bulk.completed", { count: result.adopted.length })}</p>
            </div>
          )}

          {/* Ready to take over */}
          {!result && preview && preview.ready.length > 0 && (
            <section className="overflow-hidden rounded-xl border border-border/70 bg-muted/20 dark:bg-background/35">
              <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                  <h3 className="text-xs font-semibold text-foreground">
                    {t("skills.adoption.bulk.ready", { count: preview.ready.length })}
                  </h3>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="h-6 px-2 text-[11px] text-muted-foreground"
                  onClick={() => setReadyExpanded(previous => !previous)}
                >
                  {readyExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                  {t(readyExpanded ? "skills.adoption.bulk.collapseSection" : "skills.adoption.bulk.expandSection")}
                </Button>
              </div>
              {readyExpanded && (
                <ul className="max-h-48 divide-y divide-border/50 overflow-y-auto border-t border-border/60 bg-card/50">
                  {preview.ready.map(group => (
                    <li key={group.name} className="space-y-1 px-3.5 py-2">
                      <div className="font-mono text-xs font-medium text-foreground">{group.name}</div>
                      <div className="space-y-0.5 text-[11px] text-muted-foreground">
                        {group.versions[0].source_paths.map(path => (
                          <code key={path} className="block break-all font-mono">{path}</code>
                        ))}
                        <div className="flex items-start gap-1 text-muted-foreground/85">
                          <ArrowRight className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                          <code className="break-all font-mono">{group.canonical_path}</code>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* Disambiguation Section */}
          {!result && preview && groupsNeedingChoice.length > 0 && (
            <section className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <GitCompareArrows className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                    <h3 className="text-xs font-semibold text-foreground">
                      {t("skills.adoption.bulk.needsChoice", { count: groupsNeedingChoice.length })}
                    </h3>
                    <Badge
                      variant={unresolved === 0 ? "secondary" : "outline"}
                      className={cn(
                        "h-4.5 px-1.5 font-mono text-[10px] font-medium",
                        unresolved === 0 && "border-success/35 bg-success/12 text-success",
                      )}
                    >
                      {resolvedCount}/{groupsNeedingChoice.length}
                    </Badge>
                    {skipped.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setSkippedExpanded(true);
                          skippedSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                        }}
                        className="inline-flex h-4.5 items-center gap-1 rounded-full border border-destructive/30 bg-destructive/10 px-2 text-[10px] font-medium text-destructive transition-colors hover:bg-destructive/15"
                      >
                        <AlertTriangle className="size-2.5 shrink-0" aria-hidden="true" />
                        {t("skills.adoption.bulk.jumpToSkipped", { count: skipped.length })}
                      </button>
                    )}
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    {t("skills.adoption.bulk.chooseDescription")}
                  </p>
                </div>
              </div>

              {/* Search, Filter & Batch Select Toolbar */}
              {groupsNeedingChoice.length > 1 && (
                <div className="space-y-2.5 rounded-xl border border-border/70 bg-muted/25 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative min-w-0 flex-1 basis-48">
                      <Search
                        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <Input
                        value={query}
                        onChange={event => {
                          setQuery(event.target.value);
                          setPage(0);
                        }}
                        placeholder={t("skills.adoption.bulk.searchPlaceholder")}
                        className="h-8 bg-background/80 pr-7 pl-8 text-xs"
                      />
                      {query && (
                        <button
                          type="button"
                          aria-label={t("harnesses.cancel")}
                          onClick={() => {
                            setQuery("");
                            setPage(0);
                          }}
                          className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        >
                          <X className="size-3.5" />
                        </button>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border/60 bg-background/70 p-0.5">
                      {(
                        [
                          { id: "all", label: t("skills.adoption.bulk.filterAll", { count: groupsNeedingChoice.length }) },
                          { id: "unresolved", label: t("skills.adoption.bulk.filterUnresolved", { count: unresolved }) },
                          { id: "selected", label: t("skills.adoption.bulk.filterSelected", { count: resolvedCount }) },
                        ] as const
                      ).map(tab => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => {
                            setStatusFilter(tab.id);
                            setPage(0);
                          }}
                          className={cn(
                            "rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                            statusFilter === tab.id
                              ? "bg-primary text-primary-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {filteredGroups.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 border-t border-border/50 pt-2">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        {t("skills.adoption.bulk.batchLabel")}
                        {isFiltered && (
                          <span className="ml-1 font-normal">
                            {t("skills.adoption.bulk.batchFilteredHint", { count: filteredGroups.length })}
                          </span>
                        )}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={applying}
                          className={cn(
                            "h-6 gap-1 text-[11px]",
                            allVersion1Selected && "bg-primary/12 text-primary ring-1 ring-primary/50 hover:bg-primary/18 hover:text-primary",
                          )}
                          onClick={applyVersion1All}
                        >
                          {allVersion1Selected && <Check className="size-3 shrink-0 text-primary" aria-hidden="true" />}
                          <span>{t("skills.adoption.bulk.keepAllVersion1", { count: filteredGroups.length })}</span>
                        </Button>
                        {batchRoots.map(option => {
                          const allApplied = [...option.matches.entries()].every(
                            ([name, digest]) => selections[name] === digest,
                          );
                          return (
                            <Button
                              key={option.root}
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={applying}
                              title={option.root}
                              className={cn(
                                "h-6 max-w-full gap-1 font-mono text-[11px]",
                                allApplied && "bg-primary/12 text-primary ring-1 ring-primary/50 hover:bg-primary/18 hover:text-primary",
                              )}
                              onClick={() => applyBatchRoot(option)}
                            >
                              {allApplied && <Check className="size-3 shrink-0 text-primary" aria-hidden="true" />}
                              <span className="truncate">
                                {t("skills.adoption.bulk.preferRoot", {
                                  root: option.label,
                                  count: option.matches.size,
                                })}
                              </span>
                            </Button>
                          );
                        })}
                        {hasSelectedInScope && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={applying}
                            className="h-6 gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                            onClick={resetFilteredSelections}
                          >
                            <RotateCcw className="size-3" aria-hidden="true" />
                            {t("skills.adoption.bulk.resetSelections")}
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Disambiguation Cards */}
              {visibleGroups.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border/70 bg-muted/15 px-4 py-8 text-center text-xs text-muted-foreground">
                  {t("skills.adoption.bulk.noMatches")}
                </div>
              ) : (
                <div className="space-y-3">
                  {visibleGroups.map(group => (
                    <SkillDisambiguationCard
                      key={group.name}
                      group={group}
                      preview={preview}
                      selectedDigest={Object.hasOwn(selections, group.name) ? selections[group.name] : undefined}
                      disabled={applying}
                      onSelect={digest => setSelections(previous => ({ ...previous, [group.name]: digest }))}
                      onLeaveUnchanged={() => setSelections(previous => {
                        const next = { ...previous };
                        delete next[group.name];
                        return next;
                      })}
                    />
                  ))}
                </div>
              )}

              {/* Pagination */}
              {pageCount > 1 && (
                <nav
                  aria-label={t("skills.table.pagination")}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-[11px] text-muted-foreground"
                >
                  <span>
                    {t("skills.adoption.bulk.pageRange", {
                      start: pageStart + 1,
                      end: Math.min(pageStart + GROUPS_PER_PAGE, filteredGroups.length),
                      total: filteredGroups.length,
                    })}
                  </span>
                  <div className="flex items-center gap-2">
                    <span>{t("skills.table.page", { page: currentPage + 1, total: pageCount })}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={currentPage === 0}
                      onClick={() => setPage(currentPage - 1)}
                    >
                      {t("skills.table.previous")}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={currentPage + 1 === pageCount}
                      onClick={() => setPage(currentPage + 1)}
                    >
                      {t("skills.table.next")}
                    </Button>
                  </div>
                </nav>
              )}
            </section>
          )}

          {!result && preview && !preview.ready.length && !groupsNeedingChoice.length && (
            <div className="rounded-xl border border-dashed border-border/70 bg-muted/20 px-4 py-8 text-center text-xs text-muted-foreground">
              {t("skills.adoption.bulk.empty")}
            </div>
          )}

          {/* Skipped Section */}
          {skipped.length > 0 && (
            <section
              ref={skippedSectionRef}
              className="overflow-hidden rounded-xl border border-destructive/25 bg-destructive/5"
            >
              <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                  <h3 className="text-xs font-semibold text-foreground">
                    {t("skills.adoption.bulk.skipped", { count: skipped.length })}
                  </h3>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="h-6 px-2 text-[11px] text-muted-foreground"
                  onClick={() => setSkippedExpanded(previous => !previous)}
                >
                  {skippedExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                  {t(skippedExpanded ? "skills.adoption.bulk.collapseSection" : "skills.adoption.bulk.expandSection")}
                </Button>
              </div>
              {skippedExpanded && (
                <ul className="max-h-48 divide-y divide-destructive/15 overflow-y-auto border-t border-destructive/20 bg-card/55">
                  {skipped.map(item => (
                    <li key={item.id} className="space-y-0.5 break-words px-3.5 py-2">
                      <div className="font-mono text-xs font-medium text-foreground">{item.name}</div>
                      {item.source_path && (
                        <code className="block break-all font-mono text-[11px] text-muted-foreground">
                          {item.source_path}
                        </code>
                      )}
                      <p className="text-[11px] text-destructive">{item.reason}</p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>

        {/* Fixed Footer */}
        <DialogFooter className="mx-0 mb-0 shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border/60 bg-muted/35 px-5 py-3 sm:flex-row sm:justify-between">
          <div className="min-w-0 text-xs text-muted-foreground">
            {!result && unresolved > 0 && (
              <span>{t("skills.adoption.bulk.unresolved", { count: unresolved })}</span>
            )}
            {!result && unresolved === 0 && groupsNeedingChoice.length > 0 && (
              <span className="inline-flex items-center gap-1.5 font-medium text-success">
                <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                {t("skills.adoption.bulk.allResolved", { count: groupsNeedingChoice.length })}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={applying} onClick={onClose}>
              {t(result ? "skills.adoption.bulk.done" : "skills.adoption.bulk.cancel")}
            </Button>
            {!result && selectedCount > 0 && (
              <Button type="button" size="sm" disabled={applying} onClick={() => void apply()}>
                {applying
                  ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                  : <Check className="size-3.5" aria-hidden="true" />}
                {applying
                  ? t("skills.adoption.bulk.applying")
                  : t("skills.adoption.bulk.confirm", { count: selectedCount })}
              </Button>
            )}
            {!result && selectedCount === 0 && groupsNeedingChoice.length > 0 && (
              <Button type="button" size="sm" disabled>
                {t("skills.adoption.bulk.selectVersionHint")}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
