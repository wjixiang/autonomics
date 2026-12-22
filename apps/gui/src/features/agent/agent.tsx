/** Shared transcript and composer helpers. */
import {
  CircleDashed,
  CircleSlash,
  Hourglass,
  LoaderCircle,
  PenLine,
  RefreshCw,
  Shrink,
  Wrench,
  XCircle,
} from "lucide-react";
import i18next from "i18next";
import { cn } from "@/lib/utils";

export type DisplaySettings = {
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

export function preview(text: string) {
  const line = text.split(/\r?\n/).find((item) => item.trim()) ?? "";
  const collapsed = line.split(/\s+/).filter(Boolean).join(" ");
  return collapsed.length <= 100 ? collapsed : `${collapsed.slice(0, 99)}…`;
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return i18next.t("agent:copy.copied");
  } catch (cause) {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied ? i18next.t("agent:copy.copied") : i18next.t("agent:copy.failed", { reason: String(cause) });
  }
}

export function leafName(path: string) {
  return path.split("/").filter(Boolean).pop() ?? "";
}

/** Per-status icon + tone for agent lifecycle states. Backend source of
 *  truth is `AgentLifecycleStatus` (crates/agentik-types/src/lifecycle.rs),
 *  emitted directly by the daemon — there is no separate coarse status
 *  anymore. Every variant must land in one of these arms — unknown values
 *  fall through to the idle marker. A cleanly finished turn lands on
 *  `idle` too: the chat transcript shows the response, the icon rests. */
export function agentStatusIconMeta(status?: string) {
  const value = (status ?? "idle").toLowerCase();
  if (value.includes("error") || value.includes("fail")) return { Icon: XCircle, className: "text-destructive" };
  if (value.includes("retry")) return { Icon: RefreshCw, className: "animate-spin text-amber-400" };
  if (value.includes("tool")) return { Icon: Wrench, className: "animate-pulse text-amber-400" };
  if (value.includes("stream")) return { Icon: PenLine, className: "animate-pulse text-sky-400" };
  if (value.includes("request") || value === "running")
    return { Icon: LoaderCircle, className: "animate-spin text-sky-400" };
  if (value.includes("compact")) return { Icon: Shrink, className: "animate-pulse text-violet-400" };
  if (value.includes("waiting")) return { Icon: Hourglass, className: "text-violet-400" };
  if (value.includes("cancel") || value.includes("abort"))
    return { Icon: CircleSlash, className: "text-muted-foreground/70" };
  return { Icon: CircleDashed, className: "text-muted-foreground/60" };
}

export function AgentStatusIcon({ status, className }: { status?: string; className?: string }) {
  const { Icon, className: tone } = agentStatusIconMeta(status);
  return <Icon aria-hidden className={cn("size-3 shrink-0 motion-reduce:animate-none", tone, className)} />;
}

/** Status → colors for the composer cancel button and its rotating ring. Arm order
 * mirrors agentStatusIconMeta. The ring overrides the app-wide border color. */
export function agentStatusTone(status?: string) {
  const value = (status ?? "idle").toLowerCase();
  if (value.includes("error") || value.includes("fail")) {
    return { border: "border-destructive!", text: "text-destructive" };
  }
  if (value.includes("retry") || value.includes("tool")) {
    return { border: "border-amber-400!", text: "text-amber-400" };
  }
  if (value.includes("stream") || value.includes("request") || value === "running") {
    return { border: "border-sky-400!", text: "text-sky-400" };
  }
  if (value.includes("compact") || value.includes("waiting")) {
    return { border: "border-violet-400!", text: "text-violet-400" };
  }
  if (value.includes("cancel") || value.includes("abort")) {
    return { border: "border-muted-foreground/60!", text: "text-muted-foreground" };
  }
  if (value.includes("completed")) {
    return { border: "border-emerald-500/80!", text: "text-emerald-500/80" };
  }
  return { border: "border-muted-foreground/50!", text: "text-muted-foreground" };
}

export function statusLabel(status?: string) {
  return (status ?? "idle").toLowerCase();
}
