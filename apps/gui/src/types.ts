import type { ReactNode } from "react";

export type LifecycleStatus =
  | "Idle"
  | "Waiting"
  | "Requesting"
  | "Streaming"
  | "ExecutingTool"
  | "Compacting"
  | "Cancelled"
  | "Error";

export type PlanStep = {
  title: string;
  status: "Pending" | "InProgress" | "Completed" | "Cancelled";
};

export type GatewayFrame = {
  seq: number;
  kind: "wiki" | "acp" | "lag";
  data: any;
};

export type CompactionView = {
  running: boolean;
  phase: string | null;
  summary: string;
  plan: { head_messages: number; head_tokens: number; tail_messages: number } | null;
  stats: { messages_before: number; messages_after: number; freed_tokens: number; summary_tokens: number; duration_ms: number } | null;
  /** Optional before/after context token counts reported by an external ACP harness. */
  tokens?: { before?: number; after?: number } | null;
  /** Optional elapsed duration in ms when full message stats are unavailable (ACP). */
  durationMs?: number | null;
  /** Non-error skipped detail (e.g. "Nothing to compact"). */
  skipped?: string | null;
  /** True when the user cancelled an in-flight compaction. */
  cancelled?: boolean;
  error: string | null;
};

/** Backend message provenance: bare tags for user/system, or the
 *  authoring agent's path wrapped in the externally-tagged map form. */
export type MessageOrigin = "user" | "system" | { agent: { path: string } };

/** Structured file edit carried directly by an ACP tool call (e.g. diff content blocks). */
export type ChatToolFileEdit = {
  path: string;
  oldPath?: string | null;
  oldText?: string | null;
  newText?: string | null;
  changeKind?: "added" | "edited" | "deleted" | "renamed";
};

/** Provenance of an image surfaced within an agent turn. */
export type ChatImageOrigin =
  | "generated"
  | "tool_output"
  | "workspace_created"
  | "markdown"
  | "viewed";

/** Unified image reference carried on transcript items and turn media summaries. */
export type ChatImageRef = {
  /** Stable deduplication key (`media:<id>`, `path:<normalized>`, or `url:<href>`). */
  key: string;
  /** Gateway-relative API path (`/acp/sessions/...`) or absolute URL (`https://...`, `data:...`). */
  src: string;
  /** Original workspace-relative or host filesystem path when backed by a file. */
  path?: string;
  alt?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  origin: ChatImageOrigin;
  sourceMessageId?: number;
};

export type PromptFileMention = { from: number; path: string; is_dir: boolean };

export type ChatItem = {
  fileMentions?: PromptFileMention[];
  id: number;
  role: "user" | "assistant" | "thinking" | "tool" | "error" | "status" | "system";
  text: string;
  usage?: string;
  compaction?: CompactionView;
  /** Per-turn ARE suggestions. Only a confirmed file read receives the read status. */
  wikiRecommendations?: { id: string; title: string; status: "recommended" | "read" | "unconfirmed" }[];
  skillRecommendations?: { name: string; status: "recommended" | "read" | "unconfirmed" }[];
  /** Status card for a background/manual Wiki experience distillation fork. */
  wikiDistillation?: {
    id: string;
    triggerKind: "idle" | "manual";
    status: "running" | "completed" | "skipped" | "failed";
    forkSessionId?: string | null;
    entries: { id: string; title: string; action: string }[];
    summary?: string | null;
    error?: string | null;
  };
  kind?: "thinking" | "tool_call" | "tool_result";
  /** Human-readable title for a `tool_call` row; the text's leading `name:`
   *  still drives tool classification and summaries. */
  label?: string;
  /** Execution status for a `tool_call` row when known (e.g. ACP tool_call status). */
  toolStatus?: "in_progress" | "completed" | "failed";
  /** Structured file edits reported directly by an ACP tool call. */
  fileEdits?: ChatToolFileEdit[];
  /** Structured images produced or referenced by this item (tool output, generated image, disk artifact). */
  images?: ChatImageRef[];
  /** Provenance kind of a system-side item — absent for user/assistant turns. */
  origin?: "system" | "agent";
  /** Authoring agent path when origin === "agent". */
  originFrom?: string;
  /** True when reconstructed from persisted session history (timestamps are load-time synthetic). */
  fromHistory?: boolean;
  /** ACP source event seq backing this row, used to fork through the response. */
  sourceSeq?: number;
  /** ACP turn id backing this row. */
  turnId?: string;
  /** True when this assistant response is the finished last reply of its turn and can be forked. */
  forkable?: boolean;
  /** Present on the divider row where the chat switched from one harness to
   *  another. `icon` is the harness's brand glyph, rendered by its owner. */
  harnessSwitch?: {
    from: { name: string; icon?: ReactNode };
    to: { name: string; icon?: ReactNode };
  };
  /** Present on the divider row a forked chat inherits from its source. */
  forkedFrom?: {
    sessionId: string;
    sourceName?: string | null;
    sourceForked?: boolean;
    sourceMissing?: boolean;
  };
  historyImagePaths?: Record<string, string>;
  time: number;
};

export type QueuedMessage = {
  taskLabel?: string;
  id: number | string;
  text: string;
  status: "sending" | "queued";
  scheduledAt?: number;
  /** True when backed by a server-assigned ID that supports queue mutations
   *  (edit, reorder, steer, delete). Optimistic/local-only entries omit or set false. */
  mutable?: boolean;
};

export type ContextInfo = {
  id: string;
  title?: string | null;
  created_at: number;
  last_active: number;
  telemetry?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    total_tool_use?: number;
    time_consume_ms?: number;
  };
};

export type BackendMessage = {
  id: string;
  role: "user" | "assistant";
  origin?: MessageOrigin;
  content?: Array<{
    type?: string;
    text?: string;
    thinking?: string;
    name?: string;
    is_error?: boolean;
    content?: string | null;
  }>;
};


export type StateSnapshot = {
  last_seq: number;
  display_settings: {
    collapse_thinking: boolean;
    collapse_tool_calls: boolean;
    collapse_tool_results: boolean;
    hide_tool_results?: boolean;
    hide_turn_diffs?: boolean;
    collapse_turn_diffs?: boolean;
    hide_turn_images?: boolean;
    hide_workspace_disk_images?: boolean;
    hide_viewed_images?: boolean;
    disable_markdown_local_images?: boolean;
    disable_image_link_previews?: boolean;
    disable_inline_visuals?: boolean;
    restrict_images_to_workspace?: boolean;
  };
};

export type EmbeddingConfig = {
  enabled: boolean;
  base_url: string;
  model: string;
  batch_size: number;
  timeout_secs: number;
};

export type BibArticle = {
  created_at?: string | null;
  id: string;
  citekey?: string;
  title: string;
  authors?: Array<{ fore_name?: string | null; last_name?: string | null; name?: string | null }>;
  abstract_text?: string | null;
  year?: number | null;
  journal?: string | null;
  volume?: string | null;
  issue?: string | null;
  pages?: string | null;
  language?: string | null;
  issn?: string | null;
  essn?: string | null;
  identifiers?: Array<{ kind: string; value: string }>;
  keywords?: string[];
  pub_types?: string[];
  extra_fields?: Record<string, string>;
  source?: string;
};

export type BibCollection = {
  parent_id?: string | null;
  collection_id?: number;
  library_id?: number;
  key?: string;
  deleted?: boolean;
  direct_article_count?: number;
  child_count?: number;
  id: string;
  name: string;
  description?: string | null;
  article_ids: string[];
  tags?: string[];
  status?: string;
};

export type BibAttachment = { key: string; link_mode: number; file_format?: string | null; content_type?: string | null; path?: string | null; title?: string | null; source_url?: string | null; vfs_path?: string | null; original_filename?: string | null; file_size?: number | null; storage_hash?: string | null };

export type BibFullText = {
  attachment_key?: string | null;
  file_format?: string | null;
  file_size?: number | null;
  source?: string | null;
  text_content?: string | null;
  file_path?: string;
  extracted_by?: string | null;
  extract_status?: string | null;
};

export type BibAnnotation = {
  id: string;
  comment?: string;
  tags?: string[];
  kind?: string;
  content: string;
  page?: number | null;
  color?: string | null;
  rects?: Array<{ left: number; top: number; width: number; height: number }> | null;
};

export type BibRequest = {
  article_id: string;
  collection_id: string;
  position: number;
  role: string;
  fetch_status: string;
  added_by: string;
  note?: string | null;
};

export type BibDetail = {
  revision?: string;
  article: BibArticle;
  attachments?: BibAttachment[];
  fulltext: BibFullText | null;
  annotations: BibAnnotation[];
  fulltext_pagination?: {
    offset: number;
    limit: number;
    total_chars: number;
    truncated: boolean;
    next_offset?: number | null;
  };
};

