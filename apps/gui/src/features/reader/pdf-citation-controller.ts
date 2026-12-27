import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from "pdfjs-dist";
import { PdfCitationHoverCard } from "./citation-hover-card";
import {
  PdfCitationIndex,
  type PageCitationTarget,
  type RectBox,
  type ResolvedCitationEntry,
} from "./pdf-citations";

export type PdfCitationControllerOptions = {
  root: HTMLElement;
  pageArea: HTMLElement;
  readingArea: HTMLElement;
  isInteractive: () => boolean;
  hasAnnotationAt: (clientX: number, clientY: number) => boolean;
  onJumpToReference: (entry: ResolvedCitationEntry) => void;
  onJumpToReadingElement?: (element: HTMLElement) => void;
  resolveReadingRef?: (link: HTMLAnchorElement) => {
    entries: ResolvedCitationEntry[];
    primaryTarget: HTMLElement;
  } | null;
};

const OPEN_DELAY_MS = 140;
const CLOSE_DELAY_MS = 200;

/**
 * Coordinates hover detection and HoverCard presentation for citation markers
 * in both Original PDF mode (via geometry hit-testing, keeping native text
 * selection completely unobstructed) and Reading Mode (via `a.sdt-ref`).
 */
export class PdfCitationController {
  private index: PdfCitationIndex | null = null;
  private hoverCard: PdfCitationHoverCard;
  private highlight: HTMLDivElement;
  private events = new AbortController();
  private disposed = false;

  private activeTarget: { target: PageCitationTarget; wrapper: HTMLElement } | null = null;
  private activeReadingLink: { link: HTMLAnchorElement; primaryTarget: HTMLElement } | null = null;
  private hoveredTargetId: string | null = null;
  private openTimer: number | null = null;
  private closeTimer: number | null = null;
  private resolveSeq = 0;

  // Click-to-jump tracking (single click with no drag, no active selection, no overlapping annotation).
  private pointerDownCitation: {
    x: number;
    y: number;
    target: PageCitationTarget;
    hadSelection: boolean;
  } | null = null;

  constructor(private readonly options: PdfCitationControllerOptions) {
    this.highlight = document.createElement("div");
    this.highlight.className = "reader-citation-highlight";
    this.highlight.hidden = true;
    this.highlight.setAttribute("aria-hidden", "true");
    options.root.append(this.highlight);

    this.hoverCard = new PdfCitationHoverCard(
      options.root,
      (entry) => {
        const readingLink = this.activeReadingLink;
        this.hideImmediate();
        if (readingLink && options.onJumpToReadingElement) {
          options.onJumpToReadingElement(readingLink.primaryTarget);
        } else {
          options.onJumpToReference(entry);
        }
      },
      () => this.hideImmediate(),
      (hovered) => {
        if (hovered) this.clearCloseTimer();
        else this.scheduleClose();
      },
    );

    this.bindEvents();
  }

  setDocument(document: PDFDocumentProxy | null) {
    this.hideImmediate();
    this.index?.dispose();
    this.index = document ? new PdfCitationIndex(document) : null;
  }

  clearPages() {
    this.hideImmediate();
    this.index?.clearPageTargets();
  }

  rescalePages(factor: number) {
    this.hideImmediate();
    this.index?.rescalePageTargets(factor);
  }

  async indexRenderedPage(
    page: number,
    proxy: PDFPageProxy,
    viewport: PageViewport,
    textContentItems: unknown[],
    textLayer: HTMLElement,
    wrapper: HTMLElement,
  ) {
    if (this.disposed || !this.index) return;
    await this.index.indexRenderedPage(page, proxy, viewport, textContentItems, textLayer, wrapper);
  }

  hideImmediate() {
    this.clearTimers();
    this.resolveSeq += 1;
    this.hoveredTargetId = null;
    this.activeTarget = null;
    this.activeReadingLink = null;
    this.highlight.hidden = true;
    this.hoverCard.hide();
  }

  private bindEvents() {
    const { signal } = this.events;
    const { pageArea, readingArea, root } = this.options;

    pageArea.addEventListener("pointermove", (event) => this.handlePagePointerMove(event), { signal });
    pageArea.addEventListener("pointerleave", () => {
      this.hoveredTargetId = null;
      this.scheduleClose();
    }, { signal });

    pageArea.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      this.pointerDownCitation = null;
      if (!this.options.isInteractive()) {
        this.hideImmediate();
        return;
      }
      const hit = this.hitTestEvent(event);
      const hadSelection = !window.getSelection()?.isCollapsed;
      if (hit && !hadSelection && !this.options.hasAnnotationAt(event.clientX, event.clientY)) {
        this.pointerDownCitation = {
          x: event.clientX,
          y: event.clientY,
          target: hit.target,
          hadSelection,
        };
      }
      // Always hide hovercard on pointerdown so text selection or clicking starts cleanly.
      this.hideImmediate();
    }, { signal });

    pageArea.addEventListener("pointerup", (event) => {
      const down = this.pointerDownCitation;
      this.pointerDownCitation = null;
      if (!down || event.button !== 0 || !this.options.isInteractive()) return;
      if (down.hadSelection || !window.getSelection()?.isCollapsed) return;
      if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) return;
      if (this.options.hasAnnotationAt(event.clientX, event.clientY)) return;
      const hit = this.hitTestEvent(event);
      if (!hit || hit.target.id !== down.target.id || !this.index) return;
      void this.index.resolveTarget(hit.target).then((entries) => {
        if (this.disposed || !entries.length) return;
        this.hideImmediate();
        this.options.onJumpToReference(entries[0]);
      });
    }, { signal });

    pageArea.addEventListener("pointercancel", () => {
      this.pointerDownCitation = null;
    }, { signal });

    pageArea.addEventListener("scroll", () => this.hideImmediate(), { signal, passive: true });

    // Reading Mode `a.sdt-ref` hovercards.
    readingArea.addEventListener("pointerover", (event) => {
      if (event.pointerType === "touch" || !this.options.isInteractive() || !this.options.resolveReadingRef) {
        return;
      }
      const link = (event.target as Element | null)?.closest<HTMLAnchorElement>("a.sdt-ref");
      if (!link || (event.relatedTarget instanceof Node && link.contains(event.relatedTarget))) return;
      const resolved = this.options.resolveReadingRef(link);
      if (!resolved || !resolved.entries.length) return;
      this.clearCloseTimer();
      this.clearOpenTimer();
      const show = () => {
        if (this.disposed || !link.isConnected) return;
        const rect = link.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        this.activeTarget = null;
        this.activeReadingLink = { link, primaryTarget: resolved.primaryTarget };
        this.highlight.hidden = true;
        this.hoverCard.show(
          { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          resolved.entries,
        );
      };
      if (this.hoverCard.isOpen) show();
      else this.openTimer = window.setTimeout(show, OPEN_DELAY_MS);
    }, { signal });

    readingArea.addEventListener("pointerout", (event) => {
      const link = (event.target as Element | null)?.closest<HTMLAnchorElement>("a.sdt-ref");
      if (!link || (event.relatedTarget instanceof Node && link.contains(event.relatedTarget))) return;
      this.clearOpenTimer();
      this.scheduleClose();
    }, { signal });

    readingArea.addEventListener("scroll", () => this.hideImmediate(), { signal, passive: true });
    readingArea.addEventListener("pointerdown", () => this.hideImmediate(), { signal });

    root.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.hoverCard.isOpen) {
        this.hideImmediate();
      }
    }, { signal });

    window.addEventListener("resize", () => this.hideImmediate(), { signal });
  }

  private hitTestEvent(event: PointerEvent): { target: PageCitationTarget; wrapper: HTMLElement } | null {
    if (!this.index) return null;
    const el = event.target instanceof Element ? event.target : null;
    const wrapper = el?.closest<HTMLElement>(".reader-page-wrapper");
    if (!wrapper) return null;
    const page = Number(wrapper.dataset.page);
    if (!Number.isInteger(page)) return null;
    const box = wrapper.getBoundingClientRect();
    const hit = this.index.hitTest(page, event.clientX - box.left, event.clientY - box.top);
    return hit ? { target: hit, wrapper } : null;
  }

  private handlePagePointerMove(event: PointerEvent) {
    if (
      event.pointerType === "touch" ||
      event.buttons !== 0 ||
      !this.options.isInteractive() ||
      this.options.pageArea.classList.contains("reader-selecting") ||
      !window.getSelection()?.isCollapsed
    ) {
      if (this.hoveredTargetId) {
        this.hoveredTargetId = null;
        this.clearOpenTimer();
      }
      return;
    }

    const hit = this.hitTestEvent(event);
    if (!hit) {
      if (this.hoveredTargetId !== null) {
        this.hoveredTargetId = null;
        this.clearOpenTimer();
        this.scheduleClose();
      }
      return;
    }

    this.clearCloseTimer();
    if (hit.target.id === this.hoveredTargetId) return;
    this.hoveredTargetId = hit.target.id;
    this.clearOpenTimer();

    const seq = ++this.resolveSeq;
    const delay = this.hoverCard.isOpen ? 40 : OPEN_DELAY_MS;
    // Start resolving immediately so the reference text is ready when the hover delay elapses.
    const resolvePromise = this.index?.resolveTarget(hit.target) ?? Promise.resolve([]);

    this.openTimer = window.setTimeout(() => {
      this.openTimer = null;
      void resolvePromise.then((entries) => {
        if (this.disposed || seq !== this.resolveSeq || this.hoveredTargetId !== hit.target.id) return;
        if (!entries.length || !hit.wrapper.isConnected) {
          if (this.activeTarget?.target.id !== hit.target.id) {
            this.scheduleClose();
          }
          return;
        }
        this.activeReadingLink = null;
        this.activeTarget = hit;
        const screenRect = this.toScreenRect(hit.wrapper, hit.target.rect);
        this.showHighlight(screenRect);
        this.hoverCard.show(screenRect, entries);
      });
    }, delay);
  }

  private toScreenRect(wrapper: HTMLElement, rect: RectBox): RectBox {
    const box = wrapper.getBoundingClientRect();
    return {
      left: box.left + rect.left,
      top: box.top + rect.top,
      width: rect.width,
      height: rect.height,
    };
  }

  private showHighlight(rect: RectBox) {
    this.highlight.hidden = false;
    Object.assign(this.highlight.style, {
      left: `${rect.left - 2}px`,
      top: `${rect.top - 1}px`,
      width: `${rect.width + 4}px`,
      height: `${rect.height + 2}px`,
    });
  }

  private scheduleClose() {
    this.clearCloseTimer();
    if (this.hoverCard.isCardHovered) return;
    this.closeTimer = window.setTimeout(() => {
      this.closeTimer = null;
      if (!this.hoverCard.isCardHovered && this.hoveredTargetId === null) {
        this.hideImmediate();
      }
    }, CLOSE_DELAY_MS);
  }

  private clearOpenTimer() {
    if (this.openTimer !== null) {
      window.clearTimeout(this.openTimer);
      this.openTimer = null;
    }
  }

  private clearCloseTimer() {
    if (this.closeTimer !== null) {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  private clearTimers() {
    this.clearOpenTimer();
    this.clearCloseTimer();
  }

  destroy() {
    this.disposed = true;
    this.clearTimers();
    this.events.abort();
    this.index?.dispose();
    this.index = null;
    this.hoverCard.destroy();
    this.highlight.remove();
  }
}
