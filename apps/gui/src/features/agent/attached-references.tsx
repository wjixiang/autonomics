import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  BookMarked,
  BookOpen,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  FileText,
  ImageIcon,
  Maximize2,
  Paperclip,
  ScrollText,
  TextQuote,
} from "lucide-react";
import { toast } from "sonner";
import i18next from "@/i18n";
import { ContextPreview, contextKindLabel, type ContextResource } from "@/features/context";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { copyText } from "./agent";

function ResourceKindIcon({ kind }: { kind: ContextResource["kind"] }) {
  const cls = "size-3.5 shrink-0 text-muted-foreground";
  switch (kind) {
    case "article":
      return <BookOpen aria-hidden className={cls} />;
    case "evidence":
      return <TextQuote aria-hidden className={cls} />;
    case "knowledge":
      return <BookMarked aria-hidden className={cls} />;
    case "editor":
      return <FileCode2 aria-hidden className={cls} />;
    case "image":
      return <ImageIcon aria-hidden className={cls} />;
    case "manuscript":
      return <ScrollText aria-hidden className={cls} />;
    case "file":
      return <FileText aria-hidden className={cls} />;
  }
}

function formatLocationBadge(resource: ContextResource, formatLines: (count: number) => string): string | null {
  const loc = resource.location;
  if (loc && typeof loc === "object") {
    const range = loc.range as { startLineNumber?: unknown; endLineNumber?: unknown } | undefined;
    if (range && typeof range.startLineNumber === "number" && typeof range.endLineNumber === "number") {
      return range.startLineNumber === range.endLineNumber
        ? `L${range.startLineNumber}`
        : `L${range.startLineNumber}–${range.endLineNumber}`;
    }
    if (typeof loc.page === "number" && loc.page > 0) {
      return `p.${loc.page}`;
    }
  }
  if (resource.kind === "article") {
    try {
      const parsed: unknown = JSON.parse(resource.content);
      if (parsed && typeof parsed === "object" && typeof (parsed as { year?: unknown }).year === "number") {
        return String((parsed as { year: number }).year);
      }
    } catch {
      // Ignore non-JSON article payloads.
    }
    return null;
  }
  if (resource.kind !== "image" && resource.content.trim()) {
    const trimmed = resource.content.trim();
    if (resource.kind === "evidence" && trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && typeof (parsed as { snippet?: unknown }).snippet === "string") {
          return null;
        }
      } catch {
        // Fall through to plain line count.
      }
    }
    const lines = resource.content.split(/\r?\n/).length;
    if (lines > 1) return formatLines(lines);
  }
  return null;
}

function formatMetadataLine(resource: ContextResource): string {
  const parts: string[] = [];
  const scope = resource.scope.trim();
  const source = resource.source.trim();
  if (scope) parts.push(scope);
  if (source && source !== scope && source !== resource.title.trim()) parts.push(source);
  return parts.join(" · ");
}

function useCopyFeedback() {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const copy = (text: string) => {
    void copyText(text).then((outcome) => {
      const failedPrefix = i18next.t("agent:copy.failed", { reason: "" });
      if (outcome.startsWith(failedPrefix)) {
        toast.error(outcome);
        return;
      }
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return { copied, copy };
}

function HistoryAttachmentCard({
  resource,
  imagePath,
  onExpand,
}: {
  resource: ContextResource;
  imagePath?: string;
  onExpand: () => void;
}) {
  const { t } = useTranslation("agent");
  const [open, setOpen] = useState(false);
  const { copied, copy } = useCopyFeedback();

  const metadataLine = formatMetadataLine(resource);
  const badge = formatLocationBadge(resource, count => t("message.refLines", { count }));
  const hasTextContent = resource.kind !== "image" && resource.content.trim().length > 0;
  const hasBody = resource.kind === "image" || hasTextContent || Boolean(resource.description?.trim());
  const canCopy = hasTextContent;

  return (
    <details
      onToggle={event => setOpen(event.currentTarget.open)}
      className="group/ref overflow-hidden rounded-lg border border-border/60 bg-background/70 shadow-2xs transition-colors open:border-border/85 open:bg-background/85"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-2.5 py-1.5 select-none transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden
          className="size-3 shrink-0 text-muted-foreground transition-transform duration-150 group-open/ref:rotate-90"
        />
        <ResourceKindIcon kind={resource.kind} />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={resource.title}>
          {resource.title}
        </span>
        {badge && (
          <span className="hidden shrink-0 tabular-nums text-[10px] text-muted-foreground/75 sm:inline">
            {badge}
          </span>
        )}
        <span className="shrink-0 rounded-sm border border-border/50 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
          {contextKindLabel[resource.kind]}
        </span>
      </summary>

      {open && (
        <div className="border-t border-border/50">
          {(metadataLine || canCopy || hasBody) && (
            <div className="flex items-center justify-between gap-2 border-b border-border/40 bg-muted/30 px-2.5 py-1 text-[11px] text-muted-foreground">
              <span className="min-w-0 flex-1 truncate" title={metadataLine || resource.title}>
                {metadataLine || contextKindLabel[resource.kind]}
              </span>
              <div className="flex shrink-0 items-center gap-0.5">
                {canCopy && (
                  <button
                    type="button"
                    aria-label={t(copied ? "message.copiedRef" : "message.copyRef")}
                    title={t(copied ? "message.copiedRef" : "message.copyRef")}
                    onClick={() => copy(resource.content)}
                    className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {copied ? <Check aria-hidden className="size-3 text-emerald-500" /> : <Copy aria-hidden className="size-3" />}
                  </button>
                )}
                {hasBody && (
                  <button
                    type="button"
                    aria-label={t("message.expandRef")}
                    title={t("message.expandRef")}
                    onClick={onExpand}
                    className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Maximize2 aria-hidden className="size-3" />
                  </button>
                )}
              </div>
            </div>
          )}

          {hasBody && (
            <div className="max-h-56 overflow-y-auto bg-muted/15 px-3 py-2.5">
              <ContextPreview resource={resource} imagePath={imagePath} />
            </div>
          )}
        </div>
      )}
    </details>
  );
}

export function AttachedReferences({
  resources,
  historyImagePaths,
  hasMessageText,
}: {
  resources: ContextResource[];
  historyImagePaths?: Record<string, string>;
  hasMessageText: boolean;
}) {
  const { t } = useTranslation("agent");
  const [expanded, setExpanded] = useState<{ resource: ContextResource; imagePath?: string } | null>(null);
  const { copied, copy } = useCopyFeedback();

  const expandedMeta = expanded ? formatMetadataLine(expanded.resource) : "";
  const canCopyExpanded = Boolean(expanded && expanded.resource.kind !== "image" && expanded.resource.content.trim());

  return (
    <>
      <details
        className={cn(
          "group/refs whitespace-normal text-xs",
          hasMessageText && "mt-2.5 border-t border-primary/15 pt-2",
        )}
      >
        <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md py-0.5 text-muted-foreground select-none transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden
            className="size-3.5 shrink-0 transition-transform duration-150 group-open/refs:rotate-90"
          />
          <Paperclip aria-hidden className="size-3 shrink-0 opacity-75" />
          <span className="font-medium">{t("message.attachedRefs", { count: resources.length })}</span>
        </summary>
        <div className="mt-2 max-h-[28rem] space-y-1.5 overflow-y-auto">
          {resources.map((resource, index) => {
            const imagePath = historyImagePaths?.[resource.id];
            return (
              <HistoryAttachmentCard
                key={`${resource.kind}:${resource.id}:${index}`}
                resource={resource}
                imagePath={imagePath}
                onExpand={() => setExpanded({ resource, imagePath })}
              />
            );
          })}
        </div>
      </details>

      <Dialog open={Boolean(expanded)} onOpenChange={open => { if (!open) setExpanded(null); }}>
        <DialogContent className="flex max-h-[85dvh] flex-col gap-3 overflow-hidden sm:max-w-2xl">
          {expanded && (
            <>
              <DialogHeader className="pr-6">
                <div className="flex items-center gap-2">
                  <ResourceKindIcon kind={expanded.resource.kind} />
                  <DialogTitle className="min-w-0 flex-1 break-words text-sm">
                    {expanded.resource.title}
                  </DialogTitle>
                  <span className="shrink-0 rounded-sm border border-border/60 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    {contextKindLabel[expanded.resource.kind]}
                  </span>
                </div>
                {(expandedMeta || canCopyExpanded) && (
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <DialogDescription className="min-w-0 flex-1 break-all text-xs">
                      {expandedMeta}
                    </DialogDescription>
                    {canCopyExpanded && (
                      <button
                        type="button"
                        onClick={() => copy(expanded.resource.content)}
                        className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {copied ? <Check aria-hidden className="size-3 text-emerald-500" /> : <Copy aria-hidden className="size-3" />}
                        {t(copied ? "message.copiedRef" : "message.copyRef")}
                      </button>
                    )}
                  </div>
                )}
              </DialogHeader>
              <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-border/60 bg-muted/20 p-3.5">
                <ContextPreview resource={expanded.resource} imagePath={expanded.imagePath} />
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
