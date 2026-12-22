import { useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ArrowUpRight, Check, Copy, CornerDownRight } from "lucide-react";
import { HoverCard, HoverCardContent } from "@/components/ui/hover-card";
import { i18next } from "./i18n";
import type { RectBox, ResolvedCitationEntry } from "./pdf-citations";

type ChangeDetails = Parameters<NonNullable<ComponentProps<typeof HoverCard>["onOpenChange"]>>[1];

export type CitationHoverCardState = {
  open: boolean;
  rect: RectBox;
  entries: ResolvedCitationEntry[];
};

async function copyCitationText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to execCommand fallback.
    }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "-9999px";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  const ok = typeof document.execCommand === "function" && document.execCommand("copy");
  area.remove();
  if (!ok) throw new Error("Clipboard unavailable");
}

function CitationEntryItem({
  entry,
  onJump,
}: {
  entry: ResolvedCitationEntry;
  onJump: (entry: ResolvedCitationEntry) => void;
}) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    try {
      await copyCitationText(entry.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard errors are silent inside hover preview.
    }
  };

  const externalHref = entry.doi
    ? `https://doi.org/${encodeURIComponent(entry.doi).replace(/%2F/gi, "/")}`
    : entry.url;
  const externalLabel = entry.doi ? `DOI ${entry.doi}` : entry.url;

  return (
    <div className="reader-citation-entry space-y-1.5 px-3 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {entry.label && (
            <span className="inline-flex shrink-0 items-center rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] font-semibold text-foreground">
              {entry.label}
            </span>
          )}
          <span className="truncate text-[11px] text-muted-foreground">
            {i18next.t("reader:citation.page", { page: entry.page })}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className="grid size-6 place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title={copied ? i18next.t("reader:citation.copied") : i18next.t("reader:citation.copy")}
            aria-label={i18next.t("reader:citation.copy")}
            data-citation-action="copy"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              void handleCopy();
            }}
          >
            {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
          </button>
          <button
            type="button"
            className="grid size-6 place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title={i18next.t("reader:citation.jump")}
            aria-label={i18next.t("reader:citation.jump")}
            data-citation-action="jump"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              onJump(entry);
            }}
          >
            <CornerDownRight className="size-3.5" />
          </button>
        </div>
      </div>
      <p className="select-text text-xs leading-relaxed text-foreground break-words">
        {entry.text}
      </p>
      {externalHref && externalLabel && (
        <a
          href={externalHref}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex max-w-full items-center gap-1 truncate font-mono text-[11px] text-primary hover:underline"
          onClick={(event) => event.stopPropagation()}
        >
          <span className="truncate">{externalLabel}</span>
          <ArrowUpRight className="size-3 shrink-0" />
        </a>
      )}
    </div>
  );
}

function CitationCardView({
  state,
  container,
  onJump,
  onDismiss,
  onPointerEnter,
  onPointerLeave,
}: {
  state: CitationHoverCardState;
  container: HTMLElement;
  onJump: (entry: ResolvedCitationEntry) => void;
  onDismiss: () => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const anchor = {
    contextElement: container,
    getBoundingClientRect: () =>
      DOMRect.fromRect({
        x: state.rect.left,
        y: state.rect.top,
        width: state.rect.width,
        height: state.rect.height,
      }),
  };

  const handleOpenChange = (open: boolean, details: ChangeDetails) => {
    if (!open && (details.reason === "escape-key" || details.reason === "outside-press")) {
      onDismiss();
    }
  };

  return (
    <HoverCard open={state.open} onOpenChange={handleOpenChange}>
      <HoverCardContent
        role="dialog"
        aria-label={i18next.t("reader:citation.aria")}
        className="reader-citation-card w-96 max-w-[min(26rem,calc(100vw-24px))] max-h-[min(22rem,55vh)] divide-y divide-border overflow-y-auto p-0"
        positionerClassName="reader-citation-positioner"
        portalContainer={container}
        positionMethod="fixed"
        anchor={anchor}
        side="top"
        sideOffset={8}
        align="center"
        alignOffset={0}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
      >
        {state.entries.map((entry) => (
          <CitationEntryItem key={entry.id} entry={entry} onJump={onJump} />
        ))}
      </HoverCardContent>
    </HoverCard>
  );
}

/** Imperative React boundary for the PDF citation hover card, matching AnnotationHoverCard. */
export class PdfCitationHoverCard {
  private host = document.createElement("div");
  private reactRoot: Root;
  private state: CitationHoverCardState = {
    open: false,
    rect: { left: 0, top: 0, width: 0, height: 0 },
    entries: [],
  };
  private cardHovered = false;

  constructor(
    private readonly container: HTMLElement,
    private readonly onJump: (entry: ResolvedCitationEntry) => void,
    private readonly onDismiss: () => void,
    private readonly onCardHoverChange: (hovered: boolean) => void,
  ) {
    this.host.className = "reader-citation-hover-root";
    container.append(this.host);
    this.reactRoot = createRoot(this.host);
  }

  get isCardHovered(): boolean {
    return this.cardHovered;
  }

  get isOpen(): boolean {
    return this.state.open;
  }

  show(rect: RectBox, entries: ResolvedCitationEntry[]) {
    this.state = { open: true, rect, entries };
    this.render();
  }

  hide() {
    this.cardHovered = false;
    if (!this.state.open) return;
    this.state = { ...this.state, open: false, entries: [] };
    this.render();
  }

  private handlePointerEnter = () => {
    this.cardHovered = true;
    this.onCardHoverChange(true);
  };

  private handlePointerLeave = () => {
    this.cardHovered = false;
    this.onCardHoverChange(false);
  };

  private render() {
    this.reactRoot.render(
      <CitationCardView
        state={this.state}
        container={this.container}
        onJump={this.onJump}
        onDismiss={this.onDismiss}
        onPointerEnter={this.handlePointerEnter}
        onPointerLeave={this.handlePointerLeave}
      />,
    );
  }

  destroy() {
    this.reactRoot.unmount();
    this.host.remove();
  }
}
