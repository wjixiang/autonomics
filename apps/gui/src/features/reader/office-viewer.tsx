import { createViewerController, DocViewer, en, useViewerState } from "@p10node/office-engine";
import { zhCn } from "@p10node/office-engine/locales/zh-cn";
import { Eye, FileCheck2, FilePenLine, ListChecks, Save } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { WordSession } from "./word-revisions";

const toolbarIcons = { view: <Eye />, edit: <Eye />, save: <Save /> };

// The viewer controller has no revision commands. Delegate to the editor's own
// buttons so selection, history, and DOCX serialization stay with the engine.
function wordCommand(root: HTMLElement, command: "track" | "review") {
  const find = () => root.querySelector(`.office-word-${command}`)?.closest("button");
  const more = root.querySelector<HTMLButtonElement>(".de-ebar-morewrap > button");
  // Overflow tools only mount while More is open.
  const reveal = !find() && more?.getAttribute("aria-expanded") === "false";
  if (reveal) flushSync(() => more.click());
  const button = find();
  if (button && !button.disabled) flushSync(() => button.click());
  if (reveal && (command === "track" || !button)) more.click();
}

export type OfficeEditing = {
  onDirty: (dirty: boolean) => void;
  save: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
};

export default function OfficeViewer({ bytes, filename, extension, editing, fallback, toolbarExtra, initialSheet, onSheetChange }: {
  bytes: Uint8Array;
  filename: string;
  extension: string;
  editing?: OfficeEditing;
  fallback: ReactNode;
  toolbarExtra?: ReactNode;
  initialSheet?: string;
  onSheetChange: (index: number, name: string) => void;
}) {
  const { i18n } = useTranslation("reader");
  const [controller] = useState(createViewerController);
  const { outline, kind, editing: editingMode, canEdit, dirty, saving } = useViewerState(controller);
  const zh = i18n.language.startsWith("zh");
  const strings = zh ? zhCn : en;
  const root = useRef<HTMLDivElement>(null);
  const [initialWord] = useState(() => extension === "docx" && editing ? new WordSession(bytes) : undefined);
  const word = useRef(initialWord);
  const dialog = useRef<HTMLDialogElement>(null);
  const [items, setItems] = useState<ReturnType<WordSession["revisions"]["list"]>>();
  const [tracking, setTracking] = useState(false);
  const wordEditing = extension === "docx" && editing && editingMode && canEdit;
  const trackLabel = zh ? "修订" : "Track changes";
  // Also reflect toggles from the built-in toolbar. It remounts its icons
  // when resized and when switching between editing and viewing.
  const observeTrack = useCallback((icon: SVGSVGElement | null) => {
    const button = icon?.closest("button");
    if (!button) return;
    const sync = () => {
      const active = button.getAttribute("aria-pressed") === "true";
      setTracking(active);
      const session = word.current;
      if (!session?.client || session.client.closed || session.tracking === active) return;
      session.tracking = active;
      session.snapshot(session.client.call("save")).catch(cause => setError(String(cause)));
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(button, { attributes: true, attributeFilter: ["aria-pressed"] });
    return () => {
      sync();
      observer.disconnect();
    };
  }, []);
  // The engine removes Save in clean view mode. Keep its slot so the mode
  // switch stays under the pointer and a second click returns to editing.
  const showDisabledSave = editing && canEdit && !editingMode && !dirty;
  const [source, setSource] = useState(() => new Blob([(initialWord?.revisions.view() ?? bytes).slice()]));
  const baseline = useRef(bytes);
  const restoreSheet = useRef(initialSheet);
  const [error, setError] = useState("");
  const name = filename.split(/[\\/]/).pop() || "document";
  // Feeding our own save back into DocViewer would reset undo, selection and edits
  // made while the gateway was writing. Only reopen on an external replacement.
  useEffect(() => {
    if (baseline.current === bytes) return;
    baseline.current = bytes;
    restoreSheet.current = initialSheet;
    setError("");
    word.current = extension === "docx" && editing ? new WordSession(bytes) : undefined;
    setSource(new Blob([(word.current?.revisions.view() ?? bytes).slice()]));
  }, [bytes, initialSheet, extension, editing]);

  async function reviewDetails() {
    const session = word.current;
    if (!session?.client) return;
    setItems(undefined);
    dialog.current?.showModal();
    try {
      await session.snapshot(session.client.call("save"));
      setItems(session.revisions.list(zh));
    } catch (cause) {
      dialog.current?.close();
      setError(String(cause));
    }
  }

  function decide(accept: boolean, index?: number) {
    const session = word.current!;
    try {
      const view = session.revisions.decide(accept, index);
      session.tracking = false;
      session.reviewed = true;
      editing?.onDirty(true);
      setSource(new Blob([view.slice()]));
      dialog.current?.close();
    } catch (cause) {
      dialog.current?.close();
      setError(String(cause));
    }
  }

  useEffect(() => {
    if (outline?.kind !== "sheets" || !outline.items.length) return;
    const target = outline.items.find(item => item.title === restoreSheet.current);
    restoreSheet.current = undefined;
    if (target && !target.current) {
      controller.goto(target.id);
      return;
    }
    const index = outline.items.findIndex(item => item.current);
    if (index >= 0) onSheetChange(index, outline.items[index].title);
  }, [controller, outline, onSheetChange]);

  const latestEdit = useRef(editing);
  latestEdit.current = editing;
  const save = useCallback(async (file: Blob, savedName: string) => {
    const editing = latestEdit.current;
    if (!editing || !file.size || !savedName.toLowerCase().endsWith("." + extension)) {
      throw new Error("Unexpected Office export format");
    }
    const session = word.current;
    const next = session ? await session.snapshot(Promise.resolve(file)) : new Uint8Array(await file.arrayBuffer());
    await editing.save(next);
    if (session) {
      session.reviewed = false;
      editing.onDirty(controller.snapshot().dirty);
    }
    baseline.current = next;
    setError("");
  }, [controller, extension]);

  // Excel reports changes only once a cell is committed. Block file-watcher
  // refreshes while the formula bar still holds an uncommitted draft.
  return <div ref={root} className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="office-viewer"
    onInput={event => {
      if (extension !== "xlsx" || !editing || !(event.target instanceof HTMLTextAreaElement)) return;
      editing.onDirty(true);
    }}
    onKeyDownCapture={event => {
      if (wordEditing && (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey &&
          event.code === "KeyE" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) wordCommand(event.currentTarget, "track");
        return;
      }
      if (extension === "xlsx" && event.key === "Escape" && !controller.snapshot().dirty) {
        editing?.onDirty(false);
      }
    }}>
    <DocViewer className="office-viewer" controller={controller} icons={extension === "docx" ? {
      ...toolbarIcons,
      track: <FilePenLine className="office-word-track" ref={observeTrack} />,
      review: <FileCheck2 className="office-word-review" />,
    } : toolbarIcons} src={source} name={name} style={{ flex: 1, minHeight: 0 }}
      strings={{ ...strings, bar: { ...strings.bar, saveTitle: `${strings.bar.save} (Ctrl+S)` } }} theme="auto"
      toolbarExtra={<>
        {wordEditing && <div className="office-revisions" onMouseDown={event => event.preventDefault()}>
          <button type="button" className="de-mode" aria-pressed={tracking} aria-label={trackLabel}
            aria-keyshortcuts="Control+Shift+E Meta+Shift+E" title={`${strings.docx.track} (Ctrl/⌘+Shift+E)`}
            onClick={() => wordCommand(root.current!, "track")}>
            <FilePenLine size={16} aria-hidden />
            <span>{tracking ? (zh ? "修订中" : "Tracking") : trackLabel}</span>
          </button>
          <button type="button" className="de-mode" title={strings.docx.reviewTitle} aria-label={strings.docx.review}
            onClick={() => wordCommand(root.current!, "review")}>
            <FileCheck2 size={16} aria-hidden />
            <span>{strings.docx.review}</span>
          </button>
          <button type="button" className="de-mode" onClick={reviewDetails} disabled={saving}
            title={zh ? "审阅格式、图片和段落修订" : "Review formatting, images and paragraphs"}
            aria-label={zh ? "格式、图片与段落" : "Formatting, images and paragraphs"}>
            <ListChecks size={16} aria-hidden />
            <span>{zh ? "格式与结构" : "More changes"}</span>
          </button>
        </div>}
        {toolbarExtra}
        {showDisabledSave && (
          <button type="button" className="de-mode office-disabled-save" disabled
            title={strings.bar.save} aria-label={strings.bar.save}>
            <Save size={16} aria-hidden />
          </button>
        )}
      </>}
      editable={!!editing} allowEdit={!!editing} allowSave={!!editing}
      allowOpen={false} fileMenu={false} captureSelectAll={false}
      onLoad={client => { if (word.current) word.current.client = client; }}
      onDirtyChange={value => editing?.onDirty(value || !!word.current?.reviewed)}
      onSave={editing ? save : undefined}
      onError={cause => setError(cause.message)} />
    {wordEditing && <dialog ref={dialog} className="m-auto w-md max-w-[95vw] rounded-lg border bg-background p-4 text-foreground backdrop:bg-black/30">
      <h3 className="mb-3 font-medium">{zh ? "格式、图片与段落修订" : "Formatting, images and paragraphs"}</h3>
      <div className="max-h-[55vh] overflow-auto text-sm">
        {!items ? "…" : !items.length ? strings.docx.noChanges : items.map((item, index) =>
          <div key={index} className="flex items-center gap-3 border-t py-2">
            <div className="min-w-0 flex-1">
              <strong>{item.label} · ¶{item.paragraph}</strong>
              <p className="truncate text-muted-foreground">{item.text}</p>
            </div>
            <button type="button" onClick={() => decide(true, index)}>{zh ? "接受" : "Accept"}</button>
            <button type="button" onClick={() => decide(false, index)}>{zh ? "拒绝" : "Reject"}</button>
          </div>)}
      </div>
      {!!items?.length && <p className="mt-3 text-xs text-muted-foreground">
        {zh ? "处理修订会重新载入文档，清空撤销记录并退出修订模式。请保存处理结果。"
          : "Reviewing reloads the document, clears undo history and stops tracking. Save to keep your decisions."}
      </p>}
      <div className="mt-4 flex justify-end gap-3 text-sm">
        {!!items?.length && <>
          <button type="button" onClick={() => decide(true)}>{zh ? "全部接受" : "Accept all"}</button>
          <button type="button" onClick={() => decide(false)}>{zh ? "全部拒绝" : "Reject all"}</button>
        </>}
        <button type="button" onClick={() => dialog.current?.close()}>{zh ? "关闭" : "Close"}</button>
      </div>
    </dialog>}
    {error && <p role="alert" className="border-t p-2 text-sm text-destructive">{error}</p>}
    {error && !kind && fallback}
  </div>;
}
