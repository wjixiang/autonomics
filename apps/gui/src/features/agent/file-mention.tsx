import type { ReactNode } from "react";
import { FileEntryIcon } from "@/components/file-manager/file-icon";
import type { PromptFileMention } from "@/types";
import { leafName } from "./agent";

export const chipClassName = "mx-0.5 inline-flex max-w-full max-md:my-0.5 items-center rounded-md border border-border bg-secondary align-middle text-xs text-muted-foreground";

export function fileMentionToken(path: string) {
  const fence = "`".repeat(1 + Math.max(0, ...(path.match(/`+/g) ?? []).map((run) => run.length)));
  const padded = /^[ `]|[ `]$/.test(path) ? ` ${path} ` : path;
  return /[\r\n]/.test(path) ? JSON.stringify(path) : `${fence}${padded}${fence}`;
}

export function FileMentionLabel({ path, is_dir }: Pick<PromptFileMention, "path" | "is_dir">) {
  return (
    <span title={path} className="flex min-w-0 items-center gap-1 px-1.5 max-md:min-h-7 max-md:px-2 max-md:text-[13px]">
      <FileEntryIcon path={path} isDir={is_dir} />
      <span className="max-w-48 truncate">{leafName(path)}</span>
    </span>
  );
}

export function MessageFileMentions({ text, mentions }: { text: string; mentions: PromptFileMention[] }) {
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const { from, path, is_dir } of mentions) {
    if (from < offset) continue;
    const token = fileMentionToken(path);
    // Stale metadata must never hide unrelated text.
    if (!text.startsWith(token, from)) continue;
    parts.push(text.slice(offset, from), (
      <span key={from} data-message-file={path} className={chipClassName}>
        <FileMentionLabel path={path} is_dir={is_dir} />
      </span>
    ));
    offset = from + token.length;
  }
  parts.push(text.slice(offset));
  return parts;
}
