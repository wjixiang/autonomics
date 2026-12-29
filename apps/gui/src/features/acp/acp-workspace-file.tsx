import { acpFileLocation } from "./acp-file-context";
import type { SourceRange } from "@/features/context";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { unzipSync } from "fflate";
import { Loader2, Pencil, Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import type { ImageViewportState } from "@/components/image-markup/use-image-zoom";
import {
  DelimitedFileViewer,
  LoadedFileViewer,
  EmbeddedPdfReader,
  classifyAttachment,
  type LoadedFileViewportRefs,
  type MediaViewportState,
  type PdfReaderHandle,
  type PdfViewportState,
  type SpreadsheetViewportState,
  type TableScrollState,
  type TextScrollState,
} from "@/features/reader";
import { GatewayHttpError } from "@/gateway";
import { ACP_PREVIEW_TEXT_LIMIT, fetchAcpWorkspaceFileBytes, saveAcpWorkspaceBinary, saveAcpWorkspaceText, subscribeAcpWorkspaceFiles } from "./acp-workspace-api";

import { AcpExternalOpenButton } from "./acp-workspace-external";
import { AcpWorkspaceImage } from "./acp-workspace-image";
import { openAcpWorkspaceFile, type AcpWorkspaceFileSpec } from "./acp-workspace-file-opener";
import { ensureAcpLoaded, useAcpSelector } from "./acp-store";
import { openConfigEditor } from "@/app/workbench/workbench-store";
import { ensureAcpWorkspacesLoaded, useAcpWorkspaces } from "./acp-workspace-store";
import { LanguageServerControl, type DiagnosticStatus } from "@/features/lsp";

const loadMonacoTextEditor = () => import("@/components/editor/monaco-text-editor");
const MonacoTextEditor = lazy(() => loadMonacoTextEditor().then(module => ({ default: module.MonacoTextEditor })));
type MonacoViewState = Parameters<NonNullable<ComponentProps<typeof MonacoTextEditor>["viewStateRef"]>["current"] extends infer T ? (value: T) => void : never>[0];

const FILE_VIEW_LIMIT = 32 * 1024 * 1024;

// A writer may truncate the file before streaming a new DOCX. Inspect the
// ZIP directory at the end without decompressing the document or its media.
function hasWordDirectory(bytes: Uint8Array) {
  let found = false;
  try {
    unzipSync(bytes, { filter(entry) {
      if (entry.name === "word/document.xml" && entry.originalSize > 0) found = true;
      return false;
    } });
    return found;
  } catch {
    return false;
  }
}

function editableText(bytes: Uint8Array) {
  try {
    const original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
    const text = original.slice(bom.length);
    const eol = text.match(/\r\n|\r|\n/)?.[0] ?? "\n";
    if (text.includes("\0") || text.split(eol).some((line) => /[\r\n]/.test(line))) {
      return null;
    }
    return { original, bom, eol, text: text.replace(/\r\n|\r/g, "\n") };
  } catch {
    return null;
  }
}

type CodeSelection = { code_view: "saved" | "draft"; expected_revision?: string };

export function AcpWorkspaceFile({ workspaceId, path, writable, position, sourceEditorId, visible = true, onCloseStateChange, onSelectionChange, pdfReaderRef, onPdfClose }: AcpWorkspaceFileSpec & {
  sourceEditorId?: string;
  visible?: boolean;
  pdfReaderRef: RefObject<PdfReaderHandle | null>;
  onPdfClose: () => void;
  onCloseStateChange: (dirty: boolean, saving: boolean) => void;
  onSelectionChange: (text: string, lines?: string, ranges?: readonly SourceRange[], code?: CodeSelection) => void;
}) {
  const { t } = useTranslation("acp");
  const workspace = useAcpWorkspaces().workspaces?.find((item) => item.id === workspaceId);
  useEffect(() => { void ensureAcpWorkspacesLoaded(); }, []);
  const localWorkspace = workspace && !workspace.archived && !workspace.remote_root_path;
  useEffect(() => { ensureAcpLoaded(); }, []);
  const access = useAcpSelector(state => state.lspAccess);
  const lspEnabled = localWorkspace && access !== "disabled";
  const location = acpFileLocation(workspaceId, path);
  const fileKey = `${workspaceId}\0${path}`;
  const prevFileKeyRef = useRef(fileKey);
  const monacoViewStateRef = useRef<MonacoViewState>(null);
  const appliedPositionRef = useRef<AcpWorkspaceFileSpec["position"]>(undefined);
  const pdfViewportRef = useRef<PdfViewportState | null>(null);
  const imageViewportRef = useRef<ImageViewportState | null>(null);
  const delimitedScrollRef = useRef<TableScrollState | null>(null);
  const spreadsheetViewportRef = useRef<SpreadsheetViewportState | null>(null);
  const mediaViewportRef = useRef<MediaViewportState | null>(null);
  const textScrollRef = useRef<TextScrollState | null>(null);
  if (prevFileKeyRef.current !== fileKey) {
    prevFileKeyRef.current = fileKey;
    monacoViewStateRef.current = null;
    appliedPositionRef.current = undefined;
    pdfViewportRef.current = null;
    imageViewportRef.current = null;
    delimitedScrollRef.current = null;
    spreadsheetViewportRef.current = null;
    mediaViewportRef.current = null;
    textScrollRef.current = null;
  }
  const loadedViewportRefs = useMemo<LoadedFileViewportRefs>(() => ({
    image: imageViewportRef,
    spreadsheet: spreadsheetViewportRef,
    media: mediaViewportRef,
    text: textScrollRef,
  }), []);
  const file = useMemo(() => classifyAttachment({ filename: path }), [path]);
  const [languageCheck, setLanguageCheck] = useState<{ path: string; isText: boolean }>();
  useEffect(() => {
    if (file.kind !== "file") return;
    let cancelled = false;
    void loadMonacoTextEditor().then(({ monacoLanguageForPath }) => {
      if (!cancelled) setLanguageCheck({ path, isText: monacoLanguageForPath(path) !== "plaintext" });
    }).catch((error: unknown) => {
      if (!cancelled) {
        setLanguageCheck({ path, isText: false });
        toast.error(String(error));
      }
    });
    return () => { cancelled = true; };
  }, [file.kind, path]);
  const classified = file.kind === "file" && languageCheck?.path === path && languageCheck.isText
    ? { ...file, kind: "text" as const, viewable: true }
    : file;
  const delimited = classified.kind === "table" && /^(csv|tsv|tab)$/.test(classified.extension);
  const [editingSheet, setEditingSheet] = useState(false);
  const [editingTableText, setEditingTableText] = useState(false);
  const showEditor = classified.kind === "text" || editingTableText;
  const [loaded, setLoaded] = useState<Awaited<ReturnType<typeof fetchAcpWorkspaceFileBytes>> | null>(null);
  const isWord = classified.extension === "docx";
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => subscribeAcpWorkspaceFiles(workspaceId, (paths) => {
    if (paths === null || paths.some((changed) => !changed || changed === path || path.startsWith(`${changed}/`))) {
      setRevision((value) => value + 1);
    }
  }), [workspaceId, path]);
  const [original, setOriginal] = useState("");
  const [savedText, setSavedText] = useState("");
  const [serverRevision, setServerRevision] = useState(0);
  const [diagnostics, setDiagnostics] = useState<{ text: string; status: DiagnosticStatus } | null>(null);
  const [draft, setDraft] = useState("");
  const draftRef = useRef("");
  const updateDraft = (value: string) => {
    draftRef.current = value;
    setDraft(value);
  };
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const content = useMemo(() => showEditor && loaded && !loaded.tooLarge
    ? editableText(loaded.bytes)
    : null, [showEditor, loaded]);
  const dirty = Boolean(content && savedText !== draft);
  const codeSelection = (): CodeSelection | undefined => {
    if (!loaded?.supportsDefinition) return;
    if (draftRef.current !== savedText) return { code_view: "draft" };
    return {
      code_view: "saved",
      expected_revision: diagnostics?.text === savedText && diagnostics.status.source !== "draft"
        ? diagnostics.status.revision : undefined,
    };
  };
  const [viewerDirty, setViewerDirty] = useState(false);
  const viewerDirtyRef = useRef(false);
  const handleViewerCloseState = useCallback((isDirty: boolean) => {
    viewerDirtyRef.current = isDirty;
    setViewerDirty(isDirty);
  }, []);
  const refreshBlocked = dirty || saving || viewerDirty;
  useLayoutEffect(() => {
    onCloseStateChange(dirty || viewerDirty, saving);
  }, [dirty, viewerDirty, saving, onCloseStateChange]);

  const openSource = useCallback(async (signal: AbortSignal) => {
    const result = await fetchAcpWorkspaceFileBytes(workspaceId, path, FILE_VIEW_LIMIT, signal);
    if (result.tooLarge) throw new Error(t("workspace.fileTooLarge"));
    // The table browser can request ranges from this immutable snapshot.
    return { size: result.bytes.length, read: async (start: number, end: number) => {
      signal.throwIfAborted();
      return result.bytes.slice(start, end);
    } };
  }, [workspaceId, path, revision, t]);

  useEffect(() => {
    if (refreshBlocked || classified.kind === "file" || (delimited && !showEditor)) return;
    const controller = new AbortController();
    const limit = showEditor ? ACP_PREVIEW_TEXT_LIMIT : FILE_VIEW_LIMIT;
    const draftAtStart = draftRef.current;
    const shouldApply = () => !controller.signal.aborted &&
      !savingRef.current && !viewerDirtyRef.current && draftRef.current === draftAtStart;
    let timer: number | undefined;
    const retryDelays = [250, 500, 1000, 2000];
    const read = async (attempt = 0) => {
      if (!shouldApply()) return;
      let result;
      try {
        result = await fetchAcpWorkspaceFileBytes(workspaceId, path, limit, controller.signal);
        if (isWord && !result.tooLarge && !hasWordDirectory(result.bytes)) {
          throw new Error(t("workspace.wordIncomplete"));
        }
      } catch (error) {
        if (!shouldApply()) return;
        if (isWord && attempt < retryDelays.length) {
          timer = window.setTimeout(() => void read(attempt + 1), retryDelays[attempt]);
        } else {
          setLoadError(error instanceof Error ? error.message : String(error));
        }
        return;
      }
      if (!shouldApply()) return;
      const content = showEditor && !result.tooLarge ? editableText(result.bytes) : null;
      setLoaded((previous) => previous &&
        previous.tooLarge === result.tooLarge &&
        previous.contentType === result.contentType &&
        previous.supportsDefinition === result.supportsDefinition &&
        previous.bytes.length === result.bytes.length &&
        previous.bytes.every((byte, index) => byte === result.bytes[index])
        ? previous : result);
      setLoadError("");
      setOriginal(content?.original ?? "");
      setSavedText(content?.text ?? "");
      updateDraft(content?.text ?? "");
    };
    // Open immediately, but coalesce watcher events while Word is writing.
    if (isWord && revision > 0) timer = window.setTimeout(() => void read(), 300);
    else void read();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [revision, refreshBlocked, classified.kind, isWord, delimited, showEditor, path, workspaceId, t]);

  const save = async () => {
    const submittedDraft = draftRef.current;
    if (!writable || !content || submittedDraft === savedText || savingRef.current) return;
    const text = content.bom + submittedDraft.replaceAll("\n", content.eol);
    savingRef.current = true;
    setSaving(true);
    setSaveError("");
    try {
      await saveAcpWorkspaceText(workspaceId, path, original, text);
      setOriginal(text);
      setSavedText(submittedDraft);
    } catch (error) {
      setSaveError(error instanceof GatewayHttpError && error.status === 412
        ? t("workspace.fileEditConflict")
        : error instanceof GatewayHttpError && error.status === 413
          ? t("workspace.fileTooLarge")
          : String(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const saveOffice = async (bytes: Uint8Array<ArrayBuffer>) => {
    if (!loaded || !writable || savingRef.current) throw new Error(t("workspace.fileEditUnsupported"));
    savingRef.current = true;
    setSaving(true);
    try {
      await saveAcpWorkspaceBinary(workspaceId, path, loaded.bytes, bytes);
      setLoaded({ ...loaded, bytes });
    } catch (error) {
      if (error instanceof GatewayHttpError && error.status === 412) throw new Error(t("workspace.fileEditConflict"));
      if (error instanceof GatewayHttpError && error.status === 413) throw new Error(t("workspace.fileTooLarge"));
      throw error;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const loading = <div className="grid flex-1 place-items-center" role="status" aria-label={t("workspace.loading")}><Loader2 className="size-5 animate-spin" /></div>;
  const fallback = <p className="p-4 text-muted-foreground">{t("workspace.noPreview")}</p>;
  const diagnosticStatus = lspEnabled && diagnostics?.text === savedText &&
    (!dirty || diagnostics.status.source === "draft") ? diagnostics.status : null;
  const diagnosticLabel = diagnosticStatus?.state === "pending" ? t("workspace.lspDiagnosticsPending")
    : diagnosticStatus?.state === "unavailable" ? t("workspace.lspUnavailable")
    : diagnosticStatus?.state === "ready" ? t("workspace.lspDiagnosticsCount", { count: diagnosticStatus.count ?? 0 })
    : "";
  const externalOpen = <AcpExternalOpenButton workspaceId={workspaceId} path={path} />;
  const sheetToggle = classified.extension === "xlsx" && writable && (
    <Button variant="ghost" size="sm" aria-pressed={editingSheet}
      disabled={viewerDirty || saving || !loaded || loaded.tooLarge} onClick={() => setEditingSheet(!editingSheet)}>
      <Pencil />{t(editingSheet ? "workspace.previewSheet" : "workspace.editSheet")}
    </Button>
  );
  const renderHeader = (controls?: ReactNode) => (
    <header className="tab-header flex items-center justify-between gap-2 border-b px-4">
      <h2 className={`truncate font-mono text-sm ${controls ? "min-w-20 flex-1" : "min-w-0"}`} title={path}>{path}</h2>
      {controls}
      <div className="flex shrink-0 items-center gap-2">
        {localWorkspace && !lspEnabled && content && loaded?.supportsDefinition && (
          <Button size="sm" variant="ghost" onClick={() => openConfigEditor("lsp")}>{t("workspace.lspOff")}</Button>
        )}
        {lspEnabled && loaded?.supportsDefinition && (
          <LanguageServerControl key={fileKey} workspaceId={workspaceId} path={path} visible={visible}
            onChange={() => setServerRevision((revision) => revision + 1)} />
        )}
        {diagnosticLabel && (
          <span data-testid="workspace-diagnostics-status" role="status" className="text-xs text-muted-foreground" title={diagnosticStatus?.error}>
            {diagnosticLabel}{diagnosticStatus?.source === "draft" && ` · ${t("workspace.lspDraft")}`}{diagnosticStatus?.version === "unversioned" && ` · ${t("workspace.lspUnversioned")}`}
          </span>
        )}
        {dirty && <span role="status" className="text-xs text-muted-foreground">{t("workspace.fileUnsaved")}</span>}
        {showEditor && writable && content && (
          <Button variant="ghost" size="icon-sm" aria-label={t("workspace.saveFile")} title={t("workspace.saveFile")} disabled={!dirty || saving} onClick={() => void save()}>
            <Save aria-hidden />
          </Button>
        )}
        {sheetToggle}
        {!showEditor && writable && delimited && (
          <Button variant="ghost" size="icon-sm" aria-label={t("workspace.editFile")} title={t("workspace.editFile")} onClick={() => { setLoaded(null); setEditingTableText(true); }}>
            <Pencil aria-hidden />
          </Button>
        )}
        {externalOpen}
      </div>
    </header>
  );
  const showImage = classified.kind === "image" && !loadError && loaded && !loaded.tooLarge;
  const keepWord = isWord && loaded && !loaded.tooLarge;
  const showOffice = (!loadError || keepWord) && loaded && !loaded.tooLarge &&
    (classified.kind === "office" || (editingSheet && writable && classified.extension === "xlsx"));
  let body;
  if (classified.kind === "file") {
    body = languageCheck?.path === path ? fallback : loading;
  } else if (delimited && !showEditor) {
    body = <DelimitedFileViewer filename={path} openSource={openSource} scrollStateRef={delimitedScrollRef} />;
  } else if (loadError && !keepWord) {
    body = <div className="space-y-3 p-4">
      <p role="alert" className="text-destructive">{loadError}</p>
      <Button variant="secondary" onClick={() => setRevision((value) => value + 1)}>{t("workspace.reload")}</Button>
    </div>;
  } else if (!loaded) {
    body = loading;
  } else if (loaded.tooLarge) {
    body = <p className="p-4 text-muted-foreground">{t("workspace.fileTooLarge")}</p>;
  } else if (showEditor) {
    body = content
      ? <Suspense fallback={loading}>
          <MonacoTextEditor
            path={path}
            initialText={content.text}
            position={position}
            appliedPositionRef={appliedPositionRef}
            viewStateRef={monacoViewStateRef}
            autoFocus={visible}
            ariaLabel={writable ? t("workspace.editFile") : path}
            readOnly={!writable}
            onChange={updateDraft}
            onSave={() => void save()}
            onSelectionChange={(text, lines, ranges) => onSelectionChange(text, lines, ranges, codeSelection())}
            languageService={lspEnabled && loaded.supportsDefinition ? {
              workspaceId,
              path,
              savedText,
              saving,
              visible,
              serverRevision,
              preview: async (path, signal) => {
                const result = await fetchAcpWorkspaceFileBytes(workspaceId, path, ACP_PREVIEW_TEXT_LIMIT, signal);
                return result.tooLarge ? undefined : editableText(result.bytes)?.text;
              },
              open: (path, writable, position) => openAcpWorkspaceFile({ workspaceId, path, writable, position }, sourceEditorId),
              onDiagnostics: (status) => setDiagnostics(status ? { text: savedText, status } : null),
            } : undefined}
            selectionSource={() => {
              const current = acpFileLocation(workspaceId, path);
              return { title: path.split("/").at(-1) ?? path, source: current.uri, location: { ...current, ...codeSelection() } };
            }}
          />
        </Suspense>
      : <p className="p-4 text-muted-foreground">{t("workspace.fileEditUnsupported")}</p>;
  } else if (classified.kind === "image") {
    body = <AcpWorkspaceImage workspaceId={workspaceId} path={path} bytes={loaded.bytes}
      contentType={loaded.contentType} renderHeader={renderHeader} onCloseStateChange={handleViewerCloseState}
      viewportRef={imageViewportRef} />;
  } else if (classified.kind === "pdf") {
    body = (
      <Suspense fallback={loading}>
        <EmbeddedPdfReader bytes={loaded.bytes} title={path.split("/").at(-1) ?? path}
          markupSource={acpFileLocation(workspaceId, path).uri} visible={visible} readerRef={pdfReaderRef}
          viewportRef={pdfViewportRef} onClose={onPdfClose} />
      </Suspense>
    );
  } else {
    body = <LoadedFileViewer classified={classified} filename={path} bytes={loaded.bytes} contentType={loaded.contentType}
      officeToolbar={showOffice && <>
        {viewerDirty && <span role="status" title={t("workspace.fileUnsaved")} aria-label={t("workspace.fileUnsaved")}
          className="size-2 shrink-0 rounded-full bg-amber-500" />}
        {sheetToggle}
        {externalOpen}
      </>}
      officeEditing={writable && (["docx", "pptx"].includes(classified.extension) || editingSheet)
        ? { save: saveOffice, onDirty: handleViewerCloseState } : undefined}
      fallback={fallback} viewportRefs={loadedViewportRefs} />;
  }

  return (
    <section data-context-location={JSON.stringify(location)}
      data-testid="acp-workspace-file"
      aria-label={path}
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background"
      onKeyDownCapture={(event) => {
        if (
          showEditor && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" &&
          !(event.target instanceof Element && event.target.closest(".monaco-editor"))
        ) {
          event.preventDefault();
          void save();
        }
      }}
    >
      {!showImage && !showOffice && renderHeader()}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{body}</div>
      {keepWord && loadError && <div role="alert" className="flex items-center justify-between gap-2 border-t px-4 py-2 text-sm">
        <span>{t("workspace.wordRefreshFailed", { error: loadError })}</span>
        <Button variant="secondary" size="sm" disabled={refreshBlocked} onClick={() => setRevision(value => value + 1)}>
          {t("workspace.reload")}
        </Button>
      </div>}
      {saveError && <p role="alert" className="border-t px-4 py-2 text-destructive">{saveError}</p>}
    </section>
  );
}
