// Adapts an ACP session timeline (persisted events + the live streaming
// buffer) into the `ChatItem` shape consumed by the shared `AgentTranscript`,
// so external harness sessions render through the same message rows, trace
// grouping and work containers as internal agents.
import i18next from "i18next";
import { createElement, type ReactNode } from "react";
import { parseContextMessage, serializeContext, type ContextResource } from "@/features/context";
import type { ChatImageOrigin, ChatImageRef, ChatItem, ChatToolFileEdit, CompactionView, PromptFileMention } from "@/types";
import { AcpAgentIcon, resolveHarnessIconProps } from "./acp-agent-icon";
import type {
  HarnessConfig,
  SessionDetail,
  SessionForkedFrom,
  SessionSummary,
  StoredSessionEvent,
} from "./acp-types";

/** ACP `toolCall.kind` → the agent-side tool name. The name drives the work
 *  container's summary ("read 2 files, ran 1 command"); the human title
 *  travels on `ChatItem.label`. */
const TOOL_NAME_BY_KIND: Record<string, string> = {
  read: "read_file",
  edit: "edit_file",
  delete: "delete_file",
  move: "move_file",
  execute: "bash",
  search: "search",
  fetch: "fetch",
  think: "think",
};

export const LAST_ERROR_ID = -3;
export const STREAM_THOUGHT_ID = -2;
export const STREAM_TEXT_ID = -1;
const FORKED_FROM_ID = -4;

/** Coalesce tool and compaction updates and per-turn skill snapshots in place. */
export function compactTimeline(events: StoredSessionEvent[]): StoredSessionEvent[] {
  const out: StoredSessionEvent[] = [];
  const toolIndex = new Map<string, number>();
  const compactionIndex = new Map<string, number>();
  const recommendationIndex = new Map<string, number>();
  const distillationIndex = new Map<string, number>();

  for (const ev of events) {
    if (
      ev.kind === "permission_request" ||
      ev.kind === "plan" ||
      (ev.kind === "permission_resolved" && Boolean(ev.payload?.auto_approved))
    ) {
      // Live pending permissions & plan have dedicated reactive UI surfaces;
      // policy auto-approvals stay in the event log without cluttering the
      // transcript or splitting consecutive work containers.
      continue;
    }
    if (ev.kind === "skill_recommendations" || ev.kind === "wiki_recommendations") {
      const entries = ev.kind === "wiki_recommendations" ? ev.payload?.entries : ev.payload?.skills;
      if (!ev.turn_id || !Array.isArray(entries)) continue;
      const key = `${ev.kind}:${ev.turn_id}`;
      const index = recommendationIndex.get(key);
      if (index !== undefined) {
        // Keep the original row's sequence and position when a read is confirmed.
        out[index] = { ...out[index], payload: ev.payload };
        continue;
      }
      recommendationIndex.set(key, out.length);
    }
    if (ev.kind === "wiki_distillation") {
      const id = ev.payload?.distillation_id;
      if (typeof id === "string" && id.length > 0) {
        const existingIdx = distillationIndex.get(id);
        if (existingIdx !== undefined) {
          out[existingIdx] = { ...out[existingIdx], payload: ev.payload };
          continue;
        }
        distillationIndex.set(id, out.length);
      }
    }
    if (ev.kind === "tool_call") {
      const id = ev.payload?.toolCallId;
      if (typeof id === "string" && id.length > 0) {
        const key = `${ev.turn_id ?? ""}:${id}`;
        const existingIdx = toolIndex.get(key);
        if (existingIdx !== undefined) {
          out[existingIdx] = ev;
          continue;
        }
        toolIndex.set(key, out.length);
      }
    }
    if (ev.kind === "compaction") {
      const rawId = ev.payload?.compaction_id;
      const key =
        typeof rawId === "string" && rawId.length > 0
          ? rawId
          : ev.turn_id
            ? `turn:${ev.turn_id}`
            : null;
      if (key) {
        const existingIdx = compactionIndex.get(key);
        if (existingIdx !== undefined) {
          out[existingIdx] = ev;
          continue;
        }
        compactionIndex.set(key, out.length);
      }
    }
    out.push(ev);
  }
  return out;
}

function slug(text: string) {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).join("_").slice(0, 40) || "tool";
}

/** Tool content as plain text: text blocks verbatim, diffs as `-`/`+` lines. */
function contentToText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  const parts: string[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type === "diff") {
      const path = typeof item.path === "string" ? item.path : "";
      const lines: string[] = [];
      if (path) lines.push(`--- ${path}`, `+++ ${path}`);
      const oldText = typeof item.oldText === "string" ? item.oldText : null;
      const newText = typeof item.newText === "string" ? item.newText : null;
      if (oldText === null && path) lines[0] = `--- /dev/null (new file)`;
      for (const line of (oldText ?? "").split("\n")) lines.push(`- ${line}`);
      for (const line of (newText ?? "").split("\n")) lines.push(`+ ${line}`);
      parts.push(lines.join("\n"));
      continue;
    }
    const text =
      (item.content && typeof item.content === "object" ? (item.content as { text?: unknown }).text : null)
      ?? item.text;
    if (typeof text === "string" && text) parts.push(text);
  }
  return parts.join("\n\n");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatLocations(locations: unknown): string[] | undefined {
  if (!Array.isArray(locations) || !locations.length) return undefined;
  const formatted: string[] = [];
  for (const loc of locations) {
    if (typeof loc === "string" && loc) {
      formatted.push(loc);
      continue;
    }
    if (!loc || typeof loc !== "object") continue;
    const { path, line } = loc as { path?: unknown; line?: unknown };
    if (typeof path === "string" && path) {
      formatted.push(typeof line === "number" ? `${path}:${line}` : path);
    }
  }
  return formatted.length ? formatted : undefined;
}

/** Extract persisted `autonomics_media_ref` entries from an ACP tool call's content blocks. */
function extractStructuredImages(
  blocks: unknown,
  sessionId: string,
): ChatImageRef[] | undefined {
  if (!Array.isArray(blocks)) return undefined;
  const images: ChatImageRef[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type !== "autonomics_media_ref") continue;
    const mediaId = typeof item.media_id === "string" ? item.media_id.trim() : "";
    if (!mediaId) continue;
    const originRaw = typeof item.origin === "string" ? item.origin : "tool_output";
    const origin: ChatImageOrigin =
      originRaw === "generated" ||
      originRaw === "tool_output" ||
      originRaw === "workspace_created" ||
      originRaw === "viewed"
        ? originRaw
        : "tool_output";
    images.push({
      key: `media:${mediaId}`,
      src: `/acp/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(mediaId)}`,
      alt: typeof item.alt === "string" && item.alt.trim() ? item.alt.trim() : undefined,
      mimeType: typeof item.mime_type === "string" ? item.mime_type : undefined,
      width: typeof item.width === "number" ? item.width : undefined,
      height: typeof item.height === "number" ? item.height : undefined,
      origin,
    });
  }
  return images.length ? images : undefined;
}

/** Extract structured ACP `diff` content blocks for turn-level file-change summaries. */
function extractStructuredDiffs(blocks: unknown): ChatToolFileEdit[] | undefined {
  if (!Array.isArray(blocks)) return undefined;
  const edits: ChatToolFileEdit[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type !== "diff") continue;
    const path = typeof item.path === "string" ? item.path.trim() : "";
    if (!path) continue;
    const oldText = typeof item.oldText === "string" ? item.oldText : null;
    const newText = typeof item.newText === "string" ? item.newText : null;
    edits.push({
      path,
      oldText,
      newText,
      ...(oldText === null && newText !== null ? { changeKind: "added" as const } : {}),
    });
  }
  return edits.length ? edits : undefined;
}

function normalizeToolStatus(status: string): "in_progress" | "completed" | "failed" {
  const lower = status.toLowerCase();
  if (lower === "in_progress" || lower === "pending" || lower === "running") return "in_progress";
  if (lower === "failed" || lower === "error" || lower === "cancelled" || lower === "canceled") return "failed";
  return "completed";
}

function toolCallItems(ev: StoredSessionEvent): ChatItem[] {
  const call = (ev.payload ?? {}) as Record<string, unknown>;
  const kind = typeof call.kind === "string" ? call.kind : "";
  const title = typeof call.title === "string" && call.title.trim() ? call.title.trim() : "";
  const name = TOOL_NAME_BY_KIND[kind] ?? (title ? slug(title) : "tool");
  const locations = formatLocations(call.locations);
  const rawInput = call.rawInput ?? call.raw_input;
  let serializedInput = "";
  if (isPlainObject(rawInput)) {
    const payload: Record<string, unknown> = { ...rawInput };
    if (locations && payload.locations === undefined) payload.locations = locations;
    if (Object.keys(payload).length > 0) serializedInput = JSON.stringify(payload, null, 2);
  } else if (rawInput !== undefined && rawInput !== null) {
    if (locations) {
      serializedInput = JSON.stringify({ input: rawInput, locations }, null, 2);
    } else {
      serializedInput = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput, null, 2);
    }
  } else if (locations) {
    serializedInput = JSON.stringify({ locations }, null, 2);
  }
  const status = typeof call.status === "string" ? call.status : "in_progress";
  const toolStatus = normalizeToolStatus(status);
  const fileEdits = extractStructuredDiffs(call.content);
  const toolImages = extractStructuredImages(call.content, ev.session_id);
  const turnMeta = ev.turn_id ? { turnId: ev.turn_id } : {};
  const items: ChatItem[] = [{
    ...turnMeta,
    id: ev.seq * 4,
    role: "tool",
    kind: "tool_call",
    text: serializedInput ? `${name}: ${serializedInput}` : name,
    label: title || name,
    toolStatus,
    ...(fileEdits ? { fileEdits } : {}),
    ...(toolImages ? { images: toolImages } : {}),
    time: ev.created_at,
  }];

  if (toolStatus === "in_progress") return items;
  const text = contentToText(call.content);
  const rawOutput = call.rawOutput ?? call.raw_output;
  const failed = toolStatus === "failed";
  if (!text && rawOutput === undefined && !failed) return items;
  const body = text || (rawOutput === undefined ? "" : typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput, null, 2));
  items.push({
    ...turnMeta,
    id: ev.seq * 4 + 1,
    role: "tool",
    kind: "tool_result",
    text: `${failed ? "ERR " : "OK "}${body}`,
    time: ev.created_at,
  });
  return items;
}

/** The live line shared by session rows and the task that owns the turn. */
export function acpSessionStep(session: SessionSummary): string | null {
  const activity = session.activity;
  if (session.status === "waiting_permission") return activity?.pending_attention_title ?? null;
  if (session.status !== "running" && session.status !== "starting") return null;
  if (session.pending_permissions_count && activity?.pending_attention_title) return activity.pending_attention_title;
  if (!activity?.current_step) return activity?.last_tool_title ?? null;
  return activity.plan_total > 0
    ? `${activity.plan_completed}/${activity.plan_total} · ${activity.current_step}`
    : activity.current_step;
}

/** ACP lifecycle → the internal agent's lifecycle vocabulary, which the
 *  shared status icon / composer ring / work-container logic key off. */
export function acpAgentStatus(status: SessionDetail["status"]): string {
  switch (status) {
    case "running":
      return "running";
    case "starting":
      return "request";
    case "waiting_permission":
      return "waiting";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

function compactionViewFromEvent(
  ev: StoredSessionEvent,
  options: { settledTurns: ReadonlySet<string>; sessionTerminal: boolean },
): CompactionView {
  const payload = (ev.payload ?? {}) as Record<string, unknown>;
  const status = typeof payload.status === "string" ? payload.status : "completed";
  const staleRunning =
    status === "running" &&
    (options.sessionTerminal || (Boolean(ev.turn_id) && options.settledTurns.has(ev.turn_id!)));
  const running = status === "running" && !staleRunning;
  const cancelled = status === "cancelled";
  const skipped =
    status === "skipped"
      ? typeof payload.detail === "string" && payload.detail.trim()
        ? payload.detail.trim()
        : i18next.t("agent:compaction.skipped")
      : null;
  const error =
    status === "failed"
      ? typeof payload.error === "string" && payload.error.trim()
        ? payload.error.trim()
        : "Compaction failed"
      : null;
  const before =
    typeof payload.tokens_before === "number" && Number.isFinite(payload.tokens_before)
      ? payload.tokens_before
      : undefined;
  const after =
    typeof payload.tokens_after === "number" && Number.isFinite(payload.tokens_after)
      ? payload.tokens_after
      : undefined;
  const durationMs =
    typeof payload.duration_ms === "number" && Number.isFinite(payload.duration_ms)
      ? payload.duration_ms
      : null;
  const summary = typeof payload.summary === "string" ? payload.summary : "";
  return {
    running,
    phase: null,
    summary,
    plan: null,
    stats: null,
    tokens: before !== undefined || after !== undefined ? { before, after } : null,
    durationMs,
    skipped,
    cancelled,
    error,
  };
}

export type AcpHistoryOptions = {
  sessionStatus?: SessionDetail["status"];
  lastError?: string | null;
  localErrors?: readonly { id: number; message: string; time: number; afterSeq: number }[];
  forkedFrom?: SessionForkedFrom | null;
  /** Configured harnesses, for the brand glyphs on harness-switch dividers. */
  harnesses?: readonly HarnessConfig[];
  /** Current streaming turn id (stable across chunks of the same turn). */
  streamTurnId?: string;
};

/** Build the persisted (non-streaming) transcript rows. Kept separate from
 *  live streaming deltas so every historical `ChatItem` keeps its object
 *  identity across streaming frames, preserving `MessageItem` memoization and
 *  `WeakMap` caches. */
export function acpHistoryMessages(
  events: StoredSessionEvent[],
  options?: AcpHistoryOptions,
): { messages: ChatItem[]; waitingForSchedule: boolean } {
  const messages: ChatItem[] = [];
  const localErrors = options?.localErrors ?? [];
  const forkedFrom = options?.forkedFrom;
  const harnesses = options?.harnesses ?? [];
  /** The brand glyph of the harness a divider names. */
  const harnessBadge = (id: unknown, name: unknown): { name: string; icon?: ReactNode } => {
    const label = typeof name === "string" && name.trim() ? name.trim() : String(name ?? "");
    const props = resolveHarnessIconProps(
      { harness_id: String(id ?? ""), harness_name: label },
      harnesses,
    );
    return {
      name: label,
      icon: createElement(AcpAgentIcon, { ...props, variant: "inline", size: 12 }),
    };
  };
  const settledTurns = new Set<string>();
  const lastAssistantSeqByTurn = new Map<string, number>();
  let latestPromptTurn: string | null | undefined;
  for (const ev of events) {
    if (ev.kind === "user_prompt") latestPromptTurn = ev.turn_id;
    if ((ev.kind === "turn_end" || ev.kind === "error") && ev.turn_id) {
      settledTurns.add(ev.turn_id);
    }
    if (ev.kind === "assistant_message" && ev.turn_id) {
      lastAssistantSeqByTurn.set(ev.turn_id, ev.seq);
    }
  }
  let forkedFromPushed = false;
  const pushForkedFrom = () => {
    if (forkedFromPushed || !forkedFrom) return;
    forkedFromPushed = true;
    messages.push({
      id: FORKED_FROM_ID,
      role: "system",
      text: forkedFrom.source_name ?? "",
      time: 0,
      fromHistory: true,
      forkedFrom: {
        sessionId: forkedFrom.session_id,
        sourceName: forkedFrom.source_name,
        sourceForked: forkedFrom.source_forked,
        sourceMissing: forkedFrom.source_missing,
      },
    });
  };
  if (forkedFrom && (!forkedFrom.through_seq || forkedFrom.through_seq <= 0)) {
    pushForkedFrom();
  }
  const sessionTerminal =
    options?.sessionStatus === "idle" ||
    options?.sessionStatus === "stopped" ||
    options?.sessionStatus === "error";
  let localIdx = 0;

  const pushLocalError = (err: { id: number; message: string; time: number }) => {
    const text = err.message.trim();
    if (!text) return;
    const prev = messages[messages.length - 1];
    if (prev?.role === "error" && prev.text.trim() === text) return;
    messages.push({ id: err.id, role: "error", text, time: err.time });
  };

  while (localIdx < localErrors.length && localErrors[localIdx].afterSeq <= 0) {
    pushLocalError(localErrors[localIdx]);
    localIdx += 1;
  }

  const activeTurn = options?.streamTurnId || latestPromptTurn;
  let scheduled = false;
  let foreground = false;
  for (const ev of compactTimeline(events)) {
    if (forkedFrom && forkedFrom.through_seq > 0 && ev.seq > forkedFrom.through_seq) {
      pushForkedFrom();
    }
    const payload = (ev.payload ?? {}) as Record<string, unknown>;
    const base = {
      time: ev.created_at,
      fromHistory: true,
      sourceSeq: ev.seq,
      ...(ev.turn_id ? { turnId: ev.turn_id } : {}),
    };
    switch (ev.kind) {
      case "user_prompt": {
        // The stored text keeps the full context envelope; show its visible
        // part with one line per attached item, like the internal transcript.
        const raw = String(payload.text ?? "");
        const parsed = parseContextMessage(raw);
        const names = Array.isArray(payload.attachments)
          ? payload.attachments.filter((name): name is string => typeof name === "string")
          : [];
        const resources = [...(parsed?.resources ?? [])];
        const historyImagePaths: Record<string, string> = Object.create(null);
        const listed = Array.isArray(payload.images) ? payload.images : [];
        const images = resources.filter(item => item.kind === "image");
        names.forEach((name, index) => {
          if (!listed.includes(index)) {
            if (!images[index]) resources.push({
              kind: "evidence", id: `legacy:${index}`, title: name, source: "", scope: "", content: "",
            });
            return;
          }
          const image: ContextResource = images[index] ?? {
            kind: "image", id: `image:${index}`, title: name, source: "", scope: "", content: "",
          };
          if (!images[index]) resources.push(image);
          historyImagePaths[image.id] = `/acp/sessions/${encodeURIComponent(ev.session_id)}/events/${ev.seq}/images/${index}`;
        });
        messages.push({
          ...base,
          id: ev.seq * 4,
          role: "user",
          text: (parsed?.text ?? raw) + serializeContext(resources),
          historyImagePaths,
          fileMentions: Array.isArray(payload.file_mentions)
            ? payload.file_mentions.filter((item): item is PromptFileMention =>
                item && Number.isSafeInteger(item.from) && item.from >= 0 &&
                typeof item.path === "string" && item.path.length > 0 && typeof item.is_dir === "boolean")
            : undefined,
        });
        break;
      }
      case "wiki_distillation": {
        const id = typeof payload.distillation_id === "string" ? payload.distillation_id : String(ev.seq);
        const statusRaw = typeof payload.status === "string" ? payload.status : "running";
        const status =
          statusRaw === "completed" || statusRaw === "skipped" || statusRaw === "failed"
            ? statusRaw
            : "running";
        const triggerKind = payload.trigger_kind === "manual" ? "manual" : "idle";
        const forkSessionId =
          typeof payload.fork_session_id === "string" && payload.fork_session_id
            ? payload.fork_session_id
            : null;
        const entries: NonNullable<ChatItem["wikiDistillation"]>["entries"] = [];
        if (Array.isArray(payload.entries)) {
          for (const raw of payload.entries) {
            if (!isPlainObject(raw)) continue;
            const entryId = typeof raw.id === "string" ? raw.id.trim() : "";
            const title = typeof raw.title === "string" ? raw.title.trim() : "";
            if (!entryId && !title) continue;
            entries.push({
              id: entryId,
              title: title || entryId,
              action: typeof raw.action === "string" ? raw.action : "updated",
            });
          }
        }
        messages.push({
          ...base,
          id: ev.seq * 4,
          role: "status",
          text: "",
          wikiDistillation: {
            id,
            triggerKind,
            status,
            forkSessionId,
            entries,
            summary: typeof payload.summary === "string" ? payload.summary : null,
            error: typeof payload.error === "string" ? payload.error : null,
          },
        });
        break;
      }
      case "wiki_recommendations": {
        if (!ev.turn_id || !Array.isArray(payload.entries)) break;
        const done = sessionTerminal || settledTurns.has(ev.turn_id) || ev.turn_id !== activeTurn;
        const entries: NonNullable<ChatItem["wikiRecommendations"]> = [];
        for (const entry of payload.entries) {
          if (typeof entry?.id !== "string" || typeof entry.title !== "string" || !entry.title.trim()) continue;
          entries.push({
            id: entry.id,
            title: entry.title,
            status: entry.read === true ? "read" : done ? "unconfirmed" : "recommended",
          });
        }
        if (entries.length) {
          messages.push({ ...base, id: ev.seq * 4, role: "status", text: "", wikiRecommendations: entries });
        }
        break;
      }
      case "skill_recommendations": {
        if (!ev.turn_id || !Array.isArray(payload.skills)) break;
        const done = sessionTerminal || settledTurns.has(ev.turn_id) || ev.turn_id !== activeTurn;
        const skills: NonNullable<ChatItem["skillRecommendations"]> = [];
        for (const skill of payload.skills) {
          if (typeof skill?.name !== "string" || !skill.name.trim()) continue;
          skills.push({
            name: skill.name,
            status: skill.read === true ? "read" : done ? "unconfirmed" : "recommended",
          });
        }
        if (skills.length) {
          messages.push({ ...base, id: ev.seq * 4, role: "status", text: "", skillRecommendations: skills });
        }
        break;
      }
      case "assistant_message":
        messages.push({
          ...base,
          id: ev.seq * 4,
          role: "assistant",
          text: String(payload.text ?? ""),
          forkable: Boolean(
            ev.turn_id &&
              settledTurns.has(ev.turn_id) &&
              lastAssistantSeqByTurn.get(ev.turn_id) === ev.seq,
          ),
        });
        break;
      case "thought":
        messages.push({ ...base, id: ev.seq * 4, role: "thinking", text: String(payload.text ?? "") });
        break;
      case "tool_call": {
        const items = toolCallItems(ev);
        if (activeTurn && ev.turn_id === activeTurn && items[0].toolStatus === "in_progress") {
          if (payload.background_task === "scheduled") scheduled = true;
          else foreground = true;
        }
        messages.push(...items);
        break;
      }
      case "compaction":
        messages.push({
          ...base,
          id: ev.seq * 4,
          role: "status",
          text: "",
          compaction: compactionViewFromEvent(ev, { settledTurns, sessionTerminal }),
        });
        break;
      case "permission_resolved": {
        if (payload.auto_approved) break;
        const decision = payload.decision as { outcome?: string; option_id?: string } | undefined;
        const outcome =
          decision?.outcome === "selected" ? decision.option_id : "cancelled";
        const title = String(payload.title ?? "");
        messages.push({
          ...base,
          id: ev.seq * 4,
          role: "system",
          text: i18next.t("acp:permissions.manuallyResolved", { title, outcome }),
        });
        break;
      }
      case "harness_switched":
        // A quiet divider: the chat moved from one harness to another here.
        messages.push({
          ...base,
          id: ev.seq * 4,
          role: "status",
          text: "",
          harnessSwitch: {
            from: harnessBadge(payload.from_harness_id, payload.from_harness_name),
            to: harnessBadge(payload.to_harness_id, payload.to_harness_name),
          },
        });
        break;
      case "notice":
        messages.push({ ...base, id: ev.seq * 4, role: "system", text: String(payload.message ?? "") });
        break;
      case "error":
        messages.push({ ...base, id: ev.seq * 4, role: "error", text: String(payload.message ?? "") });
        break;
      case "turn_media": {
        const turnImages: ChatImageRef[] = [];
        if (Array.isArray(payload.media_refs)) {
          for (const raw of payload.media_refs) {
            if (!isPlainObject(raw)) continue;
            const mediaId = typeof raw.media_id === "string" ? raw.media_id.trim() : "";
            if (!mediaId) continue;
            turnImages.push({
              key: `media:${mediaId}`,
              src: `/acp/sessions/${encodeURIComponent(ev.session_id)}/media/${encodeURIComponent(mediaId)}`,
              alt: typeof raw.alt === "string" && raw.alt.trim() ? raw.alt.trim() : undefined,
              mimeType: typeof raw.mime_type === "string" ? raw.mime_type : undefined,
              width: typeof raw.width === "number" ? raw.width : undefined,
              height: typeof raw.height === "number" ? raw.height : undefined,
              origin: raw.origin === "tool_output" ? "tool_output" : "generated",
            });
          }
        }
        if (Array.isArray(payload.disk_images)) {
          for (const raw of payload.disk_images) {
            if (!isPlainObject(raw)) continue;
            const relPath = typeof raw.rel_path === "string" ? raw.rel_path.trim() : "";
            if (!relPath) continue;
            const modifiedAt = typeof raw.modified_at === "number" ? String(raw.modified_at) : String(ev.seq);
            turnImages.push({
              key: `path:${relPath.toLowerCase()}`,
              src: `/acp/sessions/${encodeURIComponent(ev.session_id)}/image?path=${encodeURIComponent(relPath)}&v=${encodeURIComponent(modifiedAt)}`,
              path: relPath,
              alt: relPath.split("/").pop() ?? relPath,
              mimeType: typeof raw.mime_type === "string" ? raw.mime_type : undefined,
              width: typeof raw.width === "number" ? raw.width : undefined,
              height: typeof raw.height === "number" ? raw.height : undefined,
              origin: "workspace_created",
            });
          }
        }
        if (turnImages.length > 0) {
          messages.push({
            ...base,
            id: ev.seq * 4,
            role: "status",
            text: "",
            images: turnImages,
          });
        }
        break;
      }
      case "turn_end": {
        const reason = String(payload.stop_reason ?? "end_turn");
        if (reason !== "end_turn") messages.push({ ...base, id: ev.seq * 4, role: "status", text: reason });
        break;
      }
      default:
        break;
    }

    while (localIdx < localErrors.length && localErrors[localIdx].afterSeq <= ev.seq) {
      pushLocalError(localErrors[localIdx]);
      localIdx += 1;
    }
  }

  while (localIdx < localErrors.length) {
    pushLocalError(localErrors[localIdx]);
    localIdx += 1;
  }

  if (forkedFrom && forkedFrom.through_seq > 0) {
    pushForkedFrom();
  }

  const lastError = options?.lastError?.trim() ?? "";
  if (lastError) {
    let covered = false;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const item = messages[i];
      if (item.role === "status") continue;
      if (item.role === "error") {
        if (item.text.trim() === lastError) {
          covered = true;
          break;
        }
        continue;
      }
      break;
    }
    if (!covered) {
      messages.push({
        id: LAST_ERROR_ID,
        role: "error",
        text: lastError,
        time: events[events.length - 1]?.created_at ?? Date.now(),
        fromHistory: true,
      });
    }
  }

  const waitingForSchedule = options?.sessionStatus === "running" &&
    Boolean(activeTurn && !settledTurns.has(activeTurn) && scheduled && !foreground);
  return { messages, waitingForSchedule };
}

/** Append live streaming items to a stable historical `ChatItem[]` without
 *  cloning or modifying any historical item. */
export function appendAcpStreamingItems(
  history: { messages: ChatItem[]; waitingForSchedule: boolean },
  thoughtItem: ChatItem | null,
  textItem: ChatItem | null,
): { messages: ChatItem[]; streaming: ChatItem | null; waitingForSchedule: boolean } {
  if (!thoughtItem && !textItem) {
    return {
      messages: history.messages,
      streaming: null,
      waitingForSchedule: history.waitingForSchedule,
    };
  }
  const messages = history.messages.slice();
  // `AgentTranscript` renders only items in `messages` and uses `streaming?.id`
  // to mark the active streaming tail row (cursor + auto-scroll). Keep both
  // active reasoning and answer rows in `messages`; once the first answer chunk
  // arrives, `streaming` switches to `textItem` so reasoning renders completed.
  if (thoughtItem) messages.push(thoughtItem);
  if (textItem) messages.push(textItem);
  return {
    messages,
    streaming: textItem ?? thoughtItem,
    waitingForSchedule: history.waitingForSchedule,
  };
}

export function acpMessages(
  events: StoredSessionEvent[],
  stream: { text: string; thought: string; startedAt?: number; turnId?: string } | undefined,
  options?: Omit<AcpHistoryOptions, "streamTurnId">,
): { messages: ChatItem[]; streaming: ChatItem | null; waitingForSchedule: boolean } {
  const history = acpHistoryMessages(events, {
    ...options,
    streamTurnId: stream?.turnId,
  });
  const streamTime = stream?.startedAt ?? Date.now();
  const thoughtItem: ChatItem | null = stream?.thought
    ? { id: STREAM_THOUGHT_ID, role: "thinking", text: stream.thought, time: streamTime }
    : null;
  const textItem: ChatItem | null = stream?.text
    ? { id: STREAM_TEXT_ID, role: "assistant", text: stream.text, time: streamTime }
    : null;
  return appendAcpStreamingItems(history, thoughtItem, textItem);
}
