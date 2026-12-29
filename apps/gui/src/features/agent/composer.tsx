import { combineResources, readContextImage, supportsContextImage, parseContextMessage, resourceKey, serializeContext, type ContextResource } from "@/features/context";
import {
  applyWikiLinkCompletion,
  findActiveWikiLinkQuery,
  queryWikiSuggestions,
  warmWikiEntryCache,
  type ActiveWikiLinkQuery,
  type WikiSuggestEntry,
} from "@/features/wiki";
import i18next from "i18next";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  Cpu,
  LoaderCircle,
  Power,
  Shield,
  Sparkles,
  Square,
  SquareSlash,
  Terminal,
  Zap,
} from "lucide-react";
import { FileEntryIcon } from "@/components/file-manager/file-icon";
import { FileType, getFileType } from "@/components/reui/file-type";
import { Button } from "@/components/ui/button";
import { newId } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { agentStatusTone, leafName, statusLabel } from "./agent";
import { MobileComposerTools } from "./mobile-composer-tools";
import type { PromptFileMention } from "@/types";
import { fileMentionToken } from "./file-mention";
import { AttachmentPreviews, type Chip, type WorkspaceMentionEntry } from "./composer-attachments";
import { ComposerEditor, type ComposerEditorHandle } from "./composer-editor";
import { composerIndicatorColor } from "./composer-indicator-color";
import { ContextUsageRing } from "./context-usage-ring";
import type { ContextUsageSummary } from "./context-usage";
import { ModelPicker, type SessionModelChoice } from "./model-picker";
import {
  filterAndGroupSlashCommands,
  findActiveSlashCommandQuery,
  formatSlashInvocation,
  matchSubmittedSlashCommand,
  mergeSlashCommands,
  slashCommandInvokePrefix,
  type ActiveSlashCommandQuery,
  type SlashCommandItem,
} from "./slash-commands";

/** Reasoning-effort ladder; mirrors `ReasoningEffort` in
 *  crates/agentik-types/src/reasoning.rs — every variant must appear.
 *  `label` stays a zh fallback for callers outside the i18n tree; the
 *  composer resolves `labelKey` through the "agent" namespace. */
export const EFFORT_OPTIONS = [
  { value: "none", label: "关闭", labelKey: "effort.none", hint: "none" },
  { value: "minimal", label: "极简", labelKey: "effort.minimal", hint: "minimal" },
  { value: "low", label: "低", labelKey: "effort.low", hint: "low" },
  { value: "medium", label: "中", labelKey: "effort.medium", hint: "medium" },
  { value: "high", label: "高", labelKey: "effort.high", hint: "high" },
  { value: "xhigh", label: "超高", labelKey: "effort.xhigh", hint: "xhigh" },
  { value: "max", label: "最大", labelKey: "effort.max", hint: "max" },
  { value: "ultra", label: "极致", labelKey: "effort.ultra", hint: "ultra" },
] as const;

export function effortLabel(effort: string | null | undefined) {
  const key = EFFORT_OPTIONS.find((option) => option.value === effort)?.labelKey ?? "effort.label";
  return i18next.t(`agent:${key}`);
}

/** Lifecycle states that mean "no turn in flight" — anything else keeps
 *  the composer's send button in cancel mode with the status ring. */
const TERMINAL_LIFECYCLE = new Set([
  "idle",
  "error",
  "cancelled",
  "aborted",
  "completed",
]);

export type EffortOption = {
  value: string;
  label: string;
  hint?: string;
};

/** One row of the permission-policy switcher. */
export type PermissionOption = {
  value: string;
  label: string;
  description?: string;
  icon?: ReactNode;
};

export type AgentComposerProps = {
  activeAgent: string;
  contextControl?: ReactNode;
  headerControl?: ReactNode;
  toolbarControl?: ReactNode;
  /** Context-window usage for the ring beside the model pill. Omit or pass
   *  null to hide it (no response yet, or no known window). */
  contextUsage?: ContextUsageSummary | null;
  contextAttachments?: ContextResource[];
  onRemoveContext?: (resource: ContextResource) => void;
  draft: string;
  promptSuggestion?: string | null;
  pendingQuestions?: ReactNode;
  /** Use the primary action for sending a draft during an active turn. */
  replaceCancelWithSend?: boolean;
  /** In-flight POST marker (`"send"` covers the window before the first
   *  lifecycle event arrives). */
  busy: string | null;
  /** True while a streaming delta is attached (text arriving between
   *  lifecycle events). */
  streamingActive: boolean;
  /** Lifecycle status of the active agent, e.g. "idle" / "Streaming". */
  status?: string;
  currentModelId?: string | null;
  currentModelName?: string | null;
  availableModels?: SessionModelChoice[];
  onLoadModels?: () => Promise<void>;
  onChangeModel?: (id: string) => Promise<void>;
  /** Effective reasoning effort for the active agent (`undefined` = not
   *  loaded yet, `null` = the model has no thinking support). */
  agentEffort?: string | null;
  /** Re-reads the effective effort; called when the active agent changes
   *  and after a model switch. */
  onRefreshEffort?: () => void;
  /** Sets the per-agent reasoning-effort override. */
  onChangeEffort?: (path: string, effort: string) => Promise<void>;
  onDraftChange: (value: string) => void;
  onSend: (textOverride?: string, mentions?: PromptFileMention[]) => void;
  onSchedule?: (scheduledAt: number, mentions?: PromptFileMention[]) => void;
  inputLabel?: string;
  placeholder?: string;
  focusInput?: boolean;
  sendDisabled?: boolean;
  activation?: { label: string; onActivate: () => void } | { label: string; pending: true };
  emptyDraftAction?: { label: string; onActivate: () => void };
  /** 终止当前 ACP 回复。 */
  onCancel: () => void;
  /** 上下文用量浮卡内的 ACP 对话压缩操作。 */
  onCompact?: () => void | Promise<unknown>;
  compacting?: boolean;
  /** Show reasoning effort in the model picker. Off for backends with no effort ladder. */
  showEffort?: boolean;
  /** Custom effort choices for backends that advertise their own ladder
   *  (e.g. ACP `thought_level` / `effort` config options). Defaults to `EFFORT_OPTIONS`. */
  effortOptions?: EffortOption[];
  speed?: {
    current: string;
    options: { value: string; name: string; description?: string | null }[];
    onChange: (value: string) => Promise<void>;
  };
  /** Show the compact button. Off when the backend has no compact operation. */
  showCompact?: boolean;
  /** Accept pasted images as context attachments. Off for backends whose
   *  prompt is plain text — the attachment markup would be sent verbatim. */
  imagePaste?: boolean;
  onPasteContext?: (resources: ContextResource[]) => void;
  /** Permission policy of the active backend (e.g. ACP `permission_mode`).
   *  Omit to hide the pill. */
  permission?: { value: string; label: string; title?: string; icon?: ReactNode };
  permissionOptions?: PermissionOption[];
  onChangePermission?: (path: string, value: string) => Promise<void>;
  /** Backend/harness slash commands & skills surfaced when typing `/` (or `$`). */
  slashCommands?: SlashCommandItem[];
  searchWorkspaceFiles?: (query: string, signal: AbortSignal) => Promise<WorkspaceMentionEntry[]>;
  /** True while backend slash commands are being discovered (e.g. dormant ACP probe). */
  slashLoading?: boolean;
  /** Called when the slash menu opens so callers can lazily probe dormant commands. */
  onSlashOpen?: () => void;
};

/** 回合操作中心:消息输入 + 发送/终止键 + 模型/推理力度切换 + 压缩。
 *  回合进行中发送键变终止键,外圈虚线环旋转,颜色随生命周期状态。 */
export function AgentComposer(props: AgentComposerProps) {
  const { t } = useTranslation("agent");
  const isMobile = useIsMobile();
  const { activeAgent, draft, busy, streamingActive, status, focusInput, activation } = props;
  const showModel = Boolean(props.onLoadModels && props.onChangeModel);
  const showEffort = Boolean(props.onChangeEffort) && props.showEffort !== false;
  const showCompact = Boolean(props.onCompact) && props.showCompact !== false;
  const imagePaste = props.imagePaste !== false;
  const attachedDraft = useMemo(() => parseContextMessage(draft), [draft]);
  const visibleDraft = attachedDraft?.text ?? draft;
  const resources = useMemo(() => combineResources(attachedDraft?.resources ?? [], props.contextAttachments ?? []),
    [attachedDraft, props.contextAttachments]);
  const [chips, setChips] = useState<Chip[]>([]);
  const [preview, setPreview] = useState<ContextResource | null>(null);

  const latestDraft = useRef({ draft, activeAgent });
  latestDraft.current = { draft, activeAgent };
  const [pasting, setPasting] = useState(false);
  const [compactRequestPending, setCompactRequestPending] = useState(false);
  const hasContent = Boolean(resources.length || visibleDraft.trim());

  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const speedGroupName = useId();
  const [speedSaving, setSpeedSaving] = useState(false);
  const effortGroupName = useId();
  const [effortSaving, setEffortSaving] = useState(false);
  // Set when the catalog fetch fails; the open list shows the error
  // instead of an empty-state that would read as "no models exist".
  const [modelPickerError, setModelPickerError] = useState<string | null>(null);

  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleTime, setScheduleTime] = useState("");
  const [scheduleError, setScheduleError] = useState(false);
  const scheduleTimeId = useId();
  const editorRef = useRef<ComposerEditorHandle | null>(null);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const dismissedSlashRef = useRef<{ start: number; prefix: string; query: string } | null>(null);
  const [wikiQuery, setWikiQuery] = useState<ActiveWikiLinkQuery | null>(null);
  const [wikiItems, setWikiItems] = useState<WikiSuggestEntry[]>([]);
  const [wikiLoading, setWikiLoading] = useState(false);
  const [wikiActiveIndex, setWikiActiveIndex] = useState(0);
  const wikiOpen = Boolean(wikiQuery && (wikiItems.length > 0 || wikiLoading));

  const [slashQuery, setSlashQuery] = useState<ActiveSlashCommandQuery | null>(null);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);

  const [fileQuery, setFileQuery] = useState<{ start: number; end: number; query: string } | null>(null);
  const [fileResults, setFileResults] = useState<{ query: string; entries: WorkspaceMentionEntry[]; failed?: boolean } | null>(null);
  const [fileActiveIndex, setFileActiveIndex] = useState(0);
  const fileMenuRef = useRef<HTMLDivElement | null>(null);
  const { searchWorkspaceFiles } = props;
  const fileOpen = Boolean(fileQuery && searchWorkspaceFiles);
  const currentFileResults = fileResults?.query === fileQuery?.query ? fileResults : null;
  const fileEntries = currentFileResults?.entries ?? [];

  // Composer turn state: a turn is in flight unless the lifecycle rests on
  // a terminal state — busy covers the POST window before the first
  // lifecycle event, streaming covers text deltas between events.
  const lifecycle = (status ?? "idle").toLowerCase();
  const compacting = compactRequestPending || lifecycle === "compacting" || Boolean(props.compacting);
  const turnActive =
    busy === "send" || streamingActive || !TERMINAL_LIFECYCLE.has(lifecycle);
  const tone = agentStatusTone(status);
  const running = statusLabel(status);
  const currentModelShort = props.currentModelName ?? null;
  const showPermission = Boolean(props.permission && props.permissionOptions?.length && props.onChangePermission);
  const activePermissionIcon =
    props.permission?.icon ??
    props.permissionOptions?.find((option) => option.value === props.permission?.value)?.icon ??
    <Shield className="size-3.5" />;
  const showModelSettings = showModel || (showEffort && props.agentEffort !== null);
  const showToolbar = (isMobile && imagePaste) || showModelSettings || showPermission || showCompact || props.contextUsage ||
    props.toolbarControl || props.contextControl || props.slashCommands?.length || props.onSlashOpen;
  const effortItems: EffortOption[] = (props.effortOptions ?? EFFORT_OPTIONS).map((option) => {
    const labelKey = option.value === "default"
      ? "effort.default"
      : EFFORT_OPTIONS.find((level) => level.value === option.value)?.labelKey;
    return labelKey ? { value: option.value, label: t(labelKey) } : option;
  });
  const selectedEffortIndex = effortItems.findIndex((option) => option.value === props.agentEffort);
  const currentEffortLabel = effortItems[selectedEffortIndex]?.label ?? t("effort.label");

  const openModelPicker = async () => {
    setSlashQuery(null);
    setWikiQuery(null);
    setModelPickerError(null);
    try {
      await props.onLoadModels?.();
    } catch (cause) {
      setModelPickerError(String(cause));
    }
    setModelPickerOpen(true);
  };

  const toggleModelPicker = async () => {
    if (modelPickerOpen) {
      setModelPickerOpen(false);
      return;
    }
    await openModelPicker();
  };

  const compactContext = async () => {
    if (!activeAgent || compacting || !props.onCompact) return;
    setCompactRequestPending(true);
    try {
      await props.onCompact();
    } finally {
      setCompactRequestPending(false);
    }
  };

  const actionRefs = useRef({
    onCompact: compactContext,
    onCancel: props.onCancel,
    onSlashOpen: props.onSlashOpen,
    openModelPicker,
  });
  actionRefs.current = {
    onCompact: compactContext,
    onCancel: props.onCancel,
    onSlashOpen: props.onSlashOpen,
    openModelPicker,
  };

  // Merge caller-supplied backend commands (taking precedence) with built-in
  // composer UI slash commands so `/` works consistently on every agent surface.
  const allSlashCommands = useMemo<SlashCommandItem[]>(() => {
    const builtins: SlashCommandItem[] = [];
    if (showCompact) {
      builtins.push({
        name: "compact",
        kind: "command",
        description: t("composer.slashCompactDesc"),
        builtin: true,
        onRun: () => void actionRefs.current.onCompact(),
      });
    }
    if (showModel) builtins.push({
      name: "model",
      kind: "command",
      description: t("composer.slashModelDesc"),
      builtin: true,
      onRun: () => void actionRefs.current.openModelPicker(),
    });
    if (showEffort && props.agentEffort !== null) {
      builtins.push({
        name: "effort",
        kind: "command",
        description: t("composer.slashEffortDesc"),
        builtin: true,
        onRun: () => void actionRefs.current.openModelPicker(),
      });
    }
    if (turnActive) {
      builtins.push({
        name: "cancel",
        kind: "command",
        description: t("composer.slashCancelDesc"),
        builtin: true,
        onRun: () => actionRefs.current.onCancel(),
      });
    }
    return mergeSlashCommands(props.slashCommands ?? [], builtins);
  }, [props.slashCommands, showCompact, showModel, showEffort, props.agentEffort, turnActive, t]);

  const submittedSlash = useMemo(
    () => matchSubmittedSlashCommand(visibleDraft, allSlashCommands),
    [visibleDraft, allSlashCommands],
  );
  const independentSlash = Boolean(submittedSlash?.command.independent && submittedSlash.command.onRun);
  const primaryAction = independentSlash ? undefined : activation ?? (
    !turnActive && !draft && !hasContent && !pasting ? props.emptyDraftAction : undefined
  );
  const sendBlocked = !independentSlash && (props.sendDisabled || busy === "send");
  const canSchedule = Boolean(props.onSchedule && !sendBlocked && hasContent && !pasting &&
    !submittedSlash?.command.onRun);

  const supportsDollarSlash = useMemo(
    () => allSlashCommands.some((command) => slashCommandInvokePrefix(command) === "$"),
    [allSlashCommands],
  );

  const slashMatch = useMemo(() => {
    if (!slashQuery) return { groups: [], flat: [] as SlashCommandItem[] };
    return filterAndGroupSlashCommands(allSlashCommands, slashQuery);
  }, [allSlashCommands, slashQuery]);

  const slashOpen = Boolean(slashQuery && (slashMatch.flat.length > 0 || props.slashLoading));

  // Pre-warm the wiki entry cache so `[[` completion opens with 0ms local hits.
  useEffect(() => {
    void warmWikiEntryCache();
  }, []);

  // Reset completion menus when switching agents.
  useEffect(() => {
    setWikiQuery(null);
    setSlashQuery(null);
    setFileQuery(null);
    setFileResults(null);
    dismissedSlashRef.current = null;
  }, [activeAgent, searchWorkspaceFiles]);

  const fileSearch = fileQuery?.query;
  useEffect(() => {
    setFileResults(null);
    setFileActiveIndex(0);
    if (fileSearch === undefined || !searchWorkspaceFiles) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void searchWorkspaceFiles(fileSearch, controller.signal).then(
        (entries) => {
          if (!controller.signal.aborted) setFileResults({ query: fileSearch, entries });
        },
        () => {
          if (!controller.signal.aborted) setFileResults({ query: fileSearch, entries: [], failed: true });
        },
      );
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [fileSearch, searchWorkspaceFiles, activeAgent]);

  useEffect(() => {
    if (!fileOpen) return;
    fileMenuRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [fileOpen, fileActiveIndex]);

  // Keep slash menu highlight valid and scroll active row into view.
  useEffect(() => {
    setSlashActiveIndex(0);
  }, [slashQuery?.start, slashQuery?.prefix, slashQuery?.query]);

  useEffect(() => {
    if (slashMatch.flat.length > 0 && slashActiveIndex >= slashMatch.flat.length) {
      setSlashActiveIndex(slashMatch.flat.length - 1);
    }
  }, [slashMatch.flat.length, slashActiveIndex]);

  useEffect(() => {
    if (!slashOpen) return;
    const activeEl = slashMenuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [slashOpen, slashActiveIndex]);

  // Notify caller when the slash menu transitions open (e.g. dormant ACP probe).
  const slashMenuWasOpenRef = useRef(false);
  useEffect(() => {
    const active = Boolean(slashQuery);
    if (active && !slashMenuWasOpenRef.current) {
      actionRefs.current.onSlashOpen?.();
    }
    slashMenuWasOpenRef.current = active;
  }, [slashQuery]);

  // Stream wiki entry suggestions for the active `[[query` token.
  useEffect(() => {
    if (!wikiQuery) {
      setWikiItems([]);
      setWikiLoading(false);
      return;
    }
    setWikiActiveIndex(0);
    return queryWikiSuggestions(wikiQuery.query, (items, loading) => {
      setWikiItems(items);
      setWikiLoading(loading);
      setWikiActiveIndex((prev) => (items.length === 0 ? 0 : Math.min(prev, items.length - 1)));
    });
  }, [wikiQuery?.start, wikiQuery?.query]);

  const syncComposerQueries = (value: string, selStart: number, selEnd: number) => {
    const nextWiki = findActiveWikiLinkQuery(value, selStart, selEnd);
    setWikiQuery(nextWiki);
    const mention = !nextWiki && searchWorkspaceFiles && selStart === selEnd
      ? /(?:^|\s)@([^\s@`[\]]*)$/.exec(value.slice(0, selStart))
      : null;
    const fileToken = mention ? {
      start: selStart - mention[1].length - 1,
      end: selEnd + (value.slice(selEnd).match(/^[^\s@`[\]]*/)?.[0].length ?? 0),
      query: mention[1],
    } : null;
    setFileQuery(fileToken);
    if (nextWiki || fileToken) {
      setSlashQuery(null);
      setModelPickerOpen(false);
      return;
    }
    const nextSlash = findActiveSlashCommandQuery(value, selStart, selEnd, {
      allowDollar: supportsDollarSlash,
    });
    if (!nextSlash) {
      dismissedSlashRef.current = null;
      setSlashQuery(null);
      return;
    }
    const dismissed = dismissedSlashRef.current;
    if (
      dismissed &&
      dismissed.start === nextSlash.start &&
      dismissed.prefix === nextSlash.prefix &&
      dismissed.query === nextSlash.query
    ) {
      setSlashQuery(null);
      return;
    }
    dismissedSlashRef.current = null;
    setSlashQuery(nextSlash);
    setModelPickerOpen(false);
  };

  const selectSlashCommand = (command: SlashCommandItem) => {
    if (!slashQuery) return;
    const invocation = formatSlashInvocation(command);
    let tokenEnd = slashQuery.end;
    while (tokenEnd < visibleDraft.length && !/\s/.test(visibleDraft[tokenEnd])) {
      tokenEnd++;
    }
    setSlashQuery(null);
    dismissedSlashRef.current = null;

    const hasFollowingSpace = visibleDraft[tokenEnd] === " ";
    const insert = hasFollowingSpace ? invocation : `${invocation} `;
    const caret = slashQuery.start + invocation.length + 1;
    if (editorRef.current) {
      editorRef.current.replaceRange(slashQuery.start, tokenEnd, insert, caret);
    } else {
      const nextText = visibleDraft.slice(0, slashQuery.start) + insert + visibleDraft.slice(tokenEnd);
      props.onDraftChange(nextText + serializeContext(attachedDraft?.resources ?? []));
    }
  };

  const submitComposer = () => {
    if (!independentSlash && activation) {
      if ("onActivate" in activation && hasContent && !pasting) activation.onActivate();
      return;
    }
    if (sendBlocked || pasting || !hasContent) return;
    setFileQuery(null);
    setSlashQuery(null);
    setWikiQuery(null);
    const hasImages = Boolean(resources.length);
    if (submittedSlash?.command.onRun && (independentSlash || !hasImages)) {
      props.onDraftChange(serializeContext(attachedDraft?.resources ?? []));
      void submittedSlash.command.onRun(submittedSlash.args);
      return;
    }
    props.onSend(undefined, editorRef.current?.getFileMentions());
  };

  const selectWorkspaceFile = ({ path, is_dir }: WorkspaceMentionEntry) => {
    if (!fileQuery || !editorRef.current) return;
    const reference = fileMentionToken(path);
    const insert = reference + (/^[ \t]/.test(visibleDraft.slice(fileQuery.end)) ? "" : " ");
    setFileQuery(null);
    editorRef.current.replaceRange(fileQuery.start, fileQuery.end, insert, fileQuery.start + insert.length, {
      path, is_dir, token: reference,
    });
  };

  const selectWikiSuggestion = (title: string) => {
    if (!wikiQuery) return;
    const applied = applyWikiLinkCompletion(visibleDraft, wikiQuery, title);
    const consumeEnd =
      visibleDraft.slice(wikiQuery.end, wikiQuery.end + 2) === "]]"
        ? wikiQuery.end + 2
        : wikiQuery.end;
    setWikiQuery(null);
    if (editorRef.current) {
      editorRef.current.replaceRange(wikiQuery.start, consumeEnd, `[[${title}]]`, applied.caret);
    } else {
      props.onDraftChange(applied.value + serializeContext(attachedDraft?.resources ?? []));
    }
  };

  const handlePasteImages = async (files: File[], pastedText: string, fromPicker = false) => {
    if (!files.length || !imagePaste || pasting) return;
    const agent = activeAgent;
    const nativeImages = fromPicker && Boolean(props.onPasteContext);
    if (nativeImages && (files.length + resources.filter(item => item.kind === "image").length > 16 ||
      files.some(file => file.size > 8 * 1024 * 1024))) {
      toast.error(t("image.pickerLimit"));
      return;
    }
    setPasting(true);
    try {
      const images = await Promise.all(
        files.map(async (file) => {
          if (!supportsContextImage(file.type)) {
            throw new Error(t("image.unsupported"));
          }
          if (!nativeImages && file.size > 1300000) throw new Error(t("image.tooLarge"));
          const content = await readContextImage(file).catch(() => { throw new Error(t("image.readFailed")); });
          return {
            kind: "image" as const,
            id: newId(),
            title: file.name || t("image.pastedTitle"),
            scope: t("image.scope"),
            source: fromPicker ? "file" : "clipboard",
            content,
          };
        }),
      );
      if (latestDraft.current.activeAgent !== agent) return;
      if (nativeImages && props.onPasteContext) {
        props.onPasteContext(images);
        return;
      }
      const current = parseContextMessage(latestDraft.current.draft);
      const resources = [...(current?.resources ?? []), ...images];
      const next = (current?.text ?? latestDraft.current.draft) + pastedText + serializeContext(resources);
      if (new TextEncoder().encode(next).length > 1800000) throw new Error(t("image.totalTooLarge"));
      if (props.onPasteContext) {
        props.onPasteContext(images);
        if (pastedText) editorRef.current?.insertText(pastedText);
      } else {
        props.onDraftChange(next);
      }
    } catch (cause) {
      if (latestDraft.current.activeAgent === agent) {
        toast.error(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      setPasting(false);
    }
  };

  const promptSuggestion =
    !turnActive && !draft && !hasContent && !activation && !pasting &&
    !slashOpen && !wikiOpen && !fileOpen && !modelPickerOpen &&
    !props.sendDisabled && !props.pendingQuestions
      ? props.promptSuggestion : null;
  const acceptPromptSuggestion = () => {
    if (!promptSuggestion) return;
    props.onDraftChange(promptSuggestion);
    editorRef.current?.focus();
  };

  const handleMenuKeyDown = (event: KeyboardEvent): boolean => {
    if (fileOpen) {
      const count = fileEntries.length;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setFileQuery(null);
        return true;
      }
      if (count > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setFileActiveIndex((index) => (index + step + count) % count);
        return true;
      }
      if (count > 0 && (event.key === "Enter" || event.key === "Tab") &&
          !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        selectWorkspaceFile(fileEntries[fileActiveIndex] ?? fileEntries[0]);
        return true;
      }
      return false;
    }
    if (slashOpen) {
      const count = slashMatch.flat.length;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (count > 0) setSlashActiveIndex((i) => (i + 1) % count);
        return true;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        if (count > 0) setSlashActiveIndex((i) => (i - 1 + count) % count);
        return true;
      }
      if (event.key === "Tab" && count > 0) {
        event.preventDefault();
        selectSlashCommand(slashMatch.flat[slashActiveIndex] ?? slashMatch.flat[0]);
        return true;
      }
      if (
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        count > 0
      ) {
        event.preventDefault();
        selectSlashCommand(slashMatch.flat[slashActiveIndex] ?? slashMatch.flat[0]);
        return true;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (slashQuery) {
          dismissedSlashRef.current = {
            start: slashQuery.start,
            prefix: slashQuery.prefix,
            query: slashQuery.query,
          };
        }
        setSlashQuery(null);
        return true;
      }
      return false;
    }
    if (!wikiOpen) {
      if (promptSuggestion && event.key === "Tab" && !event.shiftKey &&
          !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
        event.preventDefault();
        acceptPromptSuggestion();
        return true;
      }
      return false;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (wikiItems.length > 0) setWikiActiveIndex((i) => (i + 1) % wikiItems.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (wikiItems.length > 0) setWikiActiveIndex((i) => (i - 1 + wikiItems.length) % wikiItems.length);
      return true;
    }
    if (
      (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) ||
      event.key === "Tab"
    ) {
      if (wikiItems.length > 0) {
        event.preventDefault();
        selectWikiSuggestion(wikiItems[wikiActiveIndex]?.title ?? wikiItems[0].title);
        return true;
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setWikiQuery(null);
      return true;
    }
    return false;
  };

  // Re-read the effective effort whenever the active agent changes; the
  // model switch refreshes its own path.
  useEffect(() => {
    if (!activeAgent || !showEffort) return;
    props.onRefreshEffort?.();
  }, [activeAgent, showEffort, props.onRefreshEffort]);

  useEffect(() => {
    if (focusInput) editorRef.current?.focus();
  }, [focusInput]);

  // Click-outside closes whichever composer popover is open. pointerdown
  // (capture) so the close lands before any click the same gesture
  // triggers elsewhere — e.g. the send button submits while the list is
  // already folding away. The model button handles its own toggle.
  useEffect(() => {
    if (!modelPickerOpen && !wikiOpen && !slashOpen && !fileOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest("[data-composer-popover]")) return;
      setModelPickerOpen(false);
      setWikiQuery(null);
      setSlashQuery(null);
      setFileQuery(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [modelPickerOpen, wikiOpen, slashOpen, fileOpen]);

  const showEffortControl = showEffort && props.agentEffort !== null && effortItems.length > 0;
  const showEffortIcon = showEffortControl && selectedEffortIndex >= 0;
  const effortBars = effortItems.filter((option) => option.value !== "none");
  const filledEffortBars = effortItems.slice(0, selectedEffortIndex + 1)
    .filter((option) => option.value !== "none").length;
  const effortDescription = t("composer.iconTitle", {
    label: t("composer.effortLabel"),
    value: currentEffortLabel,
  });
  const modelTitle = currentModelShort
    ? t("composer.currentModelTitle", { spec: currentModelShort })
    : t("composer.chooseModel");
  const changeEffort = async (value: string) => {
    if (effortSaving || !props.onChangeEffort) return;
    setEffortSaving(true);
    try {
      await props.onChangeEffort(activeAgent, value);
    } finally {
      setEffortSaving(false);
    }
  };

  const { speed } = props;
  const activeSpeed = speed?.options.find((option) => option.value === speed.current && option.value !== "off");
  const changeSpeed = async (value: string) => {
    if (!speed || speedSaving) return;
    setSpeedSaving(true);
    try {
      await speed.onChange(value);
    } finally {
      setSpeedSaving(false);
    }
  };

  const modelPickerBody = (
    <>
      {showModel && (
        <ModelPicker
          models={props.availableModels ?? []}
          current={props.currentModelId ?? null}
          error={modelPickerError}
          autoFocus={!isMobile}
          onSelect={(id) => void props.onChangeModel?.(id)}
          onClose={() => setModelPickerOpen(false)}
        />
      )}
      {showEffortControl && (
        <div
          role="radiogroup"
          aria-busy={effortSaving}
          aria-label={t("composer.effortLabel")}
          className="grid grid-cols-[minmax(0,1fr)_min(12rem,65%)] items-center gap-3 border-t border-border px-3 py-1 text-xs"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setModelPickerOpen(false);
            }
          }}
        >
          <div className="min-w-0 truncate" title={effortDescription}>
            <span className="text-muted-foreground">{t("composer.effortLabel")}</span>
            {selectedEffortIndex >= 0 && <span className="ml-1.5 font-medium">{currentEffortLabel}</span>}
          </div>
          <div className="relative isolate flex min-w-0 items-center">
            <div className="pointer-events-none absolute inset-x-0 h-4 overflow-hidden rounded-full bg-muted" aria-hidden="true">
              {selectedEffortIndex >= 0 && (
                <div className="h-full bg-foreground/20" style={{ width: `${(selectedEffortIndex + 0.5) / effortItems.length * 100}%` }} />
              )}
            </div>
            {effortItems.map((option) => (
              <label
                key={option.value}
                title={option.hint && option.hint !== option.label ? `${option.label} · ${option.hint}` : option.label}
                data-effort-option={option.value}
                className="relative grid h-8 min-w-0 flex-1 cursor-pointer place-items-center pointer-coarse:h-11"
              >
                <input
                  type="radio"
                  name={effortGroupName}
                  value={option.value}
                  aria-label={option.label}
                  checked={props.agentEffort === option.value}
                  onChange={() => void changeEffort(option.value)}
                  className="peer sr-only"
                />
                <span aria-hidden="true" className="size-1 rounded-full bg-muted-foreground peer-checked:size-4 peer-checked:border peer-checked:border-foreground/50 peer-checked:bg-background peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-popover" />
              </label>
            ))}
          </div>
        </div>
      )}
      {speed && (
        <fieldset
          disabled={speedSaving}
          aria-label={t("composer.speedLabel")}
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs disabled:opacity-60"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setModelPickerOpen(false);
            }
          }}
        >
          <span className="text-muted-foreground">{t("composer.speedLabel")}</span>
          <div className="flex flex-wrap rounded-md bg-muted p-0.5">
            {speed.options.map((option) => (
              <label key={option.value} title={option.description ?? undefined} className="cursor-pointer">
                <input
                  type="radio"
                  name={speedGroupName}
                  value={option.value}
                  checked={speed.current === option.value}
                  onChange={() => void changeSpeed(option.value)}
                  className="peer sr-only"
                />
                <span className="block rounded px-2 py-1 text-muted-foreground peer-checked:bg-background peer-checked:text-foreground peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-ring pointer-coarse:py-3">
                  {option.value === "off" ? t("composer.speedStandard") : option.name}
                </span>
              </label>
            ))}
          </div>
          <span className="basis-full text-muted-foreground">{t("composer.speedUsage")}</span>
        </fieldset>
      )}
    </>
  );

  const toggleSlash = () => {
    if (slashOpen) {
      setSlashQuery(null);
      return;
    }
    dismissedSlashRef.current = null;
    editorRef.current?.insertSlashTrigger();
  };
  const hasSlash = allSlashCommands.length > 0 || props.onSlashOpen;

  const renderSendButton = (size: "icon" | "icon-sm", className?: string) => {
    const button = (
      <Button
        type="submit"
        size={size}
        className={cn("rounded-full", props.onSchedule ? "rounded-e-none" : className)}
        disabled={sendBlocked || !hasContent || pasting}
        aria-label={t("composer.send")}
        title={t("composer.sendTitle")}
      >
        <ArrowUp />
      </Button>
    );
    if (!props.onSchedule) return button;
    return (
      <div data-composer-send-group="" className={cn("inline-flex shrink-0 items-center", className)}>
        {button}
        <Dialog open={scheduleOpen} onOpenChange={(open) => {
          setScheduleOpen(open);
          if (open) {
            setScheduleTime("");
            setScheduleError(false);
          }
        }}>
          <DialogTrigger render={
            <Button
              type="button"
              size={size}
              className="w-5 rounded-full rounded-s-none border-s-primary-foreground/25"
              disabled={!canSchedule}
              aria-label={t("composer.scheduleSend")}
              title={t("composer.scheduleSend")}
            >
              <ChevronDown className="size-3" />
            </Button>
          } />
          <DialogContent className="sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>{t("composer.scheduleSend")}</DialogTitle>
            </DialogHeader>
            <form className="grid gap-3" onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (!canSchedule) return;
              const at = new Date(scheduleTime).getTime();
              if (!Number.isFinite(at) || at <= Date.now()) {
                setScheduleError(true);
                return;
              }
              props.onSchedule?.(at, editorRef.current?.getFileMentions());
              setScheduleOpen(false);
            }}>
              <label htmlFor={scheduleTimeId}>{t("composer.scheduleLocalTime")}</label>
              <Input
                id={scheduleTimeId}
                type="datetime-local"
                required
                value={scheduleTime}
                aria-invalid={scheduleError}
                onChange={(event) => {
                  setScheduleTime(event.target.value);
                  setScheduleError(false);
                }}
              />
              {scheduleError && <p role="alert" className="text-sm text-destructive">{t("composer.scheduleFutureTime")}</p>}
              <DialogFooter>
                <Button type="submit" disabled={!canSchedule}>{t("composer.scheduleSend")}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>
    );
  };

  return (
    <form
      className="agent-content-width relative shrink-0 px-2 pb-2 pt-0 sm:px-3 sm:pb-3 keyboard-open:pb-1"
      onSubmit={(event) => {
        event.preventDefault();
        submitComposer();
      }}
    >
      {/* Model switcher: bottom sheet on mobile, floating popover on desktop. */}
      {isMobile ? (
        <Sheet open={modelPickerOpen} onOpenChange={setModelPickerOpen}>
          <SheetContent side="bottom" data-composer-popover="" className="p-0 pb-safe">
            <SheetHeader className="px-4 pb-2 pt-3">
              <SheetTitle className="text-sm">{t(showModel ? "composer.switchModel" : "composer.effortLabel")}</SheetTitle>
            </SheetHeader>
            {modelPickerOpen && modelPickerBody}
          </SheetContent>
        </Sheet>
      ) : modelPickerOpen && (
        <div
          data-composer-popover=""
          className="absolute right-2 bottom-full z-30 mb-2 w-96 max-w-[calc(100%_-_1.5rem)] overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-lg sm:right-3"
        >
          {modelPickerBody}
        </div>
      )}
      {props.pendingQuestions}
      {/* Slash command & skill autocomplete popover triggered by `/` (or Codex `$`). */}
      {slashOpen && (
        <div
          ref={slashMenuRef}
          data-composer-popover=""
          data-testid="composer-slash-menu"
          role="listbox"
          aria-label={t("composer.slashCommands")}
          className="absolute inset-x-2 bottom-full z-30 mb-2 overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-lg sm:inset-x-3"
        >
          <div className="max-h-56 overflow-y-auto p-1 md:max-h-72">
            {slashMatch.flat.length > 0 ? (() => {
              let flatOffset = 0;
              return slashMatch.groups.map((group) => {
                const startIndex = flatOffset;
                flatOffset += group.items.length;
                const showHeading = slashMatch.groups.length > 1 || group.kind === "skill";
                return (
                  <div key={group.kind} className={startIndex > 0 ? "mt-1 border-t pt-1" : undefined}>
                    {showHeading && (
                      <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                        {group.kind === "skill" ? t("composer.slashSkillsGroup") : t("composer.slashCommandsGroup")}
                      </div>
                    )}
                    {group.items.map((command, offset) => {
                      const index = startIndex + offset;
                      const active = index === slashActiveIndex;
                      const invocation = formatSlashInvocation(command);
                      const isSkill = command.kind === "skill";
                      return (
                        <button
                          key={`${command.kind ?? "command"}:${invocation}`}
                          type="button"
                          role="option"
                          aria-selected={active}
                          data-slash-option={invocation}
                          data-slash-kind={command.kind ?? "command"}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            selectSlashCommand(command);
                          }}
                          onMouseEnter={() => setSlashActiveIndex(index)}
                          className={cn(
                            "flex min-h-10 w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm outline-none transition-colors md:min-h-0 md:px-2 md:py-1.5",
                            active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                          )}
                        >
                          {isSkill ? (
                            <Sparkles className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <span className="shrink-0 font-mono text-[13px] font-medium">{invocation}</span>
                          {command.inputHint && (
                            <span className="shrink-0 truncate max-w-36 font-mono text-[11px] text-muted-foreground/80">
                              {command.inputHint}
                            </span>
                          )}
                          {command.description && (
                            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                              {command.description}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                );
              });
            })() : (
              <div className="px-2.5 py-2 text-xs text-muted-foreground" data-slash-loading="">
                {t("composer.slashLoading")}
              </div>
            )}
          </div>
          {slashMatch.flat.length > 0 && (
            <div className="hidden items-center justify-between border-t bg-muted/35 px-2.5 py-1 text-[10px] text-muted-foreground md:flex">
              <span>{t("composer.slashMenuHint")}</span>
              {props.slashLoading && <span>{t("composer.slashLoading")}</span>}
            </div>
          )}
        </div>
      )}
      {/* Workspace file completion popover triggered by `@`. */}
      {fileOpen && (
        <div
          ref={fileMenuRef}
          data-composer-popover=""
          data-testid="composer-file-menu"
          className="absolute inset-x-2 bottom-full z-30 mb-2 max-h-48 overflow-y-auto rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg sm:inset-x-3 md:max-h-64"
        >
          {fileEntries.length > 0 ? (
            <div role="listbox" aria-label={t("composer.workspaceFiles")}>
              {fileEntries.map(({ path, is_dir }, index) => (
                <button
                  key={path}
                  type="button"
                  role="option"
                  aria-selected={index === fileActiveIndex}
                  tabIndex={-1}
                  title={path}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectWorkspaceFile({ path, is_dir })}
                  onMouseEnter={() => setFileActiveIndex(index)}
                  className={cn(
                    "flex min-h-10 w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm outline-none md:min-h-0 md:px-2 md:py-1.5",
                    index === fileActiveIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                  )}
                >
                  {is_dir ? (
                    <FileEntryIcon path={path} isDir className="size-4.5" />
                  ) : (
                    <FileType type={getFileType(leafName(path))} size="mini" aria-hidden />
                  )}
                  <span className="min-w-0 truncate">{path}</span>
                </button>
              ))}
            </div>
          ) : (
            <div role="status" className="px-2.5 py-2 text-xs text-muted-foreground">
              {t(!currentFileResults ? "composer.workspaceFilesLoading" :
                currentFileResults.failed ? "composer.workspaceFilesError" : "composer.workspaceFilesEmpty")}
            </div>
          )}
        </div>
      )}
      {wikiOpen && (
        <div
          data-composer-popover=""
          data-testid="composer-wikilink-menu"
          role="listbox"
          className="absolute inset-x-2 bottom-full z-30 mb-2 max-h-48 overflow-y-auto rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg sm:inset-x-3 md:max-h-64"
        >
          {wikiItems.length > 0 ? (
            wikiItems.map((item, index) => {
              const active = index === wikiActiveIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-wikilink-option={item.title}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    selectWikiSuggestion(item.title);
                  }}
                  onMouseEnter={() => setWikiActiveIndex(index)}
                  className={cn(
                    "flex min-h-10 w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm outline-none transition-colors md:min-h-0 md:px-2 md:py-1.5",
                    active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                  )}
                >
                  <BookOpen className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                </button>
              );
            })
          ) : (
            <div className="px-2.5 py-1.5 text-xs text-muted-foreground" data-wiki-hint-loading="">…</div>
          )}
        </div>
      )}
      <div
        className="agent-composer-card rounded-2xl border border-border bg-card shadow-xs transition-[border-color,box-shadow]"
        onMouseDown={(event) => {
          if (event.button !== 0 || !(event.target instanceof Element)) return;
          if (
            event.target.closest(
              "button, a, input, select, textarea, summary, [role='button'], [data-composer-input], .cm-editor",
            )
          ) {
            return;
          }
          event.preventDefault();
          editorRef.current?.focus();
        }}
      >
        {props.headerControl}
        {pasting && <p role="status" className="px-3 pt-2 text-xs text-muted-foreground">{t("image.reading")}</p>}
        <AttachmentPreviews chips={chips} preview={preview} setPreview={setPreview}
          remove={item => editorRef.current?.removeAttachment(item)} />
        <div className={cn("flex items-end gap-2 px-3 pt-1.5 md:pt-2.5", showToolbar ? "md:pb-1.5" : "pb-2")}>
          <ComposerEditor
            ref={editorRef}
            value={visibleDraft}
            ariaLabel={props.inputLabel ?? t("composer.placeholder")}
            placeholder={promptSuggestion ?? props.placeholder ?? (isMobile ? t("composer.placeholder") : t("composer.inputPlaceholder", { prompt: t("composer.placeholder") }))}
            slashCommands={allSlashCommands}
            resources={resources}
            onPreview={setPreview}
            onChips={setChips}
            onChange={(nextValue, remaining) => {
              const keys = new Set(remaining.map(resourceKey));
              for (const item of props.contextAttachments ?? []) {
                if (!keys.has(resourceKey(item))) props.onRemoveContext?.(item);
              }
              const added = remaining.filter(item => !resources.some(old => resourceKey(old) === resourceKey(item)));
              if (added.length) props.onPasteContext?.(added);
              const embedded = props.onPasteContext
                ? attachedDraft?.resources.filter(item => keys.has(resourceKey(item))) ?? []
                : remaining;
              props.onDraftChange(nextValue + serializeContext(embedded));
            }}
            onSelectionChange={syncComposerQueries}
            onPasteImages={imagePaste ? (files, pastedText) => void handlePasteImages(files, pastedText) : undefined}
            onSubmitShortcut={submitComposer}
            onMenuKeyDown={handleMenuKeyDown}
          />
          {promptSuggestion && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="mb-0.5 shrink-0 text-xs text-muted-foreground"
              aria-label={t("composer.acceptSuggestion")}
              title={t("composer.acceptSuggestion")}
              onClick={acceptPromptSuggestion}
            >
              {isMobile ? t("composer.acceptSuggestion") : "Tab"}
            </Button>
          )}
          {!showToolbar && (primaryAction ? (
            <Button
              type="button"
              size="icon"
              variant="secondary"
              className="mb-0.5 shrink-0 rounded-full"
              disabled={"pending" in primaryAction}
              aria-busy={"pending" in primaryAction}
              aria-label={primaryAction.label}
              title={primaryAction.label}
              onClick={"onActivate" in primaryAction ? primaryAction.onActivate : undefined}
            >
              {"pending" in primaryAction
                ? <LoaderCircle className="animate-spin motion-reduce:animate-none" />
                : activation ? <Power /> : <Square className="size-3.5 fill-current" />}
            </Button>
          ) : turnActive && !(props.replaceCancelWithSend && hasContent) ? (
            <div className="mb-0.5 flex shrink-0 items-center gap-1.5">
              {hasContent && renderSendButton("icon")}
              <span className="relative flex shrink-0">
                <span
                  aria-hidden
                  data-status-ring=""
                  className={cn(
                    "pointer-events-none absolute -inset-1 animate-spin rounded-full border-2 border-dashed motion-reduce:animate-none",
                    tone.border,
                  )}
                />
                <Button
                  type="button"
                  size="icon"
                  variant="secondary"
                  className={cn("rounded-full", tone.text)}
                  onClick={props.onCancel}
                  aria-label={t("composer.cancel")}
                  title={t("composer.cancelTitle", { status: running || t("composer.runningDefault") })}
                >
                  <Square className="size-3.5 fill-current" />
                </Button>
              </span>
            </div>
          ) : (
            renderSendButton("icon", "mb-0.5")
          ))}
        </div>
        {Boolean(showToolbar) && <div className="flex items-center gap-x-1 gap-y-1 px-1.5 pb-1 text-xs text-muted-foreground md:flex-wrap md:gap-x-1.5 md:px-2.5 md:pb-2 md:pt-1 md:text-[11px]">
          {/* Left utility controls: context attachment, permission policy and slash commands. */}
          <div className="flex shrink-0 items-center gap-0.5">
            {isMobile ? (
              <MobileComposerTools
                resources={resources}
                onAttach={props.onPasteContext}
                onImages={imagePaste && !pasting ? files => void handlePasteImages(files, "", true) : undefined}
                onSlash={hasSlash && activeAgent ? toggleSlash : undefined}
                contextControl={props.contextControl}
              />
            ) : props.contextControl}
            {props.toolbarControl}
            {showPermission && <DropdownMenu>
              <DropdownMenuTrigger
                type="button"
                data-composer-popover=""
                data-permission-mode={props.permission!.value}
                aria-label={t("composer.permissionLabel")}
                title={props.permission?.title ?? t("composer.iconTitle", { label: t("composer.permissionLabel"), value: props.permission!.label })}
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-md transition hover:bg-accent hover:text-accent-foreground data-[state=open]:bg-accent pointer-coarse:size-11",
                )}
              >
                {activePermissionIcon}
                <span className="sr-only" data-testid="composer-permission-label">{props.permission!.label}</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64" data-permission-option-menu="">
                <DropdownMenuGroup>
                  {props.permissionOptions!.map((option) => (
                    <DropdownMenuItem
                      key={option.value}
                      data-permission-option={option.value}
                      data-checked={option.value === props.permission!.value ? "true" : undefined}
                      className={cn(option.icon && "items-start gap-2")}
                      onClick={() => {
                        if (option.value !== props.permission!.value) void props.onChangePermission!(activeAgent, option.value);
                      }}
                    >
                      {option.icon && <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">{option.icon}</span>}
                      <div className="min-w-0 flex-1">
                        <div className="text-sm">{option.label}</div>
                        {option.description && <div className="text-xs text-muted-foreground">{option.description}</div>}
                      </div>
                      {option.value === props.permission!.value && <Check className={cn("size-3.5 shrink-0", option.icon && "mt-0.5")} />}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>}
            {!isMobile && hasSlash && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                data-composer-popover=""
                data-testid="composer-slash-trigger"
                aria-label={t("composer.slashCommands")}
                title={t("composer.slashCommandsTitle")}
                aria-expanded={slashOpen}
                disabled={!activeAgent}
                onClick={toggleSlash}
              >
                <SquareSlash className="size-3.5" />
              </Button>
            )}
          </div>

          {/* Right controls: model settings, context ring, and primary send/cancel button. */}
          <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-0.5 md:flex-[1_1_16rem] md:gap-1.5">
            {showModelSettings && <button
              type="button"
              data-composer-popover=""
              onClick={() => void toggleModelPicker()}
              aria-expanded={modelPickerOpen}
              aria-label={t(showModel ? "composer.switchModel" : "composer.effortLabel")}
              aria-describedby={showEffortIcon ? `${effortGroupName}-label` : undefined}
              title={[modelTitle, showEffortIcon && effortDescription, activeSpeed?.name].filter(Boolean).join(" · ")}
              className={cn(
                "flex min-h-11 min-w-12 max-w-44 md:min-h-7 items-center gap-1 rounded-md px-2 py-1 text-foreground transition hover:bg-accent hover:text-accent-foreground sm:max-w-56 md:px-1.5 md:py-1",
                showEffortIcon && "min-w-14",
                modelPickerOpen && "bg-accent",
              )}
            >
              {showEffortIcon ? (
                <>
                  <span
                    aria-hidden="true"
                    data-testid="composer-effort-icon"
                    style={{ color: composerIndicatorColor(100 * filledEffortBars / Math.max(1, effortBars.length)) }}
                    className="flex h-3 shrink-0 items-end gap-px"
                  >
                    {effortBars.map((option, index) => (
                      <span
                        key={option.value}
                        data-filled={index < filledEffortBars ? "true" : undefined}
                        className="w-0.5 rounded-full bg-muted-foreground/30 data-[filled=true]:bg-current"
                        style={{ height: `${4 + 8 * (index + 1) / effortBars.length}px` }}
                      />
                    ))}
                  </span>
                  <span id={`${effortGroupName}-label`} className="sr-only">
                    {t("composer.effortLabel")} <span data-testid="composer-effort-label">{currentEffortLabel}</span>
                  </span>
                </>
              ) : <Cpu className="size-3 shrink-0 text-muted-foreground" />}
              {activeSpeed && <Zap className="size-3 shrink-0 fill-current text-amber-500" aria-label={activeSpeed.name} />}
              <span className="truncate" data-testid="composer-model-label">{currentModelShort ?? t(showModel ? "composer.chooseModel" : "composer.effortLabel")}</span>
              <ChevronDown className={cn("size-3 shrink-0 text-muted-foreground transition-transform", modelPickerOpen && "rotate-180")} />
            </button>}
            {(props.contextUsage || showCompact) && (
              <ContextUsageRing
                usage={props.contextUsage}
                onCompact={showCompact ? () => void compactContext() : undefined}
                compacting={compacting}
                compactDisabled={!activeAgent}
              />
            )}
            {primaryAction ? (
              <Button
                type="button"
                size="icon-sm"
                variant="secondary"
                className="shrink-0 rounded-full"
                disabled={"pending" in primaryAction}
                aria-busy={"pending" in primaryAction}
                aria-label={primaryAction.label}
                title={primaryAction.label}
                onClick={"onActivate" in primaryAction ? primaryAction.onActivate : undefined}
              >
                {"pending" in primaryAction
                  ? <LoaderCircle className="animate-spin motion-reduce:animate-none" />
                  : activation ? <Power /> : <Square className="size-3.5 fill-current" />}
              </Button>
            ) : turnActive && !(props.replaceCancelWithSend && hasContent) ? (
              /* 回合进行中:保留终止键(外圈虚线环旋转,颜色跟随生命周期状态);
               * 用户输入了新内容时同时展示发送键,便于鼠标/移动端直接入队。 */
              <div className="flex shrink-0 items-center gap-1.5">
                {hasContent && renderSendButton("icon-sm")}
                <span className="relative flex shrink-0">
                  <span
                    aria-hidden
                    data-status-ring=""
                    className={cn(
                      "pointer-events-none absolute -inset-1 animate-spin rounded-full border-2 border-dashed motion-reduce:animate-none",
                      tone.border,
                    )}
                  />
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="secondary"
                    className={cn("rounded-full", tone.text)}
                    onClick={props.onCancel}
                    aria-label={t("composer.cancel")}
                    title={t("composer.cancelTitle", { status: running || t("composer.runningDefault") })}
                  >
                    <Square className="size-3.5 fill-current" />
                  </Button>
                </span>
              </div>
            ) : (
              renderSendButton("icon-sm")
            )}
          </div>
        </div>}
      </div>
    </form>
  );
}
