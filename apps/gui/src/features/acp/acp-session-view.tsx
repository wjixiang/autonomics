import { activeProjectId } from "@/app/workbench/workbench-store";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Archive, ArchiveRestore, ArrowLeftRight, ExternalLink, File, FolderOpen, GitFork, LoaderCircle, MessageCircleQuestion, ShieldAlert, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SidebarHostActiveContext } from "@/components/ui/container-sidebar";
import { useWorkbenchRuntime } from "@/app/workbench/runtime-context";
import { AgentComposer, AgentStatusIcon, AgentTranscript, AssistantMarkdown, QueuedMessages, summarizeReportedUsage, type AgentFileLink, type DisplaySettings, type SlashCommandItem, type TranscriptRewind } from "@/features/agent";
import { pendingPlan, TaskAcceptanceDialog, useComposerModes, type TaskAcceptance } from "@/features/control-plane";
import {
  combineResources, parseContextMessage, restoreFailedContextDraft,
  serializeContext, splitContextImages, useContextBasket, type ContextResource,
} from "@/features/context";
import type { ChatItem, PromptFileMention, QueuedMessage } from "@/types";
import { Drawer, DrawerClose, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from "@/components/ui/drawer";
import { Spinner } from "@/components/ui/spinner";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel } from "@/components/ui/dropdown-menu";
import { useSessionWork } from "./session-work";
import { useTaskTurnLinks } from "./task-turn-links";
import { ComposerTask } from "./composer-task";
import { acpExternalApps } from "./acp-workspace-external";
import { useAcpFileLinks } from "./use-acp-file-links";
import {
  archiveAcpSession,
  askAcpSideQuestion,
  cancelAcpTurn,
  distillAcpSession,
  handoffAcpSession,
  forkAcpSession,
  restartAcpSession,
  renameAcpSession,
  rewindAcpSession,
  setAcpConfigOption,
  setAcpModel,
  startAcpSession,
  stopAcpSession,
  updateAcpSession,
} from "./acp-api";
import { AcpAgentIcon, resolveHarnessIconProps } from "./acp-agent-icon";
import { AcpHandOffMenu, type HandOffPoint } from "./acp-hand-off-menu";
import { acpEffortSource, acpModelSource, reportAcpSessionError } from "./acp-inspector";
import { AcpQuestionCard } from "./acp-question-card";
import { AcpPermissionGate } from "./acp-permission-gate";
import { AcpRewindDialog, type AcpRewindTarget } from "./acp-rewind-dialog";
import {
  acpAgentStatus,
  acpHistoryMessages,
  appendAcpStreamingItems,
  STREAM_TEXT_ID,
  STREAM_THOUGHT_ID,
} from "./acp-transcript";
import {
  applyAcpEvent,
  cacheAcpSessionDetail,
  deleteAcpQueuedPrompt,
  discoverAcpSessionCommands,
  ensureAcpLoaded,
  getAcpSessionPendingPermissions,
  isAcpSessionWorking,
  loadAcpSessionDetail,
  loadAcpSessionDistillations,
  openAcpSessionTab,
  openAcpSkillBrowser,
  refreshAcpOverview,
  reorderAcpQueuedPrompts,
  steerAcpQueuedPrompt,
  submitAcpPrompt,
  consumeTurnFocus,
  consumeRevisionFocus,
  updateAcpQueuedPrompt,
  useAcpSelector,
  useAcpSessionStream,
} from "./acp-store";
import { searchAcpWorkspaceFiles } from "./acp-workspace-api";
import { isFileLink } from "@/lib/file-links";
import { resolveAcpFileLink } from "./acp-file-links";
import { PermissionModeIcon } from "./acp-permission-icon";
import type { PermissionMode, PromptTaskOptions, SessionDetail } from "./acp-types";

/** Namespace prefix for the composer's model pill (`provider:model`). */
const NOOP = () => {};

/** Session permission policies, most to least restrictive. */
const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "auto_allow_workspace", "auto_allow_all"];
const PERMISSION_DESCRIPTION_KEYS = {
  ask: "permissions.askDesc",
  auto_allow_workspace: "permissions.autoAllowWorkspaceDesc",
  auto_allow_all: "permissions.autoAllowAllDesc",
} as const;

/** Streaming-isolated transcript wrapper:
 *  - Owns the per-session `useAcpSessionStream` subscription so token deltas
 *    never re-render `AcpSessionBody` or `AgentComposer` (CodeMirror 6).
 *  - Suspends stream updates while the host tab is occluded (`SidebarHostActiveContext`
 *    is false) and catches up immediately when the tab becomes active again.
 *  - Memoized so typing into the composer (`draft` changes) never reconciles
 *    the transcript tree. */
const AcpSessionTranscript = memo(function AcpSessionTranscript({
  sessionId,
  historyTranscript,
  renderFooter,
  hasPendingPermissions,
  status,
  harnessName,
  cwd,
  display,
  autoHeight,
  contentClassName,
  emptyMessage,
  trailing,
  onOpenSkill,
  onFork,
  rewind,
  renderHandOff,
  onOpenForkSource,
  resolveFileLink,
  onFileLinkContextMenu,
  onOpenChangedFile,
}: {
  sessionId: string;
  renderFooter?: (message: ChatItem) => ReactNode;
  historyTranscript: { messages: ChatItem[]; waitingForSchedule: boolean };
  hasPendingPermissions: boolean;
  status: string;
  harnessName: string;
  cwd: string;
  display: DisplaySettings;
  autoHeight: boolean;
  contentClassName?: string;
  emptyMessage: ReactNode;
  trailing: ReactNode;
  onOpenSkill: (name: string) => void;
  onFork: (message: ChatItem) => void;
  rewind?: TranscriptRewind;
  renderHandOff: (message: ChatItem) => ReactNode;
  onOpenForkSource: (sourceId: string) => void;
  resolveFileLink: (href: string) => AgentFileLink | undefined;
  onFileLinkContextMenu: (href: string, anchor: HTMLAnchorElement) => boolean;
  onOpenChangedFile?: (path: string) => void;
}) {
  const { t } = useTranslation(["acp", "agent"]);
  const focus = useAcpSelector(s => s.turnFocus?.sessionId === sessionId ? s.turnFocus : undefined);
  const focusTurn = useMemo(() => focus && { turnId: focus.turnId, done: () => consumeTurnFocus(focus) }, [focus]);
  const hostActive = useContext(SidebarHostActiveContext);
  const stream = useAcpSessionStream(sessionId, hostActive);

  const streamThoughtItem = useMemo<ChatItem | null>(
    () =>
      stream?.thought
        ? {
            id: STREAM_THOUGHT_ID,
            role: "thinking",
            text: stream.thought,
            time: stream.startedAt,
            ...(stream.turnId ? { turnId: stream.turnId } : {}),
          }
        : null,
    [stream?.thought, stream?.startedAt, stream?.turnId],
  );
  const streamTextItem = useMemo<ChatItem | null>(
    () =>
      stream?.text
        ? {
            id: STREAM_TEXT_ID,
            role: "assistant",
            text: stream.text,
            time: stream.startedAt,
            ...(stream.turnId ? { turnId: stream.turnId } : {}),
          }
        : null,
    [stream?.text, stream?.startedAt, stream?.turnId],
  );
  const transcript = useMemo(
    () => appendAcpStreamingItems(historyTranscript, streamThoughtItem, streamTextItem),
    [historyTranscript, streamThoughtItem, streamTextItem],
  );

  return (
    <AgentTranscript
      focusTurn={focusTurn}
      renderFooter={renderFooter}
      sessionId={sessionId}
      onOpenSkill={onOpenSkill}
      messages={transcript.messages}
      historyLoading={false}
      streaming={transcript.streaming}
      backgroundWaitLabel={
        transcript.waitingForSchedule && !hasPendingPermissions
          ? t("session.waitingForSchedule")
          : undefined
      }
      status={status}
      onFork={onFork}
      rewind={rewind}
      renderHandOff={renderHandOff}
      onOpenForkSource={onOpenForkSource}
      resolveFileLink={resolveFileLink}
      onFileLinkContextMenu={onFileLinkContextMenu}
      workspaceRoot={cwd}
      onOpenChangedFile={onOpenChangedFile}
      workingLabel={t("agent:work.waitingFor", { agent: harnessName })}
      display={display}
      autoHeight={autoHeight}
      contentClassName={contentClassName}
      emptyMessage={emptyMessage}
      trailing={trailing}
    />
  );
});

/**
 * Status row, transcript, permission gates and composer of one ACP session.
 * Shared by the session editor tab and the wiki `acp` cell.
 */
export function AcpSessionBody({
  detail,
  sourceEditorId,
  autoHeight = false,
  showComposer = true,
  contentClassName,
  composerClassName,
  emptyMessage,
  headerActions = null,
}: {
  detail: SessionDetail;
  sourceEditorId?: string;
  /** true lets the outer container scroll (canvas card); false uses the
   *  transcript's own ScrollArea (standalone tab & fullscreen/tiled cell). */
  autoHeight?: boolean;
  /** false hides the composer (the wiki `acp` cell shows it only in edit mode). */
  showComposer?: boolean;
  contentClassName?: string;
  composerClassName?: string;
  emptyMessage?: string;
  /** Extra controls at the trailing end of the status row. */
  headerActions?: ReactNode;
}) {
  const { t } = useTranslation(["acp", "agent"]);
  const { t: workText } = useTranslation("work");
  const runtime = useWorkbenchRuntime();
  const harnesses = useAcpSelector((snap) => snap.harnesses);
  const localErrors = useAcpSelector((snap) => snap.localErrors[detail.id]);
  const pendingPrompts = useAcpSelector((snap) => snap.pendingPrompts[detail.id]);
  const distillationsEntry = useAcpSelector((snap) => snap.distillations[detail.id]);
  // Coarse streaming flags only: changes at turn start/end, never on token chunks,
  // so `AcpSessionBody` and `AgentComposer` stay completely idle while streaming.
  const streamMeta = useAcpSelector(
    (snap) => {
      const buf = snap.streaming[detail.id];
      return {
        turnId: buf?.turnId,
        active: Boolean(buf?.text || buf?.thought),
      };
    },
    (a, b) => a.turnId === b.turnId && a.active === b.active,
  );
  const streamTurnId = streamMeta.turnId;
  const hasActiveStream = streamMeta.active;

  const [draft, setDraft] = useState("");
  const work = useSessionWork(detail, false, !!detail.work_context);
  const scope = detail.id + "/" + detail.work_context?.task_id + "/" + detail.work_context?.run_id;
  const [revisionScope, setRevisionScope] = useState<string>();
  const [accepting, setAccepting] = useState<TaskAcceptance>();
  const modes = useComposerModes({
    scope,
    session: detail,
    task: work?.bound,
    projectId: work?.projectId,
    onError: cause => reportAcpSessionError(detail.id, cause),
  });
  const goal = modes.mode === "goal";
  const revising = goal && revisionScope === scope;
  const discussion = goal && work?.reviewed && !revising;
  const revisionFocus = useAcpSelector(s => s.revisionFocus?.sessionId === detail.id ? s.revisionFocus : undefined);
  useEffect(() => {
    setRevisionScope(undefined);
    setAccepting(undefined);
  }, [scope]);
  useEffect(() => {
    if (!goal) setRevisionScope(undefined);
  }, [goal]);
  useEffect(() => {
    if (!showComposer || !revisionFocus || !work?.snapshot) return;
    consumeRevisionFocus(revisionFocus);
    if (work.canRevise && work.target?.run_id === revisionFocus.runId) {
      if (!goal) void modes.select("goal");
      setRevisionScope(scope);
    }
  }, [revisionFocus, scope, showComposer, work?.canRevise, work?.target, work?.snapshot]);
  const [startingSessionId, setStartingSessionId] = useState<string>();
  const sessionStarts = useRef(new Map<string, Promise<void>>());
  const [stoppingSessionId, setStoppingSessionId] = useState<string>();
  const sessionStops = useRef(new Set<string>());
  const inFlightAttachments = useRef(new Set<ContextResource>());
  const [probingCommands, setProbingCommands] = useState(false);
  const [forking, setForking] = useState(false);
  const forkingRef = useRef(false);
  const [rewindTarget, setRewindTarget] = useState<AcpRewindTarget | null>(null);
  const [rewinding, setRewinding] = useState(false);
  const rewindingRef = useRef(false);
  const [archiving, setArchiving] = useState(false);
  const [distilling, setDistilling] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const distillations = distillationsEntry ?? [];
  const canDistill =
    detail.research_task !== "experience_distillation" &&
    detail.research_task !== "verify_citations";
  const hasDistillableHistory = useMemo(
    () => detail.events.some((event) => event.kind === "assistant_message"),
    [detail.events],
  );
  const distillRunning =
    distilling || distillations.some((item) => item.status === "running");
  const distillDisabled = distillRunning || !hasDistillableHistory;
  const distillLabel = distillRunning
    ? t("session.distilling")
    : !hasDistillableHistory
      ? t("session.distillEmpty")
      : t("session.distillNow");

  useEffect(() => {
    if (canDistill && distillationsEntry === undefined) {
      void loadAcpSessionDistillations(detail.id);
    }
  }, [distillationsEntry, canDistill, detail.id]);

  const handleToggleArchived = useCallback(async () => {
    if (archiving) return;
    setArchiving(true);
    try {
      const updated = await archiveAcpSession(detail.id, !detail.archived);
      applyAcpEvent({ kind: "session_updated", session: updated });
      void refreshAcpOverview({ silent: true });
    } catch (cause) {
      reportAcpSessionError(detail.id, cause);
    } finally {
      setArchiving(false);
    }
  }, [archiving, detail.archived, detail.id]);

  const [sideQuestion, setSideQuestion] = useState<{
    sessionId: string;
    question: string;
    closing?: boolean;
    answer: string;
    streaming: boolean;
    error?: string;
  }>();
  const sideRequest = useRef<AbortController | null>(null);
  useEffect(() => () => sideRequest.current?.abort(), [detail.id]);

  const askSideQuestion = useCallback(async (question: string) => {
    if (!question) {
      toast.error(t("session.btwEmpty"));
      return;
    }
    sideRequest.current?.abort();
    const request = new AbortController();
    sideRequest.current = request;
    const pending = { sessionId: detail.id, question };
    let answer = "";
    setSideQuestion({ ...pending, answer, streaming: true });
    try {
      for await (const delta of askAcpSideQuestion(detail.id, question, request.signal)) {
        if (request.signal.aborted) return;
        answer += delta;
        setSideQuestion({ ...pending, answer, streaming: true });
      }
      if (!request.signal.aborted) setSideQuestion({ ...pending, answer, streaming: false });
    } catch (cause) {
      if (!request.signal.aborted) {
        const error = cause instanceof Error ? cause.message : String(cause);
        setSideQuestion({ ...pending, answer, streaming: false, error });
      }
    } finally {
      if (sideRequest.current === request) sideRequest.current = null;
    }
  }, [detail.id, t]);

  const runFork = useCallback(
    async (through?: { seq?: number; turnId?: string }) => {
      if (forkingRef.current) return;
      forkingRef.current = true;
      setForking(true);
      try {
        const origin = activeProjectId();
        const forked = await forkAcpSession(detail.id, {
          ...(through?.seq !== undefined ? { through_seq: through.seq } : {}),
          ...(through?.turnId ? { through_turn_id: through.turnId } : {}),
        });
        cacheAcpSessionDetail(forked);
        if (origin === activeProjectId()) openAcpSessionTab(forked.id, forked.title);
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : String(cause));
      } finally {
        forkingRef.current = false;
        setForking(false);
      }
    },
    [detail.id],
  );
  // Hand the conversation through a message to another harness: a new chat
  // starts there with everything up to that message as context. The source
  // chat is left as it is, so this needs no idle session.
  const runHandoff = useCallback(
    async (harnessId: string, point: HandOffPoint) => {
      try {
        const origin = activeProjectId();
        const handed = await handoffAcpSession(detail.id, harnessId, point);
        cacheAcpSessionDetail(handed);
        if (origin === activeProjectId()) openAcpSessionTab(handed.id, handed.title);
      } catch (cause) {
        reportAcpSessionError(detail.id, cause);
      }
    },
    [detail.id],
  );

  // Where a hand-off through each message ends. An assistant row hands off
  // through its own finished response; a user row through the finished
  // response before it, so the question is asked anew over there.
  const handOffPoints = useMemo(() => {
    const points = new Map<number, HandOffPoint>();
    const settledTurns = new Set<string>();
    for (const event of detail.events) {
      if (event.turn_id && (event.kind === "turn_end" || event.kind === "error")) {
        settledTurns.add(event.turn_id);
      }
    }
    let previous: { turnId: string } | null = null;
    for (const event of detail.events) {
      if (event.kind === "user_prompt" && previous) {
        points.set(event.seq * 4, { through_turn_id: previous.turnId });
      }
      if (event.kind === "assistant_message" && event.turn_id && settledTurns.has(event.turn_id)) {
        previous = { turnId: event.turn_id };
      }
    }
    return points;
  }, [detail.events]);
  const renderHandOff = useCallback(
    (message: ChatItem) => {
      const point =
        message.sourceSeq === undefined
          ? undefined
          : message.forkable
            ? { through_seq: message.sourceSeq }
            : handOffPoints.get(message.id);
      if (!point) return undefined;
      return (
        <AcpHandOffMenu
          sessionId={detail.id}
          point={point}
          harnesses={harnesses}
          currentHarnessId={detail.harness_id}
          onHandedOff={runHandoff}
        />
      );
    },
    [harnesses, detail.harness_id, detail.id, handOffPoints, runHandoff],
  );

  const handleForkResponse = useCallback(
    (message: ChatItem) => {
      if (message.sourceSeq === undefined) return;
      void runFork({ seq: message.sourceSeq, turnId: message.turnId });
    },
    [runFork],
  );
  const skillPreset = harnesses.find(harness => harness.id === detail.harness_id)?.preset;
  const openSkill = useCallback((name: string) => {
    openAcpSkillBrowser({ name, cwd: detail.cwd, ...(skillPreset && { preset: skillPreset }) });
  }, [detail.cwd, skillPreset]);
  const handleOpenForkSource = useCallback((sourceId: string) => {
    openAcpSessionTab(sourceId);
  }, []);

  const historyTranscript = useMemo(
    () =>
      acpHistoryMessages(detail.events, {
        sessionStatus: detail.status,
        lastError: detail.status === "error" ? detail.last_error : null,
        localErrors,
        forkedFrom: detail.forked_from,
        harnesses,
        streamTurnId,
      }),
    [detail.events, detail.forked_from, detail.last_error, detail.status, localErrors, harnesses, streamTurnId],
  );

  // Map harness-reported commands & disk-scanned skills plus session lifecycle
  // commands into the composer's Orca-style slash command catalog.
  const slashCommands = useMemo<SlashCommandItem[]>(() => {
    // `/rename` is always handled locally by Autonomics so it updates the
    // stored session title directly without forwarding a turn to the harness
    // (even when a harness such as Codex advertises its own `rename` command).
    const items: SlashCommandItem[] = detail.available_commands
      .filter((command) => !(command.kind !== "skill" && command.name.toLowerCase() === "rename"))
      .map((command) => ({
        name: command.name,
        kind: command.kind,
        invokePrefix: command.invoke_prefix,
        invokeName: command.invoke_name,
        description: command.description,
        inputHint: command.input_hint,
        builtin: command.builtin,
      }));
    items.unshift({
      name: "btw",
      kind: "command",
      description: t("session.btwDescription"),
      inputHint: t("session.btwHint"),
      builtin: true,
      independent: true,
      onRun: askSideQuestion,
    });
    const hasRestart = items.some((item) => item.name.toLowerCase() === "restart");
    if (!hasRestart) {
      items.push({
        name: "restart",
        kind: "command",
        description: t("session.slashRestartDesc"),
        builtin: true,
        onRun: async () => {
          try {
            const restarted = await restartAcpSession(detail.id);
            cacheAcpSessionDetail(restarted);
          } catch (cause) {
            reportAcpSessionError(detail.id, cause);
          }
        },
      });
    }
    const hasFork = items.some((item) => item.name.toLowerCase() === "fork");
    if (!hasFork && !forking) {
      items.push({
        name: "fork",
        kind: "command",
        description: t("session.slashForkDesc"),
        builtin: true,
        onRun: () => {
          void runFork();
        },
      });
    }
    items.push({
      name: "rename",
      kind: "command",
      description: t("session.renameTitle"),
      inputHint: t("session.renameInputHint"),
      builtin: true,
      independent: true,
      onRun: async (args) => {
        const title = args.trim();
        if (!title) {
          toast.error(t("session.renameEmptyError"));
          return;
        }
        try {
          await renameAcpSession(detail.id, title);
          await loadAcpSessionDetail(detail.id);
        } catch (cause) {
          reportAcpSessionError(detail.id, cause);
        }
      },
    });
    return items;
  }, [askSideQuestion, detail.available_commands, detail.id, forking, runFork, t]);

  const handleSlashOpen = () => {
    if (detail.live) return;
    setProbingCommands(true);
    void discoverAcpSessionCommands(detail.id, true).finally(() => {
      setProbingCommands(false);
    });
  };

  // Shared agent lifecycle vocabulary: drives the status icon, the composer's
  // send/cancel button and the transcript's work containers.
  const status = acpAgentStatus(detail.status);
  const models = acpModelSource(detail);
  const effort = acpEffortSource(detail);
  const speed = detail.config_options.find(
    (option) => option.id === "fast-mode" && option.options.length > 0,
  );
  const currentModelName =
    models?.choices.find((choice) => choice.value === models.current)?.name ?? models?.current ?? null;
  const queuedMessages = useMemo<QueuedMessage[]>(() => {
    if (!detail.queued_prompts?.length && !pendingPrompts?.length) return [];
    // The transcript confirms handoff even if a stale queue snapshot arrives later.
    const startedTurnIds = new Set(
      detail.events.filter((event) => event.kind === "user_prompt").map((event) => event.turn_id),
    );
    const serverQueued: QueuedMessage[] = (detail.queued_prompts ?? [])
      .filter((item) => !startedTurnIds.has(item.id))
      .map((item) => ({
        id: item.id,
        text: item.text,
        status: "queued",
        mutable: true,
        scheduledAt: item.scheduled_at,
        taskLabel: [
          item.plan_only ? workText("modes.plan") : item.goal ? workText("modes.goal") : undefined,
          item.task_target && (work?.tree.all.get(item.task_target.task_id)?.title ?? item.task_target.task_id),
          item.task_intent && workText(item.task_intent === "revise" ? "turnRevise" : "turnDiscussion"),
        ].filter(Boolean).join(" · ") || undefined,
      }));
    const serverIds = new Set(serverQueued.map((item) => String(item.id)));
    const localPending: QueuedMessage[] = (pendingPrompts ?? [])
      .filter(
        (item) => !item.turnId || (!startedTurnIds.has(item.turnId) && !serverIds.has(item.turnId)),
      )
      .map((item) => ({
        id: item.localId,
        text: item.text,
        status: item.status,
        mutable: false,
        scheduledAt: item.scheduledAt,
      }));
    return [...serverQueued, ...localPending];
  }, [detail.events, detail.queued_prompts, pendingPrompts, work?.tree, workText]);

  const handleEditQueued = useCallback(
    async (turnId: string, text: string) => {
      await updateAcpQueuedPrompt(detail.id, turnId, text);
    },
    [detail.id],
  );
  const handleDeleteQueued = useCallback(
    async (turnId: string) => {
      await deleteAcpQueuedPrompt(detail.id, turnId);
    },
    [detail.id],
  );
  const handleReorderQueued = useCallback(
    async (ids: string[]) => {
      await reorderAcpQueuedPrompts(detail.id, ids);
    },
    [detail.id],
  );
  const handleSteerQueued = useCallback(
    async (turnId: string) => {
      await steerAcpQueuedPrompt(detail.id, turnId);
    },
    [detail.id],
  );
  const harnessIcon = useMemo(
    () => resolveHarnessIconProps(detail, harnesses),
    [harnesses, detail],
  );

  const basket = useContextBasket()?.forScope(`acp:${detail.id}`, detail.title);

  const handleSend = async (textOverride?: string, scheduledAt?: number, mentions: PromptFileMention[] = []) => {
    if (rewindingRef.current) {
      toast.message(t("rewind.pending"));
      return;
    }
    const sent = textOverride ?? draft;
    const assigned = (basket?.resources ?? []).filter(item => !inFlightAttachments.current.has(item));
    const parsed = parseContextMessage(sent);
    const resources = combineResources(parsed?.resources ?? [], assigned);
    const { attachments, references } = splitContextImages(resources);
    if (attachments.length !== resources.filter(item => item.kind === "image").length) {
      reportAcpSessionError(detail.id, t("agent:image.unsupported"));
      return;
    }
    if (attachments.length > 16 || attachments.some(item => item.data.length > Math.ceil(8 * 1024 * 1024 / 3) * 4)) {
      reportAcpSessionError(detail.id, t("agent:image.totalTooLarge"));
      return;
    }
    const text = parsed?.text ?? sent;
    const leading = text.length - text.trimStart().length;
    const fileMentions = mentions.map(item => ({ ...item, from: item.from - leading }));
    const body = text.trim() + serializeContext(references);
    if (!body && !attachments.length) return;
    assigned.forEach(item => inFlightAttachments.current.add(item));
    setDraft("");
    try {
      if (modes.writing) throw new Error(workText("saving"));
      if (revising && !work?.canRevise) throw new Error(workText("turnReviseUnavailable"));
      if (goal && !text.trim()) throw new Error(workText("modeNeedsPrompt"));
      const adopting = goal && work?.bound && pendingPlan(work.bound);
      const target = adopting ? detail.work_context : goal ? work?.target : undefined;
      if (goal && detail.work_context && (!target || !work?.bound)) {
        throw new Error(work?.blocker ? workText("waitingPrevious", { title: work.blocker.title }) : workText("goalUnavailable"));
      }
      const task = await modes.prepare();
      const run = task?.current;
      const project = goal && !detail.work_context ? work?.projectId : undefined;
      const taskOptions: PromptTaskOptions = {
        skip_task: !target && !project ? true : undefined,
        goal_project_id: project,
        task_target: target ?? undefined,
        task_intent: discussion ? "discussion" : revising ? "revise" : undefined,
        plan_only: modes.mode === "plan" || undefined,
        execution_policy: goal && !discussion ? {
          mode: "goal", persistent: modes.persistent || undefined, task_version: task?.version,
          plan_revision: adopting && task?.plan?.status === "approved" ? task.plan.revision : undefined,
          after_turn: run && ["running", "dispatching"].includes(run.status) ? run.binding?.turn_id : undefined,
        } : undefined,
      };
      await submitAcpPrompt(detail.id, body, attachments, scheduledAt, fileMentions, taskOptions);
      if (revising) setRevisionScope(undefined);
      basket?.clearSent(assigned);
    } catch (cause) {
      // A failed POST keeps the request, images included, for retry.
      setDraft((current) =>
        current.trim() ? restoreFailedContextDraft(current, sent) : sent,
      );
      reportAcpSessionError(detail.id, cause);
    } finally {
      assigned.forEach(item => inFlightAttachments.current.delete(item));
    }
  };

  const workspaceId = detail.workspace_id;
  const [fileLinkMenu, setFileLinkMenu] = useState<{ href: string; path: string; anchor: HTMLAnchorElement } | null>(null);
  const nativeFileActions = typeof window !== "undefined" && Boolean(window.autonomicsDesktop?.openAcpWorkspaceFile);
  const { describeFileLink, openMessageFileLink, openNativeFile } =
    useAcpFileLinks(workspaceId, detail.cwd, sourceEditorId);

  const showFileLinkMenu = useCallback((href: string, anchor: HTMLAnchorElement) => {
    if (!workspaceId || !isFileLink(href)) return false;
    const target = resolveAcpFileLink(href, detail.cwd);
    if (!target) return false;
    setFileLinkMenu({ href, path: target.path, anchor });
    return true;
  }, [detail.cwd, workspaceId]);

  const searchWorkspaceFiles = useCallback((query: string, signal: AbortSignal) =>
    workspaceId ? searchAcpWorkspaceFiles(workspaceId, query, signal) : Promise.resolve([]),
  [workspaceId]);

  const startHarness = () => {
    const id = detail.id;
    const pending = sessionStarts.current.get(id);
    if (pending) return pending;

    setStartingSessionId(id);
    const start = startAcpSession(id)
      .then(cacheAcpSessionDetail)
      .catch((cause: unknown) => {
        reportAcpSessionError(id, cause);
        throw cause;
      })
      .finally(() => {
        sessionStarts.current.delete(id);
        setStartingSessionId((current) => current === id ? undefined : current);
      });
    sessionStarts.current.set(id, start);
    return start;
  };

  const stopHarness = async () => {
    const id = detail.id;
    if (sessionStops.current.has(id)) return;
    sessionStops.current.add(id);
    setStoppingSessionId(id);
    try {
      const session = await stopAcpSession(id);
      applyAcpEvent({ kind: "session_updated", session });
    } catch (cause) {
      reportAcpSessionError(id, cause);
    } finally {
      sessionStops.current.delete(id);
      setStoppingSessionId((current) => current === id ? undefined : current);
    }
  };

  const harnessStarting = startingSessionId === detail.id || detail.status === "starting";
  const rewindDisabledReason = useMemo(() => {
    if (rewinding) return t("rewind.pending");
    const busy =
      harnessStarting ||
      stoppingSessionId === detail.id ||
      detail.status === "running" ||
      detail.status === "starting" ||
      detail.status === "waiting_permission" ||
      queuedMessages.length > 0 ||
      detail.pending_permissions.length > 0 ||
      hasActiveStream;
    return busy ? t("rewind.busy") : null;
  }, [
    detail.id,
    detail.pending_permissions.length,
    detail.status,
    harnessStarting,
    queuedMessages.length,
    rewinding,
    stoppingSessionId,
    hasActiveStream,
    t,
  ]);

  const handleConfirmRewind = useCallback(
    async (seq: number, restoreFiles: boolean) => {
      if (rewindingRef.current) return;
      rewindingRef.current = true;
      setRewinding(true);
      const expectedLastSeq = detail.events.length
        ? detail.events[detail.events.length - 1].seq
        : undefined;
      try {
        const result = await rewindAcpSession(detail.id, {
          seq,
          ...(expectedLastSeq !== undefined ? { expected_last_seq: expectedLastSeq } : {}),
          restore_files: restoreFiles,
        });
        applyAcpEvent({
          kind: "session_rewound",
          session_id: detail.id,
          detail: result.detail,
        });
        setRewindTarget(null);
        const parsed = parseContextMessage(result.rewound_text);
        if (parsed?.resources?.length && basket) {
          basket.addMany(parsed.resources);
        }
        const returnedText = parsed ? parsed.text : result.rewound_text;
        if (returnedText) {
          setDraft(returnedText);
        }
        if (restoreFiles && result.files_restored === false) {
          toast.error(
            result.files_rollback_incomplete
              ? t("rewind.filesRestorePartialAfterRewind")
              : t("rewind.filesRestoreFailedAfterRewind"),
          );
        }
        requestAnimationFrame(() => {
          const input = rootRef.current?.querySelector<HTMLElement>("textarea, [contenteditable='true']");
          input?.focus();
        });
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : String(cause));
      } finally {
        rewindingRef.current = false;
        setRewinding(false);
      }
    },
    [basket, detail.events, detail.id, t],
  );

  const transcriptRewind = useMemo<TranscriptRewind | undefined>(() => {
    if (!showComposer) return undefined;
    return {
      disabledReason: rewindDisabledReason,
      canRewind: (message) => message.role === "user" && message.sourceSeq !== undefined,
      onRewind: (message) => {
        if (message.sourceSeq === undefined) return;
        setRewindTarget({ seq: message.sourceSeq });
      },
    };
  }, [rewindDisabledReason, showComposer]);

  // The prompt endpoint starts a stopped harness when sending a draft.
  const harnessActivation = harnessStarting
    ? { label: t("session.harnessStarting", { name: detail.harness_name }), pending: true as const }
    : !detail.live
      ? {
        label: t("session.harnessStart", { name: detail.harness_name }),
        onActivate: () => void startHarness().catch(NOOP),
      }
      : undefined;

  const permissions = useMemo(
    () => detail.pending_permissions.filter((request) => !request.question),
    [detail.pending_permissions],
  );
  const questions = useMemo(
    () =>
      detail.pending_permissions
        .filter((request) => request.question)
        .sort((a, b) => a.created_at - b.created_at || a.request_id.localeCompare(b.request_id))
        .map((request) => <AcpQuestionCard key={request.request_id} request={request} />),
    [detail.pending_permissions],
  );
  const queuedCompaction = [...(pendingPrompts ?? []), ...(detail.queued_prompts ?? [])]
    .some(({ text }) => /^[/$]compact(?:\s|$)/i.test(text.trimStart()));
  const compacting = queuedCompaction || historyTranscript.messages.some((message) => message.compaction?.running);
  const resolvedEmptyMessage = useMemo(
    () =>
      emptyMessage ?? (
        <div className="mx-auto flex max-w-md flex-col items-center gap-2.5 py-6 text-center">
          <AcpAgentIcon {...harnessIcon} variant="badge" size={20} />
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">
              {detail.harness_name} · {t("session.emptyTitle")}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("session.emptyHint")}
            </p>
          </div>
        </div>
      ),
    [detail.harness_name, emptyMessage, harnessIcon, t],
  );
  const transcriptTrailing = useMemo(
    () => (
      <>
        {!showComposer && questions}
        {permissions.map((permission, index) => (
          <AcpPermissionGate
            key={permission.request_id}
            permission={permission}
            sessionId={detail.id}
            queueIndex={index}
            queueTotal={permissions.length}
            onResolved={() => void loadAcpSessionDetail(detail.id)}
          />
        ))}
      </>
    ),
    [detail.id, permissions, questions, showComposer],
  );
  const [bindingSession, setBindingSession] = useState<string>();
  const binding = bindingSession === detail.id;
  const taskBusy = !!rewindDisabledReason || archiving;
  const acceptance = useMemo(() => {
    const kind = work?.acceptance;
    const task = work?.bound;
    if (!showComposer || taskBusy || binding || !kind || !task) return;
    return { kind, runId: task.current?.id, open: (turnId?: string) => setAccepting({ kind, task, turnId }) };
  }, [showComposer, taskBusy, binding, work?.acceptance, work?.bound]);
  const renderFooter = useTaskTurnLinks(detail.id, work?.snapshot, historyTranscript.messages,
    acceptance?.kind === "audit" ? acceptance : undefined);
  const bindGoal = goal && !!work && !detail.work_context;
  const boundGoal = goal && !!detail.work_context;
  const taskControl = <ComposerTask key={detail.id} detail={detail} busy={taskBusy} onAccept={acceptance?.open}
    progress={modes.goalProgress} revising={revising} onRevise={next => setRevisionScope(next ? scope : undefined)}
    saving={binding} onSaving={pending => setBindingSession(current => pending ? detail.id : current === detail.id ? undefined : current)} />;
  const composer = showComposer ? (
    <AgentComposer
      headerControl={(boundGoal || modes.hint || modes.goalProgress) && <>
        {boundGoal ? taskControl : modes.goalProgress}
        {modes.hint && <div className="truncate px-2 py-1 text-xs text-muted-foreground" title={modes.hint}>{modes.hint}</div>}
      </>}
      toolbarControl={<div role="group" aria-label={workText("executionModes")} data-work-mode={modes.mode}
        className={bindGoal ? "flex shrink-0 items-center rounded-md bg-current/10" : "contents"}>
        {modes.trigger}
        {bindGoal && <>
          <span aria-hidden="true" className="h-3.5 w-px bg-current/25" />
          {taskControl}
        </>}
        {goal && !discussion && modes.persistentControl}
      </div>}
      sendDisabled={binding || modes.writing}
      placeholder={discussion ? workText("turnDiscussionHint") : modes.placeholder}
      contextAttachments={basket?.resources.filter(item => !inFlightAttachments.current.has(item))}
      onRemoveContext={basket?.remove}
      onPasteContext={basket?.addMany}
      activeAgent={detail.id}
      searchWorkspaceFiles={workspaceId ? searchWorkspaceFiles : undefined}
      draft={draft}
      promptSuggestion={!modes.placeholder && detail.live && detail.status === "idle" && !queuedMessages.length ? detail.prompt_suggestion : null}
      pendingQuestions={questions.length ? questions : undefined}
      replaceCancelWithSend
      busy={null}
      streamingActive={hasActiveStream}
      status={status}
      activation={stoppingSessionId === detail.id
        ? { label: t("session.harnessStopping", { name: detail.harness_name }), pending: true }
        : harnessActivation}
      emptyDraftAction={detail.live && detail.status === "idle" && !queuedMessages.length
        ? { label: t("session.stop"), onActivate: () => void stopHarness() }
        : undefined}
      currentModelId={models?.current}
      currentModelName={currentModelName}
      availableModels={models?.choices}
      onLoadModels={async () => {
        if (sessionStops.current.has(detail.id) || models || (detail.live && detail.status !== "starting")) return;
        await startHarness();
      }}
      onChangeModel={async (id) => {
        if (!models) return;
        const pending = models.kind === "config"
          ? setAcpConfigOption(detail.id, models.optionId, id)
          : setAcpModel(detail.id, id);
        await pending.catch(cause => reportAcpSessionError(detail.id, cause));
      }}
      contextUsage={summarizeReportedUsage(detail.usage?.used, detail.usage?.size)}
      agentEffort={effort ? effort.current : undefined}
      effortOptions={effort?.choices}
      onRefreshEffort={NOOP}
      onChangeEffort={async (_session, value) => {
        if (!effort) return;
        await setAcpConfigOption(detail.id, effort.optionId, value).catch((cause) =>
          reportAcpSessionError(detail.id, cause),
        );
      }}
      showEffort={Boolean(effort)}
      speed={speed && {
        current: speed.current_value,
        options: speed.options,
        onChange: async (value) => {
          await setAcpConfigOption(detail.id, speed.id, value).catch((cause) =>
            reportAcpSessionError(detail.id, cause),
          );
        },
      }}
      permission={{
        value: detail.permission_mode,
        label: t(`permissions.${detail.permission_mode}`),
        icon: <PermissionModeIcon mode={detail.permission_mode} />,
      }}
      permissionOptions={PERMISSION_MODES.map((mode) => ({
        value: mode,
        label: t(`permissions.${mode}`),
        description: t(PERMISSION_DESCRIPTION_KEYS[mode]),
        icon: <PermissionModeIcon mode={mode} />,
      }))}
      onChangePermission={async (id, value) => {
        try {
          await updateAcpSession(id, { permission_mode: value as PermissionMode });
          // PATCH returns only the summary; re-read so the pill tracks the stored policy.
          await loadAcpSessionDetail(id);
        } catch (cause) {
          reportAcpSessionError(id, cause);
        }
      }}
      showCompact={detail.available_commands.some((command) => command.name === "compact")}
      // Pasted images go out as native ACP image blocks (saved to a file and
      // referenced by path when the harness lacks `promptCapabilities.image`).
      contextControl={
        canDistill ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={distillDisabled}
            data-testid="acp-session-distill"
            aria-label={distillLabel}
            title={distillLabel}
            className="min-h-12 w-full justify-start gap-3 rounded-xl px-3 text-sm md:size-7 md:min-h-0 md:justify-center md:px-0 md:pointer-coarse:size-11"
            onClick={() => {
              if (distillDisabled) return;
              setDistilling(true);
              void distillAcpSession(detail.id, true)
                .then((record) => {
                  applyAcpEvent({ kind: "wiki_distillation_updated", record });
                  toast.success(t("session.distillStarted"));
                })
                .catch((cause) => reportAcpSessionError(detail.id, cause))
                .finally(() => setDistilling(false));
            }}
          >
            {distillRunning ? (
              <LoaderCircle className="size-3.5 animate-spin text-primary" />
            ) : (
              <Sparkles className="size-3.5" />
            )}
            <span className="truncate md:hidden">{distillLabel}</span>
          </Button>
        ) : null
      }
      onDraftChange={setDraft}
      onSend={(textOverride, mentions) => void handleSend(textOverride, undefined, mentions)}
      onSchedule={binding || harnessStarting || stoppingSessionId === detail.id
        ? undefined : (scheduledAt, mentions) => void handleSend(undefined, scheduledAt, mentions)}
      onCancel={() =>
        void cancelAcpTurn(detail.id).catch((cause) => reportAcpSessionError(detail.id, cause))
      }
      compacting={compacting}
      onCompact={() =>
        submitAcpPrompt(detail.id, "/compact").catch((cause) =>
          reportAcpSessionError(detail.id, cause),
        )
      }
      slashCommands={slashCommands}
      slashLoading={probingCommands}
      onSlashOpen={handleSlashOpen}
    />
  ) : null;

  return (
    <div
      ref={rootRef}
      className={
        autoHeight
          ? "flex min-h-full min-w-0 flex-col"
          : "flex h-full min-h-0 min-w-0 flex-1 flex-col"
      }
      data-acp-session={detail.id}
      data-context-drop={basket?.scope ?? undefined}
    >
      {accepting && <TaskAcceptanceDialog action={accepting} sourceEditorId={sourceEditorId}
        invalidated={acceptance?.kind !== accepting.kind || acceptance.runId !== accepting.task.current?.id}
        dismiss={() => setAccepting(undefined)} />}
      <div data-session-header={sourceEditorId && !detail.handoff?.context_pending ? "standalone" : undefined} className="tab-header flex items-center gap-1.5 md:gap-2 overflow-hidden border-b px-2 md:px-1.5 text-xs text-muted-foreground">
        <AgentStatusIcon status={status} />
        {detail.forked_from && (
          <GitFork
            aria-hidden
            className="size-3 shrink-0 text-muted-foreground"
          />
        )}
        <span className="min-w-0 truncate font-medium text-foreground">{detail.title}</span>
        {detail.research_task === "experience_distillation" && (
          <Badge variant="outline" className="h-4 shrink-0 gap-1 px-1.5 text-[10px]" data-acp-session-distill-badge="">
            <Sparkles className="size-2.5 text-primary" />
            {t("session.distillBadge")}
          </Badge>
        )}
        {detail.archived && (
          <Badge variant="secondary" className="h-4 shrink-0 gap-1 px-1.5 text-[10px]" data-acp-session-archived-badge="">
            <Archive className="size-2.5" />
            {t("session.archivedBadge")}
          </Badge>
        )}
        <span className="shrink-0">·</span>
        <span
          className="inline-flex max-w-36 shrink-0 items-center gap-1.5 sm:max-w-none"
          title={detail.cwd}
          data-acp-harness-badge=""
        >
          <AcpAgentIcon {...harnessIcon} variant="inline" size={14} />
          <span className="truncate">{detail.harness_name}</span>
        </span>
        {detail.handoff?.context_pending && (
          <span
            className="inline-flex min-w-0 max-w-48 shrink items-center gap-1 text-primary sm:max-w-none"
            title={t("session.handoffPending", { name: detail.harness_name })}
            data-acp-handoff-pending=""
          >
            <ArrowLeftRight aria-hidden className="size-3 shrink-0" />
            <span className="truncate">{t("session.handoffPending", { name: detail.harness_name })}</span>
          </span>
        )}
        <span className="hidden sm:inline">·</span>
        <span className="hidden truncate sm:inline">{currentModelName ?? t("agent:header.noModel")}</span>
        <span className="hidden sm:inline">·</span>
        <span className="hidden shrink-0 sm:inline">
          {detail.status === "waiting_permission" && questions.length && !permissions.length
            ? t("question.waiting")
            : t(`status.${detail.status}`)}
        </span>
        {headerActions && <div className="ml-auto flex shrink-0 items-center gap-1">{headerActions}</div>}
      </div>

      {detail.archived && (
        <div
          data-acp-session-archived-banner=""
          className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Archive className="size-3.5 shrink-0" />
            <span className="truncate">{t("session.archivedBanner")}</span>
          </span>
          <Button
            size="xs"
            variant="secondary"
            disabled={archiving}
            data-acp-session-unarchive-btn=""
            onClick={() => void handleToggleArchived()}
          >
            <ArchiveRestore className="size-3" />
            {t("session.unarchive")}
          </Button>
        </div>
      )}

      <DropdownMenu open={fileLinkMenu !== null} onOpenChange={(open) => { if (!open) setFileLinkMenu(null); }}>
        {fileLinkMenu && <DropdownMenuContent
          anchor={fileLinkMenu.anchor}
          finalFocus={() => fileLinkMenu.anchor}
          className="w-max min-w-52 max-w-80"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel className="truncate font-mono text-muted-foreground" title={fileLinkMenu.path}>
              {fileLinkMenu.path}
            </DropdownMenuLabel>
            <DropdownMenuItem onClick={() => openMessageFileLink(fileLinkMenu.href)}>
              <File />{t("session.fileLinkOpen")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!nativeFileActions} onClick={() => openNativeFile(fileLinkMenu.path, "default_app")}>
              <ExternalLink />{t("session.fileLinkDefaultApp")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!nativeFileActions} onClick={() => openNativeFile(fileLinkMenu.path, "containing_folder")}>
              <FolderOpen />{t("session.fileLinkContainingFolder")}
            </DropdownMenuItem>
            {nativeFileActions && acpExternalApps.map(({ action, label, icon: Icon }) => (
              <DropdownMenuItem key={action} onClick={() => openNativeFile(fileLinkMenu.path, action)}>
                <Icon />{t(label)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          {!nativeFileActions && <p className="px-1.5 py-1 text-xs font-normal text-muted-foreground">
            {t("session.fileLinkDesktopOnly")}
          </p>}
        </DropdownMenuContent>}
      </DropdownMenu>

      {/* Shared agent transcript: isolated from composer & suspended when
          its workbench tab is occluded. */}
      <AcpSessionTranscript
        sessionId={detail.id}
        historyTranscript={historyTranscript}
        renderFooter={renderFooter}
        hasPendingPermissions={detail.pending_permissions.length > 0}
        status={status}
        harnessName={detail.harness_name}
        cwd={detail.cwd}
        display={runtime.display}
        autoHeight={autoHeight}
        contentClassName={contentClassName}
        emptyMessage={resolvedEmptyMessage}
        trailing={transcriptTrailing}
        onOpenSkill={openSkill}
        onFork={handleForkResponse}
        rewind={transcriptRewind}
        renderHandOff={renderHandOff}
        onOpenForkSource={handleOpenForkSource}
        resolveFileLink={describeFileLink}
        onFileLinkContextMenu={showFileLinkMenu}
        onOpenChangedFile={workspaceId ? openMessageFileLink : undefined}
      />

      {/* Queued prompts + shared agent composer: users can keep sending while a
          turn is in flight; queued messages drain in FIFO order as each turn ends. */}
      {composer &&
        (composerClassName ? (
          <div className={composerClassName} data-acp-cell-composer="">
            <QueuedMessages
              messages={queuedMessages}
              onEdit={handleEditQueued}
              onDelete={handleDeleteQueued}
              onReorder={handleReorderQueued}
              onSteer={handleSteerQueued}
            />
            {composer}
          </div>
        ) : (
          <>
            <QueuedMessages
              messages={queuedMessages}
              onEdit={handleEditQueued}
              onDelete={handleDeleteQueued}
              onReorder={handleReorderQueued}
              onSteer={handleSteerQueued}
            />
            {composer}
          </>
        ))}
      <Drawer
        showSwipeHandle
        open={sideQuestion?.sessionId === detail.id && !sideQuestion.closing}
        onOpenChange={(open) => {
          if (!open) {
            sideRequest.current?.abort();
            setSideQuestion((current) => current && { ...current, closing: true });
          }
        }}
        onOpenChangeComplete={(open) => {
          if (!open) setSideQuestion((current) => current?.closing ? undefined : current);
        }}
      >
        <DrawerContent className="h-auto max-h-[80dvh]">
          <DrawerHeader className="mx-auto w-full max-w-3xl flex-row items-center justify-between py-2">
            <DrawerTitle>/btw</DrawerTitle>
            <DrawerClose render={<Button variant="ghost" size="icon-sm" />} aria-label={t("session.btwClose")}>
              <X />
            </DrawerClose>
          </DrawerHeader>
          {sideQuestion && (
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 overflow-auto overscroll-contain px-4 pb-6 wrap-anywhere">
              <DrawerDescription className="whitespace-pre-wrap">{sideQuestion.question}</DrawerDescription>
              {sideQuestion.answer && (
                <AssistantMarkdown text={sideQuestion.answer} streaming={sideQuestion.streaming} />
              )}
              {sideQuestion.streaming && !sideQuestion.answer && (
                <p role="status" className="flex items-center gap-2 text-muted-foreground">
                  <Spinner aria-hidden="true" />
                  {t("session.btwWaiting")}
                </p>
              )}
              {sideQuestion.error !== undefined && (
                <>
                  <p role="alert" className="text-destructive">{sideQuestion.error}</p>
                  <Button variant="outline" size="sm" className="self-start" onClick={() => askSideQuestion(sideQuestion.question)}>
                    {t("session.btwRetry")}
                  </Button>
                </>

              )}
            </div>
          )}
        </DrawerContent>
      </Drawer>
      <AcpRewindDialog
        sessionId={detail.id}
        target={rewindTarget}
        submitting={rewinding}
        onClose={() => setRewindTarget(null)}
        onConfirm={(seq, restoreFiles) => void handleConfirmRewind(seq, restoreFiles)}
      />
    </div>
  );
}

export function AcpSessionView(props: {
  sessionId: string;
  sourceEditorId?: string;
  headerActions?: ReactNode;
  onTitleChange?: (title: string) => void;
}) {
  const { t } = useTranslation("acp");
  const { detail, loading } = useAcpSelector(
    (snap) => ({
      detail: snap.details[props.sessionId],
      loading: snap.detailLoading[props.sessionId] ?? false,
    }),
    (a, b) => a.detail === b.detail && a.loading === b.loading,
  );

  useEffect(() => {
    ensureAcpLoaded();
    void loadAcpSessionDetail(props.sessionId);
  }, [props.sessionId]);

  useEffect(() => {
    if (detail?.title) props.onTitleChange?.(detail.title);
  }, [detail?.title, props.onTitleChange]);

  if (!detail) {
    return (
      <div className="grid min-h-0 flex-1 place-items-center px-6 text-sm text-muted-foreground">
        {loading ? t("session.loading") : t("session.notFound")}
      </div>
    );
  }

  return (
    <AcpSessionBody
      detail={detail}
      sourceEditorId={props.sourceEditorId}
      headerActions={props.headerActions}
    />
  );
}

/** Reactive harness icon and status indicator for an ACP workbench tab. */
export function AcpSessionTabIcon({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation("acp");
  const snap = useAcpSelector(
    (state) => {
      const detail = state.details[sessionId];
      const session = detail ?? state.sessions.find((item) => item.id === sessionId);
      const requests = getAcpSessionPendingPermissions(state, sessionId);
      const unread = state.unreadCompletions[sessionId];
      const streaming = Boolean(state.streaming[sessionId]);
      const sending = Boolean(
        state.pendingPrompts[sessionId]?.some((item) => item.status === "sending"),
      );
      return {
        session,
        requests,
        unread,
        streaming,
        sending,
        harnesses: state.harnesses,
      };
    },
    (a, b) =>
      a.session === b.session &&
      a.requests === b.requests &&
      a.unread === b.unread &&
      a.streaming === b.streaming &&
      a.sending === b.sending &&
      a.harnesses === b.harnesses,
  );
  useEffect(() => {
    ensureAcpLoaded();
  }, []);
  const { session, requests, unread, streaming, sending, harnesses } = snap;
  const pending = session?.pending_permissions_count ?? 0;
  // A session summary reports the count before request details are available.
  const attention = pending === 0
    ? null
    : requests.length === pending && requests.every((request) => request.question)
      ? "question"
      : (session?.activity?.pending_question_count ?? 0) >= pending && pending > 0
        ? "question"
        : "approval";
  const attentionLabel = attention === "question" ? t("question.waiting")
    : attention === "approval" ? t("status.waiting_permission")
    : unread
      ? t(unread.failed ? "activity.unreadFailed" : "activity.unreadDone")
      : undefined;
  const AttentionIcon = attention === "question" ? MessageCircleQuestion : ShieldAlert;
  const working = !attention && isAcpSessionWorking(session?.status, { streaming, sending });
  const glyphSize = working ? 10 : 14;
  const iconNode = session ? (
    <AcpAgentIcon
      {...resolveHarnessIconProps(session, harnesses)}
      variant="inline"
      size={glyphSize}
    />
  ) : (
    <AcpAgentIcon name="ACP" variant="inline" size={glyphSize} custom />
  );

  return (
    <span
      data-acp-tab-icon={sessionId}
      data-acp-working={working ? "true" : "false"}
      data-acp-tab-attention={attention ?? undefined}
      title={attentionLabel}
      className="relative inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center gap-0.5"
    >
      {working && (
        <svg
          viewBox="0 0 18 18"
          width={18}
          height={18}
          fill="none"
          aria-hidden="true"
          data-acp-tab-spinner=""
          className="pointer-events-none absolute inset-0 animate-spin text-primary motion-reduce:animate-none"
        >
          <circle
            cx="9"
            cy="9"
            r="8"
            stroke="currentColor"
            strokeOpacity="0.22"
            strokeWidth="1.5"
          />
          <path
            d="M9 1a8 8 0 0 1 8 8"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      )}
      {iconNode}
      {attention && <AttentionIcon data-acp-tab-alert="" className="size-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />}
      {!attention && !working && unread && (
        <span
          aria-hidden="true"
          data-acp-tab-unread={unread.failed ? "error" : "done"}
          className={
            unread.failed
              ? "size-1.5 shrink-0 rounded-full bg-destructive"
              : "size-1.5 shrink-0 rounded-full bg-emerald-500"
          }
        />
      )}
      <span role="status" className="sr-only">{attentionLabel}</span>
    </span>
  );
}
