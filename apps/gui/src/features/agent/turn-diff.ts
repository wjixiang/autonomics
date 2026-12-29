// Ported from Orca's native-chat turn-diff engine (`iz` / `w4` / `a4` / `i4` / `bn`):
// extracts per-file line diffs from completed file-editing tool calls (both ACP
// harnesses and Autonomics' built-in `fs` / edit tools), aggregates them per turn
// across renames and repeated edits, and anchors each summary to the turn's tail.
import type { ChatItem, ChatToolFileEdit } from "@/types";
import { parseToolCall, parseToolResult } from "./work-container";

export type DiffLineKind = "context" | "add" | "del" | "gap";

export type DiffLine = {
  kind: DiffLineKind;
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
};

export type FileChangeKind = "added" | "edited" | "deleted" | "renamed";

export type ExtractedFileEdit = {
  path: string;
  oldPath: string | null;
  changeKind: FileChangeKind;
  lines: DiffLine[];
  lineNumbersKnown: boolean;
  added: number;
  removed: number;
  truncated: boolean;
};

export type TurnDiffEditEntry = {
  key: string;
  order: number;
  messageId: number;
  file: ExtractedFileEdit;
};

export type TurnDiffFile = {
  path: string;
  oldPath: string | null;
  added: number;
  removed: number;
  truncated: boolean;
  deleted: boolean;
  changeKind: FileChangeKind;
  edits: TurnDiffEditEntry[];
};

export type TurnDiffSummary = {
  turnKey: string;
  anchorMessageId: number;
  files: TurnDiffFile[];
  added: number;
  removed: number;
  truncated: boolean;
};

const MAX_DIFF_CHARS = 96_000;
const MAX_DIFF_LINES = 2_000;
const MAX_LCS_CELLS = 200_000;
const COMPACT_CONTEXT_RADIUS = 3;

const BEGIN_PATCH_MARKER = "*** Begin Patch";
const END_PATCH_MARKER = "*** End Patch";
const PATCH_FILE_HEADER_RE = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
const PATCH_MOVE_TO_RE = /^\*\*\* Move to: (.+)$/;
const PATCH_EOF_RE = /^\*\*\* End of File$/;
const APPLY_PATCH_CMD_RE = /apply_?patch/i;
const UNIFIED_HUNK_RE = /^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_GIT_PREFIX = "diff --git ";
const DIFF_META_RE = /^(?:diff --git |index [0-9a-f]+\.\.[0-9a-f]+|new file mode |deleted file mode |old mode |new mode |similarity index |rename from |rename to |copy from |copy to |Binary files )/;
const CREATED_SUCCESSFULLY_RE = /^\s*File created successfully/i;
const MOVED_TO_FOOTER_RE = /(?:^|\n)Moved to: (.+)$/;

const DIRECT_EDIT_TOOLS = new Set([
  "edit",
  "edit_file",
  "str_replace",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "write",
  "write_file",
  "create_file",
  "multiedit",
  "multi_edit",
]);

const SHELL_TOOLS = new Set([
  "bash",
  "run_bash",
  "shell",
  "local_shell",
  "exec",
  "exec_command",
  "run_command",
  "execute_command",
]);

const PATCH_TOOLS = new Set(["apply_patch", "patch", ...SHELL_TOOLS]);
const UNIFIED_DIFF_TOOLS = new Set(["apply_patch", "patch", "diff"]);
const DELETE_TOOLS = new Set(["delete_file", "remove_file", "rm"]);
const MOVE_TOOLS = new Set(["move_file", "rename_file", "mv"]);
const PATCH_INPUT_KEYS = ["input", "command", "cmd", "patch", "arguments", "script"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function stripLocationLineSuffix(path: string): string {
  return path.replace(/:\d+(?::\d+)?$/, "");
}

function firstLocationPath(input: Record<string, unknown> | null): string | null {
  if (!input || !Array.isArray(input.locations)) return null;
  for (const loc of input.locations) {
    if (typeof loc === "string" && loc.trim()) {
      return stripLocationLineSuffix(loc.trim());
    }
    if (isPlainObject(loc)) {
      const p = asNonEmptyString(loc.path);
      if (p) return stripLocationLineSuffix(p);
    }
  }
  return null;
}

function splitBoundedLines(text: string): { lines: string[]; truncated: boolean } {
  if (text.length === 0) return { lines: [], truncated: false };
  const truncated = text.length > MAX_DIFF_CHARS;
  const slice = truncated ? text.slice(0, MAX_DIFF_CHARS) : text;
  const lines = slice.split(/\r?\n/);
  if (slice.endsWith("\n")) lines.pop();
  return { lines, truncated };
}

function gapLine(): DiffLine {
  return { kind: "gap", text: "", oldLineNumber: null, newLineNumber: null };
}

function pushGapIfNeeded(lines: DiffLine[]) {
  if (lines.length > 0 && lines[lines.length - 1]?.kind !== "gap") {
    lines.push(gapLine());
  }
}

function finalizeFileEdit(params: {
  path: string;
  oldPath: string | null;
  changeKind: FileChangeKind;
  lines: DiffLine[];
  lineNumbersKnown: boolean;
  truncated?: boolean;
}): ExtractedFileEdit {
  const overLimit = params.lines.length > MAX_DIFF_LINES;
  const truncated = overLimit || params.truncated === true;
  let trimmed = overLimit ? params.lines.slice(0, MAX_DIFF_LINES) : params.lines;
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1]?.kind === "gap") {
    end -= 1;
  }
  if (end !== trimmed.length) trimmed = trimmed.slice(0, end);
  const lines = params.lineNumbersKnown
    ? trimmed
    : trimmed.map((line) => ({ ...line, oldLineNumber: null, newLineNumber: null }));
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "del") removed += 1;
  }
  return {
    path: params.path,
    oldPath: params.oldPath,
    changeKind: params.changeKind,
    lines,
    lineNumbersKnown: params.lineNumbersKnown,
    added,
    removed,
    truncated,
  };
}

function allLinesAs(text: string, kind: "add" | "del"): { lines: DiffLine[]; truncated: boolean } {
  const { lines, truncated } = splitBoundedLines(text);
  return {
    lines: lines.map((line, index) => ({
      kind,
      text: line,
      oldLineNumber: kind === "del" ? index + 1 : null,
      newLineNumber: kind === "add" ? index + 1 : null,
    })),
    truncated,
  };
}

function lcsDiffLines(oldLines: string[], newLines: string[]): DiffLine[] {
  const cols = newLines.length + 1;
  const table = new Uint32Array((oldLines.length + 1) * cols);
  for (let i = oldLines.length - 1; i >= 0; i -= 1) {
    for (let j = newLines.length - 1; j >= 0; j -= 1) {
      table[i * cols + j] =
        oldLines[i] === newLines[j]
          ? table[(i + 1) * cols + j + 1] + 1
          : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < oldLines.length && j < newLines.length) {
    if (oldLines[i] === newLines[j]) {
      out.push({ kind: "context", text: oldLines[i] ?? "", oldLineNumber: i + 1, newLineNumber: j + 1 });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      out.push({ kind: "del", text: oldLines[i] ?? "", oldLineNumber: i + 1, newLineNumber: null });
      i += 1;
    } else {
      out.push({ kind: "add", text: newLines[j] ?? "", oldLineNumber: null, newLineNumber: j + 1 });
      j += 1;
    }
  }
  for (; i < oldLines.length; i += 1) {
    out.push({ kind: "del", text: oldLines[i] ?? "", oldLineNumber: i + 1, newLineNumber: null });
  }
  for (; j < newLines.length; j += 1) {
    out.push({ kind: "add", text: newLines[j] ?? "", oldLineNumber: null, newLineNumber: j + 1 });
  }
  return out;
}

function prefixSuffixDiffLines(oldLines: string[], newLines: string[]): DiffLine[] {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix + prefix < oldLines.length &&
    suffix + prefix < newLines.length &&
    oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]
  ) {
    suffix += 1;
  }
  const out: DiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) {
    out.push({ kind: "context", text: oldLines[i] ?? "", oldLineNumber: i + 1, newLineNumber: i + 1 });
  }
  for (let i = prefix; i < oldLines.length - suffix; i += 1) {
    out.push({ kind: "del", text: oldLines[i] ?? "", oldLineNumber: i + 1, newLineNumber: null });
  }
  for (let j = prefix; j < newLines.length - suffix; j += 1) {
    out.push({ kind: "add", text: newLines[j] ?? "", oldLineNumber: null, newLineNumber: j + 1 });
  }
  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = oldLines.length - suffix + k;
    const newIdx = newLines.length - suffix + k;
    out.push({
      kind: "context",
      text: oldLines[oldIdx] ?? "",
      oldLineNumber: oldIdx + 1,
      newLineNumber: newIdx + 1,
    });
  }
  return out;
}

/** Collapse long unchanged context spans into `gap` separators while keeping
 *  `COMPACT_CONTEXT_RADIUS` lines around every added/removed line. */
function compactContextLines(lines: DiffLine[], radius = COMPACT_CONTEXT_RADIUS): DiffLine[] {
  const keep = new Uint8Array(lines.length);
  let hasChange = false;
  for (let i = 0; i < lines.length; i += 1) {
    const kind = lines[i].kind;
    if (kind === "add" || kind === "del") {
      hasChange = true;
      const start = Math.max(0, i - radius);
      const end = Math.min(lines.length - 1, i + radius);
      for (let k = start; k <= end; k += 1) keep[k] = 1;
    }
  }
  if (!hasChange) return [];
  const out: DiffLine[] = [];
  let skipping = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (keep[i]) {
      if (skipping && out.length > 0) pushGapIfNeeded(out);
      skipping = false;
      out.push(lines[i]);
    } else {
      skipping = true;
    }
  }
  return out;
}

export function computeLineDiff(
  oldText: string,
  newText: string,
  options?: { compactContext?: boolean },
): { lines: DiffLine[]; truncated: boolean } {
  const oldSplit = splitBoundedLines(oldText);
  const newSplit = splitBoundedLines(newText);
  const raw =
    oldSplit.lines.length * newSplit.lines.length <= MAX_LCS_CELLS
      ? lcsDiffLines(oldSplit.lines, newSplit.lines)
      : prefixSuffixDiffLines(oldSplit.lines, newSplit.lines);
  return {
    lines: options?.compactContext ? compactContextLines(raw) : raw,
    truncated: oldSplit.truncated || newSplit.truncated,
  };
}

function isUnifiedHeaderPair(lines: string[], index: number): boolean {
  const a = lines[index] ?? "";
  const b = lines[index + 1] ?? "";
  return a.startsWith("--- ") && b.startsWith("+++ ");
}

function parseUnifiedHunks(
  body: string,
  options?: { implicitFirstHunk?: boolean },
): { lines: DiffLine[]; lineNumbersKnown: boolean; truncated: boolean } | null {
  const { lines: rawLines, truncated } = splitBoundedLines(body);
  const out: DiffLine[] = [];
  let count = 0;
  let lastWasGap = false;
  let oldLine: number | null = null;
  let newLine: number | null = null;
  let sawHunk = options?.implicitFirstHunk === true;
  let lineNumbersKnown = true;
  let inHunk = sawHunk;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? "";
    if (line.startsWith("@@")) {
      const match = UNIFIED_HUNK_RE.exec(line);
      oldLine = match ? Number(match[1]) : null;
      newLine = match ? Number(match[3]) : null;
      if (count > 0 && !lastWasGap) {
        out.push(gapLine());
        count += 1;
        lastWasGap = true;
      }
      sawHunk = true;
      inHunk = true;
      continue;
    }
    if (line.startsWith("\\")) continue;
    if (!inHunk && isUnifiedHeaderPair(rawLines, i)) {
      i += 1;
      continue;
    }
    if (DIFF_META_RE.test(line)) {
      inHunk = false;
      continue;
    }
    if (!inHunk) continue;
    if (lineNumbersKnown) lineNumbersKnown = oldLine !== null || newLine !== null;
    count += 1;
    lastWasGap = false;
    if (line.startsWith("+")) {
      out.push({ kind: "add", text: line.slice(1), oldLineNumber: null, newLineNumber: newLine });
      if (newLine !== null) newLine += 1;
    } else if (line.startsWith("-")) {
      out.push({ kind: "del", text: line.slice(1), oldLineNumber: oldLine, newLineNumber: null });
      if (oldLine !== null) oldLine += 1;
    } else {
      out.push({
        kind: "context",
        text: line.startsWith(" ") ? line.slice(1) : line,
        oldLineNumber: oldLine,
        newLineNumber: newLine,
      });
      if (oldLine !== null) oldLine += 1;
      if (newLine !== null) newLine += 1;
    }
  }

  return sawHunk && count > 0 ? { lines: out, lineNumbersKnown, truncated } : null;
}

function stripDiffHeaderPath(line: string): string | null {
  const path = (line.slice(4).split("\t")[0] ?? "").trim();
  if (!path || path === "/dev/null" || path.startsWith("/dev/null ")) return null;
  return path.replace(/^[ab]\//, "");
}

function parseGitDiffHeader(line: string): { oldPath: string | null; newPath: string | null } {
  const rest = line.slice(DIFF_GIT_PREFIX.length);
  const idx = rest.lastIndexOf(" b/");
  if (idx === -1) return { oldPath: null, newPath: null };
  return {
    oldPath: rest.slice(0, idx).replace(/^a\//, ""),
    newPath: rest.slice(idx + 1).replace(/^b\//, ""),
  };
}

function parseUnifiedDiff(diffText: string, fallbackPath: string | null): ExtractedFileEdit[] | null {
  const movedMatch = MOVED_TO_FOOTER_RE.exec(diffText);
  const body = movedMatch ? diffText.slice(0, movedMatch.index) : diffText;
  const movedTo = movedMatch ? movedMatch[1].trim() : null;

  const { lines, truncated } = splitBoundedLines(body);
  type RawSection = {
    rows: string[];
    oldPath: string | null;
    newPath: string | null;
    named: boolean;
    hasHeaderPair: boolean;
    fromGitHeader: boolean;
  };
  const sections: RawSection[] = [];
  let current: RawSection | null = null;
  let inHunk = false;
  const pushSection = () => {
    const next: RawSection = {
      rows: [],
      oldPath: null,
      newPath: null,
      named: false,
      hasHeaderPair: false,
      fromGitHeader: false,
    };
    sections.push(next);
    return next;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.startsWith(DIFF_GIT_PREFIX)) {
      const parsed = parseGitDiffHeader(line);
      current = pushSection();
      current.oldPath = parsed.oldPath;
      current.newPath = parsed.newPath;
      current.named = true;
      current.fromGitHeader = true;
      inHunk = false;
    } else if (isUnifiedHeaderPair(lines, i) && (!inHunk || (lines[i + 2] ?? "").startsWith("@@"))) {
      if (!current || current.hasHeaderPair) current = pushSection();
      current.oldPath = stripDiffHeaderPath(lines[i] ?? "");
      current.newPath = stripDiffHeaderPath(lines[i + 1] ?? "");
      current.named = true;
      current.hasHeaderPair = true;
      inHunk = false;
      i += 1;
    } else {
      if (line.startsWith("@@")) inHunk = true;
      else if (DIFF_META_RE.test(line)) inHunk = false;
      current ??= pushSection();
      current.rows.push(line);
    }
  }

  const namedCount = sections.filter((section) => (section.newPath ?? section.oldPath) !== null).length;
  const results: ExtractedFileEdit[] = [];
  for (const section of sections) {
    const changeKind: FileChangeKind = !section.named
      ? "edited"
      : section.newPath === null
        ? "deleted"
        : section.oldPath === null
          ? "added"
          : section.oldPath === section.newPath
            ? "edited"
            : section.fromGitHeader
              ? "renamed"
              : "edited";
    const sectionPath = section.newPath ?? section.oldPath;
    const oldPath = changeKind === "renamed" ? section.oldPath : null;
    const hunks = parseUnifiedHunks(section.rows.join("\n"));
    if (!hunks && sectionPath === null) continue;
    const resolvedPath =
      (namedCount <= 1 && oldPath === null ? fallbackPath ?? sectionPath : sectionPath ?? fallbackPath) ?? null;
    if (!resolvedPath) continue;
    results.push(
      finalizeFileEdit({
        path: resolvedPath,
        oldPath,
        changeKind,
        lines: hunks?.lines ?? [],
        lineNumbersKnown: hunks?.lineNumbersKnown ?? false,
        truncated: truncated || (hunks?.truncated ?? false),
      }),
    );
  }

  if (movedTo && results.length === 1) {
    const first = results[0];
    return [{ ...first, path: movedTo, oldPath: first.path, changeKind: "renamed" }];
  }
  return results.length > 0 ? results : null;
}

function findCodexPatchBlock(input: unknown, requireApplyCommand: boolean): string | null {
  const candidates: string[] = [];
  if (typeof input === "string") {
    candidates.push(input);
  } else if (isPlainObject(input)) {
    for (const key of PATCH_INPUT_KEYS) {
      const value = input[key];
      if (typeof value === "string") candidates.push(value);
      else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string") candidates.push(item);
        }
      }
    }
  }
  if (requireApplyCommand && !candidates.some((text) => APPLY_PATCH_CMD_RE.test(text))) {
    return null;
  }
  const source = candidates.find((text) => text.includes(BEGIN_PATCH_MARKER));
  if (!source) return null;
  const start = source.indexOf(BEGIN_PATCH_MARKER);
  const end = source.indexOf(END_PATCH_MARKER, start);
  if (end === -1) return null;
  return source.slice(start, end + END_PATCH_MARKER.length);
}

function parseCodexPatch(patchText: string): ExtractedFileEdit[] {
  type PatchEntry = { kind: "Add" | "Update" | "Delete"; path: string; body: string[] };
  const entries: PatchEntry[] = [];
  const moveTargets = new Map<number, string>();

  for (const line of patchText.split(/\r?\n/)) {
    const header = PATCH_FILE_HEADER_RE.exec(line);
    if (header) {
      entries.push({ kind: header[1] as PatchEntry["kind"], path: header[2].trim(), body: [] });
      continue;
    }
    const move = PATCH_MOVE_TO_RE.exec(line);
    if (move && entries.length > 0) {
      moveTargets.set(entries.length - 1, move[1].trim());
      continue;
    }
    if (line === BEGIN_PATCH_MARKER || line === END_PATCH_MARKER || PATCH_EOF_RE.test(line)) {
      continue;
    }
    if (entries.length > 0) {
      entries[entries.length - 1].body.push(line);
    }
  }

  return entries.map((entry, index) => {
    const movedTo = moveTargets.get(index) ?? null;
    if (entry.kind === "Add" || entry.kind === "Delete") {
      const prefix = entry.kind === "Add" ? "+" : "-";
      const text = entry.body.map((line) => (line.startsWith(prefix) ? line.slice(1) : line)).join("\n");
      const diff = allLinesAs(text, entry.kind === "Add" ? "add" : "del");
      return finalizeFileEdit({
        path: entry.path,
        oldPath: null,
        changeKind: entry.kind === "Add" ? "added" : "deleted",
        lines: diff.lines,
        lineNumbersKnown: true,
        truncated: diff.truncated,
      });
    }
    const parsed = parseUnifiedHunks(entry.body.join("\n"), { implicitFirstHunk: true });
    return finalizeFileEdit({
      path: movedTo ?? entry.path,
      oldPath: movedTo ? entry.path : null,
      changeKind: movedTo ? "renamed" : "edited",
      lines: parsed?.lines ?? [],
      lineNumbersKnown: parsed?.lineNumbersKnown ?? false,
      truncated: parsed?.truncated ?? false,
    });
  });
}

function extractFromChangesArray(changes: unknown[]): ExtractedFileEdit[] {
  const out: ExtractedFileEdit[] = [];
  for (const raw of changes) {
    if (!isPlainObject(raw)) continue;
    const path = asNonEmptyString(raw.path);
    const diff = asString(raw.diff);
    if (!path || diff === null) continue;
    const kindObj = isPlainObject(raw.kind) ? raw.kind : null;
    const kindType = asString(kindObj?.type) ?? asString(raw.kind) ?? "update";
    const movePath = asNonEmptyString(kindObj?.move_path) ?? asNonEmptyString(raw.movePath);
    if (kindType === "add" || kindType === "delete") {
      const lines = allLinesAs(diff, kindType === "add" ? "add" : "del");
      out.push(
        finalizeFileEdit({
          path,
          oldPath: null,
          changeKind: kindType === "add" ? "added" : "deleted",
          lines: lines.lines,
          lineNumbersKnown: true,
          truncated: lines.truncated,
        }),
      );
      continue;
    }
    const moved = MOVED_TO_FOOTER_RE.exec(diff);
    const parsed = diff ? parseUnifiedHunks(moved ? diff.slice(0, moved.index) : diff) : null;
    if (!parsed) continue;
    const targetPath = movePath ?? (moved ? moved[1].trim() : null);
    out.push(
      finalizeFileEdit({
        path: targetPath ?? path,
        oldPath: targetPath ? path : null,
        changeKind: targetPath ? "renamed" : "edited",
        lines: parsed.lines,
        lineNumbersKnown: parsed.lineNumbersKnown,
        truncated: parsed.truncated,
      }),
    );
  }
  return out;
}

function replacementTexts(input: Record<string, unknown>): [string | null, string | null] {
  for (const [from, to] of [
    ["TargetContent", "ReplacementContent"], ["Target", "Replacement"],
    ["oldText", "newText"], ["old_text", "new_text"],
  ]) {
    const before = asString(input[from]);
    const after = asString(input[to]);
    if (before !== null && after !== null) return [before, after];
  }
  return [asString(input.old_string) ?? asString(input.oldString), asString(input.new_string) ?? asString(input.newString)];
}

function extractFromMultiEdit(edits: unknown[], path: string): ExtractedFileEdit[] | null {
  const lines: DiffLine[] = [];
  let truncated = false;
  for (const raw of edits) {
    if (!isPlainObject(raw)) continue;
    const [oldStr, newStr] = replacementTexts(raw);
    if (oldStr === null && newStr === null) continue;
    pushGapIfNeeded(lines);
    const diff = computeLineDiff(oldStr ?? "", newStr ?? "");
    lines.push(...diff.lines);
    if (diff.truncated) truncated = true;
  }
  if (lines.length === 0) return null;
  return [
    finalizeFileEdit({
      path,
      oldPath: null,
      changeKind: "edited",
      lines,
      lineNumbersKnown: false,
      truncated,
    }),
  ];
}

function extractFromDirectEditInput(
  lowerName: string,
  input: Record<string, unknown>,
  resultText: string | undefined,
): ExtractedFileEdit[] | null {
  const path =
    asNonEmptyString(input.file_path) ??
    asNonEmptyString(input.path) ??
    asNonEmptyString(input.filePath) ??
    asNonEmptyString(input.Path) ??
    asNonEmptyString(input.TargetFile) ??
    firstLocationPath(input);
  if (!path) return null;

  const edits = input.edits ?? input.ReplacementChunks;
  if (Array.isArray(edits)) {
    const multi = extractFromMultiEdit(edits, path);
    if (multi) return multi;
  }

  const [oldStr, newStr] = replacementTexts(input);
  const content = asString(input.content) ?? asString(input.file_text) ??
    (input.Overwrite === false ? asString(input.CodeContent) : null);

  if (oldStr === null && content !== null) {
    const created =
      lowerName === "create_file" ||
      (input.Overwrite === false && typeof input.CodeContent === "string") ||
      asString(input.command) === "create" ||
      (resultText !== undefined && CREATED_SUCCESSFULLY_RE.test(resultText));
    const lines = allLinesAs(content, "add");
    return [
      finalizeFileEdit({
        path,
        oldPath: null,
        changeKind: created ? "added" : "edited",
        lines: lines.lines,
        lineNumbersKnown: true,
        truncated: lines.truncated,
      }),
    ];
  }

  if (oldStr !== null || newStr !== null) {
    const diff = computeLineDiff(oldStr ?? "", newStr ?? content ?? "");
    return [
      finalizeFileEdit({
        path,
        oldPath: null,
        changeKind: "edited",
        lines: diff.lines,
        lineNumbersKnown: false,
        truncated: diff.truncated,
      }),
    ];
  }

  const rawPatch = asString(input.patch) ?? asString(input.diff);
  if (rawPatch) {
    if (rawPatch.includes(BEGIN_PATCH_MARKER)) {
      const patched = parseCodexPatch(rawPatch);
      if (patched.length > 0) return patched;
    }
    const unified = parseUnifiedDiff(rawPatch, path);
    if (unified) return unified;
  }

  if (resultText) {
    const unified = parseUnifiedDiff(resultText, path);
    if (unified) return unified;
  }

  // Fallback for minimal ACP edit events that only carry a path/location.
  return [
    finalizeFileEdit({
      path,
      oldPath: null,
      changeKind: lowerName === "create_file" ? "added" : "edited",
      lines: [],
      lineNumbersKnown: false,
    }),
  ];
}

function extractFromStructuredEdits(edits: readonly ChatToolFileEdit[]): ExtractedFileEdit[] {
  const out: ExtractedFileEdit[] = [];
  for (const edit of edits) {
    const path = edit.path?.trim();
    if (!path) continue;
    const oldPath = edit.oldPath?.trim() || null;
    if (edit.changeKind === "deleted") {
      const lines = edit.oldText ? allLinesAs(edit.oldText, "del") : { lines: [], truncated: false };
      out.push(
        finalizeFileEdit({
          path,
          oldPath: null,
          changeKind: "deleted",
          lines: lines.lines,
          lineNumbersKnown: true,
          truncated: lines.truncated,
        }),
      );
      continue;
    }
    if (edit.oldText == null && typeof edit.newText === "string") {
      const lines = allLinesAs(edit.newText, "add");
      out.push(
        finalizeFileEdit({
          path,
          oldPath,
          changeKind: edit.changeKind ?? "added",
          lines: lines.lines,
          lineNumbersKnown: true,
          truncated: lines.truncated,
        }),
      );
      continue;
    }
    if (typeof edit.oldText === "string" && typeof edit.newText === "string") {
      const diff = computeLineDiff(edit.oldText, edit.newText, { compactContext: true });
      const kind: FileChangeKind =
        edit.changeKind ?? (oldPath ? "renamed" : edit.oldText.length === 0 ? "added" : "edited");
      out.push(
        finalizeFileEdit({
          path,
          oldPath,
          changeKind: kind,
          lines: diff.lines,
          lineNumbersKnown: true,
          truncated: diff.truncated,
        }),
      );
      continue;
    }
    out.push(
      finalizeFileEdit({
        path,
        oldPath,
        changeKind: edit.changeKind ?? (oldPath ? "renamed" : "edited"),
        lines: [],
        lineNumbersKnown: false,
      }),
    );
  }
  return out;
}

function extractFromFsTool(
  input: Record<string, unknown>,
  resultText: string | undefined,
): ExtractedFileEdit[] | null {
  const op = asString(input.op)?.trim().toLowerCase();
  if (!op) return null;
  if (op === "patch") {
    const patch = findCodexPatchBlock(input, false);
    if (patch) {
      const files = parseCodexPatch(patch);
      if (files.length > 0) return files;
    }
    const rawPatch = asString(input.patch);
    return rawPatch ? parseUnifiedDiff(rawPatch, asNonEmptyString(input.path)) : null;
  }
  if (op === "write" || op === "edit") {
    return extractFromDirectEditInput(op, input, resultText);
  }
  if (op === "rm") {
    const path = asNonEmptyString(input.path);
    if (!path) return null;
    return [
      finalizeFileEdit({
        path,
        oldPath: null,
        changeKind: "deleted",
        lines: [],
        lineNumbersKnown: false,
      }),
    ];
  }
  if (op === "mv") {
    const src = asNonEmptyString(input.src);
    const dst = asNonEmptyString(input.dst);
    if (!dst) return null;
    return [
      finalizeFileEdit({
        path: dst,
        oldPath: src && src !== dst ? src : null,
        changeKind: src && src !== dst ? "renamed" : "edited",
        lines: [],
        lineNumbersKnown: false,
      }),
    ];
  }
  return null;
}

const extractionCache = new WeakMap<
  ChatItem,
  { result: ChatItem | undefined; files: ExtractedFileEdit[] | null }
>();

export function extractFileEditsFromToolCall(
  call: ChatItem,
  result?: ChatItem,
): ExtractedFileEdit[] | null {
  const cached = extractionCache.get(call);
  if (cached && cached.result === result) return cached.files;
  const files = extractFileEditsFromToolCallUncached(call, result);
  extractionCache.set(call, { result, files });
  return files;
}

function extractFileEditsFromToolCallUncached(
  call: ChatItem,
  result?: ChatItem,
): ExtractedFileEdit[] | null {
  if (call.role !== "tool" || call.kind !== "tool_call") return null;
  if (call.toolStatus === "in_progress" || call.toolStatus === "failed") return null;

  const parsedResult = result ? parseToolResult(result.text) : null;
  if (parsedResult && !parsedResult.ok) return null;
  if (call.toolStatus !== "completed" && !parsedResult) return null;

  if (call.fileEdits && call.fileEdits.length > 0) {
    const structured = extractFromStructuredEdits(call.fileEdits);
    if (structured.length > 0) return structured;
  }

  const parsedCall = parseToolCall(call.text);
  const lower = parsedCall.name.toLowerCase();
  const input = isPlainObject(parsedCall.inputJson) ? parsedCall.inputJson : null;
  const resultContent = parsedResult?.content;

  if (lower === "fs" && input) {
    return extractFromFsTool(input, resultContent);
  }

  if (PATCH_TOOLS.has(lower)) {
    const patch = findCodexPatchBlock(input ?? parsedCall.input, SHELL_TOOLS.has(lower));
    if (patch) {
      const files = parseCodexPatch(patch);
      if (files.length > 0) return files;
    }
  }

  if (input && Array.isArray(input.changes)) {
    const files = extractFromChangesArray(input.changes);
    if (files.length > 0) return files;
  }

  if (DELETE_TOOLS.has(lower)) {
    const path =
      asNonEmptyString(input?.file_path) ??
      asNonEmptyString(input?.path) ??
      firstLocationPath(input);
    if (!path) return null;
    return [
      finalizeFileEdit({
        path,
        oldPath: null,
        changeKind: "deleted",
        lines: [],
        lineNumbersKnown: false,
      }),
    ];
  }

  if (MOVE_TOOLS.has(lower)) {
    const src =
      asNonEmptyString(input?.src) ??
      asNonEmptyString(input?.old_path) ??
      asNonEmptyString(input?.from);
    const dst =
      asNonEmptyString(input?.dst) ??
      asNonEmptyString(input?.new_path) ??
      asNonEmptyString(input?.to) ??
      asNonEmptyString(input?.path) ??
      firstLocationPath(input);
    if (!dst) return null;
    return [
      finalizeFileEdit({
        path: dst,
        oldPath: src && src !== dst ? src : null,
        changeKind: src && src !== dst ? "renamed" : "edited",
        lines: [],
        lineNumbersKnown: false,
      }),
    ];
  }

  if (input && DIRECT_EDIT_TOOLS.has(lower)) {
    return extractFromDirectEditInput(lower, input, resultContent);
  }

  if (UNIFIED_DIFF_TOOLS.has(lower)) {
    const diffText =
      asString(input?.patch) ??
      asString(input?.diff) ??
      (lower === "diff" ? resultContent ?? null : null);
    if (diffText) {
      return parseUnifiedDiff(
        diffText,
        asNonEmptyString(input?.path) ?? asNonEmptyString(input?.file_path) ?? firstLocationPath(input),
      );
    }
  }

  return null;
}

/** Assign every non-user message to a turn key so edits within one assistant
 *  turn aggregate together, and track the last message ID in each turn. */
function assignTurns(messages: readonly ChatItem[]): {
  turnKeys: (string | undefined)[];
  lastAnchorByTurn: Map<string, number>;
} {
  const turnKeys: (string | undefined)[] = new Array(messages.length);
  const lastAnchorByTurn = new Map<string, number>();
  let seqTurn = 0;
  let activeTurnId: string | undefined;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role === "user" || msg.forkedFrom) {
      seqTurn += 1;
      activeTurnId = undefined;
      turnKeys[i] = undefined;
      continue;
    }
    if (msg.harnessSwitch || msg.compaction || msg.skillRecommendations || msg.wikiRecommendations || msg.wikiDistillation) {
      turnKeys[i] = undefined;
      continue;
    }
    let key: string;
    if (msg.turnId) {
      activeTurnId = msg.turnId;
      key = `t:${msg.turnId}`;
    } else if (activeTurnId) {
      key = `t:${activeTurnId}`;
    } else {
      key = `s:${seqTurn}`;
    }
    turnKeys[i] = key;
    if (msg.role === "assistant" || msg.role === "tool" || msg.role === "thinking") {
      lastAnchorByTurn.set(key, msg.id);
    }
  }

  return { turnKeys, lastAnchorByTurn };
}

/**
 * Compute per-turn changed-file summaries across a transcript's message list.
 * Returns a map keyed by each turn's anchor message ID (the last message of
 * that turn), mirroring Orca's `turnDiff` placement both while a turn is
 * working (under the trailing work container) and once it settles (at the
 * turn's end).
 */
export function computeTurnDiffs(
  messages: readonly ChatItem[],
  workspaceRoot?: string | null,
): Map<number, TurnDiffSummary> {
  const { turnKeys, lastAnchorByTurn } = assignTurns(messages);
  const pathKey = (rawPath: string) => formatChangedFilePath(rawPath, workspaceRoot).displayPath;

  // Pair tool_call items with their tool_result items within each turn.
  type PairedCall = { turnKey: string; call: ChatItem; result?: ChatItem };
  const paired: PairedCall[] = [];
  const pendingByTurn = new Map<string, PairedCall[]>();

  for (let i = 0; i < messages.length; i += 1) {
    const item = messages[i];
    const turnKey = turnKeys[i];
    if (!turnKey || item.role !== "tool") continue;

    if (item.kind === "tool_call") {
      const entry: PairedCall = { turnKey, call: item };
      paired.push(entry);
      if (item.toolStatus === "in_progress") continue;
      if (item.toolStatus === "completed" || item.toolStatus === "failed") {
        // ACP emits tool_result immediately after tool_call when non-empty.
        const next = messages[i + 1];
        if (next && turnKeys[i + 1] === turnKey && next.role === "tool" && next.kind === "tool_result") {
          entry.result = next;
          i += 1;
        }
        continue;
      }
      let queue = pendingByTurn.get(turnKey);
      if (!queue) {
        queue = [];
        pendingByTurn.set(turnKey, queue);
      }
      queue.push(entry);
    } else if (item.kind === "tool_result") {
      const queue = pendingByTurn.get(turnKey);
      const target = queue?.shift();
      if (target) target.result = item;
    }
  }

  const byTurn = new Map<string, Map<string, TurnDiffFile>>();
  let order = 0;

  for (const { turnKey, call, result } of paired) {
    const files = extractFileEditsFromToolCall(call, result);
    if (!files || files.length === 0) continue;

    let fileMap = byTurn.get(turnKey);
    if (!fileMap) {
      fileMap = new Map();
      byTurn.set(turnKey, fileMap);
    }

    for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
      const edit = files[fileIndex];
      const nextKey = pathKey(edit.path);
      const prevKey = edit.oldPath ? pathKey(edit.oldPath) : null;
      const existing = fileMap.get(nextKey);
      const renamedFrom = prevKey && prevKey !== nextKey ? fileMap.get(prevKey) : undefined;
      if (renamedFrom && prevKey) fileMap.delete(prevKey);

      const record: TurnDiffFile = existing ?? renamedFrom ?? {
        path: edit.path,
        oldPath: edit.oldPath,
        added: 0,
        removed: 0,
        truncated: false,
        deleted: false,
        changeKind: edit.changeKind,
        edits: [],
      };

      if (renamedFrom && existing) {
        record.added += renamedFrom.added;
        record.removed += renamedFrom.removed;
        if (renamedFrom.truncated) record.truncated = true;
        record.edits.push(...renamedFrom.edits);
        record.edits.sort((a, b) => a.order - b.order);
      }

      record.path = edit.path;
      if (edit.oldPath && !record.oldPath) record.oldPath = edit.oldPath;
      record.added += edit.added;
      record.removed += edit.removed;
      if (edit.truncated) record.truncated = true;
      record.deleted = edit.changeKind === "deleted";
      record.changeKind = edit.changeKind;
      record.edits.push({
        key: `${call.id}:${fileIndex}`,
        order: order++,
        messageId: call.id,
        file: edit,
      });

      fileMap.set(nextKey, record);
    }
  }

  const byAnchor = new Map<number, TurnDiffSummary>();
  for (const [turnKey, fileMap] of byTurn.entries()) {
    const anchorMessageId = lastAnchorByTurn.get(turnKey);
    if (anchorMessageId === undefined) continue;
    const files = Array.from(fileMap.values());
    if (files.length === 0) continue;
    byAnchor.set(anchorMessageId, {
      turnKey,
      anchorMessageId,
      files,
      added: files.reduce((sum, file) => sum + file.added, 0),
      removed: files.reduce((sum, file) => sum + file.removed, 0),
      truncated: files.some((file) => file.truncated),
    });
  }

  return byAnchor;
}

/** Format `lines` back into standard unified-diff text for clipboard copying. */
export function formatDiffLinesForCopy(lines: readonly DiffLine[]): string {
  return lines
    .filter((line) => line.kind !== "gap")
    .map((line) => `${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}${line.text}`)
    .join("\n");
}

/** Basename of a POSIX or Windows path. */
export function fileBaseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Uppercase extension badge matching Orca's `RS` / `TSX` / `FILE` pill. */
export function fileExtensionBadge(path: string): string {
  const name = fileBaseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : "FILE";
}

/** Make `rawPath` relative to `workspaceRoot` when inside it, and split into
 *  basename + trailing-slash parent directory for right-aligned display. */
export function formatChangedFilePath(
  rawPath: string,
  workspaceRoot?: string | null,
): { displayPath: string; name: string; dir: string } {
  const normalizedPath = rawPath.replaceAll("\\", "/");
  let displayPath = normalizedPath;
  if (workspaceRoot) {
    const normalizedRoot = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
    const windows = /^[a-z]:\//i.test(normalizedRoot);
    const prefix = `${normalizedRoot}/`;
    const matches = windows
      ? normalizedPath.toLowerCase().startsWith(prefix.toLowerCase())
      : normalizedPath.startsWith(prefix);
    if (matches) {
      displayPath = normalizedPath.slice(prefix.length);
    }
  }
  displayPath = displayPath.replace(/^\.\//, "");
  const name = fileBaseName(displayPath);
  const dir = displayPath.length > name.length ? displayPath.slice(0, displayPath.length - name.length) : "";
  return { displayPath, name, dir };
}
