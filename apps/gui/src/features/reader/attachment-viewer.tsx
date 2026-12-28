/**
 * Attachment viewer: opens non-PDF attachments (images, tables, text files,
 * audio/video, arbitrary files) for a bibliography record.
 *
 * Same bridge pattern as `reader-opener.ts`: the workbench registers the
 * real opener (one editor tab per attachment); without one (feature mount
 * harnesses) the component is hosted directly by the caller.
 */
import type { ContextLocation } from "@/features/context";
import { ImageMarkupView } from "@/components/image-markup/image-markup-view";
import type { ImageViewportState } from "@/components/image-markup/use-image-zoom";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Download, File as FileIcon, Loader2, RotateCw, Table2 } from "lucide-react";
import { i18next } from "./i18n";
import "./attachment-viewer.css";
import { downloadBibAttachment, fetchBibFulltextRaw, openBibAttachmentPreview } from "@/gateway";
import { classifyAttachment, formatLabel, type ClassifiedAttachment } from "./attachment-kind";
import { parseXls, parseXlsx, type TableSheet } from "./tabular";
import { AttachmentTableGrid, type TableScrollState } from "./table-preview/attachment-table-grid";
import type { OfficeEditing } from "./office-viewer";
import { DelimitedFilePreview } from "./table-preview/delimited-file-preview";

const OfficeViewer = lazy(() => import("./office-viewer"));

export type SpreadsheetViewportState = {
  activeSheet: number;
  activeSheetName?: string;
  scrollBySheet: Record<number, TableScrollState>;
};

export type MediaViewportState = {
  currentTime: number;
  playbackRate: number;
  muted: boolean;
  volume: number;
};

export type TextScrollState = {
  top: number;
  left: number;
};

export type LoadedFileViewportRefs = {
  image?: MutableRefObject<ImageViewportState | null>;
  spreadsheet?: MutableRefObject<SpreadsheetViewportState | null>;
  media?: MutableRefObject<MediaViewportState | null>;
  text?: MutableRefObject<TextScrollState | null>;
};

const { t } = i18next;

export type AttachmentViewerSpec = {
  articleId: string;
  /** Tab title (usually the article title). */
  title: string;
  attachmentKey: string;
  expectedHash?: string | null;
  filename: string;
  contentType?: string | null;
  /** Stored format tag: "pdf" | "html" | "txt" | "other". */
  fileFormat?: string | null;
  fileSize?: number | null;
};

type AttachmentOpener = (spec: AttachmentViewerSpec) => void;

let opener: AttachmentOpener | null = null;

export function registerAttachmentOpener(implementation: AttachmentOpener): void {
  opener = implementation;
}

export function hasAttachmentOpener(): boolean {
  return opener !== null;
}

export function openAttachmentViewer(spec: AttachmentViewerSpec): boolean {
  if (!opener) return false;
  opener(spec);
  return true;
}

/** Byte size below which a text-like attachment is shown inline. */
const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024;

function formatBytes(size: number | null | undefined): string | null {
  if (size == null || !Number.isFinite(size)) return null;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

type Loaded = { bytes: Uint8Array; contentType: string };

function useAttachmentBytes(spec: AttachmentViewerSpec, enabled: boolean) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    setLoaded(null);
    setError(null);
    void fetchBibFulltextRaw(spec.articleId, spec.attachmentKey, spec.expectedHash ?? null)
      .then((result) => { if (!disposed) setLoaded(result); })
      .catch((cause: unknown) => { if (!disposed) setError(String(cause)); });
    return () => { disposed = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, spec.articleId, spec.attachmentKey, spec.expectedHash, attempt]);
  return { loaded, error, retry: () => setAttempt((value) => value + 1) };
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function ViewerError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Centered>
      <p className="max-w-xl break-words text-destructive">{t("reader:attachmentViewer.openFailed", { error: message })}</p>
      <button type="button" onClick={onRetry} className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs hover:bg-accent">
        <RotateCw className="size-3.5" />{t("reader:attachmentViewer.retry")}
      </button>
    </Centered>
  );
}

// ---------------------------------------------------------------------------
// Image
// ---------------------------------------------------------------------------

function ImageViewer({ bytes, contentType, name, location, viewportRef }: {
  bytes: Uint8Array; contentType: string; name: string; location?: ContextLocation;
  viewportRef?: MutableRefObject<ImageViewportState | null>;
}) {
  return (
    <div className="attachment-viewer">
      <ImageMarkupView title={name} bytes={bytes} contentType={contentType || "image/png"} wheelZoom
        viewportRef={viewportRef}
        viewportClassName="attachment-viewer-checkerboard"
        contextSource={{ source: location?.uri ?? name, location: location ?? { uri: name } }}
        renderHeader={controls => (
          <div className="attachment-viewer-toolbar">
            <strong className="mr-auto" title={name}>{name}</strong>
            {controls}
          </div>
        )} />
      <p className="attachment-viewer-hint">{t("reader:attachmentViewer.imageHint")}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

function TableView({ sheets, viewportRef }: {
  sheets: TableSheet[];
  viewportRef?: MutableRefObject<SpreadsheetViewportState | null>;
}) {
  const internalViewportRef = useRef<SpreadsheetViewportState | null>(null);
  const stateRef = viewportRef ?? internalViewportRef;
  const [active, setActive] = useState(() => stateRef.current?.activeSheet ?? 0);
  const safeActive = sheets.length ? Math.min(active, sheets.length - 1) : 0;
  const sheet = sheets[safeActive];

  useEffect(() => {
    if (!sheets.length) return;
    const savedName = stateRef.current?.activeSheetName;
    if (savedName && sheets[safeActive]?.name !== savedName) {
      const matched = sheets.findIndex((item) => item.name === savedName);
      if (matched >= 0) {
        setActive(matched);
        return;
      }
    }
    if (safeActive !== active) setActive(safeActive);
  }, [sheets, active, safeActive, stateRef]);

  useEffect(() => {
    if (!sheet) return;
    const current = stateRef.current ?? { activeSheet: safeActive, scrollBySheet: {} };
    stateRef.current = {
      ...current,
      activeSheet: safeActive,
      activeSheetName: sheet.name || undefined,
    };
  }, [safeActive, sheet, stateRef]);

  const sheetScrollRef = useMemo<MutableRefObject<TableScrollState | null>>(() => ({
    get current() {
      return stateRef.current?.scrollBySheet[safeActive] ?? null;
    },
    set current(value) {
      const current = stateRef.current ?? { activeSheet: safeActive, scrollBySheet: {} };
      if (value) current.scrollBySheet[safeActive] = value;
      else delete current.scrollBySheet[safeActive];
      stateRef.current = current;
    },
  }), [safeActive, stateRef]);

  const selectSheet = (index: number) => {
    const nextSheet = sheets[index];
    const current = stateRef.current ?? { activeSheet: index, scrollBySheet: {} };
    stateRef.current = {
      ...current,
      activeSheet: index,
      activeSheetName: nextSheet?.name || undefined,
    };
    setActive(index);
  };

  if (!sheet) {
    return <Centered><Table2 className="size-8 opacity-40" />{t("reader:attachmentViewer.emptyTable")}</Centered>;
  }
  return (
    <div className="attachment-viewer">
      {sheets.length > 1 && (
        <div className="attachment-viewer-toolbar attachment-viewer-tabs" role="tablist">
          {sheets.map((item, index) => (
            <button key={`${item.name}-${index}`} type="button" role="tab" aria-selected={index === safeActive}
              className={index === safeActive ? "is-active" : undefined} onClick={() => selectSheet(index)}>
              {item.name || `Sheet ${index + 1}`}
            </button>
          ))}
        </div>
      )}
      <div className="attachment-viewer-meta-bar">
        <span>{t("reader:attachmentViewer.tableShape", { rows: sheet.rows.length + sheet.truncated, columns: sheet.columns })}</span>
        {sheet.truncated > 0 && <span className="text-amber-600 dark:text-amber-400">{t("reader:attachmentViewer.tableTruncated", { shown: sheet.rows.length, total: sheet.rows.length + sheet.truncated })}</span>}
      </div>
      <AttachmentTableGrid
        key={safeActive}
        header={sheet.header}
        sampleRows={sheet.rows}
        rowCount={sheet.rows.length}
        columnCount={sheet.columns}
        getRow={(row) => sheet.rows[row]}
        scrollStateRef={sheetScrollRef}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Text / media / generic file
// ---------------------------------------------------------------------------

function TextViewer({ bytes, name, truncated, scrollRef }: {
  bytes: Uint8Array; name: string; truncated: boolean;
  scrollRef?: MutableRefObject<TextScrollState | null>;
}) {
  const text = useMemo(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes), [bytes]);
  const lines = text.split(/\r?\n/).length;
  const preRef = useRef<HTMLPreElement>(null);
  const restoredRef = useRef(false);

  useLayoutEffect(() => {
    const element = preRef.current;
    const saved = scrollRef?.current;
    if (element && saved) {
      const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
      const maxLeft = Math.max(0, element.scrollWidth - element.clientWidth);
      element.scrollTop = Math.min(Math.max(0, saved.top), maxTop);
      element.scrollLeft = Math.min(Math.max(0, saved.left), maxLeft);
    }
    restoredRef.current = true;
  }, [scrollRef]);

  return (
    <div className="attachment-viewer">
      <div className="attachment-viewer-toolbar">
        <strong>{name}</strong>
        <span className="attachment-viewer-meta">{t("reader:attachmentViewer.textShape", { lines, bytes: bytes.length })}</span>
        {truncated && <span className="text-amber-600 dark:text-amber-400">{t("reader:attachmentViewer.textTruncated")}</span>}
      </div>
      <pre
        ref={preRef}
        className="attachment-viewer-text"
        onScroll={(event) => {
          if (!restoredRef.current || !scrollRef) return;
          scrollRef.current = { top: event.currentTarget.scrollTop, left: event.currentTarget.scrollLeft };
        }}
      >{text}</pre>
    </div>
  );
}

function MediaViewer({ bytes, contentType, isAudio, viewportRef }: {
  bytes: Uint8Array; contentType: string; isAudio: boolean;
  viewportRef?: MutableRefObject<MediaViewportState | null>;
}) {
  const internalRef = useRef<MediaViewportState | null>(null);
  const stateRef = viewportRef ?? internalRef;
  const url = useMemo(() => URL.createObjectURL(new Blob([bytes as BlobPart], { type: contentType })), [bytes, contentType]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  const recordState = (element: HTMLMediaElement) => {
    stateRef.current = {
      currentTime: element.currentTime,
      playbackRate: element.playbackRate,
      muted: element.muted,
      volume: element.volume,
    };
  };
  const restoreState = (element: HTMLMediaElement) => {
    const saved = stateRef.current;
    if (!saved) return;
    element.playbackRate = saved.playbackRate;
    element.muted = saved.muted;
    element.volume = saved.volume;
    const targetTime = Number.isFinite(element.duration)
      ? Math.min(Math.max(0, saved.currentTime), element.duration)
      : Math.max(0, saved.currentTime);
    if (targetTime > 0) element.currentTime = targetTime;
  };
  return (
    <div className="attachment-viewer attachment-viewer-center">
      {isAudio
        ? <audio controls src={url} onLoadedMetadata={(e) => restoreState(e.currentTarget)}
            onTimeUpdate={(e) => recordState(e.currentTarget)} onRateChange={(e) => recordState(e.currentTarget)}
            onVolumeChange={(e) => recordState(e.currentTarget)} />
        : <video controls src={url} className="max-h-full max-w-full" onLoadedMetadata={(e) => restoreState(e.currentTarget)}
            onTimeUpdate={(e) => recordState(e.currentTarget)} onRateChange={(e) => recordState(e.currentTarget)}
            onVolumeChange={(e) => recordState(e.currentTarget)} />}
      <p className="attachment-viewer-hint">{t("reader:attachmentViewer.mediaHint")}</p>
    </div>
  );
}

function FileViewer({ spec }: { spec: AttachmentViewerSpec }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await downloadBibAttachment(spec.articleId, spec.filename, spec.attachmentKey, spec.expectedHash ?? null);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Centered>
      <FileIcon className="size-10 opacity-40" />
      <p className="max-w-xl break-all font-medium">{spec.filename}</p>
      <p className="text-xs">{[formatLabel(classifyAttachment(spec)), formatBytes(spec.fileSize), spec.contentType].filter(Boolean).join(" · ")}</p>
      <p className="max-w-md text-xs">{t("reader:attachmentViewer.noPreview")}</p>
      <button type="button" disabled={busy} onClick={() => void save()}
        className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground disabled:opacity-60">
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
        {t("reader:attachmentViewer.download")}
      </button>
      {error && <p className="text-destructive">{error}</p>}
    </Centered>
  );
}

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------

function SheetLoader({ bytes, extension, viewportRef }: {
  bytes: Uint8Array; extension: string;
  viewportRef?: MutableRefObject<SpreadsheetViewportState | null>;
}) {
  const [sheets, setSheets] = useState<TableSheet[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const prevExtensionRef = useRef(extension);
  useEffect(() => {
    let disposed = false;
    if (prevExtensionRef.current !== extension) {
      prevExtensionRef.current = extension;
      setSheets(null);
    }
    setError(null);
    void (async () => {
      try {
        const parsed = extension === "xls" ? await parseXls(bytes) : await parseXlsx(bytes);
        if (disposed) return;
        setSheets(parsed);
      } catch (cause) {
        if (!disposed) setError(String(cause));
      }
    })();
    return () => { disposed = true; };
  }, [bytes, extension, attempt]);
  if (error) return <ViewerError message={error} onRetry={() => setAttempt((value) => value + 1)} />;
  if (!sheets) return <Centered><Loader2 className="size-8 animate-spin" /></Centered>;
  return <TableView sheets={sheets} viewportRef={viewportRef} />;
}

export function AttachmentViewer({ spec }: { spec: AttachmentViewerSpec }) {
  const classified = classifyAttachment({ contentType: spec.contentType, filename: spec.filename, fileFormat: spec.fileFormat });
  const delimited = classified.kind === "table" && !/^(xlsx|xlsm|xls)$/.test(classified.extension);
  const needsBytes = !delimited && classified.viewable && classified.kind !== "file" && classified.kind !== "pdf";
  const { loaded, error, retry } = useAttachmentBytes(spec, needsBytes);
  const bytes = loaded?.bytes ?? null;
  const contentType = loaded?.contentType || spec.contentType || "application/octet-stream";

  const openSource = useCallback((signal: AbortSignal) =>
    openBibAttachmentPreview(spec.articleId, spec.attachmentKey, spec.expectedHash ?? null, signal),
  [spec.articleId, spec.attachmentKey, spec.expectedHash]);
  const location = { uri: `bib:${spec.articleId}/${spec.attachmentKey}`, articleId: spec.articleId,
    attachmentKey: spec.attachmentKey, contentHash: spec.expectedHash, filename: spec.filename };
  if (delimited) return <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-context-location={JSON.stringify(location)}>
    <DelimitedFileViewer filename={spec.filename} contentType={spec.contentType} openSource={openSource} />
  </div>;
  if (classified.kind === "pdf") {
    // Should not reach here (the bibliography list routes PDFs to the reader); keep a graceful exit.
    return <Centered><FileIcon className="size-8 opacity-40" />{t("reader:attachmentViewer.pdfInReader")}</Centered>;
  }
  if (!needsBytes) return <FileViewer spec={spec} />;
  if (error) return <ViewerError message={error} onRetry={retry} />;
  if (!bytes) return <Centered><Loader2 className="size-8 animate-spin" /></Centered>;

  return <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-context-location={JSON.stringify(location)}><LoadedFileViewer key={JSON.stringify([spec.articleId, spec.attachmentKey])}
    classified={classified} filename={spec.filename} bytes={bytes} contentType={contentType}
    location={location} fallback={<FileViewer spec={spec} />} /></div>;
}

export function DelimitedFileViewer(props: Pick<Parameters<typeof DelimitedFilePreview>[0],
  "filename" | "contentType" | "openSource" | "scrollStateRef">) {
  return <DelimitedFilePreview {...props}
    loading={<Centered><Loader2 className="size-8 animate-spin" /></Centered>}
    renderError={(message, retry) => <ViewerError message={message} onRetry={retry} />}
  />;
}

export function LoadedFileViewer({ classified, filename, bytes, contentType, fallback, location, viewportRefs, officeEditing, officeToolbar }: {
  officeToolbar?: ReactNode;
  officeEditing?: OfficeEditing;
  location?: ContextLocation;
  classified: ClassifiedAttachment;
  filename: string;
  bytes: Uint8Array;
  contentType: string;
  fallback: ReactNode;
  viewportRefs?: LoadedFileViewportRefs;
}) {
  if (classified.kind === "office" || (classified.extension === "xlsx" && officeEditing)) {
    return <Suspense fallback={<Centered><Loader2 className="size-8 animate-spin" /></Centered>}>
      <OfficeViewer toolbarExtra={officeToolbar} filename={filename} bytes={bytes} extension={classified.extension} editing={officeEditing} fallback={fallback}
        initialSheet={viewportRefs?.spreadsheet?.current?.activeSheetName}
        onSheetChange={(activeSheet, activeSheetName) => {
          const ref = viewportRefs?.spreadsheet;
          if (ref) ref.current = { activeSheet, activeSheetName, scrollBySheet: ref.current?.scrollBySheet ?? {} };
        }} />
    </Suspense>;
  }
  switch (classified.kind) {
    case "image":
      return <ImageViewer bytes={bytes} contentType={contentType} name={filename} location={location} viewportRef={viewportRefs?.image} />;
    case "table":
      return <SheetLoader bytes={bytes} extension={classified.extension} viewportRef={viewportRefs?.spreadsheet} />;
    case "media": {
      const isAudio = contentType.startsWith("audio/") || !contentType.startsWith("video/") && /^(mp3|wav|ogg|m4a|aac|flac|opus)$/.test(classified.extension);
      return <MediaViewer bytes={bytes} contentType={contentType} isAudio={isAudio} viewportRef={viewportRefs?.media} />;
    }
    case "text": {
      const truncated = bytes.length > MAX_TEXT_PREVIEW_BYTES;
      let text: Uint8Array = bytes;
      if (truncated) text = bytes.slice(0, MAX_TEXT_PREVIEW_BYTES);
      // A text-typed legacy record may still hold binary bytes; do not render them.
      const looksBinary = text.length > 0 && text.slice(0, 4096).includes(0);
      if (looksBinary) return fallback;
      try {
        return <TextViewer bytes={text} name={filename} truncated={truncated} scrollRef={viewportRefs?.text} />;
      } catch {
        return fallback;
      }
    }
    default:
      return fallback;
  }
}
