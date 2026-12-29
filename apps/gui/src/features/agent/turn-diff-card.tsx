// Orca-style inline changed-files summary card (`cz` / `sz` / `az` / `zE`):
// lists every file modified in a turn with "+N -M" line stats, right-aligned
// relative directory, file-type icon + extension badge, click-to-open, and
// per-file expandable unified diffs with copy support.
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronRight, Copy, FilePen, FilePlus, FileX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { FileEntryIcon } from "@/components/file-manager/file-icon";
import { cn } from "@/lib/utils";
import { copyText } from "./agent";
import {
  fileBaseName,
  fileExtensionBadge,
  formatChangedFilePath,
  formatDiffLinesForCopy,
  type DiffLine,
  type FileChangeKind,
  type TurnDiffEditEntry,
  type TurnDiffFile,
  type TurnDiffSummary,
} from "./turn-diff";

const MAX_VISIBLE_FILES = 20;

function DiffLineCounts({
  added,
  removed,
  size = "xs",
}: {
  added: number;
  removed: number;
  size?: "xs" | "sm";
}) {
  const { t } = useTranslation("agent");
  const hasAdded = added > 0;
  const hasRemoved = removed > 0;
  if (!hasAdded && !hasRemoved) return null;

  const spoken =
    hasAdded && hasRemoved
      ? t("turnDiff.linesAddedDeleted", { added, removed })
      : hasAdded
        ? t("turnDiff.linesAdded", { count: added })
        : t("turnDiff.linesDeleted", { count: removed });

  return (
    <span className={cn("shrink-0 tabular-nums", size === "sm" ? "text-xs" : "text-[11px]")}>
      <span aria-hidden="true">
        {hasAdded && <span style={{ color: "var(--git-decoration-added)" }}>+{added}</span>}
        {hasAdded && hasRemoved && <span> </span>}
        {hasRemoved && <span style={{ color: "var(--git-decoration-deleted)" }}>-{removed}</span>}
      </span>
      <span className="sr-only">{spoken}</span>
    </span>
  );
}

function ChangeKindIcon({ kind }: { kind: FileChangeKind }) {
  if (kind === "added") {
    return <FilePlus aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (kind === "deleted") {
    return <FileX aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <FilePen aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
}

function DiffLinesView({
  lines,
  lineNumbersKnown,
}: {
  lines: readonly DiffLine[];
  lineNumbersKnown: boolean;
}) {
  const { t } = useTranslation("agent");
  return (
    <div
      data-slot="turn-diff-code"
      className="mt-1 max-h-72 overflow-auto rounded-md border border-border/70 bg-muted/20 py-1 font-mono text-[11px] leading-[18px]"
    >
      {lines.map((line, index) => {
        if (line.kind === "gap") {
          return (
            <div
              key={index}
              role="separator"
              aria-label={t("turnDiff.diffGap")}
              className="select-none bg-muted/40 px-2.5 text-center text-[10px] text-muted-foreground/70"
            >
              ⋯
            </div>
          );
        }
        const tone =
          line.kind === "add"
            ? "bg-[var(--diff-added-background)] text-[var(--diff-added)]"
            : line.kind === "del"
              ? "bg-[var(--diff-removed-background)] text-[var(--diff-removed)]"
              : "text-muted-foreground";
        const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
        return (
          <div key={index} className={cn("flex min-w-0", tone)}>
            {lineNumbersKnown && (
              <>
                <span
                  aria-hidden="true"
                  className="w-9 shrink-0 select-none pr-1.5 text-right text-[10px] text-muted-foreground/55 tabular-nums"
                >
                  {line.oldLineNumber ?? ""}
                </span>
                <span
                  aria-hidden="true"
                  className="w-9 shrink-0 select-none pr-1.5 text-right text-[10px] text-muted-foreground/55 tabular-nums"
                >
                  {line.newLineNumber ?? ""}
                </span>
              </>
            )}
            <span aria-hidden="true" className="w-4 shrink-0 select-none text-center">
              {sign}
            </span>
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2.5">
              {line.text || " "}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function TurnDiffEditBlock({
  entry,
  showHeader,
}: {
  entry: TurnDiffEditEntry;
  showHeader: boolean;
}) {
  const { t } = useTranslation("agent");
  const { file } = entry;
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const hasLines = file.lines.length > 0;
  const handleCopy = useCallback(() => {
    if (!hasLines) return;
    void copyText(formatDiffLinesForCopy(file.lines)).then(() => {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1400);
    });
  }, [file.lines, hasLines]);

  const kindLabel = t(`turnDiff.changeKind.${file.changeKind}`);

  return (
    <div data-slot="turn-diff-edit" className="min-w-0">
      {(showHeader || file.oldPath || file.truncated || hasLines) && (
        <div className="flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
          <ChangeKindIcon kind={file.changeKind} />
          <span className="shrink-0">{kindLabel}</span>
          {file.oldPath && (
            <>
              <span className="min-w-0 truncate font-mono line-through" title={file.oldPath}>
                {fileBaseName(file.oldPath)}
              </span>
              <span aria-hidden="true" className="shrink-0">→</span>
              <span className="min-w-0 truncate font-mono text-foreground" title={file.path}>
                {fileBaseName(file.path)}
              </span>
            </>
          )}
          <DiffLineCounts added={file.added} removed={file.removed} size="sm" />
          {file.truncated && (
            <span className="shrink-0 text-[11px] text-muted-foreground/80">
              {t("turnDiff.diffTruncated")}
            </span>
          )}
          {hasLines && (
            <button
              type="button"
              onClick={handleCopy}
              aria-label={copied ? t("turnDiff.copiedDiff") : t("turnDiff.copyDiff")}
              title={copied ? t("turnDiff.copiedDiff") : t("turnDiff.copyDiff")}
              className="ml-auto inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {copied ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
            </button>
          )}
        </div>
      )}
      {hasLines ? (
        <DiffLinesView lines={file.lines} lineNumbersKnown={file.lineNumbersKnown} />
      ) : (
        <div className="mt-1 rounded-md border border-border/60 bg-muted/15 px-2.5 py-1.5 text-[11px] text-muted-foreground">
          {t("turnDiff.noDiffLines")}
        </div>
      )}
    </div>
  );
}

type TurnFile = TurnDiffFile | { path: string };

function TurnDiffFileRow({
  file,
  defaultOpen = false,
  workspaceRoot,
  onOpenFile,
}: {
  file: TurnFile;
  defaultOpen?: boolean;
  workspaceRoot?: string | null;
  onOpenFile?: (path: string) => void;
}) {
  const { t } = useTranslation("agent");
  const [open, setOpen] = useState(defaultOpen);
  const { displayPath, name, dir } = formatChangedFilePath(file.path, workspaceRoot);
  const change = "edits" in file ? file : undefined;
  const canOpen = Boolean(onOpenFile && !change?.deleted);
  const hasEdits = !!change?.edits.length;
  const badge = change?.deleted ? t("turnDiff.deleted") : fileExtensionBadge(file.path);

  const rowContent = (
    <>
      <span className="flex size-5 shrink-0 items-center justify-center rounded bg-muted/60">
        <FileEntryIcon path={file.path} isDir={false} className="size-3.5" />
      </span>
      <span className="min-w-0 truncate font-mono text-foreground">{name}</span>
      <span className="min-w-0 flex-1 truncate text-right font-mono text-muted-foreground/80">
        {dir}
      </span>
      <span className="flex shrink-0 items-center gap-1 whitespace-nowrap">
        {change && <DiffLineCounts added={change.added} removed={change.removed} />}
        <span className="text-muted-foreground/85">· {badge}</span>
      </span>
    </>
  );

  const baseRowClass =
    "flex h-6 min-w-0 flex-1 items-center gap-2 rounded-md pl-1.5 pr-2 text-left text-xs text-muted-foreground";

  return (
    <Collapsible open={open} onOpenChange={setOpen} data-turn-diff-file={displayPath}>
      <div className="flex min-w-0 items-center gap-0.5">
        {canOpen ? (
          <button
            type="button"
            className={cn(
              baseRowClass,
              "cursor-pointer transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
            title={t("turnDiff.openFile", { path: displayPath })}
            onClick={() => onOpenFile?.(file.path)}
          >
            {rowContent}
          </button>
        ) : hasEdits ? (
          <button
            type="button"
            className={cn(
              baseRowClass,
              "cursor-pointer transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
            title={displayPath}
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
          >
            {rowContent}
          </button>
        ) : (
          <div className={baseRowClass} title={displayPath}>
            {rowContent}
          </div>
        )}
        {hasEdits && (
          <button
            type="button"
            data-slot="turn-diff-toggle"
            aria-expanded={open}
            aria-label={t("turnDiff.showDiff", { path: displayPath })}
            title={t("turnDiff.showDiff", { path: displayPath })}
            onClick={() => setOpen((current) => !current)}
            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "size-3.5 transition-transform motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
          </button>
        )}
      </div>
      {hasEdits && (
        <CollapsibleContent className="h-(--collapsible-panel-height) min-w-0 overflow-hidden transition-[height] duration-200 data-ending-style:h-0 data-starting-style:h-0">
          <div className="space-y-2 py-1.5 pl-2">
            {change.edits.map((entry) => (
              <TurnDiffEditBlock
                key={entry.key}
                entry={entry}
                showHeader={change.edits.length > 1}
              />
            ))}
          </div>
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}

type TurnFileOptions = {
  workspaceRoot?: string | null;
  onOpenFile?: (path: string) => void;
  canOpenFile?: (path: string) => boolean;
  expandFirstFile?: boolean;
};

// Location-only rows use the same file controls without claiming an edit.
export function TurnFileList({
  files,
  expandFirstFile,
  workspaceRoot,
  onOpenFile,
  canOpenFile,
}: TurnFileOptions & { files: readonly TurnFile[] }) {
  const { t } = useTranslation("agent");
  const [showAll, setShowAll] = useState(false);
  const visibleFiles = showAll ? files : files.slice(0, MAX_VISIBLE_FILES);
  const hiddenCount = files.length - visibleFiles.length;
  return (
    <div className="space-y-0.5 pt-1">
      {visibleFiles.map((file, index) => (
        <TurnDiffFileRow
          key={file.path}
          file={file}
          defaultOpen={expandFirstFile && index === 0}
          workspaceRoot={workspaceRoot}
          onOpenFile={canOpenFile && !canOpenFile(file.path) ? undefined : onOpenFile}
        />
      ))}
      {hiddenCount > 0 && (
        <Button
          variant="ghost"
          size="xs"
          className="mt-0.5 text-muted-foreground hover:text-foreground"
          onClick={() => setShowAll(true)}
        >
          {t("turnDiff.showMoreFiles", { count: hiddenCount })}
        </Button>
      )}
    </div>
  );
}

export const TurnDiffCard = memo(function TurnDiffCard({
  diff,
  expandFirstFile,
  workspaceRoot,
  onOpenFile,
  canOpenFile,
  open: controlledOpen,
  defaultOpen = true,
  onOpenChange,
  onToggleTurnDiff,
}: TurnFileOptions & {
  diff: TurnDiffSummary;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onToggleTurnDiff?: (turnKey: string, open: boolean) => void;
}) {
  const { t } = useTranslation("agent");
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);

  const open = controlledOpen ?? uncontrolledOpen;
  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
      onToggleTurnDiff?.(diff.turnKey, next);
    },
    [controlledOpen, onOpenChange, onToggleTurnDiff, diff.turnKey],
  );

  const titleText = t("turnDiff.changedFiles", { count: diff.files.length });

  return (
    <Collapsible
      open={open}
      onOpenChange={handleOpenChange}
      data-turn-diff={diff.turnKey}
      data-turn-diff-open={open ? "true" : "false"}
      className="min-w-0 rounded-lg border border-border/70 bg-card/30 p-2 text-xs text-muted-foreground"
    >
      <CollapsibleTrigger
        data-slot="turn-diff-header"
        aria-label={`${titleText} — ${t("turnDiff.toggleCard")}`}
        className="group/turn-diff-header flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-left transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground/80 transition-transform motion-reduce:transition-none group-hover/turn-diff-header:text-foreground",
            open && "rotate-90",
          )}
        />
        <span className="min-w-0 truncate">{titleText}</span>
        <DiffLineCounts added={diff.added} removed={diff.removed} />
        {diff.truncated && (
          <span className="shrink-0 text-muted-foreground/80">
            {t("turnDiff.partial")}
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent
        data-slot="turn-diff-body"
        className="h-(--collapsible-panel-height) min-w-0 overflow-hidden transition-[height] duration-200 data-ending-style:h-0 data-starting-style:h-0"
      >
        <TurnFileList files={diff.files} expandFirstFile={expandFirstFile} workspaceRoot={workspaceRoot}
          onOpenFile={onOpenFile} canOpenFile={canOpenFile} />
      </CollapsibleContent>
    </Collapsible>
  );
});
