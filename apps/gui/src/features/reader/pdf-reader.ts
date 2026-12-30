import { drawMarks, pinCenter, type ImageSize, type Mark } from "@/components/image-markup/drawing";
import type { MarkupHistory } from "@/components/image-markup/image-markup-view";
import { openPdfPageMarkupDialog } from "./pdf-page-markup-dialog";
import { registerContextDragSource } from "@/features/context";
import { readerSelectionReference } from "./reader-reference";
import { annotationPath, structurePath, readerLocationId, beginReaderSession, isReaderSession, registerReaderSession, releaseReaderSession, findTextRanges, trapReaderFocus, restoreReaderFocus, type PdfViewportState, type ReaderSearchTarget, type ReaderWorkspaceOptions } from "./reader-target";
import { i18next } from "./i18n";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PageViewport, RenderTask } from "pdfjs-dist";
import { TextLayer } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { bundledPdfAssets } from "@/components/pdf-assets";
import { gatewayRequest } from "@/gateway";
import { escapeHtml } from "@/lib/markdown";
import { ANNOTATION_COLOR_NAMES, annotationColor, defaultAnnotationColor, type AnnotationColorName } from "@/lib/annotation-colors";
import type { BibArticle } from "@/types";
import "./pdf-reader.css";
import type { ReadingTextRange } from "./reading-text-range";
import { highlightNoteIndicator } from "./highlight-note-indicator";
import { NoteComposer } from "./note-composer";
import { toast } from "sonner";
import { ReaderAlertDialog as AlertDialog } from "./reader-alert-dialog";
import { PdfTextSelection } from "./pdf-text-selection";
import { AnnotationInspector, type AnnotationPatch, type ReaderAnnotation } from "./annotation-inspector";
import { PdfCitationController } from "./pdf-citation-controller";
import type { PdfReaderHandle, PdfReaderOptions } from "./open-pdf-reader";
import { ReadingModeView, DEFAULT_READING_APPEARANCE, sourcePageRects, type ReadingAppearance } from "./reading-mode";
import type { StructuredDocumentText } from "@/vendor/zotero-sdt.generated";
import { anchorQuote } from "../../../../../tools/zotero-extractor/anchor.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

type OutlineEntry = {
  title: string;
  page: number;
  depth: number;
};

import { captureRegion, regionPng, downloadCopy } from "./region";
const label = (en: string, zh: string) => i18next.language?.startsWith("zh") ? zh : en;
type AnnotationTool = "underline" | "area" | "pointer" | "highlight" | "note";

type FitMode = "width" | "page" | "custom";

const MAX_BASE_CANVAS_PIXELS = 4_500_000;
const MAX_FALLBACK_BASE_PIXELS = 2_000_000;
const MAX_TILE_CANVAS_PIXELS = 4_500_000;
const TILE_OVERSCAN_PX = 220;
const BUTTON_ZOOM_DEBOUNCE_MS = 120;
const WHEEL_ZOOM_DEBOUNCE_MS = 150;
const SCROLL_REFRESH_DEBOUNCE_MS = 80;
const MAX_CACHED_BASE_PAGES = 8;

// PDF.js schedules each continuation on the next animation frame. Admit only
// one per frame across readers, leaving a paint opportunity between slices
// of a single expensive page. Cancelled jobs must not retain their canvases.
const renderSlices = new Map<RenderTask, () => void>();
let slicePending = false;
let lastInput = -Infinity;
let lastSlice = -Infinity;
const INPUT_QUIET_MS = 80;
const MAX_SLICE_DELAY_MS = 250;

function scheduleSlice() {
  if (slicePending || !renderSlices.size) return;
  slicePending = true;
  requestAnimationFrame(() => {
    slicePending = false;
    const next = renderSlices.entries().next().value;
    if (!next) return;
    // Give typing and IME composition a quiet window. Keep making progress
    // even during sustained input so no document can starve.
    const now = performance.now();
    if (now - lastInput < INPUT_QUIET_MS && now - lastSlice < MAX_SLICE_DELAY_MS) {
      scheduleSlice();
      return;
    }
    lastSlice = now;
    renderSlices.delete(next[0]);
    next[1]();
    scheduleSlice();
  });
}

function renderCooperatively(task: RenderTask) {
  task.onContinue = (resume: () => void) => {
    renderSlices.set(task, resume);
    scheduleSlice();
  };
  return task.promise.finally(() => renderSlices.delete(task));
}

type PageInfo = {
  width: number;
  height: number;
  baseViewport: PageViewport;
};

type TileState = {
  left: number;
  top: number;
  width: number;
  height: number;
  zoom: number;
  rotation: number;
  outputScale: number;
};

type PageView = {
  wrapper: HTMLDivElement;
  canvas: HTMLCanvasElement;
  tileCanvas: HTMLCanvasElement;
  text: HTMLDivElement;
  viewport: PageViewport | null;
  markup?: HTMLDivElement;
  task: RenderTask | null;
  tileTask: RenderTask | null;
  textTask: TextLayer | null;
  textLayer: TextLayer | null;
  hasBitmap: boolean;
  renderedZoom: number;
  renderedRotation: number;
  renderedBaseScale: number;
  baseDirty: boolean;
  tile: TileState | null;
  tileDirty: boolean;
  textRendered: boolean;
  textRotation: number;
  textScaleZoom: number;
  rendering: boolean;
  generation: number;
  tileGeneration: number;
  renderPromise: Promise<void> | null;
};

type SelectionAnchor = {
  page: number;
  text: string;
  rects: Array<PdfAnnotationRect>;
  x: number;
  y: number;
  quote?: string;
  extraPages?: Array<{ page: number; rects: PdfAnnotationRect[]; quote?: string }>;
};

type PdfAnnotationRect = {
  left: number;
  top: number;
  width: number;
  height: number;
  space?: "display" | "pdf";
  text_range?: ReadingTextRange;
};

type ReaderPane = "thumbnails" | "outline" | "annotations" | "info" | "tags" | "search";

type ReaderTheme = "light" | "dark";

const READER_SIDEBAR_WIDTH_KEY = "autonomics.pdf.sidebarWidth";
const READER_SIDEBAR_OPEN_KEY = "autonomics.pdf.sidebarOpen";
const READER_THEME_KEY = "autonomics.pdf.theme";

const READER_RAIL_ICONS: Record<ReaderPane, string> = {
  thumbnails: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 9v12"/></svg>`,
  outline: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 6h16"/><path d="M4 12h10"/><path d="M4 18h13"/><circle cx="4" cy="6" r=".8" fill="currentColor"/><circle cx="4" cy="12" r=".8" fill="currentColor"/><circle cx="4" cy="18" r=".8" fill="currentColor"/></svg>`,
  annotations: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h9l5-5V5a2 2 0 0 0-2-2Z"/><path d="M8 8h7"/><path d="M8 12h5"/><path d="M15 21v-5h5"/></svg>`,
  info: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 10v7"/><path d="M12 7h.01"/></svg>`,
  tags: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z"/><circle cx="7.5" cy="7.5" r="1"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>`,
};

const READER_RAIL_LABELS: Record<ReaderPane, () => string> = {
  thumbnails: () => i18next.t("reader:rail.pages"),
  outline: () => i18next.t("reader:rail.outline"),
  annotations: () => i18next.t("reader:rail.notes"),
  info: () => i18next.t("reader:rail.info"),
  tags: () => i18next.t("reader:rail.tags"),
  search: () => i18next.t("reader:rail.search"),
};

const THEME_DARK_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`;
const THEME_LIGHT_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>`;
const NOTE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v3"/><path d="M21 15h-5a2 2 0 0 0-2 2v6"/></svg>`;
const COPY_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const CONTEXT_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7v6M9 10h6"/></svg>`;

const TOOLBAR_ICONS: Record<string, string> = {
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  previous: '<path d="m14 6-6 6 6 6"/>',
  next: '<path d="m10 6 6 6-6 6"/>',
  minus: '<path d="M5 12h14"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  width: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m8 10-2 2 2 2m8-4 2 2-2 2M6 12h12"/>',
  page: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 7h6M9 17h6"/>',
  highlight: '<path d="m9 13 6-9 5 4-7 8-4-3ZM9 13l-4 5 3 2 5-4M3 21h8"/>',
  markup: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="m7 16 3-1 6-6-2-2-6 6-1 3Z"/>',
  note: '<path d="M14 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-9M12 12l8-8M16 3l5 5"/>',
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  clear: '<path d="m16 3 5 5-11 11H5l-3-3L16 3ZM8 10l6 6M10 21h11"/>',
  book: '<path d="M12 6c-3-2-6-2-10-1v15c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1ZM12 6v15"/>',
  appearance: '<path d="m3 18 5-12 5 12M5 14h6M16 10h5v8M21 14h-3a2 2 0 0 0 0 4h3"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
};

function toolbarButton(action: string, label: string, icon: string, text = "", extra = "") {
  return `<button type="button" data-action="${action}" title="${label}" aria-label="${label}" ${extra}>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TOOLBAR_ICONS[icon]}</svg>
    ${text ? `<span class="reader-tool-label">${text}</span>` : ""}
  </button>`;
}

function mobileActionButton(action: string, label: string, icon: string) {
  return `<button type="button" data-action="${action}" title="${label}" aria-label="${label}">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TOOLBAR_ICONS[icon]}</svg>
    <span>${label}</span>
  </button>`;
}

export { openPdfReader, type PdfReaderHandle } from "./open-pdf-reader";

export async function openPdfDocument(
  options: PdfReaderOptions,
  raw: { bytes: Uint8Array },
  token: number,
): Promise<PdfReaderHandle> {
  const reader = await ZoteroStylePdfReader.open(
    options.articleId,
    options.title,
    options.article ?? null,
    raw,
    options.attachmentKey ?? undefined, options.search, token, options,
  );
  return readerHandle(reader);
}

export type StandalonePdfReaderHandle = PdfReaderHandle & {
  dispose: () => void;
  getViewportState: () => PdfViewportState;
  reload: (bytes: Uint8Array, signal?: AbortSignal) => Promise<void>;
};

export async function openStandalonePdf(
  bytes: Uint8Array,
  title: string,
  workspace: ReaderWorkspaceOptions,
  signal: AbortSignal,
): Promise<StandalonePdfReaderHandle> {
  signal.throwIfAborted();
  const token = beginReaderSession({ supersede: false });
  const reader = await ZoteroStylePdfReader.open(
    null, title, null, { bytes: bytes.slice() }, undefined, undefined, token, workspace, signal,
  );
  return {
    ...readerHandle(reader),
    dispose: () => reader.destroy(false),
    getViewportState: () => reader.getViewportState(),
    reload: (nextBytes, reloadSignal) => reader.reload(nextBytes, reloadSignal),
  };
}

function readerHandle(reader: ZoteroStylePdfReader): PdfReaderHandle {
  return {
    close: () => reader.destroy(),
    toggleSidebar: () => reader.toggleSidebar(),
  };
}

class ZoteroStylePdfReader {
  private documentTask: PDFDocumentLoadingTask | null = null;
  private document: PDFDocumentProxy | null = null;
  private pageInfos = new Map<number, PageInfo>();
  private pageViews = new Map<number, PageView>();
  private thumbnailQueue = new Set<HTMLButtonElement>();
  private thumbnailTask: RenderTask | null = null;
  private activeThumbnail: HTMLButtonElement | null = null;
  private paused = false;
  private visibilityObserver = new MutationObserver(() => this.syncVisibility());
  private currentPage = 1;
  private pageCount = 0;
  private zoom = 1;
  private rotation = 0;
  private fitMode: FitMode = "width";
  private destroyed = false;
  private pageObserver: IntersectionObserver | null = null;
  private thumbnailObserver: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private rootResizeObserver: ResizeObserver | null = null;
  private lastPageAreaSize: { width: number; height: number } | null = null;
  private relayoutTimer: number | null = null;
  private zoomRenderTimer: number | null = null;
  private scrollRefreshTimer: number | null = null;
  private layoutGeneration = 0;
  private reloadGeneration = 0;
  private lastLayoutZoom = 0;
  private lastLayoutRotation = -1;
  private renderQueueRunning = false;
  private renderQueuePending = false;
  private pageInfosPromise: Promise<void> | null = null;
  private restoringViewport = false;
  private lastViewport: PdfViewportState | null = null;
  private wheelZoomRaf: number | null = null;
  private interactiveZoomCommitTimer: number | null = null;
  private interactiveZoom: {
    baseZoom: number;
    targetZoom: number;
    tx: number;
    ty: number;
    scrollLeft: number;
    scrollTop: number;
    areaLeft: number;
    areaTop: number;
    areaWidth: number;
    areaHeight: number;
    viewportX: number;
    viewportY: number;
  } | null = null;

  private root: HTMLDivElement;
  private alertDialog: AlertDialog;
  private noteComposer: NoteComposer;
  private annotationTool: AnnotationTool = "pointer";
  private savingHighlights = new Set<SelectionAnchor>();
  private pageArea: HTMLDivElement;
  private textSelection: PdfTextSelection;
  private annotationInspector: AnnotationInspector;
  private citationController: PdfCitationController;
  private pages: HTMLDivElement;
  private pageNumberInput: HTMLInputElement;
  private pageCountElement: HTMLSpanElement;
  private pageSlider: HTMLInputElement;
  private mobilePageLabel: HTMLSpanElement;
  private zoomLabel: HTMLSpanElement;
  private statusElement: HTMLSpanElement;
  private outlinePane: HTMLElement;
  private thumbnailsPane: HTMLElement;
  private annotationPane: HTMLElement;
  private infoPane: HTMLElement;
  private tagsPane: HTMLElement;
  private searchPane: HTMLElement;
  private searchInput: HTMLInputElement;
  private selectionPopup: HTMLDivElement;
  // Touch selection never fires mouseup, so the popup must be driven by
  // selectionchange for non-mouse pointers; see handleSelectionChange.
  private lastPointerType = "mouse";
  private selectionChangeTimer: number | null = null;
  private annotations: any[] = [];
  private colorFilter = "";
  private tagFilter = "";
  private filteredAnnotations() {
    return this.annotations.filter(a => (!this.colorFilter || a.color === this.colorFilter) &&
      (!this.tagFilter || a.tags?.includes(this.tagFilter)));
  }
  private pageMarkupPrefix = "";
  private pageMarkup = new Map<number, { history: MarkupHistory; size: ImageSize }>();
  private closePageMarkup: (() => void) | null = null;
  private openingPageMarkup = false;
  private anchor: SelectionAnchor | null = null;
  private textCache = new Map<number, string>();
  private searchResults: Array<{ page: number; count: number }> = [];
  private activePane: ReaderPane = "thumbnails";
  private sidebarOpen = true;
  private chromeVisible = false;
  private chromePointers = new Set<number>();
  private chromeTapStart: { x: number; y: number; time: number } | null = null;
  private programmaticScrollUntil = 0;
  private pdfTheme: ReaderTheme;
  private readingArea: HTMLDivElement;
  private appearancePopup: HTMLDivElement;
  private readingView: ReadingModeView | null = null;
  private readingStructure: StructuredDocumentText | null = null;
  private readingEnabled = false;
  private readingLoading = false;
  private readingTransition: Promise<void> = Promise.resolve();
  private readingAppearance: ReadingAppearance = { ...DEFAULT_READING_APPEARANCE };
  private readingSaveTimer: number | null = null;
  private returnFocus: Element | null = null;

  private constructor(
    private readonly articleId: string | null,
    private readonly title: string,
    private readonly article: BibArticle | null,
    private readonly sessionToken: number,
    private readonly attachmentKey?: string,
    private readonly initialSearch?: ReaderSearchTarget,
    private readonly workspace: ReaderWorkspaceOptions = {},
  ) {
    const bibliography = articleId !== null;
    const panes: ReaderPane[] = bibliography
      ? ["thumbnails", "outline", "annotations", "info", "tags", "search"]
      : ["thumbnails", "outline", "search"];
    this.pdfTheme = this.readTheme();
    this.root = document.createElement("div");
    this.root.className = "zotero-pdf-reader";
    this.root.setAttribute("role",this.workspace.host ? "region" : "dialog");if (!this.workspace.host) this.root.setAttribute("aria-modal","true");this.root.setAttribute("aria-label",title);this.root.tabIndex=-1;
    this.root.addEventListener("keydown",event=>{ if (!this.workspace.host) trapReaderFocus(event,this.root); });
    this.root.dataset.pdfTheme = this.pdfTheme;
    this.root.innerHTML = `
      <div class="reader-backdrop" data-action="close-sidebar-backdrop"></div>
      <aside class="reader-sidebar-shell">
        <div class="reader-sidebar">
          <div class="reader-sidebar-header">
            <nav class="reader-rail" aria-label="${i18next.t("reader:toolbar.pdfSidebarAria")}">
              ${panes.map((pane) => `
                <button
                  type="button"
                  class="reader-rail-button${pane === this.activePane ? " active" : ""}"
                  data-pane="${pane}"
                  title="${READER_RAIL_LABELS[pane]()}"
                  aria-label="${READER_RAIL_LABELS[pane]()}"
                >
                  ${READER_RAIL_ICONS[pane]}
                </button>
              `).join("")}
            </nav>
            <button type="button" data-action="close-sidebar" title="${i18next.t("reader:toolbar.closeSidebar")}">✕</button>
          </div>
          <div class="reader-sidebar-body">
            <div class="reader-sidebar-pane" data-pane="thumbnails"></div>
            <div class="reader-sidebar-pane" data-pane="outline" hidden></div>
            <div class="reader-sidebar-pane" data-pane="annotations" hidden></div>
            <div class="reader-sidebar-pane" data-pane="info" hidden>
              <div class="reader-metadata">
                ${this.metadataRow(i18next.t("reader:metadata.itemType"), this.article?.source === "crossref" ? i18next.t("reader:metadata.journalArticle") : i18next.t("reader:metadata.article"))}
                ${this.metadataRow(i18next.t("reader:metadata.title"), this.article?.title || this.title)}
                ${this.metadataRow(i18next.t("reader:metadata.authors"), this.authorsText())}
                ${this.metadataRow(i18next.t("reader:metadata.publication"), this.article?.journal)}
                ${this.metadataRow(i18next.t("reader:metadata.date"), this.article?.year)}
                ${this.metadataRow("DOI", this.identifier("doi"))}
                ${this.metadataRow("PMID", this.identifier("pmid"))}
                ${this.metadataRow(i18next.t("reader:metadata.source"), this.article?.source)}
                ${this.metadataRow(i18next.t("reader:metadata.record"), this.article?.id)}
              </div>
            </div>
            <div class="reader-sidebar-pane" data-pane="tags" hidden>
              <div class="reader-tags" data-output="sidebar-tags"></div>
            </div>
            <div class="reader-sidebar-pane" data-pane="search" hidden>
              <input class="reader-search-input" data-input="search" placeholder="${i18next.t("reader:search.pdfPlaceholder")}" />
              <div data-output="search-results"></div>
            </div>
          </div>
        </div>
        <div class="reader-sidebar-resizer" data-action="resize-sidebar" role="separator" aria-orientation="vertical" aria-label="${i18next.t("reader:toolbar.resizeSidebar")}"></div>
      </aside>
      <main class="reader-main">
        <header class="reader-toolbar" aria-label="${i18next.t("reader:toolbar.pdfControlsAria")}">
          <div class="reader-toolbar-start">
            ${toolbarButton("sidebar", i18next.t("reader:toolbar.toggleSidebar"), "sidebar")}
            <div class="reader-tool-group reader-pagination" role="group" aria-label="${i18next.t("reader:toolbar.pageNavAria")}">
              ${toolbarButton("previous", i18next.t("reader:toolbar.previousPage"), "previous")}
              <div class="reader-page-field">
                <input data-input="page" type="number" min="1" value="1" aria-label="${i18next.t("reader:toolbar.page")}" />
                <span data-output="page-count">/ 0</span>
              </div>
              ${toolbarButton("next", i18next.t("reader:toolbar.nextPage"), "next")}
            </div>
          </div>
          <div class="reader-tool-group reader-zoom-tools" role="group" aria-label="${i18next.t("reader:toolbar.zoomAndFitAria")}">
            ${toolbarButton("zoom-out", i18next.t("reader:toolbar.zoomOut"), "minus")}
            <span class="reader-zoom-value" data-output="zoom" aria-live="polite">100%</span>
            ${toolbarButton("zoom-in", i18next.t("reader:toolbar.zoomIn"), "plus")}
            <span class="reader-tool-divider" aria-hidden="true"></span>
            ${toolbarButton("fit-width", i18next.t("reader:toolbar.fitWidth"), "width", i18next.t("reader:toolbar.width"), 'aria-pressed="true"')}
            ${toolbarButton("fit-page", i18next.t("reader:toolbar.fitPage"), "page", i18next.t("reader:toolbar.pageLabel"), 'aria-pressed="false"')}
          </div>
          <div class="reader-tool-group reader-tool-center" role="group" aria-label="${i18next.t("reader:toolbar.annotationToolsAria")}">
            ${bibliography ? toolbarButton("tool-highlight", i18next.t("reader:toolbar.highlightText"), "highlight", "", 'class="reader-highlight-tool" aria-pressed="false"') : ""}
            ${bibliography ? `<button data-action="tool-underline" aria-pressed="false" title="${label("Underline","下划线")}"><u>U</u></button>
            <button data-action="tool-area" aria-pressed="false" title="${label("Capture area","区域截图")}">▧</button>` : ""}
            ${bibliography ? toolbarButton("tool-note", i18next.t("reader:toolbar.addNote"), "note", "", 'aria-pressed="false"') : ""}
            ${toolbarButton("page-markup", i18next.t("reader:pageMarkup.open"), "markup")}
            ${toolbarButton("copy-selection-toolbar", i18next.t("reader:toolbar.copySelection"), "copy")}
            ${this.workspace.onReference ? toolbarButton("add-context", i18next.t("reader:context.add"), "note") : ""}
            ${toolbarButton("tool-clear", i18next.t("reader:toolbar.clearSelection"), "clear")}
          </div>
          <div class="reader-tool-right" role="group" aria-label="${i18next.t("reader:toolbar.readingOptionsAria")}">
            ${bibliography ? toolbarButton("reading-mode", i18next.t("reader:toolbar.readingMode"), "book", i18next.t("reader:toolbar.read"), 'aria-pressed="false"') : ""}
            ${bibliography ? toolbarButton("text-options", i18next.t("reader:toolbar.textOptions"), "appearance") : ""}
            ${toolbarButton("open-search", i18next.t("reader:toolbar.searchPdf"), "search")}
            <button type="button" data-action="toggle-theme" title="${i18next.t("reader:toolbar.toggleDark")}" aria-label="${i18next.t("reader:toolbar.toggleDark")}">
              ${this.pdfTheme === "dark" ? THEME_DARK_ICON : THEME_LIGHT_ICON}
            </button>
            <span class="reader-tool-divider" aria-hidden="true"></span>
            ${toolbarButton("close", i18next.t("reader:toolbar.closeReader"), "close")}
          </div>
        </header>
        <div class="reader-page-area" data-editor-scroll-viewport>
          <div class="reader-pages"></div>
        <div class="reader-selection-popup" data-output="selection-popup" hidden role="toolbar" aria-label="${i18next.t("reader:selection.actionsAria")}">
          ${bibliography ? `<button type="button" class="reader-swatch" data-color="yellow" title="${i18next.t("reader:colors.yellow")}" aria-label="${i18next.t("reader:colors.yellowHighlight")}"></button>
          <button type="button" class="reader-swatch" data-color="red" title="${i18next.t("reader:colors.red")}" aria-label="${i18next.t("reader:colors.redHighlight")}"></button>
          <button type="button" class="reader-swatch" data-color="green" title="${i18next.t("reader:colors.green")}" aria-label="${i18next.t("reader:colors.greenHighlight")}"></button>
          <button type="button" class="reader-swatch" data-color="blue" title="${i18next.t("reader:colors.blue")}" aria-label="${i18next.t("reader:colors.blueHighlight")}"></button>
          <button type="button" class="reader-swatch" data-color="purple" title="${i18next.t("reader:colors.purple")}" aria-label="${i18next.t("reader:colors.purpleHighlight")}"></button>
          <button type="button" class="reader-swatch" data-color="magenta" title="${i18next.t("reader:colors.magenta")}" aria-label="${i18next.t("reader:colors.magentaHighlight")}"></button>
          <button type="button" class="reader-swatch" data-color="orange" title="${i18next.t("reader:colors.orange")}" aria-label="${i18next.t("reader:colors.orangeHighlight")}"></button>
          <button type="button" class="reader-swatch" data-color="gray" title="${i18next.t("reader:colors.gray")}" aria-label="${i18next.t("reader:colors.grayHighlight")}"></button>
          <span class="reader-popup-divider" aria-hidden="true"></span>
          <button type="button" class="reader-popup-action" data-action="add-note" title="${i18next.t("reader:toolbar.addNote")}" aria-label="${i18next.t("reader:toolbar.addNote")}">${NOTE_ICON}</button>` : ""}
          <button type="button" class="reader-popup-action" data-action="copy-selection" title="${i18next.t("reader:selection.copy")}" aria-label="${i18next.t("reader:selection.copy")}">${COPY_ICON}</button>
          ${this.workspace.onReference ? `<button type="button" class="reader-popup-action" data-action="add-selection-context" title="${i18next.t("reader:context.add")}" aria-label="${i18next.t("reader:context.add")}">${CONTEXT_ICON}</button>` : ""}
        </div>
          <div class="reader-status">
            <span data-output="status">${i18next.t("reader:status.openingPdf")}</span>
          </div>
        </div>
      </main>
      <div class="reader-mobile-bar" role="toolbar" aria-label="${i18next.t("reader:mobile.controlsAria")}">
        <div class="reader-mobile-slider">
          <input class="reader-page-slider" data-input="page-slider" type="range" min="1" max="1" value="1" aria-label="${i18next.t("reader:mobile.pagePosition")}" />
          <span class="reader-mobile-page" data-output="mobile-page">1 / 0</span>
        </div>
        <div class="reader-mobile-actions">
          ${mobileActionButton("m-sidebar", i18next.t("reader:mobile.sidebar"), "sidebar")}
          ${mobileActionButton("m-zoom-out", i18next.t("reader:mobile.zoomOut"), "minus")}
          ${mobileActionButton("m-zoom-in", i18next.t("reader:mobile.zoomIn"), "plus")}
          ${mobileActionButton("m-fit-width", i18next.t("reader:mobile.fitWidth"), "width")}
          ${bibliography ? mobileActionButton("m-highlight", i18next.t("reader:mobile.highlight"), "highlight") : ""}
          ${bibliography ? mobileActionButton("m-note", i18next.t("reader:mobile.note"), "note") : ""}
          ${mobileActionButton("m-page-markup", i18next.t("reader:pageMarkup.open"), "markup")}
          ${mobileActionButton("m-search", i18next.t("reader:mobile.search"), "search")}
          ${mobileActionButton("m-theme", i18next.t("reader:mobile.theme"), "appearance")}
        </div>
      </div>
    `;
    if (this.workspace.host) this.root.dataset.hosted = "true";
    (this.workspace.host ?? document.body).append(this.root);
    this.setupToolbarAutoHide();
    this.alertDialog = new AlertDialog(this.root);
    this.noteComposer = new NoteComposer(this.root);

    this.pageArea = this.select(".reader-page-area");
    this.textSelection = new PdfTextSelection(this.pageArea);
    this.pages = this.select(".reader-pages");
    this.pageNumberInput = this.select<HTMLInputElement>('[data-input="page"]');
    this.pageCountElement = this.select('[data-output="page-count"]');
    this.pageSlider = this.select('[data-input="page-slider"]');
    this.mobilePageLabel = this.select('[data-output="mobile-page"]');
    this.zoomLabel = this.select('[data-output="zoom"]');
    this.statusElement = this.select('[data-output="status"]');
    this.outlinePane = this.select<HTMLElement>('.reader-sidebar-pane[data-pane="outline"]');
    this.thumbnailsPane = this.select<HTMLElement>('.reader-sidebar-pane[data-pane="thumbnails"]');
    this.annotationPane = this.select<HTMLElement>('.reader-sidebar-pane[data-pane="annotations"]');
    this.infoPane = this.select<HTMLElement>('.reader-sidebar-pane[data-pane="info"]');
    this.tagsPane = this.select<HTMLElement>('.reader-sidebar-pane[data-pane="tags"]');
    this.searchPane = this.select<HTMLElement>('.reader-sidebar-pane[data-pane="search"]');
    this.searchInput = this.select<HTMLInputElement>('.reader-sidebar-pane[data-pane="search"] [data-input="search"]');
    this.selectionPopup = this.select('[data-output="selection-popup"]');
    this.applyTheme();
    this.returnFocus = document.activeElement;
    this.root.append(this.selectionPopup);
    if (articleId && attachmentKey && workspace.expectedHash) {
      const repair = document.createElement("button");
      repair.className = "reader-popup-action";
      repair.type = "button";
      repair.dataset.action = "repair-edition";
      repair.textContent = i18next.t("reader:edition.repair");
      repair.addEventListener("click", () => void this.repairEdition(repair));
      this.selectionPopup.append(repair);
    }
    this.readingArea = document.createElement("div");
    this.readingArea.className = "reader-reflow";
    this.readingArea.hidden = true;
    this.readingArea.tabIndex = 0;
    this.readingArea.setAttribute("role", "region");
    this.readingArea.setAttribute("aria-label", i18next.t("reader:reading.documentAria"));
    this.root.querySelector(".reader-main")!.append(this.readingArea, this.root.querySelector(".reader-status")!);
    this.appearancePopup = document.createElement("div");
    this.appearancePopup.className = "reader-appearance-popup";
    this.appearancePopup.hidden = true;
    this.appearancePopup.setAttribute("role", "dialog");
    this.appearancePopup.setAttribute("aria-label", i18next.t("reader:reading.appearanceAria"));
    this.root.append(this.appearancePopup);
    this.annotationInspector = new AnnotationInspector(this.root,
      (id, patch) => this.updateAnnotation(id, patch),
      id => this.deleteAnnotation(id),
      () => { this.hideSelectionPopup(); this.clearOwnedSelection(); },
      this.workspace.onReference ? annotation => this.workspace.onReference?.({
        text: annotation.content, page: annotation.page, annotationId: annotation.id,
        description: annotation.comment,
        regions: [{ page: annotation.page, rects: annotation.rects }],
      }) : undefined);
    this.citationController = new PdfCitationController({
      root: this.root,
      pageArea: this.pageArea,
      readingArea: this.readingArea,
      isInteractive: () => !this.destroyed && this.annotationTool === "pointer" && Boolean(this.selectionPopup.hidden),
      hasAnnotationAt: (x, y) => this.annotationInspector.annotationIdAt(x, y) !== null,
      onJumpToReference: (entry) => void this.gotoReference(entry.page, entry.pdfY),
      onJumpToReadingElement: (element) => this.readingView?.scrollToElement(element),
      resolveReadingRef: (link) => this.readingView?.resolveCitationLink(link) ?? null,
    });
    if (articleId !== null) {
      registerContextDragSource(this.root, (x, y, target) => {
        const item = target.closest<HTMLElement>(".reader-annotation-list-item");
        const id = item?.dataset.annotationId ?? (target.closest(".reader-page-wrapper, .reader-reflow")
          ? this.annotationInspector.annotationIdAt(x, y) : null);
        const annotation = this.annotations.find(item => item.id === id);
        if (!["highlight", "underline", "area"].includes(annotation?.kind) || !annotation.content.trim()) return;
        return readerSelectionReference({ articleId, title, attachmentKey, expectedHash: workspace.expectedHash }, {
          text: annotation.content, page: annotation.page, annotationId: annotation.id,
          description: annotation.comment, regions: [{ page: annotation.page, rects: annotation.rects }],
        });
      });
    }
    this.restoreReadingAppearance();
    this.renderAppearancePopup();

    const savedWidth = Number(window.localStorage.getItem(READER_SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(savedWidth) && savedWidth >= 230) {
      this.root.style.setProperty("--reader-sidebar-width", `${Math.min(savedWidth, 560)}px`);
    }
    if (workspace.initialViewport) {
      this.fitMode = workspace.initialViewport.fitMode;
      this.zoom = Math.min(Math.max(workspace.initialViewport.zoom, 0.2), 6);
      this.rotation = ((workspace.initialViewport.rotation % 360) + 360) % 360;
      this.sidebarOpen = workspace.initialViewport.sidebarOpen;
      this.root.classList.toggle("sidebar-closed", !this.sidebarOpen);
      this.selectPane(workspace.initialViewport.activePane, false);
    } else if (window.localStorage.getItem(READER_SIDEBAR_OPEN_KEY) === "0") {
      this.sidebarOpen = false;
      this.root.classList.add("sidebar-closed");
    }

    this.bindEvents();
    this.setupResponsiveSidebarMode();
    // Workbench keep-alive tabs retain layout when occluded. Intersection
    // observers rooted inside the tab cannot see that it has been hidden.
    for (let el: HTMLElement | null = this.root; el; el = el.parentElement) {
      this.visibilityObserver.observe(el, { attributes: true, attributeFilter: ["hidden", "inert", "aria-hidden"] });
    }
    document.addEventListener("visibilitychange", this.syncVisibility);
    this.syncVisibility();
  }

  private syncVisibility = () => {
    const paused = document.hidden || !!this.root.closest('[hidden], [inert], [aria-hidden="true"]');
    if (this.destroyed || paused === this.paused) return;
    this.paused = paused;
    if (paused) {
      this.thumbnailTask?.cancel();
      for (const view of this.pageViews.values()) {
        if (view.rendering || view.tileTask) this.cancelAllTasks(view);
        if (view.tile) {
          this.clearTile(view);
          view.tileDirty = !!view.viewport && this.baseOutputScaleFor(view.viewport).capped;
        }
      }
      this.evictDistantBaseCanvases();
    } else {
      this.requestRenderQueue();
      this.syncThumbnails();
    }
  };

  private setupResponsiveSidebarMode() {
    const syncMode = (width: number, initial: boolean) => {
      if (width <= 0) return;
      const isDrawer = width < 768;
      const wasDrawer = this.root.dataset.sidebarMode === "drawer";
      this.root.dataset.sidebarMode = isDrawer ? "drawer" : "push";
      if ((initial || !wasDrawer) && isDrawer && this.sidebarOpen && !(initial && this.workspace.initialViewport)) {
        this.setSidebarOpen(false, false);
      }
    };
    syncMode(this.root.getBoundingClientRect().width || window.innerWidth, true);
    this.rootResizeObserver = new ResizeObserver(([entry]) => {
      if (this.destroyed) return;
      syncMode(entry?.contentRect.width ?? 0, false);
    });
    this.rootResizeObserver.observe(this.root);
  }

  static async open(
    articleId: string | null,
    title: string,
    article: BibArticle | null = null,
    fulltext: { bytes: Uint8Array },
    attachmentKey?: string, initialSearch?: ReaderSearchTarget, sessionToken = beginReaderSession(), workspace: ReaderWorkspaceOptions = {},
    signal?: AbortSignal,
  ): Promise<ZoteroStylePdfReader> {
    const reader = new ZoteroStylePdfReader(articleId, title, article, sessionToken, attachmentKey, initialSearch, workspace);
    if (!registerReaderSession(sessionToken, () => reader.destroy())) {reader.destroy();throw new DOMException("Reader opening superseded", "AbortError");}
    const abort = () => reader.destroy(false);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (reader.destroyed) return reader;
      await reader.load(fulltext.bytes);
      if (!isReaderSession(sessionToken) || reader.destroyed) throw new DOMException("Reader closed", "AbortError");
      const shouldFocus = typeof workspace.autoFocus === "function"
        ? workspace.autoFocus()
        : workspace.autoFocus !== false;
      if (shouldFocus) reader.root.focus({preventScroll:true});
      if (initialSearch) await reader.revealSearch(initialSearch);
      return reader;
    } catch (error) {
      reader.destroy(false);
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  private clearOwnedSelection() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;
    const owned = (node: Node | null) => Boolean(node && this.root.contains(node));
    if (owned(selection.anchorNode) || owned(selection.focusNode)) {
      selection.removeAllRanges();
    }
  }

  private select<T extends Element = HTMLElement>(selector: string): T {
    const element = this.root.querySelector<T>(selector);
    if (!element) throw new Error(`PDF reader element missing: ${selector}`);
    return element;
  }

  private restoreReadingAppearance() {
    try {
      const value = JSON.parse(localStorage.getItem("autonomics.pdf.readingAppearance") ?? "null");
      if (value && typeof value === "object") this.readingAppearance = this.validReadingAppearance(value);
    } catch { /* A damaged preference must not prevent opening the PDF. */ }
  }

  private validReadingAppearance(value: Partial<ReadingAppearance>): ReadingAppearance {
    const base = DEFAULT_READING_APPEARANCE;
    const number = (input: unknown, fallback: number, min: number, max: number) =>
      typeof input === "number" && Number.isFinite(input) ? Math.min(max, Math.max(min, input)) : fallback;
    return {
      fontSize: number(value.fontSize, base.fontSize, 12, 36),
      fontFamily: value.fontFamily === "sans" ? "sans" : "serif",
      lineHeight: number(value.lineHeight, base.lineHeight, .8, 2),
      wordSpacing: number(value.wordSpacing, base.wordSpacing, -50, 100),
      letterSpacing: number(value.letterSpacing, base.letterSpacing, -.05, .1),
      pageWidth: ["narrow", "normal", "full"].includes(String(value.pageWidth)) ? value.pageWidth! : base.pageWidth,
      theme: ["light", "sepia", "dark"].includes(String(value.theme)) ? value.theme! : base.theme,
    };
  }

  private renderAppearancePopup() {
    const value = this.readingAppearance;
    this.appearancePopup.innerHTML = `
      <div class="reader-appearance-heading"><strong>${i18next.t("reader:appearance.readingHeading")}</strong><button type="button" data-appearance="close" aria-label="${i18next.t("reader:appearance.closeAria")}">✕</button></div>
      <label class="reader-reading-switch"><span>${i18next.t("reader:appearance.readingModeToggle")}</span><input type="checkbox" data-appearance="enabled" ${this.readingEnabled ? "checked" : ""} /></label>
      <fieldset class="reader-reflow-settings"><legend>${i18next.t("reader:appearance.reflowLegend")}</legend>
        <label>${i18next.t("reader:appearance.font")}<select data-appearance="fontFamily"><option value="serif" ${value.fontFamily === "serif" ? "selected" : ""}>${i18next.t("reader:appearance.serif")}</option><option value="sans" ${value.fontFamily === "sans" ? "selected" : ""}>${i18next.t("reader:appearance.sans")}</option></select></label>
        ${([
          ["fontSize", i18next.t("reader:appearance.fontSize"), 12, 36, 1, value.fontSize],
          ["lineHeight", i18next.t("reader:appearance.lineHeight"), .8, 2, .4, value.lineHeight],
          ["wordSpacing", i18next.t("reader:appearance.wordSpacing"), -50, 100, 10, value.wordSpacing],
          ["letterSpacing", i18next.t("reader:appearance.letterSpacing"), -.05, .1, .01, value.letterSpacing],
        ] as const).map(([name, label, min, max, step, current]) => `<label>${label}<input type="range" aria-label="${label}" data-appearance="${name}" min="${min}" max="${max}" step="${step}" value="${current}" /><output data-appearance-output="${name}">${current}</output></label>`).join("")}
        <label>${i18next.t("reader:appearance.pageWidth")}<select data-appearance="pageWidth">${(["narrow", "normal", "full"] as const).map(width => `<option value="${width}" ${value.pageWidth === width ? "selected" : ""}>${width === "narrow" ? i18next.t("reader:appearance.narrow") : width === "normal" ? i18next.t("reader:appearance.normal") : i18next.t("reader:appearance.full")}</option>`).join("")}</select></label>
        <div class="reader-reading-themes" role="group" aria-label="${i18next.t("reader:appearance.themeGroupAria")}">${(["light", "sepia", "dark"] as const).map(theme => `<button type="button" data-appearance-theme="${theme}" aria-pressed="${value.theme === theme}">${theme === "light" ? i18next.t("reader:appearance.light") : theme === "sepia" ? i18next.t("reader:appearance.sepia") : i18next.t("reader:appearance.dark")}</button>`).join("")}</div>
        <button type="button" data-appearance="reset">${i18next.t("reader:appearance.reset")}</button>
      </fieldset>
      <p>${i18next.t("reader:appearance.pdfHint")}</p>`;
    this.appearancePopup.querySelector('[data-appearance="close"]')?.addEventListener("click", () => this.closeAppearancePopup());
    this.appearancePopup.querySelector('[data-appearance="enabled"]')?.addEventListener("change", () => void this.toggleReadingMode());
    this.appearancePopup.querySelector('[data-appearance="reset"]')?.addEventListener("click", () => {
      this.changeReadingAppearance({ ...DEFAULT_READING_APPEARANCE }); this.renderAppearancePopup();
    });
    this.appearancePopup.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input[type=range],select").forEach(input => {
      input.addEventListener("input", () => {
        const name = input.dataset.appearance!;
        this.changeReadingAppearance({ [name]: input instanceof HTMLInputElement ? Number(input.value) : input.value });
        const output = this.appearancePopup.querySelector(`[data-appearance-output="${name}"]`);
        if (output) output.textContent = input.value;
      });
    });
    this.appearancePopup.querySelectorAll<HTMLButtonElement>("[data-appearance-theme]").forEach(button => {
      button.addEventListener("click", () => {
        this.changeReadingAppearance({ theme: button.dataset.appearanceTheme as ReadingAppearance["theme"] });
        this.appearancePopup.querySelectorAll<HTMLButtonElement>("[data-appearance-theme]").forEach(node => node.setAttribute("aria-pressed", String(node === button)));
      });
    });
  }

  private changeReadingAppearance(change: Partial<ReadingAppearance>) {
    const anchor = this.readingView?.captureAnchor() ?? null;
    this.readingAppearance = this.validReadingAppearance({ ...this.readingAppearance, ...change });
    this.readingView?.setAppearance(this.readingAppearance);
    this.readingView?.restoreAnchor(anchor);
    if (this.readingEnabled) this.zoomLabel.textContent = `${this.readingAppearance.fontSize} px`;
    this.hideSelectionPopup();
    try { localStorage.setItem("autonomics.pdf.readingAppearance", JSON.stringify(this.readingAppearance)); } catch { /* Optional preferences. */ }
    this.scheduleReadingSave();
  }

  private toggleAppearancePopup() {
    const opening = this.appearancePopup.hidden;
    this.appearancePopup.hidden = !opening;
    this.root.querySelector('[data-action="text-options"]')?.setAttribute("aria-expanded", String(opening));
    if (opening) {
      this.renderAppearancePopup();
      const button = this.root.querySelector('[data-action="text-options"]')!.getBoundingClientRect();
      this.appearancePopup.style.left = `${Math.max(8, Math.min(button.right - 320, window.innerWidth - 328))}px`;
      this.appearancePopup.style.top = `${button.bottom + 8}px`;
      this.appearancePopup.querySelector<HTMLInputElement>('[data-appearance="enabled"]')?.focus();
    }
  }

  private closeAppearancePopup() {
    this.appearancePopup.hidden = true;
    this.root.querySelector('[data-action="text-options"]')?.setAttribute("aria-expanded", "false");
  }

  private toggleReadingMode(): Promise<void> {
    this.readingTransition = this.readingTransition.then(() => this.setReadingMode(!this.readingEnabled));
    return this.readingTransition;
  }

  private async setReadingMode(enabled: boolean) {
    if (this.articleId === null || this.destroyed || !this.document || this.readingLoading) return;
    const button = this.root.querySelector<HTMLButtonElement>('[data-action="reading-mode"]')!;
    this.hideSelectionPopup();
    this.annotationInspector.close();
    this.citationController.hideImmediate();
    this.clearOwnedSelection();
    try {
      if (enabled) {
        this.readingLoading = true;
        button.disabled = true; button.setAttribute("aria-busy", "true");
        button.textContent = i18next.t("reader:status.preparing");
        this.setStatus(i18next.t("reader:status.extracting"));
        const pdfPage = this.currentPage;
        const view = this.pageViews.get(pdfPage);
        const bounds = view?.wrapper.getBoundingClientRect();
        const area = this.pageArea.getBoundingClientRect();
        const pdfTop = bounds && view?.viewport
          ? view.viewport.convertToPdfPoint(0, Math.max(0, area.top - bounds.top))[1] : undefined;
        if (!this.readingStructure) {
          const response = await gatewayRequest("POST", structurePath(this.articleId, this.attachmentKey));
          if (this.destroyed) return;
          const structure = response?.structure;
          if (!structure || structure.metadata?.processor?.type !== "pdf" || !Array.isArray(structure.content) || !Array.isArray(structure.catalog?.pages)) {
            throw new Error(i18next.t("reader:status.extractorFailed"));
          }
          if (!structure.content.length) throw new Error(i18next.t("reader:status.noReadableContent"));
          this.readingStructure = structure;
        }
        this.readingEnabled = true;
        this.pageArea.hidden = true; this.readingArea.hidden = false;
        this.root.dataset.readingMode = "true";
        this.readingView = new ReadingModeView(this.readingArea, this.readingStructure!, this.document, page => {
          if (page !== this.currentPage) this.setCurrentPage(page, true);
        }, id => this.openHighlightNote(id));
        this.readingView.setAppearance(this.readingAppearance);
        this.readingView.setAnnotations(this.filteredAnnotations());
        this.readingView.gotoPage(pdfPage, pdfTop);
        try {
          const saved = JSON.parse(localStorage.getItem(`autonomics.pdf.readingLocation.${readerLocationId(this.articleId, this.attachmentKey)}`) ?? "null");
          if (saved?.enabled && saved.hash === this.readingStructure!.metadata.source.hash && saved.anchor && /^\d+(\.\d+)*$/.test(saved.anchor.ref) && Number.isFinite(saved.anchor.fraction)) {
            this.readingView.restoreAnchor(saved.anchor);
          }
        } catch { /* Invalid saved positions are ignored. */ }
        this.zoomLabel.textContent = `${this.readingAppearance.fontSize} px`;
        this.renderReadingOutline();
        this.readingArea.focus({ preventScroll: true });
        this.setStatus(i18next.t("reader:status.readingModeActive"));
      } else {
        const anchor = this.readingView?.captureAnchor(this.readingArea.clientHeight / 2);
        const block = anchor && this.readingStructure?.content[Number(anchor.ref.split(".")[0])];
        const source = sourcePageRects(block || undefined)[0];
        this.saveReadingLocation();
        this.readingEnabled = false;
        this.root.dataset.readingMode = "false";
        this.readingView?.destroy(); this.readingView = null;
        this.readingArea.hidden = true; this.pageArea.hidden = false;
        await this.refit();
        if (this.destroyed) return;
        const page = source ? source[0] + 1 : this.currentPage;
        const proxy = await this.document.getPage(page);
        if (this.destroyed) return;
        const viewport = proxy.getViewport({ scale: this.zoom, rotation: (proxy.rotate + this.rotation) % 360 });
        const wrapper = this.pageViews.get(page)?.wrapper;
        if (wrapper) {
          const y = source ? viewport.convertToViewportPoint(source[1], source[4])[1] : 0;
          this.pageArea.scrollTop += wrapper.getBoundingClientRect().top - this.pageArea.getBoundingClientRect().top + y - 24;
        }
        this.setCurrentPage(page, true);
        await this.loadOutline();
        this.pageArea.tabIndex = 0; this.pageArea.focus({ preventScroll: true });
        this.setStatus(i18next.t("reader:status.pageOf", { page: page.toLocaleString(), total: this.pageCount.toLocaleString() }));
      }
      this.root.querySelectorAll<HTMLButtonElement>('[data-action="fit-width"],[data-action="fit-page"]').forEach(node => node.disabled = enabled);
      this.saveReadingLocation();
    } catch (error) {
      if (!this.destroyed) this.setStatus(i18next.t("reader:status.readingModeUnavailable", { error: String(error) }));
      if (!this.readingView) {
        this.readingEnabled = false; this.pageArea.hidden = false; this.readingArea.hidden = true;
        this.root.dataset.readingMode = "false";
      }
    } finally {
      this.readingLoading = false;
      button.disabled = false; button.removeAttribute("aria-busy");
      const readingLabel = this.readingEnabled ? i18next.t("reader:toolbar.originalPdf") : i18next.t("reader:toolbar.readingMode");
      button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TOOLBAR_ICONS[this.readingEnabled ? "page" : "book"]}</svg><span class="reader-tool-label">${this.readingEnabled ? i18next.t("reader:toolbar.pdf") : i18next.t("reader:toolbar.read")}</span>`;
      button.title = readingLabel;
      button.setAttribute("aria-label", readingLabel);
      button.setAttribute("aria-pressed", String(this.readingEnabled));
      this.renderAppearancePopup();
    }
  }

  private renderReadingOutline() {
    this.outlinePane.replaceChildren();
    const walk = (entries: StructuredDocumentText["catalog"]["outline"], depth: number) => {
      for (const entry of entries) {
        const button = document.createElement("button"); button.type = "button";
        button.textContent = entry.title; button.style.paddingLeft = `${12 + depth * 14}px`;
        button.addEventListener("click", () => {
          if (entry.ref) this.readingView?.restoreAnchor({ ref: entry.ref.join("."), fraction: 0 });
        });
        this.outlinePane.append(button);
        if (entry.children) walk(entry.children, depth + 1);
      }
    };
    walk(this.readingStructure!.catalog.outline, 0);
    if (!this.outlinePane.childElementCount) this.outlinePane.innerHTML = `<div class="reader-empty">${i18next.t("reader:empty.noOutline")}</div>`;
  }

  private captureReadingSelection(range: Range) {
    const selected = this.readingView?.selection(range);
    if (!selected || !selected.text) { this.hideSelectionPopup(); return; }
    try {
    const targets = [{ page: selected.position.pageIndex, rects: selected.position.rects }];
    if (selected.position.nextPageRects?.length) targets.push({ page: selected.position.pageIndex + 1, rects: selected.position.nextPageRects });
    const pages = targets.map(target => {
      const [x0, y0, x1, y1] = this.readingStructure!.catalog.pages[target.page].viewRect!;
      const textRange = targets.length === 1 ? selected.textRange : this.readingView!.textRangeOnPage(selected.textRange, { pageIndex: target.page, rects: target.rects });
      return { page: target.page + 1, rects: target.rects.map((rect, index) => ({
        ...(index === 0 && textRange ? { text_range: textRange } : {}),
        left: (rect[0] - x0) / (x1 - x0), top: (rect[1] - y0) / (y1 - y0),
        width: (rect[2] - rect[0]) / (x1 - x0), height: (rect[3] - rect[1]) / (y1 - y0), space: "pdf" as const,
      })) };
    });
    this.anchor = { ...pages[0], extraPages: pages.slice(1), text: selected.text, x: selected.rect.left, y: selected.rect.bottom + 8 };
    } catch (error) {
      (window as any).__captureLog = [...((window as any).__captureLog ?? []), { threw: String(error) }];
      this.hideSelectionPopup();
      return;
    }
    this.selectionPopup.style.left = `${Math.max(8, Math.min(this.anchor.x, window.innerWidth - 280))}px`;
    this.selectionPopup.style.top = `${Math.max(8, Math.min(this.anchor.y, window.innerHeight - 60))}px`;
    this.selectionPopup.hidden = false;
    this.workspace.onSelectionCapture?.(this.root, {
      text: this.anchor.text, page: this.anchor.page,
      regions: [{ page: this.anchor.page, rects: this.anchor.rects }, ...(this.anchor.extraPages ?? [])],
    });
  }

  private scheduleReadingSave() {
    if (this.readingSaveTimer !== null) clearTimeout(this.readingSaveTimer);
    this.readingSaveTimer = window.setTimeout(() => { this.readingSaveTimer = null; this.saveReadingLocation(); }, 300);
  }

  private saveReadingLocation() {
    if (this.articleId === null || !this.readingStructure) return;
    try {
      localStorage.setItem(`autonomics.pdf.readingLocation.${readerLocationId(this.articleId, this.attachmentKey)}`, JSON.stringify({
        enabled: this.readingEnabled, page: this.currentPage,
        hash: this.readingStructure.metadata.source.hash,
        anchor: this.readingView?.captureAnchor() ?? null,
      }));
    } catch { /* Reading still works when local storage is unavailable. */ }
  }

  private readTheme(): ReaderTheme {
    const saved = window.localStorage.getItem(READER_THEME_KEY);
    if (saved === "light" || saved === "dark") return saved;
    // Default follows the app color theme (html.dark), not the OS setting:
    // the reader chrome tracks the app, so the pages should too.
    return document.documentElement.classList.contains("dark") ? "dark" : "light";
  }

  private applyTheme() {
    this.root.dataset.pdfTheme = this.pdfTheme;
    const icon = this.pdfTheme === "dark" ? THEME_DARK_ICON : THEME_LIGHT_ICON;
    const title = this.pdfTheme === "dark" ? i18next.t("reader:reading.switchLight") : i18next.t("reader:reading.switchDark");
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-theme"], [data-action="m-theme"]')) {
      // Replace only the icon so labelled mobile buttons keep their text.
      const svg = button.querySelector("svg");
      if (svg) svg.outerHTML = icon;
      else button.innerHTML = icon;
      button.title = title;
      button.setAttribute("aria-label", title);
    }
  }

  private toggleTheme() {
    this.pdfTheme = this.pdfTheme === "dark" ? "light" : "dark";
    window.localStorage.setItem(READER_THEME_KEY, this.pdfTheme);
    this.applyTheme();
  }

  private bindEvents() {
    const action = (name: string, listener: () => void) => {
      this.root.querySelector(`[data-action="${name}"]`)?.addEventListener("click", listener);
    };

    action("close", () => this.destroy());
    action("previous", () => void this.gotoPage(this.currentPage - 1));
    action("next", () => void this.gotoPage(this.currentPage + 1));
    action("zoom-out", () => void this.setZoom(this.zoom / 1.2));
    action("zoom-in", () => void this.setZoom(this.zoom * 1.2));
    action("fit-width", () => {
      this.fitMode = "width";
      void this.refit();
    });
    action("fit-page", () => {
      this.fitMode = "page";
      void this.refit();
    });
    action("rotate", () => {
      this.rotation = (this.rotation + 90) % 360;
      void this.refit();
    });
    action("sidebar", () => this.setSidebarOpen(!this.sidebarOpen));
    action("toggle-theme", () => {
      if (this.readingEnabled) this.changeReadingAppearance({ theme: this.readingAppearance.theme === "dark" ? "light" : "dark" });
      else this.toggleTheme();
    });
    action("reading-mode", () => void this.toggleReadingMode());
    action("text-options", () => this.toggleAppearancePopup());
    action("close-sidebar", () => this.setSidebarOpen(false));
    action("close-sidebar-backdrop", () => this.setSidebarOpen(false));
    action("tool-underline", () => {
      this.setAnnotationTool(this.annotationTool === "underline" ? "pointer" : "underline");
      if (this.anchor && this.annotationTool === "underline") void this.addHighlight(defaultAnnotationColor());
    });
    action("tool-area", () => {
      if (this.readingEnabled) return void toast.info(label("Select an area in PDF mode", "请在 PDF 原版中框选"));
      this.setAnnotationTool(this.annotationTool === "area" ? "pointer" : "area");
    });
    this.pageArea.addEventListener("pointerdown", event => {
      if (event.button !== 0 || this.annotationTool !== "area" || this.readingEnabled) return;
      const wrapper = (event.target as Element).closest<HTMLElement>(".reader-page-wrapper");
      const page = Number(wrapper?.dataset.page);
      const v = this.pageViews.get(page)?.viewport;
      if (wrapper && v) captureRegion(event, wrapper, v, rect => {
        if (this.annotationTool !== "area" || this.pageViews.get(page)?.viewport !== v) return;
        this.setAnnotationTool("pointer");
        void this.saveAnnotation({kind:"area",content:label("Region","区域截图")+" · "+page,rects:[rect],page,color:defaultAnnotationColor()});
      });
    }, true);
    action("tool-highlight", () => {
      const selected = this.anchor;
      this.setAnnotationTool(this.annotationTool === "highlight" ? "pointer" : "highlight");
      if (this.annotationTool === "highlight" && selected) void this.addHighlight(defaultAnnotationColor());
    });
    action("tool-note", () => {
      const selected = this.anchor;
      this.setAnnotationTool(this.annotationTool === "note" ? "pointer" : "note");
      if (this.annotationTool === "note" && selected) this.addNote(selected);
    });
    action("page-markup", () => void this.editPageMarkup());
    action("m-page-markup", () => void this.editPageMarkup());
    action("copy-selection-toolbar", () => void this.copySelection());
    const addReference = () => {
      if (!this.anchor?.text) { toast.info(i18next.t("reader:toasts.selectTextToReference")); return; }
      this.workspace.onReference?.({ text: this.anchor.text, page: this.anchor.page, regions: [{ page: this.anchor.page, rects: this.anchor.rects }, ...(this.anchor.extraPages ?? [])] });
      toast.success(i18next.t("reader:toasts.referenceAdded"));
    };
    action("add-context", addReference);
    action("add-selection-context", addReference);

    action("tool-clear", () => {
      this.setAnnotationTool("pointer");
      this.clearOwnedSelection();
      this.hideSelectionPopup();
    });
    action("open-search", () => {
      this.selectPane("search");
      this.setSidebarOpen(true);
      this.searchInput.focus();
    });
    action("open-external", () => {
      const href = this.externalHref();
      if (href) window.open(href, "_blank", "noopener");
    });
    action("close-sidebar", () => this.setSidebarOpen(false));
    action("add-note", () => this.addNote());
    action("copy-selection", () => void this.copySelection(true));
    action("m-sidebar", () => this.setSidebarOpen(true));
    action("m-zoom-out", () => void this.setZoom(this.zoom / 1.2));
    action("m-zoom-in", () => void this.setZoom(this.zoom * 1.2));
    action("m-fit-width", () => {
      this.fitMode = "width";
      void this.refit();
    });
    action("m-highlight", () => {
      const selected = this.anchor;
      this.setAnnotationTool(this.annotationTool === "highlight" ? "pointer" : "highlight");
      if (this.annotationTool === "highlight" && selected) void this.addHighlight(defaultAnnotationColor());
    });
    action("m-note", () => {
      const selected = this.anchor;
      this.setAnnotationTool(this.annotationTool === "note" ? "pointer" : "note");
      if (this.annotationTool === "note" && selected) this.addNote(selected);
    });
    action("m-search", () => {
      this.selectPane("search");
      this.setSidebarOpen(true);
      this.searchInput.focus();
    });
    action("m-theme", () => {
      if (this.readingEnabled) this.changeReadingAppearance({ theme: this.readingAppearance.theme === "dark" ? "light" : "dark" });
      else this.toggleTheme();
    });

    this.pageSlider.addEventListener("input", () => {
      void this.gotoPage(Number(this.pageSlider.value));
    });

    this.selectionPopup.querySelectorAll<HTMLButtonElement>("[data-color]").forEach((button) => {
      button.addEventListener("click", () => void this.addHighlight(button.dataset.color ?? "yellow"));
    });

    this.root.querySelector<HTMLInputElement>('[data-input="toolbar-search"]')?.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Enter") {
        const value = (event.target as HTMLInputElement).value.trim();
        void this.searchPdf(value);
      }
    });
    this.searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") void this.searchPdf(this.searchInput.value.trim());
    });

    this.pageNumberInput.addEventListener("change", () => {
      void this.gotoPage(Number(this.pageNumberInput.value));
    });

    this.root
      .querySelectorAll<HTMLButtonElement>(".reader-rail-button")
      .forEach((button) => {
        button.addEventListener("click", () => {
          const pane = (button.dataset.pane ?? "thumbnails") as ReaderPane;
          if (this.activePane === pane && this.sidebarOpen) {
            this.setSidebarOpen(false);
            return;
          }
          this.selectPane(pane);
          this.setSidebarOpen(true);
        });
      });

    this.root.querySelector<HTMLDivElement>('[data-action="resize-sidebar"]')?.addEventListener("pointerdown", (event: PointerEvent) => {
      if (!this.sidebarOpen) return;
      event.preventDefault();
      const resizer = event.currentTarget as HTMLElement;
      resizer.setPointerCapture(event.pointerId);
      resizer.classList.add("dragging");
      const move = (pointerEvent: PointerEvent) => {
        const width = Math.min(560, Math.max(230, pointerEvent.clientX - this.root.getBoundingClientRect().left));
        this.root.style.setProperty("--reader-sidebar-width", `${width}px`);
      };
      const finish = (pointerEvent: PointerEvent) => {
        const width = Math.min(560, Math.max(230, pointerEvent.clientX - this.root.getBoundingClientRect().left));
        this.root.style.setProperty("--reader-sidebar-width", `${width}px`);
        window.localStorage.setItem(READER_SIDEBAR_WIDTH_KEY, String(width));
        resizer.classList.remove("dragging");
        resizer.removeEventListener("pointermove", move);
        resizer.removeEventListener("pointerup", finish);
        resizer.removeEventListener("pointercancel", finish);
      };
      resizer.addEventListener("pointermove", move);
      resizer.addEventListener("pointerup", finish);
      resizer.addEventListener("pointercancel", finish);
    });

    this.pageArea.addEventListener("scroll", () => {
      if (this.restoringViewport || this.interactiveZoom) return;
      this.updateCurrentFromScroll();
      this.emitViewportChange();
      this.scheduleScrollRefresh();
      if (this.chromeVisible && Date.now() >= this.programmaticScrollUntil) this.setChromeVisible(false);
    });
    this.readingArea.addEventListener("scroll", () => {
      if (this.chromeVisible && Date.now() >= this.programmaticScrollUntil) this.setChromeVisible(false);
    });
    // Mobile immersive reading: a quick single tap on the content toggles the
    // control bars. Drags, long presses, pinch gestures, tool taps and taps on
    // overlays are left to their own handlers.
    this.root.addEventListener("pointerdown", (event) => {
      this.chromePointers.add(event.pointerId);
      this.chromeTapStart = this.chromePointers.size === 1
        ? { x: event.clientX, y: event.clientY, time: Date.now() }
        : null;
    });
    this.root.addEventListener("pointerup", (event) => {
      const start = this.chromeTapStart;
      const singleTap = this.chromePointers.size === 1 && start !== null;
      this.chromePointers.delete(event.pointerId);
      this.chromeTapStart = null;
      if (!singleTap || !start) return;
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) return;
      if (Date.now() - start.time > 350) return;
      const target = event.target as HTMLElement;
      if (target.closest(
        "button, input, a, select, textarea, .reader-toolbar, .reader-sidebar-shell, .reader-backdrop, "
        + ".reader-mobile-bar, .reader-selection-popup, .reader-annotation, .reader-annotation-inspector, "
        + ".reader-appearance-popup, .reader-reflow-settings, .reader-citation-card",
      )) return;
      if (this.annotationHitAt(event.clientX, event.clientY)) return;
      if (this.annotationTool !== "pointer") return;
      if (!window.getSelection()?.isCollapsed) return;
      this.setChromeVisible(!this.chromeVisible);
    });
    this.root.addEventListener("pointercancel", (event) => {
      this.chromePointers.delete(event.pointerId);
      this.chromeTapStart = null;
    });
    this.pageArea.addEventListener("pointerdown", event => {
      if (this.interactiveZoom) this.commitInteractiveZoom();
      this.placeNote(event);
    });
    this.pageArea.addEventListener("mouseup", event => {
      if (event.button === 0 && this.annotationTool !== "note") window.setTimeout(() => this.finishTextSelection(), 0);
    });
    this.pageArea.addEventListener("mousedown", (event) => {
      const target = event.target as HTMLElement;
      if (!target.closest(".reader-selection-popup") && !target.closest(".reader-annotation")) {
        this.hideSelectionPopup();
      }
    });
    this.pageArea.addEventListener("keydown", (event) => {
      if (event.key === "ArrowLeft" || event.key === "PageUp") {
        event.preventDefault();
        void this.gotoPage(this.currentPage - 1);
      } else if (event.key === "ArrowRight" || event.key === "PageDown") {
        event.preventDefault();
        void this.gotoPage(this.currentPage + 1);
      }
    });

    this.root.addEventListener("wheel", this.handleWheelZoom, { passive: false });
    document.addEventListener("keydown", this.handleToolEscape);
    document.addEventListener("beforeinput", this.noteInput, true);
    document.addEventListener("pointerdown", this.handlePointerType, true);
    document.addEventListener("selectionchange", this.handleSelectionChange);
    this.readingArea.addEventListener("pointerdown", event => this.placeNote(event));
    this.readingArea.addEventListener("mouseup", event => {
      if (event.button === 0 && this.annotationTool !== "note") window.setTimeout(() => this.finishTextSelection(), 0);
    });
    this.readingArea.addEventListener("keyup", () => this.captureSelection());
    this.readingArea.addEventListener("scroll", () => {
      this.hideSelectionPopup();
      this.scheduleReadingSave();
    });
    this.root.addEventListener("pointerdown", event => {
      const target = event.target as HTMLElement;
      if (!target.closest(".reader-appearance-popup, [data-action=text-options]")) this.closeAppearancePopup();
      if (target.closest(".reader-reflow") && !target.closest(".reader-selection-popup")) this.hideSelectionPopup();
    });
    this.root.addEventListener("keydown", event => {
      if (this.articleId !== null && event.altKey && event.key.toLowerCase() === "r") {
        event.preventDefault(); void this.toggleReadingMode();
      }
      if (event.key === "Escape") {
        this.closeAppearancePopup(); this.hideSelectionPopup();
        this.noteComposer.close();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault(); this.selectPane("search"); this.setSidebarOpen(true); this.searchInput.focus();
      }
    });
  }

  private readonly noteInput = () => {
    lastInput = performance.now();
  };

  private readonly handleToolEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || this.destroyed) return;
    this.noteComposer.close();
    this.setAnnotationTool("pointer");
  };

  private readonly handlePointerType = (event: PointerEvent) => {
    this.lastPointerType = event.pointerType || "mouse";
  };

  // Touch/pen selection (long-press, drag handles) emits no mouseup; settle
  // the selectionchange stream briefly, then refresh the popup. The mouse
  // keeps its mouseup-driven path untouched.
  private readonly handleSelectionChange = () => {
    if (this.lastPointerType === "mouse") return;
    if (this.selectionChangeTimer !== null) window.clearTimeout(this.selectionChangeTimer);
    this.selectionChangeTimer = window.setTimeout(() => {
      this.selectionChangeTimer = null;
      if (!this.destroyed) this.finishTextSelection();
    }, 250);
  };

  private readonly handleWheelZoom = (event: WheelEvent) => {
    if (!event.ctrlKey) {
      if (this.interactiveZoom) this.commitInteractiveZoom();
      return;
    }
    if (event.deltaY === 0) return;

    event.preventDefault();
    event.stopPropagation();

    if (this.readingEnabled) {
      this.changeReadingAppearance({ fontSize: this.readingAppearance.fontSize + (event.deltaY < 0 ? 1 : -1) });
      return;
    }

    if (!this.document || this.pageInfos.size < this.pageCount) return;

    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.pageArea.clientHeight : 1);
    const factor = Math.abs(delta) >= 50
      ? (delta < 0 ? 1.1 : 1 / 1.1)
      : Math.exp(-delta * 0.002);

    let state = this.interactiveZoom;
    if (!state) {
      const areaRect = this.pageArea.getBoundingClientRect();
      const localX = event.clientX - areaRect.left;
      const localY = event.clientY - areaRect.top;
      const overPageArea = localX >= 0 && localY >= 0
        && localX <= areaRect.width
        && localY <= areaRect.height;
      state = {
        baseZoom: this.zoom,
        targetZoom: this.zoom,
        tx: 0,
        ty: 0,
        scrollLeft: this.pageArea.scrollLeft,
        scrollTop: this.pageArea.scrollTop,
        areaLeft: areaRect.left,
        areaTop: areaRect.top,
        areaWidth: areaRect.width,
        areaHeight: areaRect.height,
        viewportX: overPageArea ? localX : areaRect.width / 2,
        viewportY: overPageArea ? localY : areaRect.height / 2,
      };
      this.interactiveZoom = state;
      this.hideSelectionPopup();
      this.citationController.hideImmediate();
      if (this.zoomRenderTimer !== null) {
        window.clearTimeout(this.zoomRenderTimer);
        this.zoomRenderTimer = null;
      }
      for (const view of this.pageViews.values()) {
        this.cancelCanvasTasks(view);
      }
      this.pages.style.transformOrigin = "0 0";
      this.pages.style.willChange = "transform";
    }

    const localX = event.clientX - state.areaLeft;
    const localY = event.clientY - state.areaTop;
    const overPageArea = localX >= 0 && localY >= 0
      && localX <= state.areaWidth
      && localY <= state.areaHeight;
    const viewportX = overPageArea ? localX : state.areaWidth / 2;
    const viewportY = overPageArea ? localY : state.areaHeight / 2;

    const oldScale = state.targetZoom / state.baseZoom;
    const nextZoom = Math.min(Math.max(state.targetZoom * factor, 0.2), 6);
    const newScale = nextZoom / state.baseZoom;
    const docX = (state.scrollLeft + viewportX - state.tx) / oldScale;
    const docY = (state.scrollTop + viewportY - state.ty) / oldScale;
    state.tx = state.scrollLeft + viewportX - docX * newScale;
    state.ty = state.scrollTop + viewportY - docY * newScale;
    state.targetZoom = nextZoom;
    state.viewportX = viewportX;
    state.viewportY = viewportY;

    if (this.wheelZoomRaf === null) {
      this.wheelZoomRaf = window.requestAnimationFrame(() => {
        this.wheelZoomRaf = null;
        this.paintInteractiveZoom();
      });
    }

    if (this.interactiveZoomCommitTimer !== null) {
      window.clearTimeout(this.interactiveZoomCommitTimer);
    }
    this.interactiveZoomCommitTimer = window.setTimeout(() => {
      this.interactiveZoomCommitTimer = null;
      this.commitInteractiveZoom();
    }, WHEEL_ZOOM_DEBOUNCE_MS);
  };

  private paintInteractiveZoom() {
    const state = this.interactiveZoom;
    if (this.destroyed || !state) return;
    const scale = state.targetZoom / state.baseZoom;
    this.pages.style.transform = `translate3d(${state.tx}px, ${state.ty}px, 0) scale(${scale})`;
    this.zoomLabel.textContent = `${Math.round(state.targetZoom * 100)}%`;
  }

  private clearInteractiveZoomPreview() {
    if (this.interactiveZoomCommitTimer !== null) {
      window.clearTimeout(this.interactiveZoomCommitTimer);
      this.interactiveZoomCommitTimer = null;
    }
    if (this.wheelZoomRaf !== null) {
      window.cancelAnimationFrame(this.wheelZoomRaf);
      this.wheelZoomRaf = null;
    }
    this.interactiveZoom = null;
    this.pages.style.transform = "";
    this.pages.style.transformOrigin = "";
    this.pages.style.willChange = "";
  }

  private commitInteractiveZoom() {
    const state = this.interactiveZoom;
    if (this.destroyed || !state) return;
    // Apply final pending preview transform before measuring visual anchor.
    this.paintInteractiveZoom();

    const areaRect = this.pageArea.getBoundingClientRect();
    const clientX = areaRect.left + state.viewportX;
    const clientY = areaRect.top + state.viewportY;
    let anchor: { page: number; u: number; v: number; clientX: number; clientY: number } | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const [page, view] of this.pageViews) {
      const rect = view.wrapper.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const dx = clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
      const dy = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
      const dist = dx + dy;
      if (dist < bestDistance) {
        bestDistance = dist;
        anchor = {
          page,
          u: (clientX - rect.left) / rect.width,
          v: (clientY - rect.top) / rect.height,
          clientX,
          clientY,
        };
        if (dist === 0) break;
      }
    }

    const targetZoom = state.targetZoom;
    this.clearInteractiveZoomPreview();
    this.fitMode = "custom";
    this.updateFitButtons();
    this.zoom = targetZoom;
    this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
    void this.relayout(undefined, { debounceMs: 0, pageAnchor: anchor ?? undefined });
  }

  private metadataRow(label: string, value?: string | number | null) {
    if (value === undefined || value === null || value === "") return "";
    return `<div><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`;
  }

  private authorsText() {
    return (this.article?.authors ?? [])
      .map((author) => author.name || [author.last_name, author.fore_name].filter(Boolean).join(", "))
      .filter(Boolean)
      .join("; ");
  }

  private identifier(kind: string) {
    return this.article?.identifiers?.find((item) => item.kind.toLowerCase() === kind)?.value ?? null;
  }

  private externalHref() {
    const doi = this.identifier("doi");
    if (doi) return `https://doi.org/${encodeURIComponent(doi.replace(/^doi:/i, ""))}`;
    return this.identifier("url") ?? null;
  }

  private renderSidebarTags() {
    const tags = this.tagsPane.querySelector("[data-output=sidebar-tags]");
    if (tags) {
      const keywords = this.article?.keywords ?? [];
      tags.replaceChildren();
      if (!keywords.length) {
        tags.innerHTML = `<div class="reader-empty">${i18next.t("reader:empty.noTags")}</div>`;
      } else {
        for (const keyword of keywords) {
          const badge = document.createElement("span");
          badge.className = "reader-tag";
          badge.textContent = keyword;
          tags.append(badge);
        }
      }
    }
  }

  private setStatus(text: string) {
    this.statusElement.textContent = text;
  }

  getViewportState(): PdfViewportState {
    if ((this.destroyed || !this.pageArea.isConnected) && this.lastViewport) {
      return this.lastViewport;
    }
    const state: PdfViewportState = {
      page: this.currentPage,
      scrollTop: this.pageArea.scrollTop,
      scrollLeft: this.pageArea.scrollLeft,
      fitMode: this.fitMode,
      zoom: this.zoom,
      rotation: this.rotation,
      sidebarOpen: this.sidebarOpen,
      activePane: this.activePane,
    };
    if (!this.destroyed && this.pageArea.isConnected && !this.restoringViewport) {
      this.lastViewport = state;
    }
    return state;
  }

  private emitViewportChange() {
    if (this.destroyed || this.restoringViewport || !this.document) return;
    this.workspace.onViewportChange?.(this.getViewportState());
  }

  async reload(bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (this.destroyed) return;
    signal?.throwIfAborted();
    const reloadGeneration = ++this.reloadGeneration;
    const nextTask = pdfjs.getDocument({
      data: bytes.slice(),
      useSystemFonts: true,
      ...bundledPdfAssets,
      verbosity: pdfjs.VerbosityLevel.ERRORS,
    });
    const abort = () => { void nextTask.destroy().catch(() => undefined); };
    signal?.addEventListener("abort", abort, { once: true });
    let nextDocument: PDFDocumentProxy;
    try {
      nextDocument = await nextTask.promise;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    if (this.destroyed || signal?.aborted || reloadGeneration !== this.reloadGeneration) {
      void nextTask.destroy().catch(() => undefined);
      return;
    }

    const viewport = this.getViewportState();
    const previousTask = this.documentTask;
    this.documentTask = nextTask;
    this.document = nextDocument;
    this.citationController.setDocument(this.document);
    void previousTask?.destroy().catch(() => undefined);

    this.restoringViewport = true;
    this.clearScheduledTimers();
    this.lastLayoutZoom = 0;
    this.lastLayoutRotation = -1;
    this.pageInfosPromise = null;
    for (const view of this.pageViews.values()) {
      this.cancelAllTasks(view);
      this.clearTile(view);
      view.canvas.width = 0;
      view.canvas.height = 0;
      view.text.replaceChildren();
    }
    this.pageObserver?.disconnect();
    this.thumbnailObserver?.disconnect();
    this.thumbnailObserver = null;
    this.pageViews.clear();
    this.pageInfos.clear();
    this.thumbnailQueue.clear();
    this.thumbnailTask?.cancel();
    this.textCache.clear();
    this.searchResults = [];
    this.textSelection.clear();
    this.citationController.clearPages();
    this.hideSelectionPopup();

    this.pageCount = this.document.numPages;
    const source = this.articleId === null
      ? ["file", this.workspace.markupSource]
      : ["article", this.articleId, this.attachmentKey];
    this.pageMarkupPrefix = `autonomics.pdf.pageMarkup.${JSON.stringify([source, this.document.fingerprints])}:`;
    this.loadPageMarkup();
    this.pageCountElement.textContent = `/ ${this.pageCount.toLocaleString()}`;
    this.pageNumberInput.max = String(this.pageCount);
    this.pageSlider.max = String(this.pageCount);

    this.createPageViews();
    await Promise.all([this.loadThumbnails(), this.loadOutline(), this.loadAnnotations()]);
    if (this.destroyed || signal?.aborted || reloadGeneration !== this.reloadGeneration) return;
    await this.refit(viewport);
  }

  private async load(bytes: Uint8Array) {
    this.setStatus(i18next.t("reader:status.parsing"));
    this.documentTask = pdfjs.getDocument({
      data: bytes,
      useSystemFonts: true,
      // CMaps for CJK text and metrics for unembedded standard fonts.
      ...bundledPdfAssets,
      // Publisher PDFs (Elsevier etc.) ship unsorted NameTrees; pdf.js warns
      // once per anchor ("Found s0090 at an incorrect position…"), which
      // floods the console on every open. Destinations still resolve — the
      // warnings are spec-pedantry about the source file, so keep only
      // errors visible.
      verbosity: pdfjs.VerbosityLevel.ERRORS,
    });
    this.document = await this.documentTask.promise;
    if (this.destroyed) return;
    this.citationController.setDocument(this.document);

    this.pageCount = this.document.numPages;
    const source = this.articleId === null
      ? ["file", this.workspace.markupSource]
      : ["article", this.articleId, this.attachmentKey];
    this.pageMarkupPrefix = `autonomics.pdf.pageMarkup.${JSON.stringify([source, this.document.fingerprints])}:`;
    this.loadPageMarkup();
    this.pageCountElement.textContent = `/ ${this.pageCount.toLocaleString()}`;
    this.pageNumberInput.max = String(this.pageCount);
    this.pageSlider.max = String(this.pageCount);
    this.mobilePageLabel.textContent = `1 / ${this.pageCount.toLocaleString()}`;
    this.currentPage = 1;
    const initialViewport = this.workspace.initialViewport ?? undefined;
    this.restoringViewport = Boolean(initialViewport);

    this.pageObserver = new IntersectionObserver((entries) => {
      // Offscreen pages can stay unrendered indefinitely. Avoid animating
      // every placeholder in a long document while the reader is idle.
      let anyIntersecting = false;
      for (const entry of entries) {
        entry.target.toggleAttribute("data-near-viewport", entry.isIntersecting);
        if (entry.isIntersecting) {
          anyIntersecting = true;
        } else {
          const view = this.pageViews.get(Number((entry.target as HTMLElement).dataset.page));
          if (view?.wrapper === entry.target && (view.rendering || view.tileTask)) {
            this.cancelAllTasks(view);
          }
        }
      }
      if (this.restoringViewport || this.paused) return;
      if (anyIntersecting && this.zoomRenderTimer === null) {
        this.requestRenderQueue();
      }
      this.updateCurrentFromScroll();
    }, { root: this.pageArea, rootMargin: "600px 300px" });
    this.lastPageAreaSize = { width: this.pageArea.clientWidth, height: this.pageArea.clientHeight };
    this.resizeObserver = new ResizeObserver(() => {
      if (this.destroyed || this.readingEnabled) return;
      const width = this.pageArea.clientWidth;
      const height = this.pageArea.clientHeight;
      if (this.lastPageAreaSize && this.lastPageAreaSize.width === width && this.lastPageAreaSize.height === height) return;
      this.lastPageAreaSize = { width, height };
      if (this.fitMode === "custom") {
        this.scheduleScrollRefresh();
        return;
      }
      if (this.relayoutTimer !== null) window.clearTimeout(this.relayoutTimer);
      this.relayoutTimer = window.setTimeout(() => {
        this.relayoutTimer = null;
        this.refreshAfterResize();
      }, 120);
    });
    this.resizeObserver.observe(this.pageArea);

    this.createPageViews();
    await Promise.all([this.loadThumbnails(), this.loadOutline(), this.loadAnnotations()]);
    await this.refit(initialViewport);
    if (this.articleId === null) return;
    try {
      const saved = JSON.parse(localStorage.getItem(`autonomics.pdf.readingLocation.${readerLocationId(this.articleId, this.attachmentKey)}`) ?? "null");
      if (!this.initialSearch && saved?.enabled && !this.destroyed) {
        if (Number.isInteger(saved.page)) this.setCurrentPage(Math.max(1, Math.min(this.pageCount, saved.page)), true);
        void this.toggleReadingMode();
      }
    } catch { /* Invalid saved positions do not interrupt PDF loading. */ }
  }

  private createPageViews() {
    this.pages.replaceChildren();
    for (let page = 1; page <= this.pageCount; page += 1) {
      const wrapper = document.createElement("div");
      wrapper.className = "reader-page-wrapper rendering";
      wrapper.dataset.page = String(page);
      const canvas = document.createElement("canvas");
      canvas.className = "reader-page-canvas";
      const tileCanvas = document.createElement("canvas");
      tileCanvas.className = "reader-page-tile";
      tileCanvas.hidden = true;
      tileCanvas.setAttribute("aria-hidden", "true");
      const text = document.createElement("div");
      text.className = "reader-text-layer";
      wrapper.append(canvas, tileCanvas, text);
      this.pages.append(wrapper);
      this.pageViews.set(page, {
        wrapper,
        canvas,
        tileCanvas,
        text,
        viewport: null,
        task: null,
        tileTask: null,
        textTask: null,
        textLayer: null,
        hasBitmap: false,
        renderedZoom: 0,
        renderedRotation: -1,
        renderedBaseScale: 0,
        baseDirty: true,
        tile: null,
        tileDirty: false,
        textRendered: false,
        textRotation: -1,
        textScaleZoom: 0,
        rendering: false,
        generation: 0,
        tileGeneration: 0,
        renderPromise: null,
      });
      this.pageObserver?.observe(wrapper);
    }
  }

  private async loadThumbnails() {
    this.thumbnailsPane.replaceChildren();
    for (let page = 1; page <= this.pageCount; page += 1) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "reader-thumbnail";
      button.dataset.page = String(page);
      button.innerHTML = `
        <span class="reader-thumbnail-canvas"><span>${i18next.t("reader:empty.loading")}</span></span>
        <span>${page.toLocaleString()}</span>`;
      button.addEventListener("click", () => void this.gotoPage(page));
      this.thumbnailsPane.append(button);
    }

    this.thumbnailObserver?.disconnect();
    const observer = new IntersectionObserver(entries => {
      if (observer !== this.thumbnailObserver) return;
      for (const entry of entries) {
        const button = entry.target as HTMLButtonElement;
        if (entry.isIntersecting) this.thumbnailQueue.add(button);
        else {
          this.thumbnailQueue.delete(button);
          if (button === this.activeThumbnail) this.thumbnailTask?.cancel();
        }
      }
      this.syncThumbnails();
    }, { root: this.thumbnailsPane, rootMargin: "300px" });
    this.thumbnailObserver = observer;
    this.thumbnailsPane
      .querySelectorAll<HTMLButtonElement>(".reader-thumbnail")
      .forEach(button => observer.observe(button));
  }

  private syncThumbnails() {
    if (this.destroyed || this.paused || !this.sidebarOpen || this.activePane !== "thumbnails") {
      this.thumbnailTask?.cancel();
      return;
    }
    if (this.activeThumbnail || this.renderQueueRunning || !this.document) return;
    const button = this.thumbnailQueue.values().next().value;
    if (button) void this.renderThumbnail(button, this.document);
  }

  private async renderThumbnail(button: HTMLButtonElement, pdf: PDFDocumentProxy) {
    this.activeThumbnail = button;
    const canvas = document.createElement("canvas");
    try {
      const proxy = await pdf.getPage(Number(button.dataset.page));
      if (!this.thumbnailQueue.has(button) || this.destroyed || this.paused ||
          !this.sidebarOpen || this.activePane !== "thumbnails" || this.renderQueueRunning) return;
      const base = proxy.getViewport({ scale: 1, rotation: 0 });
      const viewport = proxy.getViewport({ scale: 226 / base.width });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      this.thumbnailTask = proxy.render({ canvas, viewport });
      await renderCooperatively(this.thumbnailTask);
      if (!this.destroyed && this.thumbnailQueue.delete(button)) {
        this.thumbnailObserver?.unobserve(button);
        button.querySelector(".reader-thumbnail-canvas")?.replaceChildren(canvas);
      }
    } catch (error) {
      // Retry cancelled thumbnails on resume, but never spin on a broken page.
      if ((error as Error).name !== "RenderingCancelledException") this.thumbnailQueue.delete(button);
    } finally {
      if (!canvas.isConnected) canvas.width = canvas.height = 0;
      this.thumbnailTask = null;
      this.activeThumbnail = null;
      this.syncThumbnails();
    }
  }

  private async loadOutline() {
    if (!this.document) return;
    const raw = await this.document.getOutline();
    if (!raw?.length) {
      this.outlinePane.innerHTML = `<div class="reader-empty">${i18next.t("reader:empty.noOutline")}</div>`;
      return;
    }

    const entries: OutlineEntry[] = [];
    const walk = async (items: any[], depth: number) => {
      for (const item of items) {
        entries.push({
          title: item.title || i18next.t("reader:empty.untitled"),
          page: await this.destinationPage(item.dest),
          depth,
        });
        if (item.items?.length) await walk(item.items, depth + 1);
      }
    };
    await walk(raw, 0);

    this.outlinePane.replaceChildren();
    for (const entry of entries) {
      const button = document.createElement("button");
      button.type = "button";
      button.style.paddingLeft = `${12 + entry.depth * 14}px`;
      button.textContent = entry.title;
      button.addEventListener("click", () => void this.gotoPage(entry.page));
      this.outlinePane.append(button);
    }
  }

  private async loadAnnotations() {
    if (this.articleId === null) return;
    try {
      const response = await gatewayRequest(
        "GET",
        annotationPath(this.articleId, this.attachmentKey),
      );
      this.annotations = response.annotations ?? [];
      // Older agent notes stored character offsets even for PDFs. Resolve
      // those against the source map rather than treating offsets as boxes.
      const legacy = this.annotations.filter(annotation => annotation.rects?.some((rect: { space?: string }) => rect.space === 'char'));
      if (legacy.length) {
        const structured = await gatewayRequest("POST", structurePath(this.articleId, this.attachmentKey));
        for (const annotation of legacy) {
          try {
            const geometry = anchorQuote(structured?.structure, annotation.content);
            annotation.page = geometry.page;
            annotation.rects = geometry.rects;
          } catch (error) {
            annotation.rects = [];
            this.setStatus(i18next.t("reader:status.annotationAnchorFailed", { id: annotation.id, error: String(error) }));
          }
        }
      }
      this.renderAnnotations();
      this.renderAnnotationList();
    } catch (error) {
      this.setStatus(i18next.t("reader:status.annotationsUnavailable", { error: String(error) }));
    }
  }

  private renderAnnotations() {
    for (const [page, view] of this.pageViews) this.renderPageAnnotations(page, view);
    this.readingView?.setAnnotations(this.filteredAnnotations());
    this.annotationInspector.setAnnotations(this.filteredAnnotations());
  }

  private renderPageAnnotations(page: number, view: PageView) {
    view.wrapper.querySelectorAll(".reader-annotation,.reader-highlight-note-indicator").forEach((node) => node.remove());
    const viewport = view.viewport;
    if (!viewport) return;
    for (const annotation of this.filteredAnnotations()) {
      if (Number(annotation.page) !== page || !Array.isArray(annotation.rects)) continue;
      const isNote = annotation.kind === "comment";
      if (!isNote && !["highlight","underline","area"].includes(annotation.kind)) continue;
      const boxes = (isNote ? annotation.rects.slice(0, 1) : annotation.rects)
        .map((rect: PdfAnnotationRect) => this.annotationDisplayBox(rect, viewport))
        .filter((box: ReturnType<ZoteroStylePdfReader["annotationDisplayBox"]>) => box !== null);
      for (const box of boxes) {
        const node = document.createElement("div");
        node.className = "reader-annotation";
        node.dataset.annotationId = annotation.id;
        node.style.left = `${box.left * 100}%`;
        node.style.top = `${box.top * 100}%`;
        node.style.width = `${box.width * 100}%`;
        node.style.height = `${box.height * 100}%`;
        // Saved colors render opaque here — the .reader-annotation blend /
        // opacity vars adapt them per PDF theme. Only the missing-color
        // fallback carries alpha (as the old rgba literal did).
        node.style.background = annotation.color
          ?? `color-mix(in srgb, ${defaultAnnotationColor()} 38%, transparent)`;
        node.dataset.kind = annotation.kind;
        if (annotation.kind === "area" || annotation.kind === "underline") {
          node.style.background = "transparent";
          node.style[annotation.kind === "area" ? "border" : "borderBottom"] = "3px solid " + (annotation.color || defaultAnnotationColor());
        }
        if (isNote) {
          node.classList.add("reader-note-marker");
          node.style.left = `${(box.left + box.width / 2) * 100}%`;
          node.style.top = `${(box.top + box.height / 2) * 100}%`;
          node.style.width = "22px"; node.style.height = "22px";
          node.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TOOLBAR_ICONS.note}</svg>`;
          node.setAttribute("aria-label", i18next.t("reader:inspector.note"));
        }
        node.title = isNote ? annotation.content : i18next.t("reader:inspector.clickToSelect");
        view.wrapper.append(node);
      }
      if (!isNote && boxes.length) {
        const indicator = highlightNoteIndicator(annotation, id => this.openHighlightNote(id));
        if (indicator) {
          const first = [...boxes].sort((a, b) => a.top - b.top || a.left - b.left)[0];
          indicator.style.left = `${Math.min(viewport.width - 12, (first.left + first.width) * viewport.width + 17)}px`;
          indicator.style.top = `${Math.max(12, first.top * viewport.height + first.height * viewport.height / 2)}px`;
          view.wrapper.append(indicator);
        }
      }
    }

  }

  private openHighlightNote(id: string) {
    this.setAnnotationTool("pointer");
    this.annotationInspector.select(id);
  }

  // Page annotations are pointer-events:none paint layers, so tap targets
  // never land on them — hit-test by geometry instead.
  private annotationHitAt(x: number, y: number): boolean {
    for (const node of this.pageArea.querySelectorAll(".reader-annotation, .reader-highlight-note-indicator")) {
      const box = node.getBoundingClientRect();
      if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) return true;
    }
    return false;
  }

  private annotationDisplayBox(
    rect: PdfAnnotationRect,
    viewport: PageViewport,
  ): { left: number; top: number; width: number; height: number } | null {
    if (rect.space !== "pdf") {
      return {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      };
    }

    const [pageX0, pageY0, pageX1, pageY1] = viewport.viewBox;
    const pageWidth = Math.abs(pageX1 - pageX0);
    const pageHeight = Math.abs(pageY1 - pageY0);
    if (!pageWidth || !pageHeight) return null;

    const pdfLeft = pageX0 + rect.left * pageWidth;
    const pdfRight = pageX0 + (rect.left + rect.width) * pageWidth;
    const pdfBottom = pageY0 + rect.top * pageHeight;
    const pdfTop = pageY0 + (rect.top + rect.height) * pageHeight;
    const [left, top] = viewport.convertToViewportPoint(pdfLeft, pdfBottom);
    const [right, bottom] = viewport.convertToViewportPoint(pdfRight, pdfTop);
    return {
      left: Math.min(left, right) / viewport.width,
      top: Math.min(top, bottom) / viewport.height,
      width: Math.abs(right - left) / viewport.width,
      height: Math.abs(bottom - top) / viewport.height,
    };
  }

  private renderAnnotationList() {
    this.annotationPane.replaceChildren();
    if (!this.annotations.length) {
      this.tagFilter = this.colorFilter = "";
      this.annotationPane.innerHTML = `<div class="reader-empty">${i18next.t("reader:empty.noAnnotations")}</div>`;
      return;
    }
    const controls = document.createElement("div");
    controls.className = "reader-annotation-filters";
    for (const field of ["colorFilter", "tagFilter"] as const) {
      const select = document.createElement("select");
      const values: string[] = this.annotations.flatMap(a => field === "colorFilter" ? [a.color] : a.tags ?? []).filter(Boolean);
      const name = field === "colorFilter" ? label("All colors","全部颜色") : label("All tags","全部标签");
      select.setAttribute("aria-label", name);
      select.add(new Option(name, ""));
      for (const value of new Set(values)) select.add(new Option(value, value));
      if (this[field] && !values.includes(this[field])) { this[field] = ""; this.renderAnnotations(); }
      select.value = this[field];
      select.onchange = () => { this[field] = select.value; this.renderAnnotations(); this.renderAnnotationList(); };
      controls.append(select);
    }
    const copy = document.createElement("button");
    copy.textContent = label("Export annotated PDF","导出带批注 PDF");
    copy.onclick = async () => {
      if (!this.document) return;
      try {
        const { annotatedCopy } = await import("./annotated-copy");
        const bytes = await annotatedCopy(await this.document.getData(), this.annotations);
        downloadCopy(new Blob([new Uint8Array(bytes)], {type:"application/pdf"}), "annotated.pdf");
      } catch (e) { toast.error(String(e)); }
    };
    controls.append(copy);
    this.annotationPane.append(controls);
    for (const annotation of this.filteredAnnotations().reverse()) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "reader-annotation-list-item";
      button.dataset.annotationId = annotation.id;
      button.setAttribute("aria-pressed", "false");
      button.innerHTML = `
        <strong>${escapeHtml(i18next.t("reader:list.page", { page: Number(annotation.page ?? 1).toLocaleString() }))}</strong>
        <small>${escapeHtml(annotation.content.slice(0, 180))}</small>
        ${annotation.comment ? `<small class="reader-annotation-list-comment">${escapeHtml(annotation.comment)}</small>` : ""}
        ${annotation.tags?.length ? `<small>${annotation.tags.map((tag: string) => escapeHtml(tag)).join(" · ")}</small>` : ""}`;
      button.addEventListener("click", async () => {
        if (this.readingEnabled) this.readingView?.navigateAnnotation(annotation);
        else { await this.gotoPage(Number(annotation.page ?? 1)); await this.renderPage(Number(annotation.page ?? 1)); }
        if (!this.destroyed) this.annotationInspector.select(annotation.id);
      });
      button.disabled = !["highlight","comment","area","underline"].includes(annotation.kind);
      this.annotationPane.append(button);
      if (annotation.kind === "area") {
        const save = document.createElement("button");
        save.textContent = label("Download region PNG","下载区域截图");
        save.onclick = () => void regionPng(this.document!,annotation.page,annotation.rects[0]).catch(e => toast.error(String(e)));
        this.annotationPane.append(save);
      }
    }
  }

  private selectedPage(range: Range, view: PageView) {
    const { wrapper, text: layer } = view;
    if (!view.viewport) return null;
    // The text layer is rotated in CSS; use the displayed page as the origin.
    const layerRect = wrapper.getBoundingClientRect();
    const viewport = view.viewport;
    const scaleX = viewport.width / layerRect.width;
    const scaleY = viewport.height / layerRect.height;
    const [pageX0, , pageX1, pageY1] = viewport.viewBox;
    const pageWidth = Math.abs(pageX1 - pageX0);
    const pageHeight = Math.abs(pageY1 - viewport.viewBox[1]);
    const { rects: clientRects, text: visibleText } = this.visibleSelectionGeometry(range, layer);
    const rects = clientRects
      .map((rect) => {
        const localLeft = (rect.left - layerRect.left) * scaleX;
        const localTop = (rect.top - layerRect.top) * scaleY;
        const [pdfLeft, pdfBottom] = viewport.convertToPdfPoint(
          localLeft,
          localTop + rect.height * scaleY,
        );
        const [pdfRight, pdfTop] = viewport.convertToPdfPoint(
          localLeft + rect.width * scaleX,
          localTop,
        );
        return {
          left: Math.max(0, (Math.min(pdfLeft, pdfRight) - pageX0) / pageWidth),
          top: Math.max(0, (Math.min(pdfBottom, pdfTop) - viewport.viewBox[1]) / pageHeight),
          width: Math.min(1, Math.abs(pdfRight - pdfLeft) / pageWidth),
          height: Math.min(1, Math.abs(pdfTop - pdfBottom) / pageHeight),
          space: "pdf" as const,
        };
      })
      .filter((rect) => rect.width > 0 && rect.height > 0);
    if (!rects.length || !visibleText) return null;
    return { page: Number(wrapper.dataset.page), rects, quote: visibleText, last: clientRects[clientRects.length-1] };
  }

  private captureSelection() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      this.hideSelectionPopup();
      return;
    }
    const range = selection.getRangeAt(0);
    if (this.readingEnabled) {
      this.captureReadingSelection(range);
      return;
    }
    if (!this.pageArea.contains(range.startContainer) || !this.pageArea.contains(range.endContainer)) {
      this.hideSelectionPopup();
      return;
    }
    const pages = Array.from(this.pageViews.values())
      .filter(view => range.intersectsNode(view.text))
      .map(view => this.selectedPage(range,view))
      .filter((p): p is NonNullable<typeof p> => !!p)
      .sort((a,b)=>a.page-b.page);
    if (!pages.length || pages.some((p,i)=>p.page!==pages[0].page+i)) {
      this.hideSelectionPopup();
      return;
    }
    const last = pages[pages.length-1].last;
    this.anchor = {
      ...pages[0], extraPages: pages.slice(1),
      text: pages.map(p=>p.quote).join(" "),
      x: last.left, y:last.top+last.height+8,
    };
    this.selectionPopup.style.left = `${Math.min(this.anchor.x, window.innerWidth - 270)}px`;
    this.selectionPopup.style.top = `${Math.min(this.anchor.y, window.innerHeight - 60)}px`;
    this.citationController.hideImmediate();
    this.selectionPopup.hidden = false;
    this.workspace.onSelectionCapture?.(this.root, {
      text: this.anchor.text, page: this.anchor.page,
      regions: [{ page: this.anchor.page, rects: this.anchor.rects }, ...(this.anchor.extraPages ?? [])],
    });
  }

  private async copySelection(closePopup = false) {
    const text = this.anchor?.text;
    if (!text) {
      toast.info(i18next.t("reader:toasts.selectFirstToCopy"));
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      if (this.destroyed) return;
      if (closePopup) this.hideSelectionPopup();
      toast.success(i18next.t("reader:toasts.copied"));
    } catch {
      if (!this.destroyed) toast.error(i18next.t("reader:toasts.copyFailed"));
    }
  }

  private hideSelectionPopup() {
    this.workspace.onSelectionCapture?.(this.root, null);
    this.selectionPopup.hidden = true;
    this.anchor = null;
  }

  private visibleSelectionGeometry(range: Range, layer: HTMLElement): {
    rects: Array<{ left: number; top: number; width: number; height: number }>;
    text: string;
  } {
    const rects: Array<{ left: number; top: number; width: number; height: number }> = [];
    const textParts: string[] = [];
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);

    let node = walker.nextNode() as Text | null;
    while (node) {
      if (!range.intersectsNode(node)) {
        node = walker.nextNode() as Text | null;
        continue;
      }

      const length = node.data.length;
      let start = 0;
      let end = length;
      if (node === range.startContainer) start = range.startOffset;
      if (node === range.endContainer) end = range.endOffset;

      start = Math.max(0, Math.min(start, length));
      end = Math.max(start, Math.min(end, length));

      let index = start;
      while (index < end) {
        while (index < end && /\s/.test(node.data[index])) index += 1;
        if (index >= end) break;

        const visibleStart = index;
        while (index < end && !/\s/.test(node.data[index])) index += 1;
        const visibleEnd = index;

        const segment = document.createRange();
        segment.setStart(node, visibleStart);
        segment.setEnd(node, visibleEnd);
        for (const rect of segment.getClientRects()) {
          if (rect.width > 0.5 && rect.height > 0.5) {
            rects.push({
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
            });
          }
        }
        textParts.push(node.data.slice(visibleStart, visibleEnd));
      }

      node = walker.nextNode() as Text | null;
    }

    const sorted = [...rects].sort((left, right) => {
      const leftCenter = left.top + left.height / 2;
      const rightCenter = right.top + right.height / 2;
      return leftCenter - rightCenter || left.left - right.left;
    });
    const merged: Array<{ left: number; top: number; width: number; height: number }> = [];
    for (const rect of sorted) {
      const previous = merged[merged.length - 1];
      const previousCenter = previous ? previous.top + previous.height / 2 : 0;
      const currentCenter = rect.top + rect.height / 2;
      const sameLine = previous && Math.abs(currentCenter - previousCenter) <= Math.max(previous.height, rect.height) * .45;
      const gap = previous ? rect.left - (previous.left + previous.width) : Number.POSITIVE_INFINITY;
      if (previous && sameLine && gap <= rect.height * 2.5) {
        const left = Math.min(previous.left, rect.left);
        const top = Math.min(previous.top, rect.top);
        const right = Math.max(previous.left + previous.width, rect.left + rect.width);
        const bottom = Math.max(previous.top + previous.height, rect.top + rect.height);
        merged[merged.length - 1] = {
          left,
          top,
          width: right - left,
          height: bottom - top,
        };
      } else {
        merged.push({ ...rect });
      }
    }

    return {
      rects: merged,
      text: textParts.join(" ").replace(/\s+/g, " ").trim(),
    };
  }

  private setAnnotationTool(tool: AnnotationTool) {
    this.annotationTool = tool;
    this.root.dataset.annotationTool = tool;
    for (const name of ["highlight", "note", "area", "underline"] as const) {
      for (const selector of [`[data-action="tool-${name}"]`, `[data-action="m-${name}"]`]) {
        this.root.querySelector(selector)?.setAttribute("aria-pressed", String(tool === name));
      }
    }
    this.annotationInspector.close();
    this.citationController.hideImmediate();
    if (tool === "highlight") toast.info(i18next.t("reader:toasts.dragToHighlight"));
    if (tool === "note") toast.info(i18next.t("reader:toasts.clickToPlaceNote"));
  }

  private finishTextSelection() {
    if (this.destroyed) return;
    this.captureSelection();
    if (["underline", "highlight"].includes(this.annotationTool) && this.anchor) {
      this.selectionPopup.hidden = true;
      void this.addHighlight(defaultAnnotationColor());
    }
  }

  // Deliberately require a user selection on the new PDF. Never paint an old
  // rectangle on a different edition, even if a quote matches exactly.
  private async repairEdition(button: HTMLButtonElement) {
    const anchor = this.anchor;
    const hash = this.workspace.expectedHash;
    if (!this.articleId || !this.attachmentKey || !hash || !anchor) return;
    if (anchor.extraPages?.length) {
      toast.info(i18next.t("reader:edition.onePage"));
      return;
    }
    button.disabled = true;
    try {
      const detail = await gatewayRequest("GET", "/bib/articles/" + encodeURIComponent(this.articleId));
      if (this.destroyed || this.anchor !== anchor) return;
      const files = new Map<string,string>(detail.attachments.map((a: {key:string; storage_hash:string})=>[a.key,a.storage_hash]));
      if (files.get(this.attachmentKey) !== hash) throw new Error("Changed PDF");
      const choices = detail.annotations.filter((a:ReaderAnnotation & {attachment_key:string}) =>
        files.get(a.attachment_key) && files.get(a.attachment_key) !== hash &&
        a.page && !this.annotations.some(n => n.tags?.includes("edition-source:"+a.id)));
      if (!choices.length) {
        toast.info(i18next.t("reader:edition.none"));
        return;
      }
      const dialog = document.createElement("dialog");
      dialog.className = "m-auto max-h-[70vh] max-w-lg overflow-auto rounded-lg bg-background p-4 text-foreground";
      const heading = document.createElement("p");
      heading.textContent = i18next.t("reader:edition.choose",{page:anchor.page,text:anchor.text});
      dialog.append(heading);
      dialog.addEventListener("close",()=>dialog.remove(),{once:true});
      const cancel = document.createElement("button");
      cancel.textContent = i18next.t("reader:edition.cancel");
      cancel.onclick = () => dialog.close();
      dialog.append(cancel);
      for (const old of choices) {
        const select = document.createElement("button");
        select.className = "block w-full border-t py-3 text-left";
        select.textContent = i18next.t("reader:edition.copy",{
          key:old.attachment_key,page:old.page,text:old.content,comment:old.comment,
        });
        select.onclick = async () => {
          dialog.close();
          if (this.destroyed || this.anchor !== anchor) return;
          const saved = await this.saveAnnotation({
            content:old.kind === "comment" ? old.content : anchor.text, kind:old.kind, page:anchor.page,
            rects:anchor.rects, color:old.color, comment:old.comment,
            tags:[...old.tags.filter((tag:string)=>!tag.startsWith("edition-") && !tag.startsWith("zotero-annotation:")),
              "edition-source:"+old.id,"edition-target:"+hash],
          });
          if (saved && this.anchor===anchor) this.hideSelectionPopup();
        };
        dialog.append(select);
      }
      this.root.append(dialog);
      dialog.showModal();
    } catch {
      toast.error(i18next.t("reader:edition.failed"));
    } finally { button.disabled=false; }
  }

  private async saveAnnotation(input: { tags?: string[]; comment?: string; content: string; kind: "highlight" | "comment" | "underline" | "area"; page: number; rects: PdfAnnotationRect[]; color?: string }): Promise<ReaderAnnotation | null> {
    if (this.articleId === null) return null;
    try {
      const response = await gatewayRequest("POST", annotationPath(this.articleId, this.attachmentKey), input);
      if (this.destroyed) return null;
      const annotation = response.annotation as ReaderAnnotation;
      // Use the write response immediately instead of waiting for a second
      // request. A transient list failure must not hide a successful write.
      this.annotations.push(annotation);
      this.renderAnnotations(); this.renderAnnotationList(); this.renderSidebarTags();
      return annotation;
    } catch {
      if (!this.destroyed) toast.error(i18next.t("reader:toasts.saveAnnotationFailed"));
      return null;
    }
  }

  private async addHighlight(color: string) {
    if (!this.anchor || this.savingHighlights.has(this.anchor)) return;
    const anchor = this.anchor;
    color = ANNOTATION_COLOR_NAMES.includes(color as AnnotationColorName)
      ? annotationColor(color)
      : color;
    const kind = this.annotationTool === "underline" ? "underline" : "highlight";
    this.savingHighlights.add(anchor);
    try {
      for (const target of [{ page: anchor.page, rects: anchor.rects, quote: anchor.quote }, ...(anchor.extraPages ?? [])]) {
        const saved = await this.saveAnnotation({ content: target.quote ?? target.rects[0]?.text_range?.quote ?? anchor.text, kind, page: target.page, color, rects: target.rects });
        if (!saved) {
          if (!this.destroyed && this.anchor === anchor) this.selectionPopup.hidden = false;
          return;
        }
      }
      // Do not clear a newer selection made while this write was in flight.
      if (this.anchor === anchor) {
        this.hideSelectionPopup(); this.clearOwnedSelection();
      }
      if (!this.destroyed) toast.success(i18next.t("reader:toasts.highlightSaved"));
    } finally {
      this.savingHighlights.delete(anchor);
    }
  }

  private placeNote(event: PointerEvent) {
    if (this.annotationTool !== "note" || event.button !== 0) return;
    const element = event.target as HTMLElement;
    if (this.readingEnabled) {
      const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
      if (!range || !this.readingArea.contains(range.startContainer) || range.startContainer.nodeType !== Node.TEXT_NODE) {
        toast.info(i18next.t("reader:toasts.clickTextToPlaceNote")); return;
      }
      const node = range.startContainer as Text;
      const offset = Math.min(range.startOffset, node.length - 1);
      if (offset < 0) return;
      range.setStart(node, offset); range.setEnd(node, offset + 1);
      this.captureReadingSelection(range);
      if (!this.anchor) return;
      event.preventDefault();
      this.addNote(this.anchor, { x: event.clientX, y: event.clientY });
      return;
    }
    const wrapper = element.closest<HTMLElement>(".reader-page-wrapper");
    const view = wrapper && this.pageViews.get(Number(wrapper.dataset.page));
    if (!wrapper || !view?.viewport) return;
    event.preventDefault();
    const box = wrapper.getBoundingClientRect(), viewport = view.viewport;
    const [x, y] = viewport.convertToPdfPoint((event.clientX - box.left) * viewport.width / box.width, (event.clientY - box.top) * viewport.height / box.height);
    const [x0, y0, x1, y1] = viewport.viewBox;
    const width = Math.min(1, 22 / (x1 - x0)), height = Math.min(1, 22 / (y1 - y0));
    this.addNote({
      page: Number(wrapper.dataset.page), text: "", x: event.clientX, y: event.clientY,
      rects: [{ left: Math.max(0, Math.min(1 - width, (x - x0) / (x1 - x0) - width / 2)), top: Math.max(0, Math.min(1 - height, (y - y0) / (y1 - y0) - height / 2)), width, height, space: "pdf" }],
    });
  }

  private addNote(target = this.anchor, point?: { x: number; y: number }) {
    if (!target) {
      this.setAnnotationTool("note");
      return;
    }
    this.setAnnotationTool("pointer");
    this.hideSelectionPopup();
    this.clearOwnedSelection();
    this.noteComposer.open(point ?? target, async content => {
      const annotation = await this.saveAnnotation({ content, kind: "comment", page: target.page, rects: target.rects, color: defaultAnnotationColor() });
      if (!annotation) return false;
      toast.success(i18next.t("reader:toasts.noteSaved"));
      this.annotationInspector.select(annotation.id);
      return true;
    });
  }

  private async updateAnnotation(id: string, patch: AnnotationPatch): Promise<ReaderAnnotation> {
    const response = await gatewayRequest("PATCH", `/bib/annotations/${encodeURIComponent(id)}`, patch);
    const annotation = response.annotation as ReaderAnnotation;
    if (!this.destroyed) {
      // Metadata PATCH cannot change geometry; preserve resolved legacy PDF
      // anchors even when the server still returns their old character rects.
      this.annotations = this.annotations.map(value => value.id === id ? { ...annotation, page: value.page, rects: value.rects } : value);
      this.renderAnnotations(); this.renderAnnotationList();
    }
    return annotation;
  }

  private async deleteAnnotation(id: string) {
    const confirmed = await this.alertDialog.open({
      title: i18next.t("reader:dialog.deleteTitle"),
      description: i18next.t("reader:dialog.deleteDescription"),
      actionLabel: i18next.t("reader:dialog.delete"),
      destructive: true,
    });
    if (!confirmed) return;
    await gatewayRequest("DELETE", `/bib/annotations/${encodeURIComponent(id)}`);
    await this.loadAnnotations();
    this.renderSidebarTags();
  }

  private async pageText(page: number) {
    const cached = this.textCache.get(page);
    if (cached !== undefined) return cached;
    const proxy = await this.document?.getPage(page);
    if (!proxy) return "";
    const content = await proxy.getTextContent();
    const text = content.items.map((item: any) => item.str ?? "").join(" ").toLowerCase();
    this.textCache.set(page, text);
    return text;
  }

  private searchSequence = 0;
  private async revealSearch(target: ReaderSearchTarget) {
    if (target.annotationId) {
      this.tagFilter = this.colorFilter = "";
      this.renderAnnotations(); this.renderAnnotationList();
      const annotation = this.annotations.find(note => note.id === target.annotationId);
      if (!annotation) throw new Error("The annotation changed. Refresh search results.");
      const page = target.page ?? annotation.page;
      if (page) { if (page < 1 || page > this.pageCount) throw new Error("The evidence page is no longer available. Refresh search results."); await this.gotoPage(page); await this.renderPage(page); }
      this.selectPane("annotations"); this.setSidebarOpen(true); this.annotationInspector.select(target.annotationId); return;
    }
    if (target.query) {
      this.searchInput.value = target.query;this.selectPane("search");this.setSidebarOpen(true);this.searchInput.focus();
      await this.searchPdf(target.query, true);
      if (this.searchResults[0] && !this.destroyed) await this.gotoPage(this.searchResults[0].page);
    }
  }
  private async searchPdf(term: string, wordBoundary = false) {
    const sequence = ++this.searchSequence;
    if (!this.document || !term) { this.searchResults = []; this.renderSearchResults(); return; }
    this.setStatus(i18next.t("reader:status.searching", { term }));
    const results: Array<{page:number;count:number}> = [];
    try {
      for (let page = 1; page <= this.pageCount; page++) {
        const text = await this.pageText(page);
        if (this.destroyed || sequence !== this.searchSequence) return;
        const count = findTextRanges(text, term, wordBoundary).length;
        if (count) results.push({page,count});
      }
    } catch (error) { if (!this.destroyed && sequence === this.searchSequence) this.setStatus(i18next.t("reader:status.searchUnavailable", { error: String(error) })); return; }
    if (this.destroyed || sequence !== this.searchSequence) return;
    this.searchResults = results; this.renderSearchResults(); this.selectPane("search");
    this.setStatus(results.length ? i18next.t("reader:status.pagesMatch", { pages: results.length.toLocaleString() }) : i18next.t("reader:status.searchLocated"));
  }

  private renderSearchResults() {
    const output = this.searchPane.querySelector("[data-output=search-results]")!;
    output.replaceChildren();
    if (!this.searchResults.length) {
      output.innerHTML = `<div class="reader-empty">${i18next.t("reader:empty.noMatches")}</div>`;
      return;
    }
    for (const result of this.searchResults) {
      const button = document.createElement("button");
      button.type = "button";
      button.innerHTML = `<strong>${escapeHtml(i18next.t("reader:list.page", { page: result.page.toLocaleString() }))}</strong><small>${escapeHtml(i18next.t("reader:list.matchCount", { count: result.count }))}</small>`;
      button.addEventListener("click", () => void this.gotoPage(result.page));
      output.append(button);
    }
  }

  private selectPane(name: string, emit = true) {
    const pane = name as ReaderPane;
    this.activePane = pane;
    this.root.querySelectorAll<HTMLButtonElement>(".reader-rail-button").forEach((button) => {
      button.classList.toggle("active", button.dataset.pane === name);
    });
    this.outlinePane.hidden = name !== "outline";
    this.thumbnailsPane.hidden = name !== "thumbnails";
    this.annotationPane.hidden = name !== "annotations";
    this.infoPane.hidden = name !== "info";
    this.tagsPane.hidden = name !== "tags";
    this.searchPane.hidden = name !== "search";
    this.syncThumbnails();
    if (emit) this.emitViewportChange();
  }

  toggleSidebar() {
    this.setSidebarOpen(!this.sidebarOpen);
  }

  private setSidebarOpen(open: boolean, persist = true) {
    this.sidebarOpen = open;
    this.syncThumbnails();
    this.root.classList.toggle("sidebar-closed", !open);
    if (persist) {
      window.localStorage.setItem(READER_SIDEBAR_OPEN_KEY, open ? "1" : "0");
    }
    this.emitViewportChange();
    window.setTimeout(() => this.refreshAfterResize(), 170);
  }

  private refreshAfterResize() {
    // A queued refit would discard the wheel preview. Its commit will lay out
    // the pages at the requested zoom using the latest container dimensions.
    if (this.destroyed || this.readingEnabled || this.interactiveZoom) return;
    if (this.fitMode === "custom") this.scheduleScrollRefresh();
    else void this.refit();
  }

  // Mobile immersive mode: the chrome (top toolbar + bottom control bar) is
  // shown only while this class is present. Purely presentational on desktop.
  private setChromeVisible(visible: boolean) {
    this.chromeVisible = visible;
    this.root.classList.toggle("chrome-visible", visible);
  }

  private async destinationPage(destination: any): Promise<number> {
    if (!this.document) return 1;
    try {
      const explicit = typeof destination === "string"
        ? await this.document.getDestination(destination)
        : destination;
      const reference = explicit?.[0];
      if (!reference) return 1;
      return (await this.document.getPageIndex(reference)) + 1;
    } catch {
      return 1;
    }
  }

  private async gotoReference(page: number, pdfY?: number) {
    const target = Math.min(Math.max(1, Math.floor(page || 1)), this.pageCount);
    this.programmaticScrollUntil = Date.now() + 600;
    if (this.readingEnabled) {
      this.readingView?.gotoPage(target, pdfY);
      this.setCurrentPage(target, true);
      return;
    }
    const view = this.pageViews.get(target);
    if (view?.wrapper) {
      let yOffset = 0;
      if (pdfY !== undefined && this.document) {
        try {
          let viewport = view.viewport;
          if (!viewport) {
            const proxy = await this.document.getPage(target);
            if (this.destroyed) return;
            viewport = proxy.getViewport({ scale: this.zoom, rotation: (proxy.rotate + this.rotation) % 360 });
          }
          const [, vy] = viewport.convertToViewportPoint(viewport.viewBox[0], pdfY);
          if (Number.isFinite(vy)) {
            yOffset = Math.max(0, Math.min(view.wrapper.offsetHeight, vy));
          }
        } catch {
          yOffset = 0;
        }
      }
      this.pageArea.scrollTo({ top: Math.max(0, view.wrapper.offsetTop + yOffset - 48), behavior: "smooth" });
    }
    this.setCurrentPage(target, true);
    void this.renderPage(target);
  }

  private async gotoPage(page: number) {
    const target = Math.min(Math.max(1, Math.floor(page || 1)), this.pageCount);
    // Scrolling triggered by our own navigation must not collapse the
    // just-opened mobile control bars.
    this.programmaticScrollUntil = Date.now() + 600;
    if (this.readingEnabled) {
      this.readingView?.gotoPage(target);
      this.setCurrentPage(target, true);
      return;
    }
    const wrapper = this.pageViews.get(target)?.wrapper;
    if (wrapper) {
      this.pageArea.scrollTo({ top: Math.max(0, wrapper.offsetTop - 12), behavior: "smooth" });
    }
    this.setCurrentPage(target, true);
    void this.renderPage(target);
  }

  private setCurrentPage(page: number, updateInput = true, instant = false) {
    this.currentPage = page;
    if (updateInput) this.pageNumberInput.value = String(page);
    this.pageSlider.value = String(page);
    this.mobilePageLabel.textContent = `${page.toLocaleString()} / ${this.pageCount.toLocaleString()}`;
    this.thumbnailsPane
      .querySelectorAll<HTMLButtonElement>(".reader-thumbnail")
      .forEach((button) => {
        button.classList.toggle("active", Number(button.dataset.page) === page);
        if (Number(button.dataset.page) === page && this.sidebarOpen && !this.thumbnailsPane.hidden) {
          button.scrollIntoView({ block: "nearest", behavior: instant ? "auto" : "smooth" });
        }
      });
  }

  private updateCurrentFromScroll(force = false) {
    if (!this.pageCount) return;
    const center = this.pageArea.scrollTop + this.pageArea.clientHeight / 2;
    let current = 1;
    for (let page = 1; page <= this.pageCount; page += 1) {
      const view = this.pageViews.get(page);
      if (!view) continue;
      if (view.wrapper.offsetTop <= center) current = page;
      if (view.wrapper.offsetTop + view.wrapper.offsetHeight > center) break;
    }
    if (force || current !== this.currentPage) this.setCurrentPage(current, true, force);
  }

  private async setZoom(
    zoom: number,
    options: { anchor?: { x: number; y: number } | null; debounceMs?: number } = {},
  ) {
    if (this.readingEnabled) {
      this.changeReadingAppearance({ fontSize: this.readingAppearance.fontSize + (zoom > this.zoom ? 1 : -1) });
      return;
    }
    if (this.interactiveZoom) {
      this.commitInteractiveZoom();
    }
    const oldScrollWidth = Math.max(1, this.pageArea.scrollWidth);
    const oldScrollHeight = Math.max(1, this.pageArea.scrollHeight);
    const oldScrollLeft = this.pageArea.scrollLeft;
    const oldScrollTop = this.pageArea.scrollTop;
    const pointer = options.anchor ?? {
      x: this.pageArea.clientWidth / 2,
      y: this.pageArea.clientHeight / 2,
    };
    const preserveScroll = this.lastLayoutZoom > 0 ? {
      focusRatioX: (oldScrollLeft + pointer.x) / oldScrollWidth,
      focusRatioY: (oldScrollTop + pointer.y) / oldScrollHeight,
      pointer,
    } : undefined;

    this.fitMode = "custom";
    this.updateFitButtons();
    this.zoom = Math.min(Math.max(zoom, 0.2), 6);
    this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
    await this.relayout(undefined, {
      debounceMs: options.debounceMs ?? BUTTON_ZOOM_DEBOUNCE_MS,
      preserveScroll,
    });
  }

  private updateFitButtons() {
    for (const mode of ["width", "page"] as const) {
      this.root.querySelector(`[data-action="fit-${mode}"]`)
        ?.setAttribute("aria-pressed", String(this.fitMode === mode));
    }
  }

  private async ensurePageInfos(): Promise<boolean> {
    if (!this.document || this.destroyed) return false;
    if (this.pageCount > 0 && this.pageInfos.size === this.pageCount) return true;
    if (!this.pageInfosPromise) {
      const pdfDocument = this.document;
      const total = this.pageCount;
      this.pageInfosPromise = (async () => {
        const batchSize = 16;
        for (let start = 1; start <= total; start += batchSize) {
          if (this.destroyed || this.document !== pdfDocument) return;
          const end = Math.min(total, start + batchSize - 1);
          const batch = await Promise.all(
            Array.from({ length: end - start + 1 }, async (_, offset) => {
              const page = start + offset;
              const proxy = await pdfDocument.getPage(page);
              const baseViewport = proxy.getViewport({ scale: 1, rotation: proxy.rotate });
              return [page, baseViewport] as const;
            }),
          );
          if (this.destroyed || this.document !== pdfDocument) return;
          for (const [page, baseViewport] of batch) {
            this.pageInfos.set(page, {
              width: baseViewport.width,
              height: baseViewport.height,
              baseViewport,
            });
          }
        }
      })().finally(() => {
        if (this.document === pdfDocument) this.pageInfosPromise = null;
      });
    }
    await this.pageInfosPromise;
    return !this.destroyed && this.pageInfos.size === this.pageCount;
  }

  private async refit(restoreViewport?: PdfViewportState) {
    this.updateFitButtons();
    if (!this.document || this.destroyed || this.readingEnabled) return;
    if (this.interactiveZoom) this.clearInteractiveZoomPreview();
    if (!(await this.ensurePageInfos())) return;
    if (this.fitMode !== "custom") {
      const firstInfo = this.pageInfos.get(1);
      if (firstInfo) {
        const base = firstInfo.baseViewport.clone({
          scale: 1,
          rotation: (firstInfo.baseViewport.rotation + this.rotation) % 360,
        });
        const pagesStyle = getComputedStyle(this.pages);
        const horizontalPadding = parseFloat(pagesStyle.paddingLeft) + parseFloat(pagesStyle.paddingRight);
        const availableWidth = Math.max(1, this.pageArea.clientWidth - horizontalPadding);
        const availableHeight = Math.max(180, this.pageArea.clientHeight - 72);
        this.zoom = this.fitMode === "page"
          ? Math.min(availableWidth / base.width, availableHeight / base.height)
          : availableWidth / base.width;
      }
    }
    this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
    if (
      !restoreViewport
      && this.lastLayoutRotation === this.rotation
      && Math.abs(this.lastLayoutZoom - this.zoom) < 1e-4
    ) {
      this.scheduleScrollRefresh();
      return;
    }
    await this.relayout(restoreViewport, { debounceMs: 0 });
  }

  private pageHasNoteIndicators(page: number): boolean {
    for (const annotation of this.annotations) {
      if (Number(annotation.page) === page && annotation.kind === "highlight" && annotation.comment) {
        return true;
      }
    }
    return false;
  }

  private syncTextLayerScale(view: PageView) {
    if (!view.textRendered || view.textRotation !== this.rotation || !view.viewport) return;
    if (view.textScaleZoom !== this.zoom) {
      view.text.style.setProperty("--total-scale-factor", String(view.viewport.scale * view.viewport.userUnit));
      view.textLayer?.update({ viewport: view.viewport });
      view.textScaleZoom = this.zoom;
    }
    if (view.text.hidden) view.text.hidden = false;
  }

  private baseOutputScaleFor(viewport: PageViewport, maxPixels = MAX_BASE_CANVAS_PIXELS): { scale: number; capped: boolean } {
    const desired = Math.min(window.devicePixelRatio || 1, 2);
    const fullPixels = viewport.width * viewport.height * desired * desired;
    if (fullPixels <= maxPixels) {
      return { scale: desired, capped: false };
    }
    return {
      scale: desired * Math.sqrt(maxPixels / fullPixels),
      capped: true,
    };
  }

  private async relayout(
    restoreViewport?: PdfViewportState,
    options: {
      debounceMs?: number;
      preserveScroll?: { focusRatioX: number; focusRatioY: number; pointer: { x: number; y: number } };
      pageAnchor?: { page: number; u: number; v: number; clientX: number; clientY: number };
    } = {},
  ) {
    if (!this.document || this.destroyed) return;
    const layoutGeneration = ++this.layoutGeneration;
    if (this.pageInfos.size < this.pageCount) {
      this.setStatus(i18next.t("reader:status.rendering"));
      if (!(await this.ensurePageInfos()) || layoutGeneration !== this.layoutGeneration) return;
    }

    const rotationChanged = this.lastLayoutRotation !== this.rotation;
    const oldZoom = this.lastLayoutZoom;
    this.lastLayoutRotation = this.rotation;
    this.lastLayoutZoom = this.zoom;

    this.hideSelectionPopup();
    if (rotationChanged) {
      this.textSelection.clear();
      this.citationController.clearPages();
      this.clearOwnedSelection();
    } else if (oldZoom > 0 && oldZoom !== this.zoom) {
      this.citationController.rescalePages(this.zoom / oldZoom);
    }

    for (const [page, view] of this.pageViews) {
      const info = this.pageInfos.get(page);
      if (!info) continue;
      const viewport = info.baseViewport.clone({
        scale: this.zoom,
        rotation: (info.baseViewport.rotation + this.rotation) % 360,
      });
      view.viewport = viewport;
      view.wrapper.style.width = `${viewport.width}px`;
      view.wrapper.style.height = `${viewport.height}px`;
      view.canvas.style.width = `${viewport.width}px`;
      view.canvas.style.height = `${viewport.height}px`;

      const { scale: targetBaseScale, capped } = this.baseOutputScaleFor(viewport);
      if (rotationChanged) {
        this.cancelAllTasks(view);
        this.clearTile(view);
        view.canvas.width = 0;
        view.canvas.height = 0;
        view.hasBitmap = false;
        view.renderedZoom = 0;
        view.renderedRotation = -1;
        view.renderedBaseScale = 0;
        delete view.wrapper.dataset.hasBitmap;
        view.text.replaceChildren();
        view.text.hidden = false;
        view.textRendered = false;
        view.textLayer = null;
        view.textRotation = -1;
        view.textScaleZoom = 0;
        view.text.style.width = `${viewport.width}px`;
        view.text.style.height = `${viewport.height}px`;
        view.baseDirty = true;
        view.tileDirty = capped;
        if (view.markup) this.renderPageMarkup(page);
        if (this.annotations.some(annotation => Number(annotation.page) === page)) {
          this.renderPageAnnotations(page, view);
        }
      } else {
        this.cancelCanvasTasks(view);
        if (view.textRendered && view.textRotation === this.rotation) {
          if (Math.abs(page - this.currentPage) <= 2) {
            this.syncTextLayerScale(view);
          } else if (view.textScaleZoom !== this.zoom) {
            // Defer style recalc on far off-screen pages and keep them from
            // overflowing the resized wrapper until scrolled near the viewport.
            view.text.hidden = true;
          }
        } else if (!view.textTask) {
          view.text.style.width = `${viewport.width}px`;
          view.text.style.height = `${viewport.height}px`;
        }
        if (view.markup) {
          const sideways = this.rotation % 180 !== 0;
          view.markup.style.width = `${sideways ? viewport.height : viewport.width}px`;
          view.markup.style.height = `${sideways ? viewport.width : viewport.height}px`;
        }
        if (this.pageHasNoteIndicators(page)) {
          this.renderPageAnnotations(page, view);
        }
        if (view.tile && !view.tileCanvas.hidden && view.tile.rotation === this.rotation) {
          const ratio = this.zoom / view.tile.zoom;
          view.tileCanvas.style.left = `${view.tile.left * ratio}px`;
          view.tileCanvas.style.top = `${view.tile.top * ratio}px`;
          view.tileCanvas.style.width = `${view.tile.width * ratio}px`;
          view.tileCanvas.style.height = `${view.tile.height * ratio}px`;
        } else {
          this.clearTile(view);
        }
        if (capped && view.hasBitmap && view.renderedRotation === this.rotation) {
          // Keep the existing base bitmap as a fast pan backing store and let
          // the high-DPI viewport tile provide crisp pixels in a single pass.
          view.baseDirty = false;
          view.tileDirty = true;
        } else {
          const targetW = Math.max(1, Math.floor(viewport.width * targetBaseScale));
          const targetH = Math.max(1, Math.floor(viewport.height * targetBaseScale));
          view.baseDirty = !view.hasBitmap
            || view.renderedRotation !== this.rotation
            || view.canvas.width < targetW * 0.98
            || view.canvas.width > targetW * 1.8
            || view.canvas.height < targetH * 0.98
            || view.canvas.height > targetH * 1.8;
          view.tileDirty = capped;
          if (!view.baseDirty && !capped) {
            this.clearTile(view);
          }
        }
      }
    }

    if (restoreViewport) {
      const maxTop = Math.max(0, this.pageArea.scrollHeight - this.pageArea.clientHeight);
      const maxLeft = Math.max(0, this.pageArea.scrollWidth - this.pageArea.clientWidth);
      this.programmaticScrollUntil = Date.now() + 600;
      this.pageArea.scrollTop = Math.min(Math.max(0, restoreViewport.scrollTop), maxTop);
      this.pageArea.scrollLeft = Math.min(Math.max(0, restoreViewport.scrollLeft), maxLeft);
    } else if (options.pageAnchor) {
      const { page, u, v, clientX, clientY } = options.pageAnchor;
      const anchorView = this.pageViews.get(page);
      if (anchorView) {
        const afterRect = anchorView.wrapper.getBoundingClientRect();
        this.pageArea.scrollLeft += afterRect.left + u * afterRect.width - clientX;
        this.pageArea.scrollTop += afterRect.top + v * afterRect.height - clientY;
      }
    } else if (options.preserveScroll) {
      const { focusRatioX, focusRatioY, pointer } = options.preserveScroll;
      const newScrollWidth = Math.max(1, this.pageArea.scrollWidth);
      const newScrollHeight = Math.max(1, this.pageArea.scrollHeight);
      this.pageArea.scrollLeft = focusRatioX * newScrollWidth - pointer.x;
      this.pageArea.scrollTop = focusRatioY * newScrollHeight - pointer.y;
    }

    // Update TextLayer CSS scale only for visible/nearby pages so far-away
    // pages don't trigger style recalculation on thousands of off-screen spans.
    const area = this.pageArea.getBoundingClientRect();
    for (const view of this.pageViews.values()) {
      const rect = view.wrapper.getBoundingClientRect();
      const visible = rect.bottom > area.top && rect.top < area.bottom
        && rect.right > area.left && rect.left < area.right;
      if (rect.bottom >= area.top - 1000 && rect.top <= area.bottom + 1000) {
        this.syncTextLayerScale(view);
      }
      this.syncWrapperRenderingClass(view, visible);
    }

    this.restoringViewport = false;
    this.updateCurrentFromScroll(Boolean(restoreViewport));
    this.emitViewportChange();

    const debounceMs = options.debounceMs ?? 0;
    if (debounceMs > 0) {
      this.scheduleZoomRender(debounceMs);
    } else {
      if (this.zoomRenderTimer !== null) {
        window.clearTimeout(this.zoomRenderTimer);
        this.zoomRenderTimer = null;
      }
      this.requestRenderQueue();
    }
  }

  private clearScheduledTimers() {
    this.clearInteractiveZoomPreview();
    if (this.zoomRenderTimer !== null) {
      window.clearTimeout(this.zoomRenderTimer);
      this.zoomRenderTimer = null;
    }
    if (this.scrollRefreshTimer !== null) {
      window.clearTimeout(this.scrollRefreshTimer);
      this.scrollRefreshTimer = null;
    }
  }

  private scheduleZoomRender(delayMs: number) {
    if (this.zoomRenderTimer !== null) window.clearTimeout(this.zoomRenderTimer);
    this.zoomRenderTimer = window.setTimeout(() => {
      this.zoomRenderTimer = null;
      if (!this.destroyed && !this.readingEnabled) {
        this.requestRenderQueue();
      }
    }, delayMs);
  }

  private scheduleScrollRefresh() {
    if (this.destroyed || this.readingEnabled) return;
    if (this.scrollRefreshTimer !== null) window.clearTimeout(this.scrollRefreshTimer);
    this.scrollRefreshTimer = window.setTimeout(() => {
      this.scrollRefreshTimer = null;
      if (this.destroyed || this.readingEnabled || this.interactiveZoom) return;
      this.evictOffscreenTiles();
      const area = this.pageArea.getBoundingClientRect();
      for (const view of this.pageViews.values()) {
        if (!view.viewport) continue;
        const rect = view.wrapper.getBoundingClientRect();
        if (rect.bottom >= area.top - 1000 && rect.top <= area.bottom + 1000) {
          this.syncTextLayerScale(view);
        }
        const visible = rect.bottom > area.top && rect.top < area.bottom
          && rect.right > area.left && rect.left < area.right;
        if (!visible) continue;
        if (this.baseOutputScaleFor(view.viewport).capped && !this.tileCoversVisibleRect(view)) {
          view.tileDirty = true;
          this.syncWrapperRenderingClass(view, true);
        }
      }
      if (this.zoomRenderTimer === null) {
        this.requestRenderQueue();
      }
    }, SCROLL_REFRESH_DEBOUNCE_MS);
  }

  private isPageNearViewport(view: PageView, marginPx: number): boolean {
    const area = this.pageArea.getBoundingClientRect();
    const rect = view.wrapper.getBoundingClientRect();
    return rect.bottom >= area.top - marginPx
      && rect.top <= area.bottom + marginPx
      && rect.right >= area.left - marginPx
      && rect.left <= area.right + marginPx;
  }

  private syncWrapperRenderingClass(view: PageView, inViewport?: boolean) {
    const visible = inViewport ?? this.isPageNearViewport(view, 0);
    const needsWork = !view.hasBitmap
      || !view.textRendered
      || (visible && (view.baseDirty || view.tileDirty));
    view.wrapper.classList.toggle("rendering", needsWork);
  }

  private clearTile(view: PageView) {
    view.tileGeneration += 1;
    view.tileTask?.cancel();
    view.tileTask = null;
    view.tile = null;
    view.tileCanvas.hidden = true;
    view.tileCanvas.width = 0;
    view.tileCanvas.height = 0;
  }

  private cancelCanvasTasks(view: PageView) {
    view.generation += 1;
    view.task?.cancel();
    view.task = null;
    if (!view.textRendered && view.textTask) {
      view.textTask.cancel();
      view.textTask = null;
    }
    view.tileGeneration += 1;
    view.tileTask?.cancel();
    view.tileTask = null;
    view.rendering = false;
  }

  private cancelAllTasks(view: PageView) {
    this.cancelCanvasTasks(view);
    view.textTask?.cancel();
    view.textTask = null;
    view.renderPromise = null;
  }

  private evictOffscreenTiles() {
    const area = this.pageArea.getBoundingClientRect();
    for (const view of this.pageViews.values()) {
      if (!view.tile && view.tileCanvas.hidden) continue;
      const rect = view.wrapper.getBoundingClientRect();
      const near = rect.bottom >= area.top - 50
        && rect.top <= area.bottom + 50
        && rect.right >= area.left - 50
        && rect.left <= area.right + 50;
      if (!near) {
        this.clearTile(view);
      }
    }
  }

  private evictDistantBaseCanvases() {
    const area = this.pageArea.getBoundingClientRect();
    const centerY = (area.top + area.bottom) / 2;
    const cached: Array<{ page: number; view: PageView; distance: number }> = [];
    for (const [page, view] of this.pageViews) {
      if (!view.hasBitmap || view.rendering) continue;
      const rect = view.wrapper.getBoundingClientRect();
      const distance = Math.abs((rect.top + rect.bottom) / 2 - centerY);
      cached.push({ page, view, distance });
    }
    if (cached.length <= MAX_CACHED_BASE_PAGES) return;
    cached.sort((a, b) => b.distance - a.distance);
    let remaining = cached.length;
    for (const entry of cached) {
      if (remaining <= MAX_CACHED_BASE_PAGES) break;
      if (entry.distance < 3000 || Math.abs(entry.page - this.currentPage) <= 6) continue;
      this.cancelCanvasTasks(entry.view);
      this.clearTile(entry.view);
      entry.view.canvas.width = 0;
      entry.view.canvas.height = 0;
      entry.view.hasBitmap = false;
      entry.view.renderedZoom = 0;
      entry.view.renderedRotation = -1;
      entry.view.renderedBaseScale = 0;
      entry.view.baseDirty = true;
      delete entry.view.wrapper.dataset.hasBitmap;
      this.syncWrapperRenderingClass(entry.view, false);
      remaining -= 1;
    }
  }

  private requestRenderQueue() {
    if (this.paused || this.destroyed || this.readingEnabled) return;
    if (this.renderQueueRunning) {
      this.renderQueuePending = true;
      return;
    }
    void this.pumpRenderQueue();
  }

  private canPump() {
    return !this.paused && !this.destroyed && !this.readingEnabled && this.zoomRenderTimer === null;
  }

  private async pumpRenderQueue() {
    if (this.renderQueueRunning) return;
    this.renderQueueRunning = true;
    const failed = new Set<PageView>();
    try {
      do {
        this.renderQueuePending = false;
        while (this.canPump()) {
          this.evictOffscreenTiles();
          const job = this.pickNextRenderJob(failed);
          if (!job) break;
          if (job.kind === "tile") {
            await this.renderPageTile(job.page);
          } else {
            const view = this.pageViews.get(job.page)!;
            const generation = view.generation;
            await this.renderPageBaseAndText(job.page);
            // A rejected render leaves the same job dirty. Do not immediately
            // retry it forever and starve input or other visible pages.
            if (view.generation === generation && (view.baseDirty || !view.textRendered)) failed.add(view);
          }
        }
        if (this.canPump()) {
          this.evictDistantBaseCanvases();
        }
      } while (this.renderQueuePending && this.canPump());
    } finally {
      this.renderQueueRunning = false;
      this.syncThumbnails();
    }
  }

  private pickNextRenderJob(failed: Set<PageView>): { page: number; kind: "tile" | "base" } | null {
    const area = this.pageArea.getBoundingClientRect();
    const centerY = (area.top + area.bottom) / 2;
    let bestVisibleTile: { page: number; distance: number } | null = null;
    let bestVisibleBase: { page: number; distance: number } | null = null;
    let bestBufferBase: { page: number; distance: number } | null = null;

    for (const [page, view] of this.pageViews) {
      if (!view.viewport || failed.has(view)) continue;
      const rect = view.wrapper.getBoundingClientRect();
      const visible = rect.bottom > area.top && rect.top < area.bottom
        && rect.right > area.left && rect.left < area.right;
      const distance = Math.abs((rect.top + rect.bottom) / 2 - centerY);

      if (visible) {
        if (view.hasBitmap && view.tileDirty) {
          if (!bestVisibleTile || distance < bestVisibleTile.distance) {
            bestVisibleTile = { page, distance };
          }
        }
        if (view.baseDirty || !view.textRendered) {
          if (!bestVisibleBase || distance < bestVisibleBase.distance) {
            bestVisibleBase = { page, distance };
          }
        }
        continue;
      }

      const buffered = rect.bottom >= area.top - 600 && rect.top <= area.bottom + 600
        && rect.right >= area.left - 300 && rect.left <= area.right + 300;
      if (buffered && (view.baseDirty || !view.textRendered)) {
        if (!bestBufferBase || distance < bestBufferBase.distance) {
          bestBufferBase = { page, distance };
        }
      }
    }

    if (bestVisibleTile) return { page: bestVisibleTile.page, kind: "tile" };
    if (bestVisibleBase) return { page: bestVisibleBase.page, kind: "base" };
    if (bestBufferBase) return { page: bestBufferBase.page, kind: "base" };
    return null;
  }

  private loadPageMarkup() {
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(this.pageMarkupPrefix)) continue;
        const page = Number(key.slice(this.pageMarkupPrefix.length));
        if (!Number.isInteger(page) || page < 1 || page > this.pageCount) continue;
        try {
          const saved = JSON.parse(localStorage.getItem(key) ?? "null") as { size: ImageSize; marks: Mark[] } | null;
          if (!saved || !Array.isArray(saved.marks) || !saved.marks.length ||
            ![saved.size?.width, saved.size?.height].every(value => Number.isInteger(value) && value > 0 && value <= 1600)) continue;
          this.pageMarkup.set(page, { size: saved.size, history: { before: [], marks: saved.marks, after: [] } });
        } catch {
          // A damaged page record should not block the remaining pages.
        }
      }
    } catch {
      toast.error(i18next.t("reader:pageMarkup.loadFailed"));
    }
  }

  private savePageMarkup(page: number, size: ImageSize, marks: Mark[]) {
    const key = this.pageMarkupPrefix + page;
    try {
      if (marks.length) localStorage.setItem(key, JSON.stringify({ size, marks }));
      else localStorage.removeItem(key);
    } catch {
      toast.error(i18next.t("reader:pageMarkup.saveFailed"));
    }
  }

  private async editPageMarkup(page = this.currentPage, noteIndex?: number) {
    if (!this.document || this.destroyed || this.readingEnabled || this.readingLoading
      || this.openingPageMarkup || this.closePageMarkup) return;
    const returnFocus = this.root.ownerDocument.activeElement;
    this.openingPageMarkup = true;
    try {
      const proxy = await this.document.getPage(page);
      if (this.destroyed) return;
      // Use the PDF's native orientation so reopening the editor keeps the
      // same drawing coordinates at any reader zoom or rotation.
      const base = proxy.getViewport({ scale: 1 });
      const viewport = proxy.getViewport({ scale: 1600 / Math.max(base.width, base.height) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const size = { width: canvas.width, height: canvas.height };
      await proxy.render({
        canvas, viewport,
        transform: [size.width / viewport.width, 0, 0, size.height / viewport.height, 0, 0],
      }).promise;
      if (this.destroyed) return;
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(value => value ? resolve(value) : reject(new Error("PNG encoding failed")), "image/png");
      });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (this.destroyed || this.readingEnabled || this.readingLoading) return;

      const initialHistory = this.pageMarkup.get(page)?.history;
      const dispose = openPdfPageMarkupDialog({
        bytes, page, title: this.title, history: initialHistory, noteIndex,
        onCollect: this.workspace.onCollectMarkup,
        location: this.articleId === null
          ? { uri: this.workspace.markupSource ?? this.title }
          : { uri: `bib:${this.articleId}`, articleId: this.articleId, attachmentKey: this.attachmentKey,
              contentHash: this.workspace.expectedHash },
        onChange: history => {
          if (history === initialHistory || (!initialHistory && !history.marks.length
            && !history.before.length && !history.after.length)) return;
          if (history.marks.length || history.before.length || history.after.length) {
            this.pageMarkup.set(page, { history, size });
          } else {
            this.pageMarkup.delete(page);
          }
          this.savePageMarkup(page, size, history.marks);
          this.renderPageMarkup(page);
        },
        onClose: () => {
          this.closePageMarkup?.();
          if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
        },
      });
      this.closePageMarkup = () => {
        this.closePageMarkup = null;
        dispose();
      };
    } catch (error) {
      if (!this.destroyed) toast.error(i18next.t("reader:status.renderFailed", { error: String(error) }));
    } finally {
      this.openingPageMarkup = false;
    }
  }

  private renderPageMarkup(page: number) {
    const view = this.pageViews.get(page);
    if (!view?.viewport) return;
    const markup = this.pageMarkup.get(page);
    if (!markup?.history.marks.length) {
      view.markup?.remove();
      view.markup = undefined;
      return;
    }
    const { size, history } = markup;
    if (!view.markup) {
      view.markup = document.createElement("div");
      view.markup.className = "reader-page-markup-layer";
      view.wrapper.append(view.markup);
    }
    const { viewport } = view;
    const sideways = this.rotation % 180 !== 0;
    view.markup.style.width = `${sideways ? viewport.height : viewport.width}px`;
    view.markup.style.height = `${sideways ? viewport.width : viewport.height}px`;
    view.markup.style.transform = `translate(-50%, -50%) rotate(${this.rotation}deg)`;
    const canvas = view.markup.querySelector("canvas") ?? document.createElement("canvas");
    canvas.className = "reader-page-markup";
    canvas.setAttribute("aria-hidden", "true");
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    drawMarks(ctx, history.marks, size);
    view.markup.replaceChildren(canvas);
    // Only the badge intercepts clicks. The box interior stays available
    // to the PDF text layer, including after a reader rotation.
    for (const [index, mark] of history.marks.entries()) {
      if (mark.kind !== "note") continue;
      const { x, y, radius } = pinCenter(mark, size);
      const button = document.createElement("button");
      button.type = "button";
      button.title = `${i18next.t("acp:image.noteNumber", { number: mark.number })} · ${mark.text}`;
      button.setAttribute("aria-label", button.title);
      button.style.left = `${x / size.width * 100}%`;
      button.style.top = `${y / size.height * 100}%`;
      button.style.width = `${radius * 200 / size.width}%`;
      button.addEventListener("click", () => void this.editPageMarkup(page, index));
      view.markup.append(button);
    }
    view.markup.hidden = false;
  }

  private computeTileSpec(view: PageView): {
    left: number;
    top: number;
    width: number;
    height: number;
    outputScale: number;
  } | null {
    if (!view.viewport) return null;
    const { scale: baseScale, capped } = this.baseOutputScaleFor(view.viewport);
    if (!capped) return null;
    const area = this.pageArea.getBoundingClientRect();
    const rect = view.wrapper.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const visLeft = Math.max(0, area.left - rect.left);
    const visTop = Math.max(0, area.top - rect.top);
    const visRight = Math.min(view.viewport.width, area.right - rect.left);
    const visBottom = Math.min(view.viewport.height, area.bottom - rect.top);
    if (visRight <= visLeft + 1 || visBottom <= visTop + 1) return null;

    const tileLeft = Math.floor(Math.max(0, visLeft - TILE_OVERSCAN_PX));
    const tileTop = Math.floor(Math.max(0, visTop - TILE_OVERSCAN_PX));
    const tileRight = Math.ceil(Math.min(view.viewport.width, visRight + TILE_OVERSCAN_PX));
    const tileBottom = Math.ceil(Math.min(view.viewport.height, visBottom + TILE_OVERSCAN_PX));
    const width = Math.max(1, tileRight - tileLeft);
    const height = Math.max(1, tileBottom - tileTop);

    const desired = Math.min(window.devicePixelRatio || 1, 2);
    const rawPixels = width * height * desired * desired;
    const outputScale = rawPixels > MAX_TILE_CANVAS_PIXELS
      ? desired * Math.sqrt(MAX_TILE_CANVAS_PIXELS / rawPixels)
      : desired;
    const actualBaseScale = view.hasBitmap && !view.baseDirty
      ? view.canvas.width / Math.max(1, view.viewport.width)
      : baseScale;
    if (outputScale <= actualBaseScale * 1.05) return null;
    return { left: tileLeft, top: tileTop, width, height, outputScale };
  }

  private tileCoversVisibleRect(view: PageView): boolean {
    const tile = view.tile;
    if (!tile || view.tileCanvas.hidden || !view.viewport) return false;
    if (tile.rotation !== this.rotation || Math.abs(tile.zoom - this.zoom) > 1e-4) return false;
    const area = this.pageArea.getBoundingClientRect();
    const rect = view.wrapper.getBoundingClientRect();
    const visLeft = Math.max(0, area.left - rect.left);
    const visTop = Math.max(0, area.top - rect.top);
    const visRight = Math.min(view.viewport.width, area.right - rect.left);
    const visBottom = Math.min(view.viewport.height, area.bottom - rect.top);
    if (visRight <= visLeft || visBottom <= visTop) return false;
    return visLeft >= tile.left - 1
      && visTop >= tile.top - 1
      && visRight <= tile.left + tile.width + 1
      && visBottom <= tile.top + tile.height + 1;
  }

  private async renderPageTile(page: number): Promise<void> {
    const view = this.pageViews.get(page);
    const pdfDocument = this.document;
    if (this.paused || !pdfDocument || this.destroyed || !view || !view.viewport || !view.tileDirty) return;

    if (this.tileCoversVisibleRect(view)) {
      view.tileDirty = false;
      this.syncWrapperRenderingClass(view);
      return;
    }

    const spec = this.computeTileSpec(view);
    if (!spec) {
      view.tileDirty = false;
      if (!this.baseOutputScaleFor(view.viewport).capped) {
        this.clearTile(view);
      }
      this.syncWrapperRenderingClass(view);
      return;
    }

    const tileGeneration = ++view.tileGeneration;
    view.tileTask?.cancel();
    view.tileTask = null;

    let offscreen: HTMLCanvasElement | null = null;
    try {
      const proxy = await pdfDocument.getPage(page);
      if (this.paused || this.destroyed || view.tileGeneration !== tileGeneration || !view.viewport) return;
      const viewport = view.viewport;

      const tileCanvas = document.createElement("canvas");
      offscreen = tileCanvas;
      tileCanvas.className = "reader-page-tile";
      tileCanvas.setAttribute("aria-hidden", "true");
      tileCanvas.width = Math.max(1, Math.round(spec.width * spec.outputScale));
      tileCanvas.height = Math.max(1, Math.round(spec.height * spec.outputScale));
      const sx = tileCanvas.width / spec.width;
      const sy = tileCanvas.height / spec.height;

      const task = proxy.render({
        canvas: tileCanvas,
        viewport,
        transform: [sx, 0, 0, sy, -spec.left * sx, -spec.top * sy],
      });
      view.tileTask = task;
      await renderCooperatively(task);
      if (this.destroyed || view.tileGeneration !== tileGeneration) {
        tileCanvas.width = 0;
        tileCanvas.height = 0;
        return;
      }

      tileCanvas.style.left = `${spec.left}px`;
      tileCanvas.style.top = `${spec.top}px`;
      tileCanvas.style.width = `${spec.width}px`;
      tileCanvas.style.height = `${spec.height}px`;
      tileCanvas.hidden = false;
      const oldTile = view.tileCanvas;
      oldTile.replaceWith(tileCanvas);
      oldTile.width = 0;
      oldTile.height = 0;
      view.tileCanvas = tileCanvas;
      offscreen = null;
      view.tile = {
        left: spec.left,
        top: spec.top,
        width: spec.width,
        height: spec.height,
        zoom: this.zoom,
        rotation: this.rotation,
        outputScale: spec.outputScale,
      };
      view.tileDirty = false;
      this.syncWrapperRenderingClass(view);
    } catch (error) {
      if (offscreen) {
        offscreen.width = 0;
        offscreen.height = 0;
      }
      if (view.tileGeneration === tileGeneration && !this.destroyed
          && !["RenderingCancelledException", "AbortException"].includes((error as any)?.name)) {
        view.tileDirty = false;
        this.syncWrapperRenderingClass(view);
      }
    } finally {
      if (view.tileGeneration === tileGeneration) {
        view.tileTask = null;
      }
    }
  }

  private async renderPageBaseAndText(page: number): Promise<void> {
    const view = this.pageViews.get(page);
    const pdfDocument = this.document;
    if (this.paused || !pdfDocument || this.destroyed || !view || !view.viewport) return;
    if (!view.baseDirty && view.textRendered) {
      this.syncWrapperRenderingClass(view);
      return;
    }
    if (view.rendering && view.renderPromise) {
      await view.renderPromise;
      return;
    }

    const generation = view.generation;
    view.rendering = true;
    let offscreen: HTMLCanvasElement | null = null;
    const run = (async () => {
      try {
        const proxy = await pdfDocument.getPage(page);
        if (this.destroyed || view.generation !== generation || !view.viewport) return;
        const viewport = view.viewport;

        if (view.baseDirty) {
          const { capped } = this.baseOutputScaleFor(viewport);
          const { scale: baseOutputScale } = this.baseOutputScaleFor(
            viewport,
            capped ? MAX_FALLBACK_BASE_PIXELS : MAX_BASE_CANVAS_PIXELS,
          );
          const targetW = Math.max(1, Math.floor(viewport.width * baseOutputScale));
          const targetH = Math.max(1, Math.floor(viewport.height * baseOutputScale));

          const baseCanvas = document.createElement("canvas");
          offscreen = baseCanvas;
          baseCanvas.className = "reader-page-canvas";
          baseCanvas.width = targetW;
          baseCanvas.height = targetH;
          baseCanvas.style.width = `${viewport.width}px`;
          baseCanvas.style.height = `${viewport.height}px`;
          const scaleX = targetW / viewport.width;
          const scaleY = targetH / viewport.height;

          const task = proxy.render({
            canvas: baseCanvas,
            viewport,
            transform: [scaleX, 0, 0, scaleY, 0, 0],
          });
          view.task = task;
          await renderCooperatively(task);
          if (this.destroyed || view.generation !== generation) {
            baseCanvas.width = 0;
            baseCanvas.height = 0;
            return;
          }

          const oldCanvas = view.canvas;
          oldCanvas.replaceWith(baseCanvas);
          oldCanvas.width = 0;
          oldCanvas.height = 0;
          view.canvas = baseCanvas;
          offscreen = null;
          view.hasBitmap = true;
          view.wrapper.dataset.hasBitmap = "true";
          view.renderedZoom = this.zoom;
          view.renderedRotation = this.rotation;
          view.renderedBaseScale = baseOutputScale;
          view.baseDirty = false;
          if (!capped) {
            view.tileDirty = false;
            this.clearTile(view);
          } else if (!this.tileCoversVisibleRect(view)) {
            view.tileDirty = true;
          }
        }

        if (!view.textRendered || view.textRotation !== this.rotation) {
          view.textTask?.cancel();
          view.textTask = null;
          view.text.replaceChildren();
          view.text.style.setProperty("--total-scale-factor", String(viewport.scale * viewport.userUnit));
          const textContent = await proxy.getTextContent();
          if (this.destroyed || view.generation !== generation) return;
          // Match the language of PDF.js's measurement canvas. Inheriting the UI
          // language (zh-CN) can select a different generic font and stretch every line.
          view.text.lang = textContent.lang ?? "";
          const textLayer = new TextLayer({
            textContentSource: textContent,
            container: view.text,
            viewport,
          });
          view.textTask = textLayer;
          await textLayer.render();
          if (this.destroyed || view.generation !== generation) return;
          view.textLayer = textLayer;
          view.textRendered = true;
          view.textRotation = this.rotation;
          view.textScaleZoom = this.zoom;
          this.textSelection.register(view.text);
          this.renderPageAnnotations(page, view);
          this.renderPageMarkup(page);
          void this.citationController.indexRenderedPage(
            page,
            proxy,
            viewport,
            textContent.items,
            view.text,
            view.wrapper,
          );
        } else {
          this.renderPageAnnotations(page, view);
          this.renderPageMarkup(page);
        }

        this.syncWrapperRenderingClass(view);
        if (page === this.currentPage) {
          this.setStatus(i18next.t("reader:status.pageOf", { page: page.toLocaleString(), total: this.pageCount.toLocaleString() }));
        }
      } catch (error) {
        if (offscreen) {
          offscreen.width = 0;
          offscreen.height = 0;
        }
        if (view.generation === generation && !this.destroyed
            && !["RenderingCancelledException", "AbortException"].includes((error as any)?.name)) {
          this.setStatus(i18next.t("reader:status.renderFailed", { error: String(error) }));
        }
      } finally {
        if (view.generation === generation) {
          view.rendering = false;
          view.task = null;
          view.textTask = null;
          view.renderPromise = null;
        }
      }
    })();
    view.renderPromise = run;
    await run;
  }

  private async renderPage(page: number) {
    await this.renderPageBaseAndText(page);
    const view = this.pageViews.get(page);
    if (view?.tileDirty && this.isPageNearViewport(view, 0)) {
      await this.renderPageTile(page);
    }
  }


  private toolbarRevealCleanup: (() => void) | null = null;

  /** Reveal only over the toolbar's own bounds; keyboard focus also reveals it. */
  private setupToolbarAutoHide() {
    if (!window.matchMedia("(hover: hover)").matches) return;
    const toolbar = this.root.querySelector(".reader-toolbar");
    if (!toolbar) return;
    let hideTimer: number | null = null;
    const reveal = () => {
      if (hideTimer !== null) { window.clearTimeout(hideTimer); hideTimer = null; }
      toolbar.classList.add("reader-toolbar-revealed");
    };
    const scheduleHide = () => {
      if (hideTimer !== null) window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => {
        hideTimer = null;
        if (!toolbar.matches(":hover") && !toolbar.contains(document.activeElement)) {
          toolbar.classList.remove("reader-toolbar-revealed");
        }
      }, 260);
    };
    toolbar.addEventListener("pointerenter", reveal);
    toolbar.addEventListener("pointerleave", scheduleHide);
    toolbar.addEventListener("focusout", scheduleHide);
    this.toolbarRevealCleanup = () => {
      if (hideTimer !== null) window.clearTimeout(hideTimer);
      toolbar.classList.remove("reader-toolbar-revealed");
      toolbar.removeEventListener("pointerenter", reveal);
      toolbar.removeEventListener("pointerleave", scheduleHide);
      toolbar.removeEventListener("focusout", scheduleHide);
    };
  }

  destroy(notify = true) {
    this.workspace.onSelectionCapture?.(this.root, null);
    if (this.destroyed) return;
    this.saveReadingLocation();
    this.destroyed = true;
    releaseReaderSession(this.sessionToken);
    if (notify) this.workspace.onClosed?.();
    this.toolbarRevealCleanup?.();
    this.closePageMarkup?.();
    this.alertDialog.destroy();
    this.noteComposer.destroy();
    if (this.readingSaveTimer !== null) clearTimeout(this.readingSaveTimer);
    this.annotationInspector.destroy();
    this.citationController.destroy();
    this.readingView?.destroy();
    if (notify || this.root.contains(document.activeElement)) restoreReaderFocus(this.returnFocus);
    if (this.relayoutTimer !== null) window.clearTimeout(this.relayoutTimer);
    this.clearScheduledTimers();
    this.root.removeEventListener("wheel", this.handleWheelZoom);
    document.removeEventListener("keydown", this.handleToolEscape);
    document.removeEventListener("beforeinput", this.noteInput, true);
    document.removeEventListener("pointerdown", this.handlePointerType, true);
    document.removeEventListener("selectionchange", this.handleSelectionChange);
    if (this.selectionChangeTimer !== null) window.clearTimeout(this.selectionChangeTimer);
    this.textSelection.destroy();
    this.resizeObserver?.disconnect();
    this.rootResizeObserver?.disconnect();
    document.removeEventListener("visibilitychange", this.syncVisibility);
    this.visibilityObserver.disconnect();
    this.thumbnailQueue.clear();
    this.thumbnailTask?.cancel();
    this.pageObserver?.disconnect();
    this.thumbnailObserver?.disconnect();
    for (const view of this.pageViews.values()) {
      this.cancelAllTasks(view);
      this.clearTile(view);
      view.canvas.width = 0;
      view.canvas.height = 0;
      view.text.replaceChildren();
    }
    void this.documentTask?.destroy().catch(() => undefined);
    this.root.remove();
  }
}
