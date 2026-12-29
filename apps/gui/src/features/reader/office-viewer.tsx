import { createViewerController, DocViewer, en, useViewerState } from "@p10node/office-engine";
import { zhCn } from "@p10node/office-engine/locales/zh-cn";
import { Eye, FileCheck2, FilePenLine, Save } from "lucide-react";
import { use, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { loadWordCitations } from "@/features/bibliography";
import WordWriting from "./word-writing";
import WordReview from "./word-review";
import { WordSession } from "./word-revisions";

let writingTools: ReturnType<typeof loadWordCitations> | undefined;
const toolbarIcons = { view: <Eye />, edit: <Eye />, save: <Save /> };

// The viewer controller has no revision commands. Delegate to the editor's own
// buttons so selection, history, and DOCX serialization stay with the engine.
function toggleTracking(root: HTMLElement) {
  const find = () => root.querySelector(".office-word-track")?.closest("button");
  const more = root.querySelector<HTMLButtonElement>(".de-ebar-morewrap > button");
  // Overflow tools only mount while More is open.
  const reveal = !find() && more?.getAttribute("aria-expanded") === "false";
  if (reveal) flushSync(() => more.click());
  const button = find();
  if (button && !button.disabled) flushSync(() => button.click());
  if (reveal) more.click();
  return !!button && !button.disabled;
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
  const { outline, kind, editing: editingMode, canEdit, dirty, saving, canUndo, canRedo } = useViewerState(controller);
  const zh = i18n.language.startsWith("zh");
  const strings = zh ? zhCn : en;
  const root = useRef<HTMLDivElement>(null);
  const writing = extension === "docx" && editing ? use(writingTools ??= loadWordCitations()) : undefined;
  const [initialWord] = useState(() => writing && new WordSession(bytes, writing));
  const word = useRef(initialWord);
  const [reviewing, setReviewing] = useState(false);
  const viewer = useRef<HTMLDivElement>(null);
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
    setReviewing(false);
    word.current = writing && new WordSession(bytes, writing);
    setSource(new Blob([(word.current?.revisions.view() ?? bytes).slice()]));
  }, [bytes, initialSheet, writing]);

  async function reviewDetails() {
    const session = word.current;
    if (!session?.client) return;
    setItems(undefined);
    setReviewing(true);
    try {
      await session.snapshot(session.client.call("save"));
      if (session !== word.current) return;
      setItems(session.revisions.list(zh, session.client));
    } catch (cause) {
      setReviewing(false);
      setError(String(cause));
    }
  }

  function decide(accept: boolean, index?: number) {
    const session = word.current;
    if (!session?.client || !items) return;
    try {
      setItems(session.revisions.decide(session.client, items, accept, zh, index));
      setError("");
    } catch (cause) {
      setError(String(cause));
    }
  }

  function reviewHistory(redo: boolean) {
    if (!items) return;
    if (redo) controller.redo();
    else controller.undo();
    void reviewDetails();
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
    const next = session ? await session.snapshot(Promise.resolve(file), true) : new Uint8Array(await file.arrayBuffer());
    await editing.save(next);
    baseline.current = next;
    setError("");
  }, [extension]);

  // Excel reports changes only once a cell is committed. Block file-watcher
  // refreshes while the formula bar still holds an uncommitted draft.
  return <div ref={root} className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="office-viewer"
    onInput={event => {
      if (extension !== "xlsx" || !editing || !(event.target instanceof HTMLTextAreaElement)) return;
      editing.onDirty(true);
    }}
    onKeyDownCapture={event => {
      if (reviewing) {
        if (viewer.current?.contains(event.target as Node) && event.key !== "Tab") {
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Escape") setReviewing(false);
        }
        return;
      }
      if (wordEditing && (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey &&
          event.code === "KeyE" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) toggleTracking(event.currentTarget);
        return;
      }
      if (extension === "xlsx" && event.key === "Escape" && !controller.snapshot().dirty) {
        editing?.onDirty(false);
      }
    }}>
    <div className="word-workspace">
      <div ref={viewer} className="flex min-h-0 min-w-0 flex-1 flex-col">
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
                onClick={() => toggleTracking(root.current!)}>
                <FilePenLine size={16} aria-hidden />
              </button>
              <button type="button" className="de-mode" title={strings.docx.reviewTitle} aria-label={strings.docx.review}
                onClick={reviewDetails} disabled={saving}>
                <FileCheck2 size={16} aria-hidden />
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
          onDirtyChange={editing?.onDirty}
          onSave={editing ? save : undefined}
          onError={cause => setError(cause.message)} />
      </div>
      {wordEditing && !reviewing && word.current && <WordWriting session={word.current} zh={zh}
        controller={controller} outline={outline} dirty={dirty} saving={saving} />}
      {reviewing && <WordReview items={items} viewer={viewer} zh={zh} onDecide={decide}
        onHistory={reviewHistory} canUndo={canUndo} canRedo={canRedo} onClose={() => setReviewing(false)} />}
    </div>
    {error && <p role="alert" className="border-t p-2 text-sm text-destructive">{error}</p>}
    {error && !kind && fallback}
  </div>;
}
