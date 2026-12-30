/**
 * Independent client store for the external ACP subsystem.
 *
 * Uses `useSyncExternalStore` so the sidebar, harness config tab, session tabs,
 * and activity-bar approval badge all stay synchronized with gateway REST calls
 * and live SSE `acp` frames — completely separate from internal agent runtime state.
 */

import { notifyTaskTurn } from "@/features/control-plane";
import { playAgentSound } from "@/lib/agent-sound";
import type { PromptFileMention } from "@/types";
import { useCallback, useRef, useSyncExternalStore } from "react";
import i18next from "i18next";
import { toast, toastCardAction } from "@/components/ui/sonner";
import {
  deleteAcpQueuedPromptApi,
  fetchAcpAccountUsage,
  fetchAcpHarnesses,
  fetchAcpPresets,
  fetchAcpSession,
  fetchAcpSessionCommands,
  fetchAcpSessionDistillations,
  fetchAcpSessions,
  fetchRuntimeAcpConfig,
  reorderAcpQueuedPromptsApi,
  sendAcpPrompt,
  steerAcpQueuedPromptApi,
  updateAcpQueuedPromptApi,
  updateAcpUsagePreferences,
  updateRuntimeAcpConfig,
} from "./acp-api";
import { applyAcpWorkspaceEvent, refreshAcpWorkspaces } from "./acp-workspace-store";
import type {
  AccountUsagePreferences,
  AcpGatewayEvent,
  AvailableCommand,
  HarnessConfig,
  AccountUsageState,
  HarnessPreset,
  PendingPermission,
  LspAccess,
  PermissionMode,
  PlanEntry,
  PromptTaskOptions,
  QueuedPrompt,
  SessionActivitySummary,
  SessionDetail,
  SessionStatus,
  SessionSummary,
  UpdateUsagePreferencesRequest,
  UsageProviderId,
  WikiDistillationRecord,
  AcpPromptAttachment,
  AcpPromptReceipt,
} from "./acp-types";

export type AcpStreamingBuffer = {
  turnId: string;
  text: string;
  thought: string;
  startedAt: number;
};

export type AcpLocalError = {
  id: number;
  message: string;
  time: number;
  afterSeq: number;
};

export type AcpPendingPrompt = {
  localId: string;
  text: string;
  status: "sending" | "queued";
  turnId?: string;
  scheduledAt?: number;
};

export type AcpUnreadCompletion = {
  sessionId: string;
  turnId: string;
  finishedAt: number;
  durationMs?: number;
  failed: boolean;
  error?: string | null;
  preview?: string | null;
};

export type AcpStoreState = {
  turnFocus?: { sessionId: string; turnId: string };
  revisionFocus?: { sessionId: string; runId: string };
  revision: number;
  mcpRevision: number;
  skillsRevision: number;
  distillationsRevision: number;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  presets: HarnessPreset[];
  harnesses: HarnessConfig[];
  lspAccess: LspAccess;
  defaultHarnessId: string;
  defaultPermissionMode: PermissionMode;
  archivesLoaded: boolean;
  sessions: SessionSummary[];
  details: Record<string, SessionDetail>;
  detailLoading: Record<string, boolean>;
  distillations: Record<string, WikiDistillationRecord[]>;
  streaming: Record<string, AcpStreamingBuffer>;
  localErrors: Record<string, AcpLocalError[]>;
  pendingPrompts: Record<string, AcpPendingPrompt[]>;
  /** Live pending permissions/questions cached even before SessionDetail is loaded. */
  pendingPermissions: Record<string, PendingPermission[]>;
  /** Background turns that finished while the user was viewing another tab. */
  unreadCompletions: Record<string, AcpUnreadCompletion>;
  /** Quota of the external harness accounts on this machine; `null` until read. */
  accountUsage: AccountUsageState | null;
};

let state: AcpStoreState = {
  revision: 0,
  mcpRevision: 0,
  skillsRevision: 0,
  distillationsRevision: 0,
  loaded: false,
  loading: false,
  error: null,
  presets: [],
  harnesses: [],
  lspAccess: "editor",
  defaultHarnessId: "",
  defaultPermissionMode: "ask",
  archivesLoaded: false,
  sessions: [],
  details: {},
  detailLoading: {},
  distillations: {},
  streaming: {},
  localErrors: {},
  pendingPrompts: {},
  pendingPermissions: {},
  unreadCompletions: {},
  accountUsage: null,
};

let nextLocalErrorId = -1000;
let nextPendingPromptSeq = 1;
const promptSendChains = new Map<string, Promise<unknown>>();
let peakConcurrentRuns = 0;

type PendingTurnCompletion = {
  turnId: string;
  stopReason: string;
  error?: string | null;
};

const pendingTurnCompletions = new Map<string, PendingTurnCompletion>();
const notifiedTurnIds = new Set<string>();
const notifiedPermissionIds = new Set<string>();
const MAX_NOTIFIED_TURN_IDS = 200;

/** Ephemeral live activity updated on streaming chunks without cloning
 *  `state.sessions` or notifying global subscribers on every token. */
type LiveStreamActivity = {
  turn_started_at: number;
  last_activity_at: number;
  last_message_preview: string | null;
};
const liveStreamActivity = new Map<string, LiveStreamActivity>();

export function getAcpLiveActivity(sessionId: string): LiveStreamActivity | undefined {
  return liveStreamActivity.get(sessionId);
}

function compactPreview(text: string | null | undefined, max = 140): string | null {
  if (!text) return null;
  // Bound scanning cost to O(1) even when streaming buffers grow to tens of KB.
  const head = text.length > max * 3 ? text.slice(0, max * 3) : text;
  const compact = head.replace(/\s+/g, " ").trim();
  if (!compact) return null;
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

function defaultActivitySummary(): SessionActivitySummary {
  return {
    plan_total: 0,
    plan_completed: 0,
    pending_question_count: 0,
  };
}

function patchSessionActivity(
  sessions: SessionSummary[],
  sessionId: string,
  updater: (current: SessionActivitySummary, session: SessionSummary) => SessionActivitySummary,
): SessionSummary[] {
  const index = sessions.findIndex((item) => item.id === sessionId);
  if (index < 0) return sessions;
  const currentSession = sessions[index];
  const nextActivity = updater(
    currentSession.activity ?? defaultActivitySummary(),
    currentSession,
  );
  const nextSessions = sessions.slice();
  nextSessions[index] = {
    ...currentSession,
    activity: nextActivity,
  };
  return nextSessions;
}

function summarizePlanActivity(
  entries: PlanEntry[],
): Pick<SessionActivitySummary, "plan_total" | "plan_completed" | "current_step"> {
  const plan_total = entries.length;
  const plan_completed = entries.filter(
    (entry) => entry.status.toLowerCase() === "completed",
  ).length;
  const active =
    entries.find((entry) => entry.status.toLowerCase() === "in_progress") ??
    entries.find((entry) => entry.status.toLowerCase() === "pending");
  return {
    plan_total,
    plan_completed,
    current_step: compactPreview(active?.content, 120),
  };
}

function summarizePendingPermissions(
  permissions: PendingPermission[],
): Pick<SessionActivitySummary, "pending_question_count" | "pending_attention_title"> {
  let pending_question_count = 0;
  let oldest: PendingPermission | null = null;
  for (const item of permissions) {
    if (item.question) pending_question_count += 1;
    if (!oldest || item.created_at < oldest.created_at) oldest = item;
  }
  return {
    pending_question_count,
    pending_attention_title: compactPreview(oldest?.title, 120),
  };
}

function countVisibleWorkingSessions(sessions: SessionSummary[]): number {
  let count = 0;
  for (const session of sessions) {
    if (session.archived) continue;
    if (
      session.status === "running" ||
      session.status === "starting" ||
      session.status === "waiting_permission"
    ) {
      count += 1;
    }
  }
  return count;
}

function updatePeakConcurrentRuns(sessions: SessionSummary[]): void {
  const activeCount = countVisibleWorkingSessions(sessions);
  if (activeCount > peakConcurrentRuns) {
    peakConcurrentRuns = activeCount;
  } else if (activeCount === 0 && peakConcurrentRuns < 2) {
    peakConcurrentRuns = 0;
  }
}

const trayOpenListeners = new Set<() => void>();

/** Request the StatusBar Agent Activity Tray popover to open from anywhere. */
export function openAcpActivityTray(): void {
  for (const listener of trayOpenListeners) listener();
}

export function subscribeAcpActivityTrayOpen(listener: () => void): () => void {
  trayOpenListeners.add(listener);
  return () => trayOpenListeners.delete(listener);
}

const EMPTY_PENDING_PERMISSIONS: PendingPermission[] = [];

export function getAcpSessionPendingPermissions(
  snap: AcpStoreState,
  sessionId: string,
): PendingPermission[] {
  const detailPerms = snap.details[sessionId]?.pending_permissions;
  if (detailPerms && detailPerms.length > 0) return detailPerms;
  return snap.pendingPermissions[sessionId] ?? EMPTY_PENDING_PERMISSIONS;
}

export function markAcpSessionRead(sessionId: string): void {
  if (!state.unreadCompletions[sessionId]) return;
  const { [sessionId]: _removed, ...rest } = state.unreadCompletions;
  emit({ unreadCompletions: rest });
}

export function markAllAcpSessionsRead(): void {
  if (Object.keys(state.unreadCompletions).length === 0) return;
  emit({ unreadCompletions: {} });
}

export function useAcpUnreadCompletionCount(): number {
  return useAcpSelector((snap) => Object.keys(snap.unreadCompletions).length);
}

function isTerminalSessionStatus(status: SessionStatus): boolean {
  return status === "idle" || status === "stopped" || status === "error";
}

export function isAcpSessionWorking(
  status: SessionStatus | undefined,
  options?: { streaming?: boolean; sending?: boolean },
): boolean {
  if (status === "running" || status === "starting") return true;
  if (status === "waiting_permission") return false;
  return Boolean(options?.streaming || options?.sending);
}

function rememberNotifiedTurn(key: string): boolean {
  if (notifiedTurnIds.has(key)) return false;
  notifiedTurnIds.add(key);
  if (notifiedTurnIds.size > MAX_NOTIFIED_TURN_IDS) {
    const oldest = notifiedTurnIds.values().next().value;
    if (oldest !== undefined) notifiedTurnIds.delete(oldest);
  }
  return true;
}

function truncateToastDetail(text: string, max = 160): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

function notifyAcpTurnCompleted(
  sessionId: string,
  completion: PendingTurnCompletion,
): void {
  const dedupeKey = `${sessionId}:${completion.turnId}`;
  if (!rememberNotifiedTurn(dedupeKey)) return;

  const session =
    state.details[sessionId] ?? state.sessions.find((item) => item.id === sessionId);

  const normalizedReason = completion.stopReason.trim().toLowerCase();
  const errorText = completion.error?.trim() || "";
  const failed = Boolean(errorText) || normalizedReason === "error";
  if (!failed && (normalizedReason === "cancelled" || normalizedReason === "canceled")) {
    return;
  }

  const title =
    session?.title?.trim() || i18next.t("workbench:editorKinds.acpSession");
  const isActive = openers?.isSessionActive?.(sessionId) ?? false;
  const finishedAt = Date.now();
  const liveAct = liveStreamActivity.get(sessionId);
  const startedAt =
    session?.activity?.turn_started_at ?? liveAct?.turn_started_at ?? undefined;
  const durationMs =
    typeof startedAt === "number" && startedAt > 0 && finishedAt >= startedAt
      ? finishedAt - startedAt
      : undefined;
  const previewText =
    session?.activity?.last_message_preview ?? liveAct?.last_message_preview ?? null;

  if (!isActive) {
    emit({
      unreadCompletions: {
        ...state.unreadCompletions,
        [sessionId]: {
          sessionId,
          turnId: completion.turnId,
          finishedAt,
          durationMs,
          failed,
          error: errorText || null,
          preview: previewText,
        },
      },
    });
  }

  const action = isActive
    ? undefined
    : toastCardAction(i18next.t("acp:session.taskCompletedAction"), () =>
        openAcpSessionTab(sessionId, title, { fromActivity: true }),
      );
  const toastId = `${failed ? "failed" : "completed"}-${sessionId}`;

  const remainingActive = countVisibleWorkingSessions(state.sessions);
  const completedBatchCount =
    remainingActive === 0 && peakConcurrentRuns >= 2 ? peakConcurrentRuns : 0;
  if (remainingActive === 0) {
    peakConcurrentRuns = 0;
  }

  void playAgentSound(failed ? "failure" : "completion");
  if (failed) {
    toast.error(i18next.t("acp:session.taskFailedToast", { title }), {
      id: toastId,
      description: errorText ? truncateToastDetail(errorText) : undefined,
      action,
    });
    if (completedBatchCount >= 2) {
      toast.message(
        i18next.t("acp:activity.allFinishedToast", { count: completedBatchCount }),
        {
          action: {
            label: i18next.t("acp:activity.openTrayAction"),
            onClick: () => openAcpActivityTray(),
          },
        },
      );
    }
    if (!isActive) toast.dismiss(toastId);
    return;
  }

  const harnessName = session?.harness_name?.trim() || "";
  const description =
    previewText ||
    (harnessName && !title.toLowerCase().includes(harnessName.toLowerCase())
      ? harnessName
      : undefined);
  toast.success(i18next.t("acp:session.taskCompletedToast", { title }), {
    id: toastId,
    description,
    action,
  });
  if (!isActive) toast.dismiss(toastId);
  if (completedBatchCount >= 2) {
    toast.success(
      i18next.t("acp:activity.allFinishedToast", { count: completedBatchCount }),
      {
        action: {
          label: i18next.t("acp:activity.openTrayAction"),
          onClick: () => openAcpActivityTray(),
        },
      },
    );
  }
}

function notifyAcpAttentionRequested(
  sessionId: string,
  permission: PendingPermission,
): void {
  if (notifiedPermissionIds.has(permission.request_id)) return;
  notifiedPermissionIds.add(permission.request_id);
  if (notifiedPermissionIds.size > MAX_NOTIFIED_TURN_IDS) {
    const oldest = notifiedPermissionIds.values().next().value;
    if (oldest !== undefined) notifiedPermissionIds.delete(oldest);
  }

  void playAgentSound("attention");
  const session =
    state.details[sessionId] ?? state.sessions.find((item) => item.id === sessionId);
  if (openers?.isSessionActive?.(sessionId)) return;

  const title =
    session?.title?.trim() || i18next.t("workbench:editorKinds.acpSession");
  const isQuestion = Boolean(permission.question);
  toast.warning(
    i18next.t(
      isQuestion ? "acp:activity.questionNeededToast" : "acp:activity.permissionNeededToast",
      { title },
    ),
    {
      description: compactPreview(permission.title, 120) ?? undefined,
      action: {
        label: i18next.t("acp:activity.handleNowAction"),
        onClick: () => openAcpActivityTray(),
      },
    },
  );
}

function withoutStreaming(
  streaming: Record<string, AcpStreamingBuffer>,
  sessionId: string,
): Record<string, AcpStreamingBuffer> {
  if (!(sessionId in streaming)) return streaming;
  const { [sessionId]: _removed, ...rest } = streaming;
  return rest;
}

function knownSessionStatus(sessionId: string): SessionStatus | undefined {
  return (
    state.details[sessionId]?.status ??
    state.sessions.find((session) => session.id === sessionId)?.status
  );
}

function hasTrailingPersistedError(
  events: SessionDetail["events"],
  message: string,
): boolean {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (
      ev.kind === "permission_request" ||
      (ev.kind === "permission_resolved" && Boolean(ev.payload?.auto_approved)) ||
      ev.kind === "plan" ||
      ev.kind === "turn_end"
    ) {
      continue;
    }
    if (ev.kind === "error") {
      if (String(ev.payload?.message ?? "").trim() === message) {
        return true;
      }
      continue;
    }
    break;
  }
  return false;
}

/** Record an error against a specific ACP session so it renders directly in
 *  that session's message transcript even if the failure happened before the
 *  backend could persist a session event (e.g. network or HTTP errors). */
export function recordAcpSessionError(sessionId: string, cause: unknown): string {
  const message =
    (cause instanceof Error ? cause.message : String(cause)).trim() ||
    "Unknown ACP error";
  const existing = state.details[sessionId];
  if (existing && hasTrailingPersistedError(existing.events, message)) {
    return message;
  }
  const current = state.localErrors[sessionId] ?? [];
  const prev = current[current.length - 1];
  const now = Date.now();
  if (prev && prev.message === message && now - prev.time < 5_000) {
    return message;
  }
  const afterSeq = existing?.events.length
    ? existing.events[existing.events.length - 1].seq
    : 0;
  emit({
    localErrors: {
      ...state.localErrors,
      [sessionId]: [...current, { id: nextLocalErrorId--, message, time: now, afterSeq }],
    },
  });
  return message;
}

const listeners = new Set<() => void>();
const streamListeners = new Map<string, Set<() => void>>();
const EMPTY_UNSUBSCRIBE = () => {};

function emitStream(sessionId: string): void {
  const bucket = streamListeners.get(sessionId);
  if (!bucket || bucket.size === 0) return;
  for (const listener of bucket) listener();
}

function subscribeStream(sessionId: string, listener: () => void): () => void {
  let bucket = streamListeners.get(sessionId);
  if (!bucket) {
    bucket = new Set();
    streamListeners.set(sessionId, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = streamListeners.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) streamListeners.delete(sessionId);
  };
}

function emit(patch: Partial<AcpStoreState>): void {
  const prevStreaming = state.streaming;
  state = { ...state, ...patch, revision: state.revision + 1 };
  if (patch.streaming && patch.streaming !== prevStreaming) {
    const nextStreaming = patch.streaming;
    const changed = new Set<string>();
    for (const id of Object.keys(prevStreaming)) {
      if (prevStreaming[id] !== nextStreaming[id]) changed.add(id);
    }
    for (const id of Object.keys(nextStreaming)) {
      if (prevStreaming[id] !== nextStreaming[id]) changed.add(id);
    }
    for (const id of changed) emitStream(id);
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getAcpState(): AcpStoreState {
  return state;
}

export function useAcpState(): AcpStoreState {
  return useSyncExternalStore(subscribe, getAcpState, getAcpState);
}

/** Fine-grained selector over ACP store state; components only re-render when
 *  the selected slice changes according to `isEqual` (default `Object.is`). */
export function useAcpSelector<T>(
  selector: (snap: AcpStoreState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;
  const cacheRef = useRef<{ hasValue: boolean; value: T }>({
    hasValue: false,
    value: undefined as T,
  });
  const getSnapshot = useCallback(() => {
    const next = selectorRef.current(getAcpState());
    if (cacheRef.current.hasValue && isEqualRef.current(cacheRef.current.value, next)) {
      return cacheRef.current.value;
    }
    cacheRef.current = { hasValue: true, value: next };
    return next;
  }, []);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Subscribe only to a single session's live streaming buffer. When `enabled`
 *  is false (e.g. an occluded background tab), updates are suspended and the
 *  last snapshot is frozen until re-enabled. */
export function useAcpSessionStream(
  sessionId: string,
  enabled = true,
): AcpStreamingBuffer | undefined {
  const frozenRef = useRef<{ sessionId: string; value: AcpStreamingBuffer | undefined }>({
    sessionId,
    value: undefined,
  });
  const subscribeSession = useCallback(
    (listener: () => void) => {
      if (!enabled || !sessionId) return EMPTY_UNSUBSCRIBE;
      return subscribeStream(sessionId, listener);
    },
    [enabled, sessionId],
  );
  const getSnapshot = useCallback(() => {
    if (!sessionId) return undefined;
    if (!enabled && frozenRef.current.sessionId === sessionId) {
      return frozenRef.current.value;
    }
    const next = state.streaming[sessionId];
    frozenRef.current = { sessionId, value: next };
    return next;
  }, [enabled, sessionId]);
  return useSyncExternalStore(subscribeSession, getSnapshot, getSnapshot);
}

export function useAcpPendingPermissionCount(): number {
  return useAcpSelector((snap) =>
    Array.isArray(snap.sessions)
      ? snap.sessions.reduce((sum, s) => sum + (s.archived ? 0 : s.pending_permissions_count || 0), 0)
      : 0,
  );
}

function setSessionPendingPrompts(
  sessionId: string,
  transform: (current: AcpPendingPrompt[]) => AcpPendingPrompt[],
): void {
  const current = state.pendingPrompts[sessionId] ?? [];
  const next = transform(current);
  if (next === current) return;
  const nextMap = { ...state.pendingPrompts };
  if (next.length > 0) nextMap[sessionId] = next;
  else delete nextMap[sessionId];
  emit({ pendingPrompts: nextMap });
}

/** Submit a prompt to an ACP session while showing it immediately in the queue.
 *  Serializes HTTP requests per session so rapid submissions preserve FIFO order
 *  even while the harness is starting up or running an active turn. */
export function submitAcpPrompt(
  sessionId: string,
  text: string,
  attachments: AcpPromptAttachment[] = [],
  scheduledAt?: number,
  fileMentions?: PromptFileMention[],
  taskOptions?: PromptTaskOptions,
): Promise<AcpPromptReceipt> {
  markAcpSessionRead(sessionId);
  const localId = `acp-pending-${nextPendingPromptSeq++}`;
  setSessionPendingPrompts(sessionId, (current) => [
    ...current,
    { localId, text, status: "sending", scheduledAt },
  ]);

  const previous = promptSendChains.get(sessionId) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(async () => {
      try {
        const res = await sendAcpPrompt(sessionId, text, attachments, scheduledAt, fileMentions, taskOptions);
        const turnId = res?.turn_id;
        const queued = Boolean(res?.queued);
        // Sending a prompt to an archived session automatically unarchives it
        // on the backend; mirror that immediately in local store state.
        const currentSummary = state.sessions.find((s) => s.id === sessionId);
        const currentDetail = state.details[sessionId];
        if (currentSummary?.archived || currentDetail?.archived) {
          emit({
            sessions: state.sessions.map((s) =>
              s.id === sessionId ? { ...s, archived: false } : s,
            ),
            ...(currentDetail
              ? {
                  details: {
                    ...state.details,
                    [sessionId]: { ...currentDetail, archived: false },
                  },
                }
              : {}),
          });
        }
        setSessionPendingPrompts(sessionId, (current) => {
          const detail = state.details[sessionId];
          const alreadyStarted = Boolean(
            turnId &&
              detail?.events.some(
                (ev) => ev.kind === "user_prompt" && ev.turn_id === turnId,
              ),
          );
          const inServerQueue = Boolean(
            turnId && detail?.queued_prompts?.some((item) => item.id === turnId),
          );
          if (!queued || alreadyStarted || inServerQueue) {
            return current.filter((item) => item.localId !== localId);
          }
          return current.map((item) =>
            item.localId === localId ? { ...item, status: "queued", turnId } : item,
          );
        });
        return res;
      } catch (cause) {
        setSessionPendingPrompts(sessionId, (current) =>
          current.filter((item) => item.localId !== localId),
        );
        throw cause;
      }
    });

  const tracked = run
    .catch(() => {})
    .finally(() => {
      if (promptSendChains.get(sessionId) === tracked) {
        promptSendChains.delete(sessionId);
      }
    });
  promptSendChains.set(sessionId, tracked);
  return run;
}

function setSessionQueuedPrompts(sessionId: string, queued_prompts: QueuedPrompt[]): void {
  const existing = state.details[sessionId];
  if (!existing) return;
  emit({
    details: {
      ...state.details,
      [sessionId]: { ...existing, queued_prompts },
    },
  });
}

export async function updateAcpQueuedPrompt(
  sessionId: string,
  turnId: string,
  text: string,
): Promise<QueuedPrompt[]> {
  const previous = state.details[sessionId]?.queued_prompts;
  if (previous) {
    setSessionQueuedPrompts(
      sessionId,
      previous.map((item) => (item.id === turnId ? { ...item, text } : item)),
    );
  }
  try {
    const next = await updateAcpQueuedPromptApi(sessionId, turnId, text);
    setSessionQueuedPrompts(sessionId, next);
    return next;
  } catch (cause) {
    if (previous) setSessionQueuedPrompts(sessionId, previous);
    throw cause;
  }
}

export async function deleteAcpQueuedPrompt(
  sessionId: string,
  turnId: string,
): Promise<QueuedPrompt[]> {
  const previous = state.details[sessionId]?.queued_prompts;
  if (previous) {
    setSessionQueuedPrompts(
      sessionId,
      previous.filter((item) => item.id !== turnId),
    );
  }
  try {
    const next = await deleteAcpQueuedPromptApi(sessionId, turnId);
    setSessionQueuedPrompts(sessionId, next);
    return next;
  } catch (cause) {
    if (previous) setSessionQueuedPrompts(sessionId, previous);
    throw cause;
  }
}

export async function reorderAcpQueuedPrompts(
  sessionId: string,
  ids: string[],
): Promise<QueuedPrompt[]> {
  const previous = state.details[sessionId]?.queued_prompts;
  if (previous) {
    const byId = new Map(previous.map((item) => [item.id, item]));
    const reordered: QueuedPrompt[] = [];
    for (const id of ids) {
      const found = byId.get(id);
      if (found) {
        reordered.push(found);
        byId.delete(id);
      }
    }
    for (const leftover of byId.values()) reordered.push(leftover);
    setSessionQueuedPrompts(sessionId, reordered);
  }
  try {
    const next = await reorderAcpQueuedPromptsApi(sessionId, ids);
    setSessionQueuedPrompts(sessionId, next);
    return next;
  } catch (cause) {
    if (previous) setSessionQueuedPrompts(sessionId, previous);
    throw cause;
  }
}

export async function steerAcpQueuedPrompt(
  sessionId: string,
  turnId: string,
): Promise<QueuedPrompt[]> {
  const previous = state.details[sessionId]?.queued_prompts;
  if (previous) {
    const target = previous.find((item) => item.id === turnId);
    if (target) {
      setSessionQueuedPrompts(sessionId, [
        target,
        ...previous.filter((item) => item.id !== turnId),
      ]);
    }
  }
  try {
    const next = await steerAcpQueuedPromptApi(sessionId, turnId);
    setSessionQueuedPrompts(sessionId, next);
    return next;
  } catch (cause) {
    if (previous) setSessionQueuedPrompts(sessionId, previous);
    throw cause;
  }
}

// ---------------------------------------------------------------------------
// Workbench opener bridge (registered by editor-kinds.tsx)
// ---------------------------------------------------------------------------

export type SkillBrowserTarget = {
  name: string;
  destination?: string;
  bundled?: boolean;
  installationId?: string;
  discoveryId?: string;
  cwd?: string;
  preset?: string;
};

type AcpOpeners = {
  openSession: (sessionId: string, title?: string, workspaceId?: string | null, fromActivity?: boolean) => void;
  openWorkspace?: (workspaceId: string) => void;
  openHarnesses: () => void;
  openSkill?: (target?: SkillBrowserTarget) => void;
  openUsage?: () => void;
  closeSession: (sessionId: string) => void;
  isSessionActive?: (sessionId: string) => boolean;
  isSessionOpen?: (sessionId: string) => boolean;
};

let openers: AcpOpeners | null = null;

export function registerAcpOpeners(impl: AcpOpeners): void {
  openers = impl;
}

export function consumeTurnFocus(focus: AcpStoreState["turnFocus"]) {
  if (focus && state.turnFocus === focus) emit({ turnFocus: undefined });
}

export function consumeRevisionFocus(focus: AcpStoreState["revisionFocus"]) {
  if (focus && state.revisionFocus === focus) emit({ revisionFocus: undefined });
}

export function openAcpSessionTab(sessionId: string, title?: string, options?: { fromActivity?: boolean; turnId?: string; reviseRunId?: string }): void {
  if (options?.reviseRunId || state.revisionFocus) emit({ revisionFocus: options?.reviseRunId ? { sessionId, runId: options.reviseRunId } : undefined });
  if (options?.turnId || state.turnFocus) emit({ turnFocus: options?.turnId ? { sessionId, turnId: options.turnId } : undefined });
  markAcpSessionRead(sessionId);
  const source = state.sessions.find(session => session.id === sessionId) ?? state.details[sessionId];
  openers?.openSession(sessionId, title, source ? source.workspace_id ?? null : undefined, options?.fromActivity);
}

/** Open (or focus) the ACP workspace tab on one workspace's inspector. */
export function openAcpWorkspaceTab(workspaceId: string): void {
  openers?.openWorkspace?.(workspaceId);
}

/** Open Settings at the account usage section. */
export function openAcpUsageSettings(): void {
  openers?.openUsage?.();
}

export function openAcpSkillBrowser(target?: SkillBrowserTarget): void {
  openers?.openSkill?.(target);
}

export function openAcpHarnessesTab(): void {
  openers?.openHarnesses();
}

export function closeAcpSessionTab(sessionId: string): void {
  openers?.closeSession(sessionId);
}

// ---------------------------------------------------------------------------
// Hydration & REST refresh
// ---------------------------------------------------------------------------

let overviewInFlight: Promise<void> | null = null;
// The global status bar needs only active sessions. Once a history consumer
// requests archives, keep the complete snapshot coherent on future refreshes.
let archivesRequested = false;

export async function refreshAcpOverview(options: { silent?: boolean } = {}): Promise<void> {
  if (overviewInFlight) return overviewInFlight;
  const includeArchived = archivesRequested;
  if (!options.silent) emit({ loading: true, error: null });
  const pending = (async () => {
    try {
      const [presets, harnesses, sessions, acpConfig] = await Promise.all([
        fetchAcpPresets(),
        fetchAcpHarnesses(),
        fetchAcpSessions(includeArchived),
        fetchRuntimeAcpConfig().catch(() => null),
      ]);
      const nextSessions = Array.isArray(sessions) ? sessions : [];
      updatePeakConcurrentRuns(nextSessions);
      emit({
        loaded: true,
        loading: false,
        error: null,
        presets: Array.isArray(presets) ? presets : [],
        harnesses: Array.isArray(harnesses) ? harnesses : [],
        ...(acpConfig ? {
          lspAccess: acpConfig.lsp_access,
          defaultPermissionMode: acpConfig.default_permission_mode,
          defaultHarnessId: acpConfig.default_harness_id,
        } : {}),
        sessions: nextSessions,
        archivesLoaded: includeArchived,
      });
      // Session counts live on the workspace rows, so they follow the sessions.
      void refreshAcpWorkspaces();
    } catch (cause) {
      if (options.silent) return;
      emit({
        loading: false,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  })().finally(() => {
    overviewInFlight = null;
  });
  overviewInFlight = pending;
  return pending;
}

export function ensureAcpLoaded(options: { includeArchived?: boolean } = {}): void {
  if (options.includeArchived && !state.archivesLoaded) {
    if (!archivesRequested && overviewInFlight) {
      // Do not let the smaller startup response overwrite a full snapshot.
      archivesRequested = true;
      void overviewInFlight.then(() => refreshAcpOverview());
      return;
    }
    archivesRequested = true;
    void refreshAcpOverview();
    return;
  }
  if (!state.loaded && !state.loading) {
    void refreshAcpOverview();
  }
}

export async function updateLspAccess(access: LspAccess): Promise<void> {
  const updated = await updateRuntimeAcpConfig({ lsp_access: access });
  emit({ lspAccess: updated.lsp_access });
}

export async function updateAcpDefaultHarness(id: string): Promise<void> {
  const updated = await updateRuntimeAcpConfig({ default_harness_id: id });
  emit({ defaultHarnessId: updated.default_harness_id });
}

export async function updateAcpDefaultPermissionMode(
  mode: PermissionMode,
): Promise<PermissionMode> {
  const updated = await updateRuntimeAcpConfig({ default_permission_mode: mode });
  emit({ defaultPermissionMode: updated.default_permission_mode });
  return updated.default_permission_mode;
}

const suggestionRevisions = new Map<string, number>();
const questionRevisions = new Map<string, number>();
// Session-only checks update live state without changing the stored session timestamp.
const goalRevisions = new Map<string, number>();

function mergeSessionDetail(
  existing: SessionDetail | undefined,
  fetched: SessionDetail,
  revisionAtStart: number,
): SessionDetail {
  if (!existing || state.revision === revisionAtStart) return fetched;
  const eventsBySeq = new Map<number, SessionDetail["events"][number]>();
  for (const ev of fetched.events) eventsBySeq.set(ev.seq, ev);
  for (const ev of existing.events) {
    if (!eventsBySeq.has(ev.seq)) eventsBySeq.set(ev.seq, ev);
  }
  const mergedEvents = Array.from(eventsBySeq.values()).sort((a, b) => a.seq - b.seq);
  const existingNewer = existing.updated_at > fetched.updated_at || (goalRevisions.get(fetched.id) ?? 0) > revisionAtStart;
  const keepExistingOptions =
    (existingNewer || fetched.config_options.length === 0) && existing.config_options.length > 0;
  const keepExistingModels = (existingNewer || !fetched.models) && Boolean(existing.models);
  const keepExistingModes = (existingNewer || !fetched.modes) && Boolean(existing.modes);
  const keepExistingCommands =
    (existingNewer || fetched.available_commands.length === 0) &&
    existing.available_commands.length > 0;

  return {
    ...fetched,
    ...(existingNewer
      ? {
          status: existing.status,
          work_context: existing.work_context,
          session_goal: existing.session_goal,
          live: existing.live,
          last_error: existing.last_error,
          updated_at: existing.updated_at,
          pending_permissions: existing.pending_permissions,
          pending_permissions_count: existing.pending_permissions_count,
          queued_prompts: existing.queued_prompts,
        }
      : {}),
    ...((suggestionRevisions.get(fetched.id) ?? 0) > revisionAtStart
      ? { prompt_suggestion: existing.prompt_suggestion }
      : {}),
    ...((questionRevisions.get(fetched.id) ?? 0) > revisionAtStart
      ? {
          pending_permissions: existing.pending_permissions,
          pending_permissions_count: existing.pending_permissions_count,
        }
      : {}),
    config_options: keepExistingOptions ? existing.config_options : fetched.config_options,
    models: keepExistingModels ? existing.models : fetched.models,
    modes: keepExistingModes ? existing.modes : fetched.modes,
    available_commands: keepExistingCommands
      ? existing.available_commands
      : fetched.available_commands,
    events: mergedEvents,
  };
}

export async function loadAcpSessionDetail(sessionId: string): Promise<SessionDetail | null> {
  emit({ detailLoading: { ...state.detailLoading, [sessionId]: true } });
  const revisionAtStart = state.revision;
  try {
    let fetched = await fetchAcpSession(sessionId);
    let revision = revisionAtStart;
    // A first fetch may overlap a live input event before there is a cached detail to update.
    while (!state.details[sessionId] &&
      Math.max(suggestionRevisions.get(sessionId) ?? 0, questionRevisions.get(sessionId) ?? 0, goalRevisions.get(sessionId) ?? 0) > revision) {
      revision = state.revision;
      fetched = await fetchAcpSession(sessionId);
    }
    const detail = mergeSessionDetail(state.details[sessionId], fetched, revision);
    const nextSessions = upsertSummary(state.sessions, extractSummary(detail));
    const currentLocal = state.localErrors[sessionId];
    let nextLocalErrors = state.localErrors;
    if (currentLocal && currentLocal.length > 0) {
      const remaining = currentLocal.filter(
        (entry) => !hasTrailingPersistedError(detail.events, entry.message),
      );
      if (remaining.length !== currentLocal.length) {
        nextLocalErrors = { ...state.localErrors };
        if (remaining.length > 0) nextLocalErrors[sessionId] = remaining;
        else delete nextLocalErrors[sessionId];
      }
    }
    const nextStreaming = isTerminalSessionStatus(detail.status)
      ? withoutStreaming(state.streaming, sessionId)
      : state.streaming;
    const nextPendingPermissions = { ...state.pendingPermissions };
    if (detail.pending_permissions.length > 0) {
      nextPendingPermissions[sessionId] = detail.pending_permissions;
    } else {
      delete nextPendingPermissions[sessionId];
    }
    emit({
      sessions: nextSessions,
      details: { ...state.details, [sessionId]: detail },
      detailLoading: { ...state.detailLoading, [sessionId]: false },
      streaming: nextStreaming,
      localErrors: nextLocalErrors,
      pendingPermissions: nextPendingPermissions,
    });
    return detail;
  } catch {
    emit({ detailLoading: { ...state.detailLoading, [sessionId]: false } });
    return null;
  }
}

export async function loadAcpSessionDistillations(
  sessionId: string,
): Promise<WikiDistillationRecord[]> {
  try {
    const records = await fetchAcpSessionDistillations(sessionId);
    emit({
      distillations: {
        ...state.distillations,
        [sessionId]: Array.isArray(records) ? records : [],
      },
    });
    return Array.isArray(records) ? records : [];
  } catch {
    return state.distillations[sessionId] ?? [];
  }
}

export function cacheAcpSessionDetail(detail: SessionDetail): void {
  const nextStreaming = isTerminalSessionStatus(detail.status)
    ? withoutStreaming(state.streaming, detail.id)
    : state.streaming;
  const nextPendingPermissions = { ...state.pendingPermissions };
  if (detail.pending_permissions.length > 0) {
    nextPendingPermissions[detail.id] = detail.pending_permissions;
  } else {
    delete nextPendingPermissions[detail.id];
  }
  emit({
    sessions: upsertSummary(state.sessions, extractSummary(detail)),
    details: { ...state.details, [detail.id]: detail },
    streaming: nextStreaming,
    pendingPermissions: nextPendingPermissions,
  });
}

const probedCommandSessions = new Set<string>();
const commandDiscoveryInFlight = new Map<string, Promise<AvailableCommand[]>>();

/**
 * Discover available slash commands & skills for an ACP session.
 * For stopped sessions with `probe = true`, asks the gateway to run a short-lived
 * dormant ACP probe once per session and merges the result into the cached detail.
 */
export function discoverAcpSessionCommands(
  sessionId: string,
  probe = false,
): Promise<AvailableCommand[]> {
  const existing = state.details[sessionId];
  if (probe && probedCommandSessions.has(sessionId)) {
    return Promise.resolve(existing?.available_commands ?? []);
  }
  const inFlight = commandDiscoveryInFlight.get(sessionId);
  if (inFlight) return inFlight;

  const request = fetchAcpSessionCommands(sessionId, probe)
    .then((commands) => {
      if (probe) probedCommandSessions.add(sessionId);
      const current = state.details[sessionId];
      if (current && (commands.length > 0 || current.available_commands.length === 0)) {
        emit({
          details: {
            ...state.details,
            [sessionId]: { ...current, available_commands: commands },
          },
        });
      }
      return commands;
    })
    .catch(() => state.details[sessionId]?.available_commands ?? [])
    .finally(() => {
      commandDiscoveryInFlight.delete(sessionId);
    });
  commandDiscoveryInFlight.set(sessionId, request);
  return request;
}

export function bumpAcpRevision(): void {
  void refreshAcpOverview();
  for (const id of Object.keys(state.details)) {
    void loadAcpSessionDetail(id);
  }
}

// ---------------------------------------------------------------------------
// Live SSE `acp` frame reducer
// ---------------------------------------------------------------------------

let accountUsageLoad: Promise<void> | null = null;
let usagePatchSeq = 0;
const pendingUsagePatches = new Map<number, UpdateUsagePreferencesRequest>();

function mergeUsagePreferences(
  current: AccountUsagePreferences,
  patch: UpdateUsagePreferencesRequest,
): AccountUsagePreferences {
  const next: AccountUsagePreferences = {
    ...current,
    enabled_providers: patch.enabled_providers
      ? { ...current.enabled_providers, ...patch.enabled_providers }
      : current.enabled_providers,
    status_bar_windows: patch.status_bar_windows
      ? { ...current.status_bar_windows }
      : current.status_bar_windows,
  };
  if (patch.pinned_providers !== undefined) next.pinned_providers = patch.pinned_providers;
  if (patch.percentage_display !== undefined) next.percentage_display = patch.percentage_display;
  if (patch.status_bar_mode !== undefined) next.status_bar_mode = patch.status_bar_mode;
  if (patch.status_bar_windows) {
    for (const [id, value] of Object.entries(patch.status_bar_windows)) {
      const key = id as UsageProviderId;
      if (value === "auto" || value === undefined) delete next.status_bar_windows[key];
      else next.status_bar_windows[key] = value;
    }
  }
  if (patch.poll_interval_secs !== undefined) next.poll_interval_secs = patch.poll_interval_secs;
  if (patch.gemini_cli_oauth_enabled !== undefined) {
    next.gemini_cli_oauth_enabled = patch.gemini_cli_oauth_enabled;
  }
  if (
    patch.minimax_endpoint_mode === "overseas" ||
    patch.minimax_endpoint_mode === "cn" ||
    patch.minimax_endpoint_mode === "cn-platform"
  ) {
    next.minimax_endpoint_mode = patch.minimax_endpoint_mode;
  }
  if (patch.zcode_site === "zai" || patch.zcode_site === "bigmodel") {
    next.zcode_site = patch.zcode_site;
  }
  return next;
}

function applyPendingUsagePatches(usage: AccountUsageState): AccountUsageState {
  if (pendingUsagePatches.size === 0) return usage;
  let preferences = usage.preferences;
  for (const patch of pendingUsagePatches.values()) {
    preferences = mergeUsagePreferences(preferences, patch);
  }
  return { ...usage, preferences };
}

/** Read the account usage state once; later changes arrive as SSE events. */
export function ensureAcpAccountUsageLoaded(): void {
  if (state.accountUsage || accountUsageLoad) return;
  accountUsageLoad = fetchAcpAccountUsage()
    .then((accountUsage) => {
      emit({ accountUsage: applyPendingUsagePatches(accountUsage) });
    })
    .catch(() => {})
    .finally(() => {
      accountUsageLoad = null;
    });
}

/** Replace the account usage state with a fresher one (a REST answer). */
export function setAcpAccountUsage(accountUsage: AccountUsageState): void {
  emit({ accountUsage: applyPendingUsagePatches(accountUsage) });
}

/**
 * Optimistically apply a preference patch so controlled controls update
 * immediately, then reconcile with the gateway response (or roll back on error).
 */
export async function patchAcpAccountUsagePreferences(
  changes: UpdateUsagePreferencesRequest,
): Promise<AccountUsageState> {
  const id = ++usagePatchSeq;
  const previous = state.accountUsage;
  pendingUsagePatches.set(id, changes);
  if (previous) {
    emit({
      accountUsage: {
        ...previous,
        preferences: mergeUsagePreferences(previous.preferences, changes),
      },
    });
  }
  try {
    const fresh = await updateAcpUsagePreferences(changes);
    pendingUsagePatches.delete(id);
    emit({ accountUsage: applyPendingUsagePatches(fresh) });
    return fresh;
  } catch (error) {
    pendingUsagePatches.delete(id);
    if (previous) {
      emit({ accountUsage: applyPendingUsagePatches(previous) });
    }
    void fetchAcpAccountUsage()
      .then((fresh) => {
        emit({ accountUsage: applyPendingUsagePatches(fresh) });
      })
      .catch(() => {});
    throw error;
  }
}

export function applyAcpEvent(event: AcpGatewayEvent): void {
  if (!event || typeof event !== "object" || !("kind" in event)) return;
  if (applyAcpWorkspaceEvent(event)) return;

  switch (event.kind) {
    case "task_tree_changed":
      notifyTaskTurn(event.project_id);
      return;
    case "harnesses_changed": {
      void fetchAcpHarnesses()
        .then((harnesses) => emit({ harnesses }))
        .catch(() => {});
      return;
    }
    case "session_created":
    case "session_updated": {
      const prevSummary = state.sessions.find((s) => s.id === event.session.id);
      const goal = event.session.session_goal;
      const previousGoal = prevSummary?.session_goal;
      if (goal?.id !== previousGoal?.id || goal?.turns !== previousGoal?.turns
        || goal?.reason !== previousGoal?.reason || (goal && event.session.status !== prevSummary?.status)) {
        goalRevisions.set(event.session.id, state.revision + 1);
      }
      const summary: SessionSummary =
        event.session.activity || !prevSummary?.activity
          ? event.session
          : { ...event.session, activity: prevSummary.activity };
      const sessions = upsertSummary(state.sessions, summary);
      updatePeakConcurrentRuns(sessions);
      const existing = state.details[summary.id];
      if (!summary.live && existing?.prompt_suggestion) {
        suggestionRevisions.set(summary.id, state.revision + 1);
      }
      const details = existing
        ? {
            ...state.details,
            [summary.id]: {
              ...existing,
              ...summary,
              prompt_suggestion: summary.live ? existing.prompt_suggestion : null,
            },
          }
        : state.details;
      const streaming = isTerminalSessionStatus(summary.status)
        ? withoutStreaming(state.streaming, summary.id)
        : state.streaming;
      let nextPendingPermissions = state.pendingPermissions;
      if (summary.pending_permissions_count === 0 && state.pendingPermissions[summary.id]) {
        const { [summary.id]: _removedPerms, ...restPerms } = state.pendingPermissions;
        nextPendingPermissions = restPerms;
      }
      let nextUnread = state.unreadCompletions;
      if (
        (summary.archived || summary.status === "running" || summary.status === "starting") &&
        state.unreadCompletions[summary.id]
      ) {
        const { [summary.id]: _removedUnread, ...restUnread } = state.unreadCompletions;
        nextUnread = restUnread;
      }
      emit({
        sessions,
        details,
        streaming,
        pendingPermissions: nextPendingPermissions,
        unreadCompletions: nextUnread,
      });
      if (isTerminalSessionStatus(summary.status)) {
        const completed = pendingTurnCompletions.get(summary.id);
        if (completed) {
          pendingTurnCompletions.delete(summary.id);
          notifyAcpTurnCompleted(summary.id, completed);
        }
        liveStreamActivity.delete(summary.id);
      } else {
        pendingTurnCompletions.delete(summary.id);
      }
      return;
    }
    case "session_deleted": {
      pendingTurnCompletions.delete(event.session_id);
      liveStreamActivity.delete(event.session_id);
      suggestionRevisions.delete(event.session_id);
      questionRevisions.delete(event.session_id);
      goalRevisions.delete(event.session_id);
      const sessions = state.sessions.filter((s) => s.id !== event.session_id);
      const { [event.session_id]: _removed, ...restDetails } = state.details;
      const { [event.session_id]: _removedStream, ...restStreaming } = state.streaming;
      const { [event.session_id]: _removedErrors, ...restLocalErrors } = state.localErrors;
      const { [event.session_id]: _removedPending, ...restPendingPrompts } = state.pendingPrompts;
      const { [event.session_id]: _removedPerms, ...restPendingPermissions } =
        state.pendingPermissions;
      const { [event.session_id]: _removedUnread, ...restUnreadCompletions } =
        state.unreadCompletions;
      const { [event.session_id]: _removedDistill, ...restDistillations } = state.distillations;
      emit({
        sessions,
        details: restDetails,
        streaming: restStreaming,
        localErrors: restLocalErrors,
        pendingPrompts: restPendingPrompts,
        pendingPermissions: restPendingPermissions,
        unreadCompletions: restUnreadCompletions,
        distillations: restDistillations,
      });
      return;
    }
    case "session_rewound": {
      pendingTurnCompletions.delete(event.session_id);
      liveStreamActivity.delete(event.session_id);
      suggestionRevisions.set(event.session_id, state.revision + 1);
      questionRevisions.set(event.session_id, state.revision + 1);
      const detail = event.detail;
      const sessions = upsertSummary(state.sessions, detail);
      const details = { ...state.details, [event.session_id]: detail };
      const streaming = withoutStreaming(state.streaming, event.session_id);
      const { [event.session_id]: _removedErrors, ...restLocalErrors } = state.localErrors;
      const { [event.session_id]: _removedPending, ...restPendingPrompts } = state.pendingPrompts;
      const { [event.session_id]: _removedPerms, ...restPendingPermissions } =
        state.pendingPermissions;
      const { [event.session_id]: _removedUnread, ...restUnreadCompletions } =
        state.unreadCompletions;
      emit({
        sessions,
        details,
        streaming,
        localErrors: restLocalErrors,
        pendingPrompts: restPendingPrompts,
        pendingPermissions: restPendingPermissions,
        unreadCompletions: restUnreadCompletions,
      });
      return;
    }
    case "session_event": {
      const existing = state.details[event.session_id];
      if (["user_prompt", "turn_end", "error"].includes(event.event.kind)) {
        const work = existing?.work_context ?? state.sessions.find(s => s.id === event.session_id)?.work_context;
        if (work) notifyTaskTurn(work.project_id);
      }
      const buf = state.streaming[event.session_id];
      const sameTurn = buf && (!event.event.turn_id || event.event.turn_id === buf.turnId);
      if (!existing) {
        if (sameTurn && (event.event.kind === "turn_end" || event.event.kind === "error")) {
          const nextStreaming = withoutStreaming(state.streaming, event.session_id);
          if (nextStreaming !== state.streaming) emit({ streaming: nextStreaming });
        }
        return;
      }
      const already = existing.events.some((item) => item.seq === event.event.seq);
      const nextEvents = already ? existing.events : [...existing.events, event.event];
      let nextQueuedPrompts = existing.queued_prompts;
      let nextPendingPrompts = state.pendingPrompts;
      if (event.event.kind === "user_prompt" && event.event.turn_id) {
        liveStreamActivity.delete(event.session_id);
        const turnId = event.event.turn_id;
        const pendingCompletion = pendingTurnCompletions.get(event.session_id);
        if (pendingCompletion && pendingCompletion.turnId !== turnId) {
          pendingTurnCompletions.delete(event.session_id);
        }
        if (nextQueuedPrompts?.some((item) => item.id === turnId)) {
          nextQueuedPrompts = nextQueuedPrompts.filter((item) => item.id !== turnId);
        }
        const currentPending = state.pendingPrompts[event.session_id];
        if (currentPending?.some((item) => item.turnId === turnId)) {
          const remaining = currentPending.filter((item) => item.turnId !== turnId);
          nextPendingPrompts = { ...state.pendingPrompts };
          if (remaining.length > 0) nextPendingPrompts[event.session_id] = remaining;
          else delete nextPendingPrompts[event.session_id];
        }
      }
      let nextStreaming = state.streaming;
      if (!already && sameTurn && (event.event.kind === "turn_end" || event.event.kind === "error")) {
        nextStreaming = withoutStreaming(state.streaming, event.session_id);
      } else if (!already && sameTurn && (event.event.kind === "assistant_message" || event.event.kind === "thought")) {
        const nextText = event.event.kind === "assistant_message" ? "" : buf.text;
        const nextThought = event.event.kind === "thought" ? "" : buf.thought;
        nextStreaming = !nextText && !nextThought
          ? withoutStreaming(state.streaming, event.session_id)
          : {
              ...state.streaming,
              [event.session_id]: {
                ...buf,
                text: nextText,
                thought: nextThought,
              },
            };
      }
      let nextLocalErrors = state.localErrors;
      if (event.event.kind === "error") {
        const persistedMsg = String(event.event.payload?.message ?? "").trim();
        const currentLocal = state.localErrors[event.session_id];
        if (currentLocal && currentLocal.length > 0 && persistedMsg) {
          const idx = currentLocal.findIndex((entry) => entry.message === persistedMsg);
          if (idx >= 0) {
            const remaining = [
              ...currentLocal.slice(0, idx),
              ...currentLocal.slice(idx + 1),
            ];
            nextLocalErrors = { ...state.localErrors };
            if (remaining.length > 0) nextLocalErrors[event.session_id] = remaining;
            else delete nextLocalErrors[event.session_id];
          }
        }
      }
      emit({
        details: {
          ...state.details,
          [event.session_id]: {
            ...existing,
            events: nextEvents,
            queued_prompts: nextQueuedPrompts,
          },
        },
        streaming: nextStreaming,
        localErrors: nextLocalErrors,
        pendingPrompts: nextPendingPrompts,
      });
      return;
    }
    case "message_chunk": {
      if (!event.turn_id) {
        const status = knownSessionStatus(event.session_id);
        if (status && isTerminalSessionStatus(status)) return;
      }
      const existing = state.streaming[event.session_id];
      const wasActive = Boolean(existing?.text || existing?.thought);
      const sameTurn =
        existing &&
        (!existing.turnId || !event.turn_id || existing.turnId === event.turn_id);
      const now = Date.now();
      const current = sameTurn
        ? existing
        : {
            turnId: event.turn_id,
            text: "",
            thought: "",
            startedAt: now,
          };
      const nextText = current.text + event.text;
      const nextBuf: AcpStreamingBuffer = {
        turnId: event.turn_id || current.turnId,
        text: nextText,
        thought: current.thought,
        startedAt: current.startedAt,
      };
      const prevAct = liveStreamActivity.get(event.session_id);
      const preview =
        prevAct?.last_message_preview && current.text.length >= 240
          ? prevAct.last_message_preview
          : compactPreview(nextText, 160) ?? prevAct?.last_message_preview ?? null;
      liveStreamActivity.set(event.session_id, {
        turn_started_at: prevAct?.turn_started_at ?? current.startedAt,
        last_activity_at: now,
        last_message_preview: preview,
      });
      const nextStreaming = {
        ...state.streaming,
        [event.session_id]: nextBuf,
      };
      const turnChanged = Boolean(existing && existing.turnId !== nextBuf.turnId);
      if (!wasActive || turnChanged) {
        // First active streaming chunk (or new turn) for this session: notify
        // global subscribers once so status badges/spinners/turnId update.
        const sessions = patchSessionActivity(state.sessions, event.session_id, (act) => ({
          ...act,
          turn_started_at: act.turn_started_at ?? current.startedAt,
          last_activity_at: now,
          last_message_preview: preview ?? act.last_message_preview,
        }));
        emit({ sessions, streaming: nextStreaming });
      } else {
        // Subsequent chunks stay on the per-session stream channel only — no
        // global store broadcast and no `state.sessions` array cloning.
        state = { ...state, streaming: nextStreaming };
        emitStream(event.session_id);
      }
      return;
    }
    case "thought_chunk": {
      if (!event.turn_id) {
        const status = knownSessionStatus(event.session_id);
        if (status && isTerminalSessionStatus(status)) return;
      }
      const existing = state.streaming[event.session_id];
      const wasActive = Boolean(existing?.text || existing?.thought);
      const sameTurn =
        existing &&
        (!existing.turnId || !event.turn_id || existing.turnId === event.turn_id);
      const now = Date.now();
      const current = sameTurn
        ? existing
        : {
            turnId: event.turn_id,
            text: "",
            thought: "",
            startedAt: now,
          };
      const nextThought = current.thought + event.text;
      const nextBuf: AcpStreamingBuffer = {
        turnId: event.turn_id || current.turnId,
        text: current.text,
        thought: nextThought,
        startedAt: current.startedAt,
      };
      const prevAct = liveStreamActivity.get(event.session_id);
      const preview =
        prevAct?.last_message_preview ?? compactPreview(nextThought, 160);
      liveStreamActivity.set(event.session_id, {
        turn_started_at: prevAct?.turn_started_at ?? current.startedAt,
        last_activity_at: now,
        last_message_preview: preview,
      });
      const nextStreaming = {
        ...state.streaming,
        [event.session_id]: nextBuf,
      };
      const turnChanged = Boolean(existing && existing.turnId !== nextBuf.turnId);
      if (!wasActive || turnChanged) {
        const sessions = patchSessionActivity(state.sessions, event.session_id, (act) => ({
          ...act,
          turn_started_at: act.turn_started_at ?? current.startedAt,
          last_activity_at: now,
          last_message_preview: act.last_message_preview ?? preview,
        }));
        emit({ sessions, streaming: nextStreaming });
      } else {
        state = { ...state, streaming: nextStreaming };
        emitStream(event.session_id);
      }
      return;
    }
    case "plan_updated": {
      const existing = state.details[event.session_id];
      const planSummary = summarizePlanActivity(event.entries);
      const now = Date.now();
      const sessions = patchSessionActivity(state.sessions, event.session_id, (act) => ({
        ...act,
        ...planSummary,
        last_activity_at: now,
      }));
      emit({
        sessions,
        ...(existing
          ? {
              details: {
                ...state.details,
                [event.session_id]: {
                  ...existing,
                  plan: event.entries,
                  plan_turn_id: event.turn_id === undefined ? existing.events.at(-1)?.turn_id : event.turn_id,
                  activity: {
                    ...(existing.activity ?? defaultActivitySummary()),
                    ...planSummary,
                    last_activity_at: now,
                  },
                },
              },
            }
          : {}),
      });
      return;
    }
    case "config_options_updated": {
      const existing = state.details[event.session_id];
      if (!existing) return;
      emit({
        details: {
          ...state.details,
          [event.session_id]: { ...existing, config_options: event.config_options },
        },
      });
      return;
    }
    case "mode_updated": {
      const existing = state.details[event.session_id];
      if (!existing) return;
      const nextModes = event.modes ?? (existing.modes
        ? { ...existing.modes, current_mode_id: event.current_mode_id }
        : { current_mode_id: event.current_mode_id, available_modes: [] });
      emit({
        details: {
          ...state.details,
          [event.session_id]: { ...existing, modes: nextModes },
        },
      });
      return;
    }
    case "models_updated": {
      const existing = state.details[event.session_id];
      if (!existing) return;
      emit({
        details: {
          ...state.details,
          [event.session_id]: { ...existing, models: event.models },
        },
      });
      return;
    }
    case "commands_updated": {
      const existing = state.details[event.session_id];
      if (!existing) return;
      emit({
        details: {
          ...state.details,
          [event.session_id]: { ...existing, available_commands: event.commands },
        },
      });
      return;
    }
    case "prompt_suggestion_updated": {
      suggestionRevisions.set(event.session_id, state.revision + 1);
      const existing = state.details[event.session_id];
      if (!existing) {
        emit({});
        return;
      }
      emit({
        details: {
          ...state.details,
          [event.session_id]: { ...existing, prompt_suggestion: event.suggestion },
        },
      });
      return;
    }
    case "usage_updated": {
      const existing = state.details[event.session_id];
      if (!existing) return;
      emit({
        details: {
          ...state.details,
          [event.session_id]: { ...existing, usage: event.usage },
        },
      });
      return;
    }
    case "permission_requested": {
      questionRevisions.set(event.session_id, state.revision + 1);
      const existing = state.details[event.session_id];
      const baseList =
        existing?.pending_permissions ?? state.pendingPermissions[event.session_id] ?? [];
      const already = baseList.some((p) => p.request_id === event.permission.request_id);
      const pending_permissions = already ? baseList : [...baseList, event.permission];
      const permSummary = summarizePendingPermissions(pending_permissions);
      const now = Date.now();
      const sessions = patchSessionActivity(state.sessions, event.session_id, (act) => ({
        ...act,
        ...permSummary,
        last_activity_at: now,
      })).map((s) =>
        s.id === event.session_id
          ? { ...s, pending_permissions_count: pending_permissions.length }
          : s,
      );
      emit({
        sessions,
        pendingPermissions: {
          ...state.pendingPermissions,
          [event.session_id]: pending_permissions,
        },
        ...(existing
          ? {
              details: {
                ...state.details,
                [event.session_id]: {
                  ...existing,
                  pending_permissions,
                  pending_permissions_count: pending_permissions.length,
                  activity: {
                    ...(existing.activity ?? defaultActivitySummary()),
                    ...permSummary,
                    last_activity_at: now,
                  },
                },
              },
            }
          : {}),
      });
      notifyAcpAttentionRequested(event.session_id, event.permission);
      return;
    }
    case "question_resolved":
    case "permission_resolved": {
      questionRevisions.set(event.session_id, state.revision + 1);
      const existing = state.details[event.session_id];
      const baseList =
        existing?.pending_permissions ?? state.pendingPermissions[event.session_id] ?? [];
      const pending_permissions = baseList.filter(
        (p) => p.request_id !== event.request_id,
      );
      const permSummary = summarizePendingPermissions(pending_permissions);
      const now = Date.now();
      const nextPendingPermissions = { ...state.pendingPermissions };
      if (pending_permissions.length > 0) {
        nextPendingPermissions[event.session_id] = pending_permissions;
      } else {
        delete nextPendingPermissions[event.session_id];
      }
      const sessions = patchSessionActivity(state.sessions, event.session_id, (act) => ({
        ...act,
        ...permSummary,
        last_activity_at: now,
      })).map((s) =>
        s.id === event.session_id
          ? { ...s, pending_permissions_count: pending_permissions.length }
          : s,
      );
      emit({
        sessions,
        pendingPermissions: nextPendingPermissions,
        ...(existing
          ? {
              details: {
                ...state.details,
                [event.session_id]: {
                  ...existing,
                  pending_permissions,
                  pending_permissions_count: pending_permissions.length,
                  activity: {
                    ...(existing.activity ?? defaultActivitySummary()),
                    ...permSummary,
                    last_activity_at: now,
                  },
                },
              },
            }
          : {}),
      });
      return;
    }
    case "stderr_line": {
      const existing = state.details[event.session_id];
      if (!existing) return;
      const stderr = [...existing.stderr.slice(-255), event.line];
      emit({
        details: {
          ...state.details,
          [event.session_id]: { ...existing, stderr },
        },
      });
      return;
    }
    case "turn_finished": {
      const streaming = state.streaming[event.session_id]?.turnId === event.turn_id
        ? withoutStreaming(state.streaming, event.session_id) : state.streaming;
      const liveAct = liveStreamActivity.get(event.session_id);
      const sessions = liveAct
        ? patchSessionActivity(state.sessions, event.session_id, (act) => ({
            ...act,
            turn_started_at: act.turn_started_at ?? liveAct.turn_started_at,
            last_activity_at: Math.max(act.last_activity_at ?? 0, liveAct.last_activity_at),
            last_message_preview: liveAct.last_message_preview ?? act.last_message_preview,
          }))
        : state.sessions;
      liveStreamActivity.delete(event.session_id);
      let nextPendingPrompts = state.pendingPrompts;
      const currentPending = state.pendingPrompts[event.session_id];
      if (currentPending?.some((item) => item.turnId === event.turn_id)) {
        const remaining = currentPending.filter((item) => item.turnId !== event.turn_id);
        nextPendingPrompts = { ...state.pendingPrompts };
        if (remaining.length > 0) nextPendingPrompts[event.session_id] = remaining;
        else delete nextPendingPrompts[event.session_id];
      }
      emit({ sessions, streaming, pendingPrompts: nextPendingPrompts });
      const completion: PendingTurnCompletion = {
        turnId: event.turn_id,
        stopReason: event.stop_reason,
        error: event.error,
      };
      const status = knownSessionStatus(event.session_id);
      const hasQueued =
        (state.details[event.session_id]?.queued_prompts?.length ?? 0) > 0 ||
        (state.pendingPrompts[event.session_id]?.length ?? 0) > 0;
      if ((!status || isTerminalSessionStatus(status)) && !hasQueued) {
        pendingTurnCompletions.delete(event.session_id);
        notifyAcpTurnCompleted(event.session_id, completion);
      } else {
        pendingTurnCompletions.set(event.session_id, completion);
      }
      return;
    }
    case "queue_updated": {
      const existing = state.details[event.session_id];
      const serverIds = new Set(event.queued_prompts.map((item) => item.id));
      let nextPendingPrompts = state.pendingPrompts;
      const currentPending = state.pendingPrompts[event.session_id];
      if (currentPending?.some((item) => item.turnId && serverIds.has(item.turnId))) {
        const remaining = currentPending.filter(
          (item) => !item.turnId || !serverIds.has(item.turnId),
        );
        nextPendingPrompts = { ...state.pendingPrompts };
        if (remaining.length > 0) nextPendingPrompts[event.session_id] = remaining;
        else delete nextPendingPrompts[event.session_id];
      }
      emit({
        ...(existing
          ? {
              details: {
                ...state.details,
                [event.session_id]: { ...existing, queued_prompts: event.queued_prompts },
              },
            }
          : {}),
        pendingPrompts: nextPendingPrompts,
      });
      return;
    }
    case "tool_call": {
      // Keep summary activity fresh even when this session's transcript tab isn't open.
      const raw = event.tool_call as Record<string, unknown> | null;
      const title =
        typeof raw?.title === "string" ? compactPreview(raw.title, 120) : null;
      const kind = typeof raw?.kind === "string" ? raw.kind : null;
      const status = typeof raw?.status === "string" ? raw.status : null;
      const now = Date.now();
      const sessions = patchSessionActivity(state.sessions, event.session_id, (act) => ({
        ...act,
        last_activity_at: now,
        last_tool_title: title ?? act.last_tool_title,
        last_tool_kind: kind ?? act.last_tool_kind,
        last_tool_status: status ?? act.last_tool_status,
      }));
      if (sessions !== state.sessions) {
        emit({ sessions });
      }
      return;
    }
    case "mcp_servers_changed":
      emit({ mcpRevision: state.mcpRevision + 1 });
      return;
    case "skills_changed":
      emit({ skillsRevision: state.skillsRevision + 1 });
      return;
    case "wiki_distillation_updated": {
      const record = event.record;
      const existingList = state.distillations[record.source_session_id] ?? [];
      const nextList = [
        record,
        ...existingList.filter((item) => item.id !== record.id),
      ].sort((a, b) => b.created_at - a.created_at);
      emit({
        distillationsRevision: state.distillationsRevision + 1,
        distillations: {
          ...state.distillations,
          [record.source_session_id]: nextList,
        },
      });
      return;
    }
    case "account_usage_updated":
      if (event.state && typeof event.state === "object") {
        emit({ accountUsage: applyPendingUsagePatches(event.state) });
      }
      return;
  }
}

function extractSummary(detail: SessionDetail): SessionSummary {
  return {
    research_task: detail.research_task,
    work_context: detail.work_context,
    session_goal: detail.session_goal,
    id: detail.id,
    harness_id: detail.harness_id,
    harness_name: detail.harness_name,
    title: detail.title,
    cwd: detail.cwd,
    additional_dirs: detail.additional_dirs ?? [],
    workspace_id: detail.workspace_id,
    read_only_dirs: detail.read_only_dirs,
    external_session_id: detail.external_session_id,
    permission_mode: detail.permission_mode,
    attach_mcp: detail.attach_mcp,
    mcp_access: detail.mcp_access ?? "curate",
    mcp_attached: detail.mcp_attached,
    status: detail.status,
    live: detail.live,
    pending_permissions_count: detail.pending_permissions_count,
    last_error: detail.last_error,
    activity: detail.activity,
    linked_skill_roots: detail.linked_skill_roots,
    standing_instructions: detail.standing_instructions,
    tools_off: detail.tools_off,
    forked_from: detail.forked_from,
    handoff: detail.handoff,
    archived: detail.archived,
    distillation_opt_out: detail.distillation_opt_out,
    created_at: detail.created_at,
    updated_at: detail.updated_at,
  };
}

function upsertSummary(list: SessionSummary[], item: SessionSummary): SessionSummary[] {
  const without = list.filter((entry) => entry.id !== item.id);
  const next = [item, ...without];
  next.sort((a, b) => b.updated_at - a.updated_at || b.created_at - a.created_at);
  return next;
}
