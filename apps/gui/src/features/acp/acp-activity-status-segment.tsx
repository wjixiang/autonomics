/**
 * Global Agent Activity Tray in the workbench StatusBar (Option A):
 * keeps peripheral awareness of all background ACP sessions across Reader,
 * Bibliography, and Wiki views, with live progress summaries, quiet/stall
 * detection, persistent unread completions, and inline permission/question
 * resolution without switching away from the active editor.
 */

import { useEffect, useMemo, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  Activity,
  AlertCircle,
  Check,
  CheckCheck,
  CheckCircle2,
  Clock,
  ExternalLink,
  ListChecks,
  LoaderCircle,
  MessageCircleQuestion,
  RefreshCw,
  ShieldAlert,
  Square,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { useActiveEditorContext } from "@/app/workbench/active-editor-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { leafName } from "@/features/agent";
import { cn } from "@/lib/utils";
import { AcpAgentIcon, resolveHarnessIconProps } from "./acp-agent-icon";
import { stopAcpSession } from "./acp-api";
import { reportAcpSessionError } from "./acp-inspector";
import { AcpPermissionGate } from "./acp-permission-gate";
import { AcpQuestionCard } from "./acp-question-card";
import {
  ensureAcpLoaded,
  getAcpLiveActivity,
  getAcpSessionPendingPermissions,
  isAcpSessionWorking,
  loadAcpSessionDetail,
  markAcpSessionRead,
  markAllAcpSessionsRead,
  openAcpSessionTab,
  refreshAcpOverview,
  subscribeAcpActivityTrayOpen,
  useAcpSelector,
  useAcpState,
  type AcpUnreadCompletion,
} from "./acp-store";
import type { SessionSummary } from "./acp-types";

/** Threshold after which a running session without new events is flagged quiet. */
const QUIET_THRESHOLD_MS = 90_000;

function formatDurationCompact(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return sec > 0 ? `${totalMin}m ${sec}s` : `${totalMin}m`;
  const hrs = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return min > 0 ? `${hrs}h ${min}m` : `${hrs}h`;
}

function formatRelativeRecency(
  timestampMs: number | null | undefined,
  nowMs: number,
  t: TFunction<"acp">,
): { label: string; quiet: boolean } | null {
  if (!timestampMs || timestampMs <= 0) return null;
  const diff = Math.max(0, nowMs - timestampMs);
  if (diff < 8_000) {
    return { label: t("activity.justNow"), quiet: false };
  }
  const dur = formatDurationCompact(diff);
  if (diff >= QUIET_THRESHOLD_MS) {
    return { label: t("activity.quietFor", { duration: dur }), quiet: true };
  }
  return { label: t("activity.activeAgo", { duration: dur }), quiet: false };
}

function toolStatusTone(status: string | null | undefined): string {
  const normalized = (status ?? "").toLowerCase();
  if (normalized === "failed" || normalized === "error") {
    return "text-destructive";
  }
  if (normalized === "completed" || normalized === "done") {
    return "text-emerald-600 dark:text-emerald-400";
  }
  return "text-primary";
}

function AttentionSessionCard({
  session,
  nowMs,
  onOpenSession,
}: {
  session: SessionSummary;
  nowMs: number;
  onOpenSession: (session: SessionSummary) => void;
}) {
  const { t } = useTranslation("acp");
  const acp = useAcpState();
  const requests = getAcpSessionPendingPermissions(acp, session.id);
  const loadingDetail = acp.detailLoading[session.id] ?? false;

  useEffect(() => {
    if (requests.length === 0 && !acp.details[session.id] && !loadingDetail) {
      void loadAcpSessionDetail(session.id);
    }
  }, [requests.length, acp.details, loadingDetail, session.id]);

  const waitingSince =
    requests[0]?.created_at ??
    session.activity?.last_activity_at ??
    session.updated_at;
  const waitDuration =
    waitingSince > 0 ? formatDurationCompact(Math.max(0, nowMs - waitingSince)) : null;

  return (
    <div
      data-acp-activity-card={session.id}
      data-acp-activity-group="attention"
      className="flex flex-col gap-2 rounded-lg border border-amber-500/35 bg-amber-500/[0.04] p-2.5"
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0">
          <AcpAgentIcon
            {...resolveHarnessIconProps(session, acp.harnesses)}
            variant="inline"
            size={14}
          />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:underline"
              onClick={() => onOpenSession(session)}
            >
              {session.title}
            </button>
            {waitDuration && (
              <span className="shrink-0 text-[10px] tabular-nums text-amber-700 dark:text-amber-300">
                {t("activity.waitingFor", { duration: waitDuration })}
              </span>
            )}
          </div>
          <div className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground">
            <span className="truncate">{session.harness_name}</span>
            {session.cwd && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{leafName(session.cwd) || session.cwd}</span>
              </>
            )}
          </div>
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t("activity.openSession")}
          title={t("activity.openSession")}
          onClick={() => onOpenSession(session)}
        >
          <ExternalLink className="size-3.5" />
        </Button>
      </div>

      {requests.length > 0 ? (
        <div className="flex flex-col gap-2">
          {requests.map((perm, idx) =>
            perm.question ? (
              <AcpQuestionCard key={perm.request_id} request={perm} />
            ) : (
              <AcpPermissionGate
                key={perm.request_id}
                permission={perm}
                sessionId={session.id}
                queueIndex={idx}
                queueTotal={requests.length}
                onResolved={() => void refreshAcpOverview({ silent: true })}
              />
            ),
          )}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/80 px-2.5 py-2 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">
            {session.activity?.pending_attention_title ??
              (loadingDetail
                ? t("activity.loadingAttention")
                : t("status.waiting_permission"))}
          </span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => onOpenSession(session)}
          >
            {t("activity.openSession")}
          </Button>
        </div>
      )}
    </div>
  );
}

function RunningSessionCard({
  session,
  nowMs,
  onOpenSession,
  onStopSession,
}: {
  session: SessionSummary;
  nowMs: number;
  onOpenSession: (session: SessionSummary) => void;
  onStopSession: (session: SessionSummary) => void;
}) {
  const { t } = useTranslation("acp");
  const harnesses = useAcpSelector((snap) => snap.harnesses);
  const [stopping, setStopping] = useState(false);
  const activity = session.activity;
  const liveAct = getAcpLiveActivity(session.id);
  const startedAt =
    activity?.turn_started_at ??
    liveAct?.turn_started_at ??
    session.updated_at;
  const elapsed =
    startedAt && startedAt > 0
      ? formatDurationCompact(Math.max(0, nowMs - startedAt))
      : null;
  const lastActivityAt = Math.max(
    activity?.last_activity_at ?? 0,
    liveAct?.last_activity_at ?? 0,
  ) || session.updated_at;
  const recency = formatRelativeRecency(
    lastActivityAt,
    nowMs,
    t,
  );
  const livePreview = liveAct?.last_message_preview ?? activity?.last_message_preview;
  const planTotal = activity?.plan_total ?? 0;
  const planDone = activity?.plan_completed ?? 0;
  const planPct = planTotal > 0 ? Math.min(100, Math.round((planDone / planTotal) * 100)) : 0;

  return (
    <div
      data-acp-activity-card={session.id}
      data-acp-activity-group="running"
      className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-card/70 p-2.5 transition-colors hover:border-border"
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0 text-primary">
          <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <AcpAgentIcon
              {...resolveHarnessIconProps(session, harnesses)}
              variant="inline"
              size={13}
            />
            <button
              type="button"
              className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:underline"
              onClick={() => onOpenSession(session)}
            >
              {session.title}
            </button>
            {elapsed && (
              <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                {elapsed}
              </span>
            )}
          </div>
          <div className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground">
            <span className="truncate">{session.harness_name}</span>
            {session.cwd && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{leafName(session.cwd) || session.cwd}</span>
              </>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={t("activity.openSession")}
            title={t("activity.openSession")}
            onClick={() => onOpenSession(session)}
          >
            <ExternalLink className="size-3.5" />
          </Button>
          {session.live && (
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={stopping}
              aria-label={t("sidebar.stopProcess")}
              title={t("sidebar.stopProcess")}
              onClick={() => {
                setStopping(true);
                onStopSession(session);
                window.setTimeout(() => setStopping(false), 1200);
              }}
            >
              <Square className="size-3 text-muted-foreground hover:text-destructive" />
            </Button>
          )}
        </div>
      </div>

      {planTotal > 0 && (
        <div className="flex flex-col gap-1 pl-5">
          <div className="flex items-center gap-2 text-[11px]">
            <ListChecks className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-foreground/90">
              {activity?.current_step ?? t("activity.planProgress", { done: planDone, total: planTotal })}
            </span>
            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
              {planDone}/{planTotal}
            </span>
          </div>
          <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-300"
              style={{ width: `${planPct}%` }}
            />
          </div>
        </div>
      )}

      {activity?.last_tool_title ? (
        <div className="flex items-center gap-1.5 pl-5 text-[11px] text-muted-foreground">
          <Wrench className={cn("size-3 shrink-0", toolStatusTone(activity.last_tool_status))} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate font-mono text-[10.5px]">
            {activity.last_tool_title}
          </span>
        </div>
      ) : livePreview ? (
        <p className="line-clamp-2 pl-5 text-[11px] leading-snug text-muted-foreground">
          {livePreview}
        </p>
      ) : (
        <p className="pl-5 text-[11px] text-muted-foreground/80">
          {t("activity.workingFallback")}
        </p>
      )}

      {recency && (
        <div className="flex items-center justify-end gap-1 pl-5 text-[10px] tabular-nums">
          {recency.quiet && (
            <Clock className="size-3 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          )}
          <span
            className={cn(
              recency.quiet
                ? "font-medium text-amber-700 dark:text-amber-300"
                : "text-muted-foreground/75",
            )}
          >
            {recency.label}
          </span>
        </div>
      )}
    </div>
  );
}

function UnreadCompletionCard({
  session,
  unread,
  nowMs,
  onOpenSession,
  onDismiss,
}: {
  session: SessionSummary;
  unread: AcpUnreadCompletion;
  nowMs: number;
  onOpenSession: (session: SessionSummary) => void;
  onDismiss: (sessionId: string) => void;
}) {
  const { t } = useTranslation("acp");
  const acp = useAcpState();
  const ago = formatDurationCompact(Math.max(0, nowMs - unread.finishedAt));
  const duration = unread.durationMs ? formatDurationCompact(unread.durationMs) : null;
  const snippet = unread.failed
    ? unread.error || session.last_error
    : unread.preview || session.activity?.last_message_preview;

  return (
    <div
      data-acp-activity-card={session.id}
      data-acp-activity-group="unread"
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border p-2.5 transition-colors",
        unread.failed
          ? "border-destructive/35 bg-destructive/[0.04]"
          : "border-emerald-500/30 bg-emerald-500/[0.04]",
      )}
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0">
          {unread.failed ? (
            <AlertCircle className="size-3.5 text-destructive" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <AcpAgentIcon
              {...resolveHarnessIconProps(session, acp.harnesses)}
              variant="inline"
              size={13}
            />
            <button
              type="button"
              className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:underline"
              onClick={() => onOpenSession(session)}
            >
              {session.title}
            </button>
            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
              {t("activity.finishedAgo", { duration: ago })}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground">
            <span className="truncate">{session.harness_name}</span>
            {duration && (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{t("activity.tookDuration", { duration })}</span>
              </>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={t("activity.markRead")}
            title={t("activity.markRead")}
            onClick={() => onDismiss(session.id)}
          >
            <Check className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={t("activity.openSession")}
            title={t("activity.openSession")}
            onClick={() => onOpenSession(session)}
          >
            <ExternalLink className="size-3.5" />
          </Button>
        </div>
      </div>

      {snippet && (
        <p
          className={cn(
            "line-clamp-2 pl-5 text-[11px] leading-snug",
            unread.failed ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {snippet}
        </p>
      )}
    </div>
  );
}

export function AcpActivityStatusSegment() {
  const { t } = useTranslation("acp");
  const acp = useAcpState();
  const { editor } = useActiveEditorContext();
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    ensureAcpLoaded();
  }, []);

  useEffect(() => {
    return subscribeAcpActivityTrayOpen(() => setOpen(true));
  }, []);

  // Focusing an open ACP session tab automatically marks any unread completion read.
  const activeAcpSessionId =
    editor?.kind === "acp-session" ? String(editor.params.sessionId ?? "") || null : null;
  useEffect(() => {
    if (activeAcpSessionId) {
      markAcpSessionRead(activeAcpSessionId);
    }
  }, [activeAcpSessionId]);

  const {
    attentionSessions,
    runningSessions,
    unreadItems,
    recentSessions,
    hasUnreadFailure,
    allAttentionAreQuestions,
  } = useMemo(() => {
    const visible = acp.sessions.filter((s) => !s.archived);
    const attention: SessionSummary[] = [];
    const running: SessionSummary[] = [];
    const attentionIds = new Set<string>();
    const runningIds = new Set<string>();

    for (const session of visible) {
      if (session.pending_permissions_count > 0 || session.status === "waiting_permission") {
        attention.push(session);
        attentionIds.add(session.id);
        continue;
      }
      const working = isAcpSessionWorking(session.status, {
        streaming: Boolean(acp.streaming[session.id]),
        sending: Boolean(
          acp.pendingPrompts[session.id]?.some((item) => item.status === "sending"),
        ),
      });
      if (working) {
        running.push(session);
        runningIds.add(session.id);
      }
    }

    const sessionById = new Map(visible.map((s) => [s.id, s]));
    const unread: Array<{ session: SessionSummary; unread: AcpUnreadCompletion }> = [];
    const unreadIds = new Set<string>();
    let unreadFailure = false;
    for (const entry of Object.values(acp.unreadCompletions)) {
      if (attentionIds.has(entry.sessionId) || runningIds.has(entry.sessionId)) continue;
      const session = sessionById.get(entry.sessionId);
      if (!session) continue;
      unread.push({ session, unread: entry });
      unreadIds.add(session.id);
      if (entry.failed) unreadFailure = true;
    }
    unread.sort((a, b) => b.unread.finishedAt - a.unread.finishedAt);

    const recent = visible
      .filter(
        (s) => !attentionIds.has(s.id) && !runningIds.has(s.id) && !unreadIds.has(s.id),
      )
      .slice(0, 4);

    const allQuestions =
      attention.length > 0 &&
      attention.every((s) => {
        const pending = getAcpSessionPendingPermissions(acp, s.id);
        if (pending.length > 0) return pending.every((p) => Boolean(p.question));
        return (
          s.pending_permissions_count > 0 &&
          (s.activity?.pending_question_count ?? 0) >= s.pending_permissions_count
        );
      });

    return {
      attentionSessions: attention,
      runningSessions: running,
      unreadItems: unread,
      recentSessions: recent,
      hasUnreadFailure: unreadFailure,
      allAttentionAreQuestions: allQuestions,
    };
  }, [acp]);

  const hasActiveOrUnread =
    attentionSessions.length > 0 || runningSessions.length > 0 || unreadItems.length > 0;

  // Refresh relative timers only while the popover is open and showing live/recent items.
  useEffect(() => {
    if (!open || !hasActiveOrUnread) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, hasActiveOrUnread]);

  const handleOpenSession = (session: SessionSummary) => {
    openAcpSessionTab(session.id, session.title, { fromActivity: true });
    setOpen(false);
  };

  const handleStopSession = (session: SessionSummary) => {
    void stopAcpSession(session.id)
      .then(() => refreshAcpOverview({ silent: true }))
      .catch((cause) => reportAcpSessionError(session.id, cause));
  };

  const AttentionIcon = allAttentionAreQuestions ? MessageCircleQuestion : ShieldAlert;

  const triggerLabel = hasActiveOrUnread
    ? [
        attentionSessions.length > 0
          ? t("activity.chipAttention", { count: attentionSessions.length })
          : null,
        runningSessions.length > 0
          ? t("activity.chipRunning", { count: runningSessions.length })
          : null,
        unreadItems.length > 0
          ? t("activity.chipDone", { count: unreadItems.length })
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : t("activity.title");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="acp-activity-trigger"
            data-has-attention={attentionSessions.length > 0 ? "true" : undefined}
            data-running-count={runningSessions.length}
            data-unread-count={unreadItems.length}
            aria-label={triggerLabel}
            title={triggerLabel}
            className={cn(
              "inline-flex h-5 shrink-0 items-center gap-1.5 rounded px-1.5 text-[11px] tabular-nums outline-hidden transition-colors focus-visible:ring-1 focus-visible:ring-ring",
              "data-open:bg-sidebar-accent data-open:text-sidebar-foreground",
              attentionSessions.length > 0
                ? "bg-amber-500/15 font-medium text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
                : runningSessions.length > 0 || unreadItems.length > 0
                  ? "text-sidebar-foreground hover:bg-sidebar-accent"
                  : "text-sidebar-foreground/75 hover:bg-sidebar-accent hover:text-sidebar-foreground",
            )}
          />
        }
      >
        {!hasActiveOrUnread ? (
          <>
            <Activity className="size-3" aria-hidden="true" />
            <span>{t("activity.idleChip")}</span>
          </>
        ) : (
          <>
            {attentionSessions.length > 0 && (
              <span className="inline-flex items-center gap-0.5 text-amber-700 dark:text-amber-300">
                <AttentionIcon className="size-3 shrink-0" aria-hidden="true" />
                <span>{t("activity.chipAttention", { count: attentionSessions.length })}</span>
              </span>
            )}
            {runningSessions.length > 0 && (
              <span className="inline-flex items-center gap-1 text-primary">
                <LoaderCircle
                  className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span>{t("activity.chipRunning", { count: runningSessions.length })}</span>
              </span>
            )}
            {unreadItems.length > 0 && (
              <span
                className={cn(
                  "inline-flex items-center gap-0.5",
                  hasUnreadFailure
                    ? "text-destructive"
                    : "text-emerald-600 dark:text-emerald-400",
                )}
              >
                {hasUnreadFailure ? (
                  <AlertCircle className="size-3 shrink-0" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="size-3 shrink-0" aria-hidden="true" />
                )}
                <span>{t("activity.chipDone", { count: unreadItems.length })}</span>
              </span>
            )}
          </>
        )}
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        data-testid="acp-activity-popover"
        className="flex max-h-[min(74dvh,var(--available-height))] w-[460px] max-w-[calc(100vw-24px)] flex-col gap-0 overflow-hidden p-0"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <PopoverTitle className="truncate text-xs font-semibold">
              {t("activity.title")}
            </PopoverTitle>
            {runningSessions.length > 0 && (
              <Badge variant="secondary" className="h-4 px-1.5 text-[10px] tabular-nums">
                {t("activity.chipRunning", { count: runningSessions.length })}
              </Badge>
            )}
            {attentionSessions.length > 0 && (
              <Badge
                variant="outline"
                className="h-4 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] tabular-nums text-amber-700 dark:text-amber-300"
              >
                {t("activity.chipAttention", { count: attentionSessions.length })}
              </Badge>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {unreadItems.length > 0 && (
              <Button
                size="xs"
                variant="ghost"
                className="h-6 gap-1 px-1.5 text-[11px]"
                onClick={() => markAllAcpSessionsRead()}
              >
                <CheckCheck className="size-3" />
                {t("activity.markAllRead")}
              </Button>
            )}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("sidebar.refresh")}
              title={t("sidebar.refresh")}
              onClick={() => void refreshAcpOverview()}
            >
              <RefreshCw className={cn("size-3", acp.loading && "animate-spin")} />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("activity.close")}
              onClick={() => setOpen(false)}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>

        {/* Body */}
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-3 p-3">
            {attentionSessions.length > 0 && (
              <section aria-label={t("activity.sections.attention")} className="flex flex-col gap-2">
                <h3 className="px-0.5 text-[11px] font-medium uppercase tracking-wide text-amber-700 dark:text-amber-300">
                  {t("activity.sections.attention")} ({attentionSessions.length})
                </h3>
                {attentionSessions.map((session) => (
                  <AttentionSessionCard
                    key={session.id}
                    session={session}
                    nowMs={nowMs}
                    onOpenSession={handleOpenSession}
                  />
                ))}
              </section>
            )}

            {runningSessions.length > 0 && (
              <section aria-label={t("activity.sections.running")} className="flex flex-col gap-2">
                <h3 className="px-0.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t("activity.sections.running")} ({runningSessions.length})
                </h3>
                {runningSessions.map((session) => (
                  <RunningSessionCard
                    key={session.id}
                    session={session}
                    nowMs={nowMs}
                    onOpenSession={handleOpenSession}
                    onStopSession={handleStopSession}
                  />
                ))}
              </section>
            )}

            {unreadItems.length > 0 && (
              <section aria-label={t("activity.sections.completed")} className="flex flex-col gap-2">
                <h3 className="px-0.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t("activity.sections.completed")} ({unreadItems.length})
                </h3>
                {unreadItems.map(({ session, unread }) => (
                  <UnreadCompletionCard
                    key={session.id}
                    session={session}
                    unread={unread}
                    nowMs={nowMs}
                    onOpenSession={handleOpenSession}
                    onDismiss={markAcpSessionRead}
                  />
                ))}
              </section>
            )}

            {!hasActiveOrUnread && (
              <div className="flex flex-col items-center gap-1.5 rounded-lg border border-dashed px-4 py-5 text-center">
                <Terminal className="size-5 text-muted-foreground/70" aria-hidden="true" />
                <p className="text-xs font-medium text-foreground">{t("activity.emptyTitle")}</p>
                <p className="text-[11px] text-muted-foreground">{t("activity.emptyDesc")}</p>
              </div>
            )}

            {recentSessions.length > 0 && (
              <section aria-label={t("activity.sections.recent")} className="flex flex-col gap-1">
                <h3 className="px-0.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t("activity.sections.recent")}
                </h3>
                <div className="flex flex-col gap-0.5">
                  {recentSessions.map((session) => (
                    <button
                      key={session.id}
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      onClick={() => handleOpenSession(session)}
                    >
                      <AcpAgentIcon
                        {...resolveHarnessIconProps(session, acp.harnesses)}
                        variant="inline"
                        size={13}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">
                        {session.title}
                      </span>
                      <span className="shrink-0 text-[10px] text-muted-foreground/80">
                        {t(`status.${session.status}`)}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
}
