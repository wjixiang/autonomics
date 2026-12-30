import { createContext, useContext, Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Brain,
  Clock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  GitFork,
  GitBranch,
  History,
  LoaderCircle,
  Puzzle,
  BookOpen,
  Sparkles,
  Terminal,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import i18next from "@/i18n";
import { parseContextMessage } from "@/features/context";
import { MessageFileMentions } from "./file-mention";
import { AttachedReferences } from "./attached-references";
import { AgentFileLinks, type AgentFileLink } from "./agent-link-card";
import { attachCitationHoverCards } from "@/features/wiki/citation-hover-card";
import { openWikiEntry } from "@/features/wiki";
import { AgentMediaContext, AgentRichMarkdown, type AgentMediaContextValue } from "./agent-markdown";
import { IntelligentResponse } from "./intelligent-response";
import { webApiPath } from "@/gateway";
import type { ChatImageRef, ChatItem } from "@/types";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import { cn } from "@/lib/utils";
import {
  type DisplaySettings,
  copyText,
  preview,
  statusLabel,
} from "./agent";
import { ToolPayloadPreview, ToolPayloadView, parseMaybeJson } from "./agent-json";
import { CompactionRow } from "./compaction-row";
import { buildRailItems, useRailItems, MESSAGE_ATTR, scrollToMessageRow, type RailItems } from "./rail/rail-items";
import { TranscriptRail } from "./rail/message-rail";
import { WorkContainer, getToolCallIcon, isAgentWorkingStatus, parseToolCall, parseToolResult } from "./work-container";
import { computeTurnDiffs, type TurnDiffSummary } from "./turn-diff";
import { TurnDiffCard } from "./turn-diff-card";
import { buildMediaKey, computeTurnMedia, extractMarkdownImageTargets, type TurnMediaSummary } from "./turn-media";
import { TurnImageLightbox, TurnMediaStrip } from "./turn-media-strip";

/** Sliding-window transcript rendering: paginate rendered blocks so a work
 *  group uses one slot and stays intact across page boundaries. */
export const DEFAULT_WINDOW = 60;
export const LOAD_CHUNK = 80;
export const MAX_WINDOW = 500;

/** Distance from the bottom edge that still counts as resting at the latest message. */
const BOTTOM_THRESHOLD_PX = 48;
/** Exact-bottom tolerance used to re-arm follow after clamping / programmatic pins. */
const BOTTOM_SNAP_PX = 2;

/** Returns true when a nested scrollable element between `target` and `boundary`
 *  can consume an upward wheel scroll, so wheeling inside it should not unpin the transcript. */
function canScrollUpInside(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== boundary) {
    if (node.scrollTop > 0 && node.scrollHeight > node.clientHeight + 1) {
      const overflowY = getComputedStyle(node).overflowY;
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function formatTime(time: number) {
  return new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Consecutive reasoning/tool steps render as one Trace list; text
 *  messages sit between Trace lists (the shadcn whole-turn shape). */
export type TranscriptBlock = { message: ChatItem } | { trace: ChatItem[] };

export function groupTraceSteps(
  messages: ChatItem[],
  previous?: readonly TranscriptBlock[],
): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  for (const message of messages) {
    const last = blocks[blocks.length - 1];
    if (message.role === "thinking" || message.role === "tool") {
      if (last && "trace" in last) last.trace.push(message);
      else blocks.push({ trace: [message] });
    } else {
      blocks.push({ message });
    }
  }
  if (!previous || previous.length === 0) return blocks;
  // Preserve block & trace-array object identities for unchanged historical
  // groups so memoized trace/work blocks bail out during streaming.
  for (let i = 0; i < blocks.length && i < previous.length; i += 1) {
    const prev = previous[i];
    const next = blocks[i];
    if ("message" in prev && "message" in next) {
      if (prev.message === next.message) blocks[i] = prev;
    } else if ("trace" in prev && "trace" in next) {
      if (
        prev.trace.length === next.trace.length &&
        prev.trace.every((item, idx) => item === next.trace[idx])
      ) {
        blocks[i] = prev;
      }
    }
  }
  return blocks;
}

/** Memoized trace/work block wrapper so unchanged historical work containers
 *  and pure thinking traces completely skip reconciliation during streaming. */
const TraceBlockView = memo(function TraceBlockView({
  items,
  hasTools,
  active,
  settledAt,
  open,
  workId,
  onToggleWork,
  streamingId,
  backgroundWaitLabel,
  display,
  expanded,
  onToggle,
  onCopy,
  onBranch,
  onFork,
  rewind,
  renderHandOff,
  onOpenForkSource,
  onOpenSkill,
}: {
  items: ChatItem[];
  hasTools: boolean;
  active: boolean;
  settledAt: number | null;
  open: boolean;
  workId: number;
  onToggleWork: (id: number, open: boolean) => void;
  streamingId: number | null;
  backgroundWaitLabel?: string;
  display: DisplaySettings;
  expanded: Record<number, boolean>;
  onToggle: (id: number, open: boolean) => void;
  onCopy: (text: string) => void;
  onBranch?: (role: "user" | "assistant", text: string) => void;
  onFork?: (message: ChatItem) => void;
  rewind?: TranscriptRewind;
  renderHandOff?: (message: ChatItem) => ReactNode;
  onOpenForkSource?: (sessionId: string) => void;
  onOpenSkill?: (name: string, turnId?: string) => void;
}) {
  const trace = (
    <Trace>
      {items.map((message) => (
        <MessageItem
          key={message.id}
          message={message}
          streamingId={message.id === streamingId ? streamingId : null}
          backgroundWaitLabel={message.id === streamingId ? backgroundWaitLabel : undefined}
          display={display}
          expanded={expanded}
          onToggle={onToggle}
          onCopy={onCopy}
          onBranch={onBranch}
          onFork={onFork}
          rewind={rewind}
          renderHandOff={renderHandOff}
          onOpenForkSource={onOpenForkSource}
          onOpenSkill={onOpenSkill}
        />
      ))}
    </Trace>
  );
  if (!hasTools) return trace;
  return (
    <WorkContainer
      items={items}
      active={active}
      settledAt={settledAt}
      open={open}
      workId={workId}
      onToggleWork={onToggleWork}
    >
      {trace}
    </WorkContainer>
  );
});

/** Chat-shaped placeholders shown while a session's history loads; the
 *  block shapes mirror real transcript rows (user bubbles right, assistant
 *  text left, trace lines at the same edge) so the swap-in is calm. */
export function TranscriptSkeleton() {
  return (
    <>
      <div className="flex justify-end" aria-hidden>
        <Skeleton className="h-9 w-2/5 rounded-2xl rounded-br-md" />
      </div>
      <div className="flex flex-col gap-1.5" aria-hidden>
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-3 w-full max-w-md" />
        <Skeleton className="h-3 w-3/4" />
      </div>
      <div className="flex items-center gap-2" aria-hidden>
        <Skeleton className="size-3.5 rounded-sm" />
        <Skeleton className="h-3 w-44" />
      </div>
      <div className="flex justify-end" aria-hidden>
        <Skeleton className="h-12 w-1/3 rounded-2xl rounded-br-md" />
      </div>
      <div className="flex flex-col gap-1.5" aria-hidden>
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-3 w-full max-w-lg" />
        <Skeleton className="h-3 w-2/3" />
      </div>
    </>
  );
}

/** Assistant message body — Comark-rendered markdown (async render keeps the
 *  last frame while streaming, so the message never blanks mid-update).
 *  While streaming, the cursor rides the tail of the last rendered block
 *  (`.md-streaming > :last-child::after`) instead of a detached span. */
export function AssistantMarkdown({
  text,
  streaming,
  turnId,
}: {
  text: string;
  streaming: boolean;
  turnId?: string;
}) {
  return (
    <AgentRichMarkdown
      text={text}
      streaming={streaming}
      turnId={turnId}
      className="md min-w-0 max-w-full [overflow-wrap:anywhere]"
    />
  );
}

export type TranscriptRewind = {
  /** When set, the rewind button is disabled and explains why on hover/aria-description. */
  disabledReason?: string | null;
  /** Return true when a user message can be rewound to. */
  canRewind?: (message: ChatItem) => boolean;
  /** Start the rewind flow for this user message. */
  onRewind: (message: ChatItem) => void;
};

type MessageItemProps = {
  message: ChatItem;
  streamingId: number | null;
  backgroundWaitLabel?: string;
  display: DisplaySettings;
  expanded: Record<number, boolean>;
  onToggle: (id: number, open: boolean) => void;
  onCopy: (text: string) => void;
  /** Start a branch of the conversation at the message above it. */
  onBranch?: (role: "user" | "assistant", text: string) => void;
  /** Fork a new chat from this assistant response. */
  onFork?: (message: ChatItem) => void;
  /** Rewind the conversation to just before a user message. */
  rewind?: TranscriptRewind;
  /** Hand the conversation through a message to another harness. Returns the
   *  row's control (a menu trigger), or nothing where that is not possible. */
  renderHandOff?: (message: ChatItem) => ReactNode;
  /** Open the source chat a "Forked from" divider names. */
  onOpenForkSource?: (sessionId: string) => void;
  onOpenSkill?: (name: string, turnId?: string) => void;
};

/** The row under a message: copy it, or start a branch/fork/rewind of the conversation
 *  from it. It stays out of sight until the message is hovered. */
function MessageActions({ copyLabel, onCopy, onBranch, onFork, onRewind, rewindDisabledReason, handOff }: {
  copyLabel: string;
  onCopy: () => void;
  /** Absent while the message is still being written: there is nothing to branch from yet. */
  onBranch?: () => void;
  /** Absent while the response is running, or when the harness cannot fork. */
  onFork?: () => void;
  /** Rewind to just before this user message. */
  onRewind?: () => void;
  /** When set, the rewind button stays visible on hover but disabled with this explanation. */
  rewindDisabledReason?: string | null;
  /** The harness hand-off control, built by the owner for this message. */
  handOff?: ReactNode;
}) {
  const { t } = useTranslation("agent");
  // Icon-only on every breakpoint: the padding stays so the hit target does not
  // shrink with the glyph, and the row's first button pulls back to the text edge.
  const action = "flex min-h-8 min-w-8 items-center justify-center rounded px-1.5 py-1 text-muted-foreground hover:text-foreground";
  const rewindLabel = t("message.rewindToHere");
  const rewindDisabled = Boolean(rewindDisabledReason);
  return <div className="mt-0.5 flex items-center gap-1 opacity-0 transition focus-within:opacity-100 group-hover:opacity-100 md:gap-2">
    <button type="button" className={action} title={copyLabel} aria-label={copyLabel} onClick={onCopy}>
      <Copy className="size-3.5" />
    </button>
    {onRewind && (
      <button
        type="button"
        data-rewind-action=""
        className={cn(action, rewindDisabled && "cursor-not-allowed opacity-50 hover:text-muted-foreground")}
        title={rewindDisabledReason || rewindLabel}
        aria-label={rewindLabel}
        aria-description={rewindDisabledReason || undefined}
        aria-disabled={rewindDisabled}
        onClick={() => {
          if (!rewindDisabled) onRewind();
        }}
      >
        <History className="size-3.5" />
      </button>
    )}
    {onBranch && <button type="button" className={action} title={t("message.createBranch")} aria-label={t("message.createBranch")} onClick={onBranch}>
      <GitBranch className="size-3.5" />
    </button>}
    {onFork && <button type="button" className={action} title={t("message.forkFromResponse")} aria-label={t("message.forkFromResponse")} onClick={onFork}>
      <GitFork className="size-3.5" />
    </button>}
    {handOff}
  </div>;
}

/** Thinking trace row. While streaming and expanded, the content pane
 *  stickies to the bottom as new reasoning deltas arrive — unless the user
 *  has scrolled up to read, in which case we stop following until they
 *  return near the bottom (the standard terminal-follow heuristic). */
function ThinkingTrace({
  message,
  streaming,
  expanded,
  display,
  onToggle,
}: {
  message: ChatItem;
  streaming: boolean;
  expanded: Record<number, boolean>;
  display: DisplaySettings;
  onToggle: (id: number, open: boolean) => void;
}) {
  const { t } = useTranslation("agent");
  const open = expanded[message.id] ?? !display.collapse_thinking;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);

  const handleScroll = useCallback(() => {
    const el = contentRef.current;
    if (!el) return;
    followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  }, []);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el || !streaming || !open || !followRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [message.text, streaming, open]);

  return (
    <TraceCollapsible open={open} onOpenChange={(next) => onToggle(message.id, next)}>
      <TraceCollapsibleTrigger>
        <TraceLine status={streaming ? "running" : undefined}>
          <TraceIcon>
            <Brain className="size-3.5" />
          </TraceIcon>
          <TraceTitle>{streaming ? t("thinking.streaming") : t("thinking.done")}</TraceTitle>
          <TraceDescription>{formatTime(message.time)}</TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="text-xs">
        <div ref={contentRef} onScroll={handleScroll} className="max-h-64 overflow-y-auto">
          <div className="whitespace-pre-wrap">{message.text}</div>
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

const USER_MESSAGE_PREVIEW_LINES = 8;

function UserMessageText({ text, fileMentions, expanded, onToggle }: {
  fileMentions?: ChatItem["fileMentions"];
  text: string;
  expanded: boolean;
  onToggle: (expanded: boolean) => void;
}) {
  const { t } = useTranslation("agent");
  const textId = useId();
  const textRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const element = textRef.current;
    if (!element) return;
    const measure = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
      setOverflows(element.getBoundingClientRect().height > lineHeight * USER_MESSAGE_PREVIEW_LINES + 0.5);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);

  if (!text) return null;
  return (
    <>
      <div
        id={textId}
        style={expanded ? undefined : { maxHeight: `${USER_MESSAGE_PREVIEW_LINES}lh`, overflow: "hidden" }}
      >
        <div ref={textRef}>
          {fileMentions?.length ? <MessageFileMentions text={text} mentions={fileMentions} /> : text}
        </div>
      </div>
      {overflows && (
        <button
          type="button"
          aria-controls={textId}
          aria-expanded={expanded}
          onClick={() => onToggle(!expanded)}
          className="mt-1 inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronDown aria-hidden className={cn("size-3.5", expanded && "rotate-180")} />
          {t(expanded ? "message.collapseUserMessage" : "message.expandUserMessage")}
        </button>
      )}
    </>
  );
}

/** Memoized per-row: streaming deltas change only the one streaming item's
 *  identity (see appendStreamDelta's immutability note), so every other row
 *  bails here instead of re-running markdown/tool rendering per token. All
 *  props must keep stable identities across renders for this to hold. */
const TurnFooter = createContext<((message: ChatItem) => ReactNode) | undefined>(undefined);

export const MessageItem = memo(function MessageItem({ message, streamingId, backgroundWaitLabel, display, expanded, onToggle, onCopy, onBranch, onFork, rewind, renderHandOff, onOpenForkSource, onOpenSkill }: MessageItemProps) {
  const renderFooter = useContext(TurnFooter);
  const { t } = useTranslation("agent");
  const isStreaming = message.id === streamingId;

  if (message.compaction) return <CompactionRow compaction={message.compaction} />;

  if (message.wikiDistillation) {
    const d = message.wikiDistillation;
    const isRunning = d.status === "running";
    const isFailed = d.status === "failed";
    const isCompleted = d.status === "completed";
    return (
      <div
        role="status"
        data-wiki-distillation={d.id}
        data-wiki-distillation-status={d.status}
        className="my-1.5 flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/35 px-3 py-2 text-xs text-muted-foreground"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {isRunning ? (
            <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin text-primary" />
          ) : isFailed ? (
            <AlertTriangle aria-hidden className="size-3.5 shrink-0 text-destructive" />
          ) : isCompleted ? (
            <Sparkles aria-hidden className="size-3.5 shrink-0 text-primary" />
          ) : (
            <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="font-medium text-foreground">
            {t(`distillation.status.${d.status}`)}
          </span>
          <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px]">
            {t(`distillation.trigger.${d.triggerKind}`)}
          </span>
          {d.forkSessionId && onOpenForkSource && (
            <button
              type="button"
              data-wiki-distillation-fork={d.forkSessionId}
              onClick={() => onOpenForkSource(d.forkSessionId!)}
              className="ml-auto inline-flex items-center gap-1 text-[11px] font-medium text-primary underline-offset-2 hover:underline"
            >
              <GitFork aria-hidden className="size-3" />
              {t("distillation.openFork")}
            </button>
          )}
        </div>
        {d.summary && <p className="text-xs leading-relaxed text-foreground/85">{d.summary}</p>}
        {d.error && <p className="text-xs leading-relaxed text-destructive">{d.error}</p>}
        {d.entries.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {d.entries.map((entry) =>
              entry.id ? (
                <button
                  key={`${entry.id}:${entry.action}`}
                  type="button"
                  data-wiki-distillation-entry={entry.id}
                  onClick={() => openWikiEntry(entry.id, { title: entry.title })}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
                >
                  <BookOpen aria-hidden className="size-3 shrink-0 text-primary" />
                  <bdi className="truncate max-w-56">{entry.title}</bdi>
                  <span className="text-[10px] text-muted-foreground">
                    {t(`distillation.action.${entry.action === "created" ? "created" : "updated"}`)}
                  </span>
                </button>
              ) : (
                <span
                  key={`${entry.title}:${entry.action}`}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground"
                >
                  <BookOpen aria-hidden className="size-3 shrink-0 text-primary" />
                  <bdi className="truncate max-w-56">{entry.title}</bdi>
                </span>
              ),
            )}
          </div>
        )}
      </div>
    );
  }

  if (message.skillRecommendations || message.wikiRecommendations) {
    const wiki = message.wikiRecommendations;
    const entries = wiki?.map(({ id, title, status }) => ({ id, name: title, status }))
      ?? message.skillRecommendations?.map((entry) => ({ id: entry.name, ...entry }))
      ?? [];
    const Icon = wiki ? BookOpen : Puzzle;
    return (
      <div role="status"
        data-skill-recommendations={wiki ? undefined : message.turnId}
        data-wiki-recommendations={wiki ? message.turnId : undefined} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <Icon aria-hidden className="size-3.5" />
          {t(wiki ? "skills.wikiMatched" : "skills.matched", { count: entries.length })}
        </span>
        {entries.map(({ id, name, status }) => (
          <span key={id} data-skill-status={wiki ? undefined : status} data-wiki-status={wiki ? status : undefined} className="inline-flex min-w-0 items-center gap-1.5"
            title={status === "unconfirmed" ? t(wiki ? "skills.wikiNoReadRecord" : "skills.noReadRecord") : undefined}>
            {wiki || onOpenSkill ? (
              <button type="button" onClick={() => {
                if (wiki) openWikiEntry(id, { title: name });
                else onOpenSkill?.(name, message.turnId);
              }}
                className="min-w-0 cursor-pointer font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline [overflow-wrap:anywhere]">
                <bdi>{name}</bdi>
              </button>
            ) : <bdi className="font-medium text-foreground [overflow-wrap:anywhere]">{name}</bdi>}
            {status === "read" && <CheckCircle2 aria-hidden className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />}
            <span className="shrink-0">{t(`skills.${status}`)}</span>
          </span>
        ))}
      </div>
    );
  }

  if (message.forkedFrom) {
    const sourceMissing = Boolean(message.forkedFrom.sourceMissing);
    const sourceName = message.forkedFrom.sourceName?.trim() ?? "";
    const label = sourceMissing ? t("message.forkedFromUnknown") : t("message.forkedFrom");
    const content = sourceMissing ? (
      <span>{label}</span>
    ) : (
      <button
        type="button"
        disabled={!onOpenForkSource}
        onClick={() => onOpenForkSource?.(message.forkedFrom!.sessionId)}
        className="inline-flex min-w-0 max-w-[80%] items-center gap-1.5 rounded-full border border-border bg-foreground/5 px-2.5 py-1 text-xs hover:bg-foreground/10 disabled:hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <GitFork aria-hidden className="size-3.5 shrink-0" />
        <span className="shrink-0">{label}</span>
        {sourceName && <bdi className="min-w-0 truncate font-semibold text-foreground">{sourceName}</bdi>}
        {message.forkedFrom.sourceForked && <GitFork aria-hidden className="size-3 shrink-0 text-muted-foreground" />}
        {onOpenForkSource && <span aria-hidden className="inline-block shrink-0 rtl:rotate-180">›</span>}
      </button>
    );
    return (
      <div data-forked-from={message.forkedFrom.sessionId} className="flex items-center gap-3 py-2 text-xs text-muted-foreground">
        <span aria-hidden className="h-px min-w-6 flex-1 bg-border" />
        {content}
        <span aria-hidden className="h-px min-w-6 flex-1 bg-border" />
      </div>
    );
  }

  if (message.harnessSwitch) {
    const { from, to } = message.harnessSwitch;
    const badge = (harness: { name: string; icon?: ReactNode }, strong?: boolean) => (
      <span className={cn("inline-flex min-w-0 items-center gap-1", strong && "font-medium text-foreground")}>
        {harness.icon}
        <span className="truncate">{harness.name}</span>
      </span>
    );
    return (
      <div data-harness-switch={message.id} className="flex items-center gap-3 py-2 text-xs text-muted-foreground">
        <span aria-hidden className="h-px min-w-6 flex-1 bg-border" />
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {badge(from)}
          <ArrowRight aria-hidden className="size-3 shrink-0 opacity-60" />
          {badge(to, true)}
        </span>
        <span className="sr-only">{t("message.harnessSwitched", { from: from.name, to: to.name })}</span>
        <span aria-hidden className="h-px min-w-6 flex-1 bg-border" />
      </div>
    );
  }

  if (message.role === "user") {
    const attached = parseContextMessage(message.text);
    return (
      <div {...{ [MESSAGE_ATTR]: message.id }} className="group flex flex-col items-end">
        <div className="max-w-[88%] rounded-2xl rounded-br-md border border-primary/25 bg-primary/10 px-3.5 py-2.5 text-sm whitespace-pre-wrap break-words sm:max-w-[75%]">
          <UserMessageText
            text={attached?.text ?? message.text}
            fileMentions={message.fileMentions}
            expanded={expanded[message.id] ?? false}
            onToggle={(open) => onToggle(message.id, open)}
          />
          {attached && (
            <AttachedReferences
              resources={attached.resources}
              historyImagePaths={message.historyImagePaths}
              hasMessageText={Boolean(attached.text.trim())}
            />
          )}
        </div>
        {message.text.trim() && <MessageActions copyLabel={t("message.copyMessage")} onCopy={() => onCopy(attached?.text ?? message.text)}
          onRewind={rewind && (!rewind.canRewind || rewind.canRewind(message)) ? () => rewind.onRewind(message) : undefined}
          rewindDisabledReason={rewind?.disabledReason}
          onBranch={isStreaming || !onBranch ? undefined : () => onBranch("user", message.text)}
          handOff={isStreaming ? undefined : renderHandOff?.(message)} />}
        {!isStreaming && renderFooter?.(message)}
      </div>
    );
  }

  if (message.role === "assistant") {
    const generating = isStreaming && !backgroundWaitLabel;
    return (
      <div {...{ [MESSAGE_ATTR]: message.id }} className="group min-w-0">
        <div className="mb-0.5 flex items-center gap-2 text-[11px] text-muted-foreground">
          <span className="font-medium">{generating ? t("message.generating") : t("message.assistant")}</span>
          {generating && <span className="size-1.5 animate-pulse rounded-full bg-sky-400" />}
          <span>{formatTime(message.time)}</span>
          {message.usage && <span className="truncate">{message.usage}</span>}
        </div>
        <IntelligentResponse text={message.text} streaming={generating} turnId={message.turnId} fallback={<AssistantMarkdown text={message.text} streaming={generating} turnId={message.turnId} />} />
        {message.text.trim() && <MessageActions copyLabel={t("message.copyReply")} onCopy={() => onCopy(message.text)}
          onBranch={isStreaming || !onBranch ? undefined : () => onBranch("assistant", message.text)}
          onFork={isStreaming || !onFork || !message.forkable ? undefined : () => onFork(message)}
          handOff={isStreaming ? undefined : renderHandOff?.(message)} />}
        {!isStreaming && renderFooter?.(message)}
      </div>
    );
  }

  if (message.role === "thinking") {
    return <ThinkingTrace message={message} streaming={isStreaming && !backgroundWaitLabel} expanded={expanded} display={display} onToggle={onToggle} />;
  }

  if (message.role === "tool") {
    if (message.kind === "tool_call") {
      const { name, input, inputJson } = parseToolCall(message.text);
      const title = message.label ?? name;
      const Icon = getToolCallIcon(name);
      const status = message.toolStatus === "failed" ? "error" : isStreaming ? "running" : undefined;
      if (!input) {
        return (
          <TraceLine status={status}>
            <TraceIcon>
              <Icon className="size-3.5" />
            </TraceIcon>
            <TraceTitle>{title}</TraceTitle>
          </TraceLine>
        );
      }
      const open = expanded[message.id] ?? !display.collapse_tool_calls;
      return (
        <TraceCollapsible open={open} onOpenChange={(next) => onToggle(message.id, next)}>
          <TraceCollapsibleTrigger>
            <TraceLine status={status}>
              <TraceIcon>
                <Icon className="size-3.5" />
              </TraceIcon>
              <TraceTitle>{title}</TraceTitle>
              <TraceDescription className="min-w-0 shrink max-w-[min(32rem,55vw)] truncate text-xs">
                {inputJson ? <ToolPayloadPreview value={inputJson} exclude={title} /> : preview(input)}
              </TraceDescription>
            </TraceLine>
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent className="text-xs">
            <ToolPayloadView value={inputJson} fallback={input} />
          </TraceCollapsibleContent>
        </TraceCollapsible>
      );
    }
    if (message.kind === "tool_result") {
      if (display.hide_tool_results) return null;
      const { ok, content } = parseToolResult(message.text);
      const resultJson = parseMaybeJson(content);
      if (!content) {
        return (
          <TraceLine status={ok ? undefined : "error"}>
            <TraceIcon>
              {ok ? <CheckCircle2 className="text-emerald-500" /> : <XCircle />}
            </TraceIcon>
            <TraceTitle>{ok ? t("message.result") : t("message.failed")}</TraceTitle>
          </TraceLine>
        );
      }
      const open = expanded[message.id] ?? !display.collapse_tool_results;
      return (
        <TraceCollapsible open={open} onOpenChange={(next) => onToggle(message.id, next)}>
          <TraceCollapsibleTrigger>
            <TraceLine status={ok ? undefined : "error"}>
              <TraceIcon>
                {ok ? <CheckCircle2 className="text-emerald-500" /> : <XCircle />}
              </TraceIcon>
              <TraceTitle>{ok ? t("message.result") : t("message.failed")}</TraceTitle>
              <TraceDescription className="min-w-0 shrink max-w-[min(32rem,55vw)] truncate text-xs">
                {resultJson ? <ToolPayloadPreview value={resultJson} /> : preview(content)}
              </TraceDescription>
            </TraceLine>
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent className="text-xs">
            <ToolPayloadView value={resultJson} fallback={content} error={!ok} />
          </TraceCollapsibleContent>
        </TraceCollapsible>
      );
    }
    return (
      <TraceLine>
        <TraceIcon>
          <Terminal />
        </TraceIcon>
        <TraceTitle>{message.text}</TraceTitle>
      </TraceLine>
    );
  }

  if (message.role === "error") {
    return (
      <div className="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
        <pre className="min-w-0 flex-1 font-sans text-xs whitespace-pre-wrap break-words">{message.text}</pre>
      </div>
    );
  }

  if (message.role === "system") {
    const label =
      message.origin === "agent"
        ? message.originFrom
          ? t("message.agentFromLabel", { from: message.originFrom })
          : t("message.agentLabel")
        : t("message.systemLabel");
    const open = expanded[message.id] ?? false;
    return (
      <Collapsible
        open={open}
        onOpenChange={(next) => onToggle(message.id, next)}
        className="mx-auto max-w-[85%] rounded-lg border border-border/60 bg-muted/40 text-xs text-muted-foreground"
      >
        <CollapsibleTrigger
          type="button"
          className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-1.5 text-left transition-colors hover:text-foreground"
        >
          <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
          <span className="shrink-0 font-medium">{label}</span>
          {!open && message.text && (
            <span className="min-w-0 truncate opacity-80">{preview(message.text)}</span>
          )}
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="border-t border-border/40 px-3 py-2 whitespace-pre-wrap break-words">
            {message.text}
          </div>
        </CollapsibleContent>
      </Collapsible>
    );
  }

  if (!message.text && message.images?.length) return null;
  return <div className="text-center text-[11px] text-muted-foreground">{message.text}</div>;
});

/** The transcript viewport, extracted so it can be frozen by element
 *  identity: consumers can memoize this element and reuse the committed
 *  one while its host tab is occluded. Consumes no ambient context on
 *  purpose — a context update inside would defeat the element-identity
 *  bailout. */
export type TranscriptAreaProps = {
  historyLoading: boolean;
  hiddenCount: number;
  blocks: TranscriptBlock[];
  streamingId: number | null;
  backgroundWaitLabel?: string;
  agentWorking: boolean;
  /** True when paused for human approval/input; suppresses the generic working tail line. */
  awaitingInput?: boolean;
  display: DisplaySettings;
  expanded: Record<number, boolean>;
  onToggle: (id: number, open: boolean) => void;
  expandedWork: Record<number, boolean>;
  onToggleWork: (id: number, open: boolean) => void;
  onCopy: (text: string) => void;
  onBranch?: (role: "user" | "assistant", text: string) => void;
  onFork?: (message: ChatItem) => void;
  rewind?: TranscriptRewind;
  renderHandOff?: (message: ChatItem) => ReactNode;
  onOpenForkSource?: (sessionId: string) => void;
  onOpenSkill?: (name: string, turnId?: string) => void;
  empty: boolean;
  emptyMessage?: ReactNode;
  loadEarlier: () => void;
  atBottom: boolean;
  onScrollToBottom: () => void;
  setViewport: (node: HTMLDivElement | null) => void;
  /** Every prompt in the conversation; defaults to what the window mounts. */
  rail?: RailItems;
  onReveal?: (id: number) => void;
  autoHeight?: boolean;
  className?: string;
  viewportClassName?: string;
  contentClassName?: string;
  /** Optional label for the live tail activity line while waiting for output. */
  workingLabel?: string;
  /** Extra rows mounted after the last message — decision gates and other
   *  live controls that belong to the tail of the transcript. */
  trailing?: ReactNode;
  /** Per-turn changed-file summaries keyed by each turn's anchor message ID. */
  turnDiffs?: ReadonlyMap<number, TurnDiffSummary>;
  /** Per-turn surfaced media summaries keyed by each turn's anchor message ID. */
  turnMedia?: ReadonlyMap<number, TurnMediaSummary>;
  /** Open the unified Turn Lightbox on a selected image. */
  onSelectMedia?: (images: ChatImageRef[], index: number) => void;
  /** Per-card open overrides for TurnDiffCard, keyed by turnKey. */
  expandedTurnDiffs?: Record<string, boolean>;
  /** Toggle a specific TurnDiffCard open or collapsed. */
  onToggleTurnDiff?: (turnKey: string, open: boolean) => void;
  /** Optional workspace root path used to display changed file paths relatively. */
  workspaceRoot?: string | null;
  /** Optional handler to open a changed file when its row is clicked. */
  onOpenChangedFile?: (path: string) => void;
};

export function TranscriptArea({
  historyLoading,
  hiddenCount,
  blocks,
  streamingId,
  backgroundWaitLabel,
  agentWorking,
  awaitingInput = false,
  display,
  expanded,
  onToggle,
  expandedWork,
  onToggleWork,
  onCopy,
  onBranch,
  onFork,
  rewind,
  renderHandOff,
  onOpenForkSource,
  onOpenSkill,
  empty,
  emptyMessage,
  loadEarlier,
  atBottom,
  onScrollToBottom,
  setViewport,
  rail: railProp,
  onReveal,
  autoHeight,
  className,
  viewportClassName,
  contentClassName,
  workingLabel,
  trailing,
  turnDiffs,
  turnMedia,
  onSelectMedia,
  expandedTurnDiffs,
  onToggleTurnDiff,
  workspaceRoot,
  onOpenChangedFile,
}: TranscriptAreaProps) {
  const [railViewport, setRailViewport] = useState<HTMLDivElement | null>(null);
  const setRailViewportRef = useCallback((node: HTMLDivElement | null) => {
    setViewport(node);
    setRailViewport(node);
  }, [setViewport]);
  const { t } = useTranslation("agent");
  const lastBlock = blocks[blocks.length - 1];
  const mountedRail = useMemo<RailItems | null>(
    () =>
      railProp
        ? null
        : buildRailItems(blocks.flatMap((block) => ("trace" in block ? block.trace : [block.message]))),
    [railProp, blocks],
  );
  const rail = railProp ?? mountedRail!;
  const tailOwnsActivity = (() => {
    if (!lastBlock) return false;
    if (!("trace" in lastBlock)) {
      return Boolean(lastBlock.message.compaction?.running);
    }
    const hasTools = lastBlock.trace.some((item) => item.role === "tool");
    if (!hasTools) return false;
    const first = lastBlock.trace[0];
    const hasStreaming = streamingId !== null && lastBlock.trace.some((item) => item.id === streamingId);
    return hasStreaming || (agentWorking && !first.fromHistory);
  })();
  const showTailActivity = Boolean(backgroundWaitLabel) ||
    (agentWorking && !awaitingInput && streamingId === null && !tailOwnsActivity);
  const body = historyLoading ? (
    <TranscriptSkeleton />
  ) : (
    <>
      {hiddenCount > 0 && (
        <div className="flex justify-center pb-2">
          <Button size="xs" variant="outline" onClick={loadEarlier}>
            <ArrowUp />
            {t("transcript.loadEarlier", { count: hiddenCount })}
          </Button>
        </div>
      )}
      {blocks.map((block, blockIndex) => {
        const renderTurnDiffCard = (diff: TurnDiffSummary) => {
          if (display.hide_turn_diffs) return null;
          const open = expandedTurnDiffs?.[diff.turnKey] ?? !display.collapse_turn_diffs;
          return (
            <TurnDiffCard
              key={diff.turnKey}
              diff={diff}
              open={open}
              onToggleTurnDiff={onToggleTurnDiff}
              workspaceRoot={workspaceRoot}
              onOpenFile={onOpenChangedFile}
            />
          );
        };
        const renderTurnMediaStrip = (media: TurnMediaSummary) => {
          if (display.hide_turn_images || !onSelectMedia) return null;
          if (media.surfacedImages.length === 0 && media.viewedImages.length === 0) return null;
          return (
            <TurnMediaStrip
              key={`media:${media.turnKey}`}
              summary={media}
              onSelectImage={onSelectMedia}
              onOpenFile={onOpenChangedFile}
            />
          );
        };
        if (!("trace" in block)) {
          const message = block.message;
          const isRowStreaming = message.id === streamingId;
          const itemEl = (
            <MessageItem
              key={message.id}
              message={message}
              streamingId={isRowStreaming ? streamingId : null}
              backgroundWaitLabel={isRowStreaming ? backgroundWaitLabel : undefined}
              display={display}
              expanded={expanded}
              onToggle={onToggle}
              onCopy={onCopy}
              onBranch={onBranch}
              onFork={onFork}
              rewind={rewind}
              renderHandOff={renderHandOff}
              onOpenForkSource={onOpenForkSource}
              onOpenSkill={onOpenSkill}
            />
          );
          const turnDiff = display.hide_turn_diffs ? undefined : turnDiffs?.get(message.id);
          const media = turnMedia?.get(message.id);
          if (!turnDiff && !media) return itemEl;
          return (
            <Fragment key={message.id}>
              {itemEl}
              {media && renderTurnMediaStrip(media)}
              {turnDiff && renderTurnDiffCard(turnDiff)}
            </Fragment>
          );
        }
        const first = block.trace[0];
        const traceTurnDiffs =
          !display.hide_turn_diffs && turnDiffs && turnDiffs.size > 0
            ? block.trace
              .map((item) => turnDiffs.get(item.id))
              .filter((diff): diff is TurnDiffSummary => diff !== undefined)
            : [];
        const traceTurnMedia =
          turnMedia && turnMedia.size > 0
            ? block.trace
              .map((item) => turnMedia.get(item.id))
              .filter((m): m is TurnMediaSummary => m !== undefined)
            : [];
        const hasTools = block.trace.some((item) => item.role === "tool");
        const isLast = blockIndex === blocks.length - 1;
        const hasStreaming = streamingId !== null && block.trace.some((item) => item.id === streamingId);
        const active = hasTools && isLast && !backgroundWaitLabel && (hasStreaming || (agentWorking && !first.fromHistory));
        const nextBlock = blocks[blockIndex + 1];
        const settledAt =
          hasTools && nextBlock && "message" in nextBlock && nextBlock.message.role === "assistant" && !nextBlock.message.fromHistory
            ? nextBlock.message.time
            : null;
        const blockEl = (
          <TraceBlockView
            key={first.id}
            items={block.trace}
            hasTools={hasTools}
            active={active}
            settledAt={settledAt}
            open={hasTools ? (expandedWork[first.id] ?? false) : false}
            workId={first.id}
            onToggleWork={onToggleWork}
            streamingId={hasStreaming ? streamingId : null}
            backgroundWaitLabel={hasStreaming ? backgroundWaitLabel : undefined}
            display={display}
            expanded={expanded}
            onToggle={onToggle}
            onCopy={onCopy}
            onBranch={onBranch}
            onFork={onFork}
            rewind={rewind}
            renderHandOff={renderHandOff}
            onOpenForkSource={onOpenForkSource}
            onOpenSkill={onOpenSkill}
          />
        );
        if (traceTurnDiffs.length === 0 && traceTurnMedia.length === 0) return blockEl;
        return (
          <Fragment key={first.id}>
            {blockEl}
            {traceTurnMedia.map(renderTurnMediaStrip)}
            {traceTurnDiffs.map(renderTurnDiffCard)}
          </Fragment>
        );
      })}
      {empty && !showTailActivity && (
        <div className="p-6 text-center text-sm text-muted-foreground">{emptyMessage ?? t("transcript.empty")}</div>
      )}
      {showTailActivity && (
        <div
          data-transcript-activity="true"
          aria-live="polite"
          className="flex items-center gap-2 py-1 text-xs text-muted-foreground"
        >
          {backgroundWaitLabel ? (
            <><Clock aria-hidden className="size-3.5 shrink-0" /><span>{backgroundWaitLabel}</span></>
          ) : (
            <><LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />
              <span className="shimmer">{workingLabel || t("work.working")}</span></>
          )}
        </div>
      )}
      {trailing}
    </>
  );

  if (autoHeight) {
    return (
      <div className={cn("min-w-0", className)}>
        <div className={cn("agent-content-width space-y-3 p-3 sm:p-4", contentClassName)}>{body}</div>
      </div>
    );
  }

  return <div className={cn("relative flex min-h-0 flex-1", className)}>
    <ScrollArea viewportRef={setRailViewportRef} className="min-h-0 flex-1" viewportClassName={viewportClassName} contentClassName={cn("agent-content-width space-y-3 p-3 sm:p-4", contentClassName)}>
      {body}
    </ScrollArea>
    {!historyLoading && <TranscriptRail rail={rail} viewport={railViewport} mountedKey={blocks} onReveal={onReveal} />}
    {!atBottom && (
      <button
        type="button"
        aria-label={t("transcript.scrollToBottom")}
        onClick={onScrollToBottom}
        className="absolute right-4 bottom-4 grid size-10 place-items-center rounded-full border bg-popover text-muted-foreground shadow-lg hover:bg-accent hover:text-foreground md:size-8"
      >
        <ArrowDown className="size-4" />
      </button>
    )}
  </div>;
}

/**
 * Self-contained interactive transcript for embedded surfaces such as a wiki
 * agent cell. Reuses the exact same message rows, trace grouping, code copy,
 * citation hover cards and resource link handlers.
 */
export function AgentTranscript({
  focusTurn, renderFooter,
  messages,
  historyLoading,
  streaming,
  backgroundWaitLabel,
  status,
  display,
  onBranch,
  onFork,
  rewind,
  renderHandOff,
  onOpenForkSource,
  onOpenSkill,
  resolveFileLink,
  onFileLinkContextMenu,
  emptyMessage,
  autoHeight,
  className,
  viewportClassName,
  contentClassName,
  workingLabel,
  trailing,
  sessionId,
  workspaceRoot,
  onOpenChangedFile,
}: {
  focusTurn?: { turnId: string; done: () => void };
  renderFooter?: (message: ChatItem) => ReactNode;
  messages: ChatItem[];
  historyLoading: boolean;
  streaming: ChatItem | null;
  backgroundWaitLabel?: string;
  status?: string;
  display: DisplaySettings;
  onBranch?: (role: "user" | "assistant", text: string) => void;
  onFork?: (message: ChatItem) => void;
  rewind?: TranscriptRewind;
  renderHandOff?: (message: ChatItem) => ReactNode;
  onOpenForkSource?: (sessionId: string) => void;
  onOpenSkill?: (name: string, turnId?: string) => void;
  resolveFileLink?: (href: string) => AgentFileLink | undefined;
  onFileLinkContextMenu?: (href: string, anchor: HTMLAnchorElement) => boolean;
  emptyMessage?: ReactNode;
  autoHeight?: boolean;
  className?: string;
  viewportClassName?: string;
  contentClassName?: string;
  workingLabel?: string;
  trailing?: ReactNode;
  sessionId?: string;
  workspaceRoot?: string | null;
  onOpenChangedFile?: (path: string) => void;
}) {
  const { t } = useTranslation("agent");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [expandedWork, setExpandedWork] = useState<Record<number, boolean>>({});
  const [expandedTurnDiffs, setExpandedTurnDiffs] = useState<Record<string, boolean>>({});
  const [atBottom, setAtBottom] = useState(true);
  const prevBlocksRef = useRef<readonly TranscriptBlock[]>([]);
  const transcriptBlocks = useMemo(
    () => groupTraceSteps(messages, prevBlocksRef.current),
    [messages],
  );
  useEffect(() => {
    prevBlocksRef.current = transcriptBlocks;
  }, [transcriptBlocks]);
  const blockCount = transcriptBlocks.length;
  const defaultStart = Math.max(0, blockCount - DEFAULT_WINDOW);
  const [blockWindow, setBlockWindow] = useState(() => ({
    sessionId,
    length: blockCount,
    start: defaultStart,
  }));
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const [transcriptNode, setTranscriptNode] = useState<HTMLDivElement | null>(null);
  const setTranscriptViewport = useCallback((node: HTMLDivElement | null) => {
    transcriptRef.current = node;
    setTranscriptNode(node);
  }, []);
  const atBottomRef = useRef(true);
  const scrollingToBottomRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const windowStartRef = useRef(0);
  const pendingAnchorRef = useRef<{ scrollTop: number; scrollHeight: number } | null>(null);
  const suppressAutoPinRef = useRef(false);
  const suppressAutoPinRafRef = useRef<number | null>(null);
  const prevSessionIdRef = useRef(sessionId);

  const sessionChanged = blockWindow.sessionId !== sessionId;
  const windowStart = sessionChanged
    ? defaultStart
    : blockWindow.length === blockCount
      ? blockWindow.start
      : atBottomRef.current
        ? defaultStart
        : Math.min(blockWindow.start, Math.max(0, blockCount - 1));
  if (sessionChanged || blockWindow.length !== blockCount) {
    setBlockWindow({ sessionId, length: blockCount, start: windowStart });
  }
  windowStartRef.current = windowStart;

  const suppressAutoPinForFrame = useCallback(() => {
    suppressAutoPinRef.current = true;
    if (suppressAutoPinRafRef.current !== null) {
      cancelAnimationFrame(suppressAutoPinRafRef.current);
    }
    suppressAutoPinRafRef.current = requestAnimationFrame(() => {
      suppressAutoPinRafRef.current = null;
      suppressAutoPinRef.current = false;
    });
  }, []);

  useEffect(() => () => {
    if (suppressAutoPinRafRef.current !== null) {
      cancelAnimationFrame(suppressAutoPinRafRef.current);
    }
  }, []);

  const toggleExpand = useCallback((id: number, open: boolean) => {
    if (open) suppressAutoPinForFrame();
    setExpanded((current) => ({ ...current, [id]: open }));
  }, [suppressAutoPinForFrame]);

  const toggleWork = useCallback((id: number, open: boolean) => {
    if (open) suppressAutoPinForFrame();
    setExpandedWork((current) => ({ ...current, [id]: open }));
  }, [suppressAutoPinForFrame]);

  const toggleTurnDiff = useCallback((turnKey: string, open: boolean) => {
    if (open) suppressAutoPinForFrame();
    setExpandedTurnDiffs((current) => ({ ...current, [turnKey]: open }));
  }, [suppressAutoPinForFrame]);

  const copyMessage = useCallback((text: string) => {
    void copyText(text).then((outcome) => {
      const failed = i18next.t("agent:copy.failed", { reason: "" });
      if (outcome.startsWith(failed)) toast.error(outcome);
      else toast.success(outcome);
    });
  }, []);

  const applyWindowStart = useCallback((next: number) => {
    windowStartRef.current = next;
    setBlockWindow({ sessionId, length: blockCount, start: next });
  }, [blockCount, sessionId]);

  const pinToBottom = useCallback((viewport: HTMLDivElement | null) => {
    if (!viewport || viewport.clientHeight <= 0 || pendingAnchorRef.current) return;
    const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    if (viewport.scrollTop < maxTop - 1) {
      viewport.scrollTop = viewport.scrollHeight;
    }
    lastScrollTopRef.current = viewport.scrollTop;
  }, []);

  const loadEarlier = useCallback(() => {
    const viewport = transcriptRef.current;
    const next = Math.max(0, windowStartRef.current - LOAD_CHUNK);
    if (next < windowStartRef.current) {
      atBottomRef.current = false;
      if (viewport) {
        pendingAnchorRef.current = { scrollTop: viewport.scrollTop, scrollHeight: viewport.scrollHeight };
      }
    }
    applyWindowStart(next);
  }, [applyWindowStart]);

  const scrollToBottom = useCallback(() => {
    scrollingToBottomRef.current = true;
    applyWindowStart(defaultStart);
    requestAnimationFrame(() => {
      const viewport = transcriptRef.current;
      if (!viewport || !scrollingToBottomRef.current) return;
      const distanceFromBottom =
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      if (distanceFromBottom <= BOTTOM_SNAP_PX) {
        scrollingToBottomRef.current = false;
        atBottomRef.current = true;
        setAtBottom(true);
        lastScrollTopRef.current = viewport.scrollTop;
        return;
      }
      viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
    });
  }, [applyWindowStart, defaultStart]);

  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    pendingAnchorRef.current = null;
    const viewport = transcriptRef.current;
    if (viewport) {
      viewport.scrollTop = anchor.scrollTop + viewport.scrollHeight - anchor.scrollHeight;
      lastScrollTopRef.current = viewport.scrollTop;
    }
  }, [windowStart]);

  // Reset scroll pin whenever a transcript viewport mounts or switches sessions
  // (load, restore, fork, hand-off, or switching sessions inside a wiki cell).
  useLayoutEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      setExpanded({});
      setExpandedWork({});
      setExpandedTurnDiffs({});
    }
    atBottomRef.current = true;
    scrollingToBottomRef.current = false;
    pendingAnchorRef.current = null;
    suppressAutoPinRef.current = false;
    lastScrollTopRef.current = 0;
    setAtBottom(true);
    pinToBottom(transcriptNode);
  }, [sessionId, transcriptNode, pinToBottom]);

  useLayoutEffect(() => {
    if (atBottomRef.current && !suppressAutoPinRef.current) {
      pinToBottom(transcriptRef.current);
    }
  }, [messages.length, streaming?.text, historyLoading, pinToBottom]);

  useEffect(() => {
    const viewport = transcriptNode;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      if (
        event.deltaY < 0 &&
        viewport.scrollHeight > viewport.clientHeight + 1 &&
        !canScrollUpInside(event.target, viewport)
      ) {
        atBottomRef.current = false;
        scrollingToBottomRef.current = false;
      }
    };
    const onScroll = () => {
      if (viewport.clientHeight <= 0) return;
      const currentTop = viewport.scrollTop;
      const prevTop = lastScrollTopRef.current;
      lastScrollTopRef.current = currentTop;

      const distanceFromBottom = viewport.scrollHeight - currentTop - viewport.clientHeight;
      if (distanceFromBottom <= BOTTOM_SNAP_PX) {
        scrollingToBottomRef.current = false;
        atBottomRef.current = true;
        setAtBottom(true);
        return;
      }

      if (distanceFromBottom < BOTTOM_THRESHOLD_PX) {
        setAtBottom(true);
        if (currentTop < prevTop - 1) {
          atBottomRef.current = false;
          scrollingToBottomRef.current = false;
        } else if (currentTop > prevTop + 1) {
          scrollingToBottomRef.current = false;
          atBottomRef.current = true;
        }
        return;
      }

      if (scrollingToBottomRef.current) {
        return;
      }

      if (atBottomRef.current) {
        if (currentTop < prevTop - 1 || suppressAutoPinRef.current) {
          atBottomRef.current = false;
          setAtBottom(false);
        } else {
          // Content grew or viewport shrank while a programmatic scroll event was queued;
          // stay pinned to the latest message instead of falsely unpinning.
          pinToBottom(viewport);
          return;
        }
      } else {
        setAtBottom(false);
      }

      if (!atBottomRef.current && currentTop <= 32 && windowStartRef.current > 0 && !pendingAnchorRef.current) {
        loadEarlier();
      }
    };
    viewport.addEventListener("wheel", onWheel, { passive: true });
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      viewport.removeEventListener("wheel", onWheel);
      viewport.removeEventListener("scroll", onScroll);
    };
  }, [transcriptNode, loadEarlier, pinToBottom]);

  // Keep the viewport pinned to the latest message as async Markdown (Comark),
  // inline images, visual frames, diffs, and portal/tab layout settle.
  useEffect(() => {
    const viewport = transcriptNode;
    if (!viewport || typeof ResizeObserver === "undefined") return;
    const content =
      viewport.querySelector<HTMLElement>('[data-slot="scroll-area-content"]') ??
      (viewport.firstElementChild instanceof HTMLElement ? viewport.firstElementChild : null);

    const handleResize = () => {
      if (viewport.clientHeight <= 0) return;
      if (suppressAutoPinRef.current) {
        const distanceFromBottom =
          viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
        if (distanceFromBottom >= BOTTOM_THRESHOLD_PX) {
          atBottomRef.current = false;
          setAtBottom(false);
        }
        return;
      }
      if (atBottomRef.current) {
        pinToBottom(viewport);
      } else if (scrollingToBottomRef.current) {
        viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
      } else {
        const distanceFromBottom =
          viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
        if (distanceFromBottom >= BOTTOM_THRESHOLD_PX) {
          setAtBottom(false);
        }
      }
    };

    const observer = new ResizeObserver(handleResize);
    observer.observe(viewport);
    if (content && content !== viewport) {
      observer.observe(content);
    }
    handleResize();

    return () => observer.disconnect();
  }, [transcriptNode, pinToBottom]);

  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const onClick = (event: MouseEvent) => {
      const button = event.target instanceof HTMLElement ? event.target.closest("[data-copy-code]") : null;
      if (!(button instanceof HTMLElement) || !root.contains(button)) return;
      const code = button.closest(".md-code")?.querySelector("pre");
      if (!code) return;
      void navigator.clipboard.writeText(code.textContent ?? "");
      button.textContent = t("transcript.copiedCode");
      window.setTimeout(() => {
        button.textContent = t("transcript.copyCode");
      }, 1400);
    };
    const onContextMenu = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest(".md a[href]") : null;
      if (!(anchor instanceof HTMLAnchorElement) || !root.contains(anchor)) return;
      const href = anchor.dataset.agentFileLink ?? anchor.getAttribute("href") ?? "";
      if (onFileLinkContextMenu?.(href, anchor)) event.preventDefault();
    };
    root.addEventListener("click", onClick);
    root.addEventListener("contextmenu", onContextMenu);
    const detachCitations = attachCitationHoverCards(root);
    return () => {
      root.removeEventListener("click", onClick);
      root.removeEventListener("contextmenu", onContextMenu);
      detachCitations();
    };
  }, [onFileLinkContextMenu, t]);

  const blocks = useMemo(
    () => transcriptBlocks.slice(windowStart, windowStart + MAX_WINDOW),
    [transcriptBlocks, windowStart],
  );

  // Structural projection of `messages` that ignores text growth on the active
  // streaming row: `computeTurnDiffs` only inspects tool calls and turn anchor
  // IDs, so streaming text deltas must never trigger full-history LCS diffs.
  const stableDiffMessagesRef = useRef<{
    nonStreaming: ChatItem[];
    tailSig: string;
    result: ChatItem[];
  } | null>(null);
  const diffMessages = useMemo(() => {
    const streamingId = streaming?.id ?? null;
    const nonStreaming: ChatItem[] = [];
    let tailItem: ChatItem | null = null;
    for (const item of messages) {
      if (streamingId !== null && item.id === streamingId) {
        tailItem = item;
      } else {
        nonStreaming.push(item);
      }
    }
    const tailSig = tailItem
      ? `${tailItem.id}:${tailItem.role}:${tailItem.turnId ?? ""}:${tailItem.kind ?? ""}:${tailItem.toolStatus ?? ""}:${tailItem.text.trim().length > 0 ? 1 : 0}`
      : "";
    const prev = stableDiffMessagesRef.current;
    if (
      prev &&
      prev.tailSig === tailSig &&
      prev.nonStreaming.length === nonStreaming.length &&
      prev.nonStreaming.every((item, idx) => item === nonStreaming[idx])
    ) {
      return prev.result;
    }
    const result = tailItem
      ? [
          ...nonStreaming,
          {
            ...tailItem,
            text: tailItem.text.trim().length > 0 ? "x" : "",
          },
        ]
      : nonStreaming;
    stableDiffMessagesRef.current = { nonStreaming, tailSig, result };
    return result;
  }, [messages, streaming?.id]);

  const turnDiffs = useMemo(
    () => (display.hide_turn_diffs ? undefined : computeTurnDiffs(diffMessages, workspaceRoot)),
    [display.hide_turn_diffs, diffMessages, workspaceRoot],
  );
  const restrictImagesToWorkspace = Boolean(display.restrict_images_to_workspace);
  const resolveSessionImageApiPath = useCallback(
    (rawPath: string, version?: string): string | null => {
      if (!sessionId || !rawPath.trim()) return null;
      const params = new URLSearchParams({ path: rawPath.trim() });
      const effectiveVersion = restrictImagesToWorkspace
        ? `${version ?? ""}:ws`
        : version;
      if (effectiveVersion) params.set("v", effectiveVersion);
      return `/acp/sessions/${encodeURIComponent(sessionId)}/image?${params.toString()}`;
    },
    [sessionId, restrictImagesToWorkspace],
  );
  const resolveSessionImageUrl = useCallback(
    (rawPath: string, version?: string): string | null => {
      const apiPath = resolveSessionImageApiPath(rawPath, version);
      return apiPath ? webApiPath(apiPath) : null;
    },
    [resolveSessionImageApiPath],
  );
  const enableLocalMarkdownImages = !display.disable_markdown_local_images;
  const autoPreviewImageLinks = !display.disable_image_link_previews;
  const enableInlineVisuals = !display.disable_inline_visuals;

  // Only re-scan turn media during streaming if the streaming assistant message
  // actually adds/changes Markdown image links — avoids full-history regex scans
  // on every streaming frame.
  const streamingImageSig = useMemo(() => {
    if (!streaming || streaming.role !== "assistant" || !streaming.text.includes("](")) {
      return "";
    }
    const targets = extractMarkdownImageTargets(streaming.text, {
      includeImageLinks: autoPreviewImageLinks && enableLocalMarkdownImages,
    });
    return targets.map((target) => `${target.autoFromLink ? "L" : "I"}:${target.src}`).join("\n");
  }, [streaming, autoPreviewImageLinks, enableLocalMarkdownImages]);

  const stableMediaMessagesRef = useRef<{
    diffMessages: ChatItem[];
    streamingImageSig: string;
    result: ChatItem[];
  } | null>(null);
  const mediaMessages = useMemo(() => {
    const prev = stableMediaMessagesRef.current;
    if (
      prev &&
      prev.diffMessages === diffMessages &&
      prev.streamingImageSig === streamingImageSig
    ) {
      return prev.result;
    }
    const result = streamingImageSig ? messages : diffMessages;
    stableMediaMessagesRef.current = { diffMessages, streamingImageSig, result };
    return result;
  }, [diffMessages, streamingImageSig, messages]);

  const turnMedia = useMemo(
    () =>
      computeTurnMedia(mediaMessages, {
        workspaceRoot: workspaceRoot ?? undefined,
        resolveLocalImageSrc: resolveSessionImageApiPath,
        includeWorkspaceDiskImages: !display.hide_workspace_disk_images,
        includeViewedImages: !display.hide_viewed_images,
        enableLocalMarkdownImages,
        autoPreviewImageLinks,
      }),
    [
      mediaMessages,
      workspaceRoot,
      resolveSessionImageApiPath,
      display.hide_workspace_disk_images,
      display.hide_viewed_images,
      enableLocalMarkdownImages,
      autoPreviewImageLinks,
    ],
  );
  const turnMediaRef = useRef(turnMedia);
  turnMediaRef.current = turnMedia;
  const [lightbox, setLightbox] = useState<{ images: ChatImageRef[]; index: number } | null>(null);
  const handleSelectMedia = useCallback((images: ChatImageRef[], index: number) => {
    if (images.length === 0) return;
    setLightbox({ images, index });
  }, []);
  const handleOpenInlineImage = useCallback<NonNullable<AgentMediaContextValue["onOpenImage"]>>(
    (target) => {
      const currentTurnMedia = turnMediaRef.current;
      const key = buildMediaKey(
        { path: target.path, src: target.src },
        workspaceRoot ?? undefined,
      );
      if (target.turnId) {
        for (const summary of currentTurnMedia.values()) {
          if (summary.turnKey !== target.turnId) continue;
          const idx = summary.allTurnImages.findIndex((img) => img.key === key);
          if (idx >= 0) {
            setLightbox({ images: summary.allTurnImages, index: idx });
            return;
          }
        }
      }
      for (const summary of currentTurnMedia.values()) {
        const idx = summary.allTurnImages.findIndex((img) => img.key === key);
        if (idx >= 0) {
          setLightbox({ images: summary.allTurnImages, index: idx });
          return;
        }
      }
      setLightbox({
        images: [
          {
            key: key || `url:${target.src}`,
            src: target.src,
            path: target.path,
            alt: target.alt,
            origin: "markdown",
          },
        ],
        index: 0,
      });
    },
    [workspaceRoot],
  );
  const mediaContext = useMemo<AgentMediaContextValue>(
    () => ({
      sessionId,
      resolveImageUrl: resolveSessionImageUrl,
      enableLocalImages: enableLocalMarkdownImages,
      enableImageLinkPreviews: autoPreviewImageLinks,
      enableInlineVisuals,
      onOpenImage: handleOpenInlineImage,
      onOpenFile: onOpenChangedFile,
    }),
    [
      sessionId,
      resolveSessionImageUrl,
      enableLocalMarkdownImages,
      autoPreviewImageLinks,
      enableInlineVisuals,
      handleOpenInlineImage,
      onOpenChangedFile,
    ],
  );
  const rail = useRailItems(messages);
  /** Mounts a message the window left out, with a little context above it. */
  const revealMessage = useCallback((id: number) => {
    const index = transcriptBlocks.findIndex((block) =>
      "message" in block && block.message.id === id,
    );
    if (index < 0) return;
    if (index >= windowStartRef.current && index < windowStartRef.current + MAX_WINDOW) return;
    atBottomRef.current = false;
    scrollingToBottomRef.current = false;
    setAtBottom(false);
    applyWindowStart(Math.max(0, index - 10));
  }, [applyWindowStart, transcriptBlocks]);
  useLayoutEffect(() => {
    if (!focusTurn || !transcriptNode || historyLoading) return;
    const message = messages.find(m => m.turnId === focusTurn.turnId && m.role === "user");
    if (!message) return;
    atBottomRef.current = false;
    scrollingToBottomRef.current = false;
    pendingAnchorRef.current = null;
    setAtBottom(false);
    const node = transcriptNode.querySelector<HTMLElement>("[" + MESSAGE_ATTR + '="' + message.id + '"]');
    if (!node) {
      revealMessage(message.id);
      return;
    }
    const frame = requestAnimationFrame(() => {
      scrollToMessageRow(transcriptNode, node);
      node.animate?.([{ backgroundColor: "var(--accent)" }, { backgroundColor: "transparent" }], 1300);
      focusTurn.done();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusTurn, messages, transcriptNode, historyLoading, revealMessage, windowStart]);
  const running = statusLabel(status);

  return (
    <div ref={containerRef} className={cn("flex min-h-0 flex-1 flex-col", className)}>
      <AgentMediaContext.Provider value={mediaContext}>
        <AgentFileLinks.Provider value={resolveFileLink}>
          <TurnFooter.Provider value={renderFooter}>
          <TranscriptArea
            historyLoading={historyLoading}
            hiddenCount={windowStart}
            blocks={blocks}
            streamingId={streaming?.id ?? null}
            backgroundWaitLabel={backgroundWaitLabel}
            agentWorking={!backgroundWaitLabel && isAgentWorkingStatus(running)}
            awaitingInput={running.includes("waiting")}
            display={display}
            expanded={expanded}
            onToggle={toggleExpand}
            expandedWork={expandedWork}
            onToggleWork={toggleWork}
            onCopy={copyMessage}
            onBranch={onBranch}
            onFork={onFork}
            rewind={rewind}
            renderHandOff={renderHandOff}
            onOpenForkSource={onOpenForkSource}
            onOpenSkill={onOpenSkill}
            empty={!messages.length && !streaming}
            emptyMessage={emptyMessage}
            loadEarlier={loadEarlier}
            atBottom={atBottom}
            onScrollToBottom={scrollToBottom}
            setViewport={setTranscriptViewport}
            rail={autoHeight ? undefined : rail}
            onReveal={autoHeight ? undefined : revealMessage}
            autoHeight={autoHeight}
            viewportClassName={viewportClassName}
            contentClassName={contentClassName}
            workingLabel={workingLabel}
            trailing={trailing}
            turnDiffs={turnDiffs}
            turnMedia={turnMedia}
            onSelectMedia={handleSelectMedia}
            expandedTurnDiffs={expandedTurnDiffs}
            onToggleTurnDiff={toggleTurnDiff}
            workspaceRoot={workspaceRoot}
            onOpenChangedFile={onOpenChangedFile}
          />
          </TurnFooter.Provider>
          {lightbox && (
            <TurnImageLightbox
              images={lightbox.images}
              index={lightbox.index}
              onIndexChange={(next) =>
                setLightbox((prev) => (prev ? { ...prev, index: next } : null))
              }
              onClose={() => setLightbox(null)}
              onOpenFile={onOpenChangedFile}
            />
          )}
        </AgentFileLinks.Provider>
      </AgentMediaContext.Provider>
    </div>
  );
}
