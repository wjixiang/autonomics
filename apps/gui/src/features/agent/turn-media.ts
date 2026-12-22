/**
 * Turn-level media projection engine (inspired by Orca's `zB`/`LB`/`FB` + `tO`,
 * aligned with Autonomics' `computeTurnDiffs` architecture).
 *
 * Aggregates every image generated, returned by tools, created on disk, viewed,
 * or rendered inline via Markdown within each turn, deduplicates against images
 * already rendered in assistant Markdown prose, and anchors non-inlined turn
 * result images to the turn tail so they stay visible even when trace/work
 * blocks are collapsed.
 */
import type { ChatImageRef, ChatItem } from "@/types";
import { parseToolCall, parseToolResult } from "./work-container";

export type VisualDirective = {
  file: string;
  title: string | null;
  raw: string;
};

export type MarkdownImageTarget = {
  src: string;
  alt: string;
  autoFromLink: boolean;
};

export type TurnMediaSummary = {
  turnKey: string;
  anchorMessageId: number;
  /** Images generated / returned by tools / created on disk in this turn and NOT already inline in Markdown. */
  surfacedImages: ChatImageRef[];
  /** Images only inspected via read tools (shown subtly / collapsed so they don't crowd generated outputs). */
  viewedImages: ChatImageRef[];
  /** Ordered union of all images in this turn (Markdown inline + surfaced + viewed) for unified lightbox navigation. */
  allTurnImages: ChatImageRef[];
};

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg)$/i;
const VISUAL_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,122}\.html$/;
const VISUAL_DIRECTIVE_LINE_RE =
  /^::(?:autonomics|orca)-visual\{([^}\r\n]{1,400})\}\s*$/;
const VISUAL_ATTR_RE = /\b(file|title)\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)')/g;
const MAX_VISUALS_PER_MESSAGE = 8;

const READ_IMAGE_TOOLS = new Set([
  "read",
  "read_file",
  "view_image",
  "inspect_image",
]);

export function isImagePath(raw: string): boolean {
  const cleaned = stripFileUriAndQuery(raw);
  if (!cleaned) return false;
  return IMAGE_EXT_RE.test(cleaned);
}

export function isValidVisualFilename(file: string): boolean {
  return (
    VISUAL_FILENAME_RE.test(file) &&
    !file.includes("..") &&
    !file.includes("/") &&
    !file.includes("\\")
  );
}

export function stripFileUriAndQuery(raw: string): string {
  let value = raw.trim();
  if (!value) return "";
  if (/^file:\/\//i.test(value)) {
    value = value.replace(/^file:\/\/(?:localhost)?/i, "");
  }
  const qIdx = value.search(/[?#]/);
  if (qIdx >= 0) value = value.slice(0, qIdx);
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep original if percent-encoding is malformed.
  }
  return value.trim();
}

export function normalizeImagePath(raw: string, workspaceRoot?: string): string {
  let cleaned = stripFileUriAndQuery(raw).replaceAll("\\", "/");
  if (!cleaned) return "";
  // Collapse leading `./`
  while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  if (workspaceRoot) {
    const root = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
    if (root && cleaned.startsWith(`${root}/`)) {
      cleaned = cleaned.slice(root.length + 1);
    }
  }
  // Normalize `.` and `..` segments cleanly
  const isAbs = cleaned.startsWith("/");
  const parts: string[] = [];
  for (const part of cleaned.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!isAbs) parts.push("..");
    } else {
      parts.push(part);
    }
  }
  return (isAbs ? "/" : "") + parts.join("/");
}

export function buildMediaKey(
  input: { key?: string; path?: string; src?: string },
  workspaceRoot?: string,
): string {
  if (input.key && input.key.startsWith("media:")) return input.key;
  const candidate = input.path ?? input.src ?? "";
  if (!candidate) return input.key ?? "";
  if (/^(?:https?|data|blob):/i.test(candidate)) {
    return `url:${candidate}`;
  }
  if (candidate.includes("/media/")) {
    const m = /\/media\/([0-9a-f]{16,64})(?:[?#]|$)/i.exec(candidate);
    if (m) return `media:${m[1].toLowerCase()}`;
  }
  const norm = normalizeImagePath(candidate, workspaceRoot);
  return norm ? `path:${norm.toLowerCase()}` : `url:${candidate}`;
}

/** Parse a single standalone visual directive line (`::autonomics-visual{...}` or `::orca-visual{...}`). */
export function parseVisualDirectiveLine(line: string): VisualDirective | null {
  const trimmed = line.trim();
  const match = VISUAL_DIRECTIVE_LINE_RE.exec(trimmed);
  if (!match) return null;
  const attrs = match[1];
  let file = "";
  let title: string | null = null;
  VISUAL_ATTR_RE.lastIndex = 0;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = VISUAL_ATTR_RE.exec(attrs)) !== null) {
    const name = attrMatch[1];
    const value = (attrMatch[2] ?? attrMatch[3] ?? "").trim();
    if (name === "file") file = value;
    else if (name === "title" && value.length > 0) title = value.slice(0, 120);
  }
  if (!isValidVisualFilename(file)) return null;
  return { file, title, raw: trimmed };
}

/** Extract standalone inline visual directives outside fenced code blocks (capped at 8). */
export function extractVisualDirectives(markdown: string): VisualDirective[] {
  const out: VisualDirective[] = [];
  let fenceMarker: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      if (fenceMarker === null) fenceMarker = fence[1][0];
      else if (fence[1][0] === fenceMarker && trimmed.slice(fence[1].length).trim() === "") {
        fenceMarker = null;
      }
      continue;
    }
    if (fenceMarker !== null) continue;
    const parsed = parseVisualDirectiveLine(line);
    if (parsed) {
      out.push(parsed);
      if (out.length >= MAX_VISUALS_PER_MESSAGE) break;
    }
  }
  return out;
}

/**
 * Scan assistant Markdown (skipping fenced code blocks and inline code spans) for:
 * - explicit Markdown images: `![alt](src)`
 * - local image file links: `[label](path.png)` (which `agentImagePlugin` auto-previews)
 */
export function extractMarkdownImageTargets(
  markdown: string,
  options?: { includeImageLinks?: boolean },
): MarkdownImageTarget[] {
  const includeImageLinks = options?.includeImageLinks ?? true;
  const targets: MarkdownImageTarget[] = [];
  const seen = new Set<string>();
  let fenceMarker: string | null = null;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trimStart();
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      if (fenceMarker === null) fenceMarker = fence[1][0];
      else if (fence[1][0] === fenceMarker && trimmed.slice(fence[1].length).trim() === "") {
        fenceMarker = null;
      }
      continue;
    }
    if (fenceMarker !== null) continue;

    // Strip inline code spans so `` `![a](b.png)` `` isn't treated as a real image.
    const line = rawLine.replace(/`[^`]*`/g, "");

    // 1. Explicit Markdown images: ![alt](target "optional title")
    const imgRe = /!\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = imgRe.exec(line)) !== null) {
      const alt = (m[1] ?? "").trim();
      const src = (m[2] ?? m[3] ?? "").trim();
      if (!src) continue;
      const dedupeKey = `img:${src}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      targets.push({ src, alt, autoFromLink: false });
    }

    // 2. Local image links: [label](target.png) (negative lookbehind avoids `!` images)
    if (!includeImageLinks) continue;
    const linkRe = /(?<!!)\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)/g;
    while ((m = linkRe.exec(line)) !== null) {
      const alt = (m[1] ?? "").trim();
      const src = (m[2] ?? m[3] ?? "").trim();
      if (!src || /^(?:https?|mailto|wiki|bib|wiki-cell|data|blob):/i.test(src)) continue;
      if (!isImagePath(src)) continue;
      const dedupeKey = `img:${src}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      targets.push({ src, alt, autoFromLink: true });
    }
  }
  return targets;
}

function extractReadImagePath(call: ChatItem, result?: ChatItem): string | null {
  if (call.role !== "tool" || call.kind !== "tool_call") return null;
  if (call.toolStatus === "in_progress" || call.toolStatus === "failed") return null;
  if (result && !parseToolResult(result.text).ok) return null;
  const parsed = parseToolCall(call.text);
  const name = parsed.name.toLowerCase();
  if (!READ_IMAGE_TOOLS.has(name)) return null;
  if (!parsed.inputJson || typeof parsed.inputJson !== "object" || Array.isArray(parsed.inputJson)) {
    return null;
  }
  const obj = parsed.inputJson as Record<string, unknown>;
  const rawPath =
    (typeof obj.path === "string" && obj.path.trim()) ||
    (typeof obj.file_path === "string" && obj.file_path.trim()) ||
    (typeof obj.filePath === "string" && obj.filePath.trim()) ||
    (typeof obj.Path === "string" && obj.Path.trim()) ||
    null;
  if (!rawPath || !isImagePath(rawPath)) return null;
  return rawPath;
}

const ORIGIN_PRIORITY: Record<ChatImageRef["origin"], number> = {
  generated: 0,
  tool_output: 1,
  workspace_created: 2,
  markdown: 3,
  viewed: 4,
};

/**
 * Compute per-turn image summaries anchored to each turn's final message
 * (preferring the last assistant reply, falling back to the last trace/tool row).
 */
export function computeTurnMedia(
  messages: ChatItem[],
  options?: {
    workspaceRoot?: string;
    resolveLocalImageSrc?: (rawPath: string, version?: string) => string | null;
    includeWorkspaceDiskImages?: boolean;
    includeViewedImages?: boolean;
    enableLocalMarkdownImages?: boolean;
    autoPreviewImageLinks?: boolean;
  },
): Map<number, TurnMediaSummary> {
  const workspaceRoot = options?.workspaceRoot;
  const resolveLocal = options?.resolveLocalImageSrc;
  const includeWorkspaceDiskImages = options?.includeWorkspaceDiskImages ?? true;
  const includeViewedImages = options?.includeViewedImages ?? true;
  const enableLocalMarkdownImages = options?.enableLocalMarkdownImages ?? true;
  const autoPreviewImageLinks = options?.autoPreviewImageLinks ?? true;

  // Partition into turns using the same strategy as `computeTurnDiffs`.
  type TurnBucket = {
    turnKey: string;
    items: ChatItem[];
  };
  const turns: TurnBucket[] = [];
  const byTurnId = new Map<string, TurnBucket>();
  let fallbackIndex = 0;
  let current: TurnBucket | null = null;

  for (const item of messages) {
    if (item.turnId) {
      let bucket = byTurnId.get(item.turnId);
      if (!bucket) {
        bucket = { turnKey: item.turnId, items: [] };
        byTurnId.set(item.turnId, bucket);
        turns.push(bucket);
      }
      bucket.items.push(item);
      current = bucket;
      continue;
    }
    if (item.role === "user") {
      fallbackIndex += 1;
      current = { turnKey: `turn:${fallbackIndex}:${item.id}`, items: [item] };
      turns.push(current);
      continue;
    }
    if (!current) {
      fallbackIndex += 1;
      current = { turnKey: `turn:${fallbackIndex}:${item.id}`, items: [] };
      turns.push(current);
    }
    current.items.push(item);
  }

  const summaries = new Map<number, TurnMediaSummary>();

  for (const turn of turns) {
    // 1. Locate anchor: last non-empty assistant message, else last assistant, else last tool/status item with images.
    let anchorMessageId: number | null = null;
    for (let i = turn.items.length - 1; i >= 0; i -= 1) {
      const m = turn.items[i];
      if (m.role === "assistant" && m.text.trim().length > 0) {
        anchorMessageId = m.id;
        break;
      }
    }
    if (anchorMessageId === null) {
      for (let i = turn.items.length - 1; i >= 0; i -= 1) {
        const m = turn.items[i];
        if (m.role === "assistant" || m.role === "tool" || (m.images && m.images.length > 0)) {
          anchorMessageId = m.id;
          break;
        }
      }
    }
    if (anchorMessageId === null) continue;

    // 2. Collect inline Markdown images from assistant messages in this turn.
    const markdownInlineKeys = new Set<string>();
    const markdownInlineImages: ChatImageRef[] = [];
    for (const m of turn.items) {
      if (m.role !== "assistant" || !m.text) continue;
      for (const target of extractMarkdownImageTargets(m.text, {
        includeImageLinks: autoPreviewImageLinks && enableLocalMarkdownImages,
      })) {
        const isRemote = /^(?:https?|data|blob):/i.test(target.src);
        if (!isRemote && !enableLocalMarkdownImages) continue;
        const resolvedSrc = isRemote
          ? target.src
          : resolveLocal?.(target.src, turn.turnKey) ?? target.src;
        const key = buildMediaKey(
          isRemote ? { src: target.src } : { path: target.src, src: resolvedSrc },
          workspaceRoot,
        );
        if (!key) continue;
        markdownInlineKeys.add(key);
        if (!markdownInlineImages.some((img) => img.key === key)) {
          markdownInlineImages.push({
            key,
            src: resolvedSrc,
            path: isRemote ? undefined : stripFileUriAndQuery(target.src),
            alt: target.alt || undefined,
            origin: "markdown",
            sourceMessageId: m.id,
          });
        }
      }
    }

    // 3. Collect structured images from tool calls, `turn_media` items, assistant images, and read-image tools.
    const candidates = new Map<string, ChatImageRef>();
    const addCandidate = (ref: ChatImageRef) => {
      const normKey = buildMediaKey(ref, workspaceRoot) || ref.key;
      const existing = candidates.get(normKey);
      if (!existing || ORIGIN_PRIORITY[ref.origin] < ORIGIN_PRIORITY[existing.origin]) {
        candidates.set(normKey, { ...ref, key: normKey });
      }
    };

    for (let i = 0; i < turn.items.length; i += 1) {
      const m = turn.items[i];
      if (m.images?.length) {
        for (const img of m.images) {
          if (img.origin === "workspace_created" && !includeWorkspaceDiskImages) continue;
          if (img.origin === "viewed" && !includeViewedImages) continue;
          addCandidate({ ...img, sourceMessageId: img.sourceMessageId ?? m.id });
        }
      }
      if (includeViewedImages && m.role === "tool" && m.kind === "tool_call") {
        const next = turn.items[i + 1];
        const result = next?.role === "tool" && next.kind === "tool_result" ? next : undefined;
        const readPath = extractReadImagePath(m, result);
        if (readPath) {
          const src = resolveLocal?.(readPath, turn.turnKey);
          if (src) {
            const key = buildMediaKey({ path: readPath, src }, workspaceRoot);
            addCandidate({
              key,
              src,
              path: stripFileUriAndQuery(readPath),
              alt: readPath.split(/[\\/]/).pop() ?? readPath,
              origin: "viewed",
              sourceMessageId: m.id,
            });
          }
        }
      }
    }

    const surfacedImages: ChatImageRef[] = [];
    const viewedImages: ChatImageRef[] = [];
    for (const img of candidates.values()) {
      if (markdownInlineKeys.has(img.key)) continue;
      if (img.origin === "viewed") {
        viewedImages.push(img);
      } else {
        surfacedImages.push(img);
      }
    }

    surfacedImages.sort(
      (a, b) => ORIGIN_PRIORITY[a.origin] - ORIGIN_PRIORITY[b.origin],
    );

    const allTurnImages: ChatImageRef[] = [
      ...markdownInlineImages,
      ...surfacedImages,
      ...viewedImages,
    ];

    if (allTurnImages.length === 0) continue;

    summaries.set(anchorMessageId, {
      turnKey: turn.turnKey,
      anchorMessageId,
      surfacedImages,
      viewedImages,
      allTurnImages,
    });
  }

  return summaries;
}
