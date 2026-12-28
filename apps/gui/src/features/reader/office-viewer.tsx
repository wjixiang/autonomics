import { createViewerController, DocViewer, en, useViewerState } from "@p10node/office-engine";
import { zhCn } from "@p10node/office-engine/locales/zh-cn";
import { Eye, Save } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

const toolbarIcons = { view: <Eye />, edit: <Eye />, save: <Save /> };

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
  const { outline, kind, editing: editingMode, canEdit, dirty } = useViewerState(controller);
  const strings = i18n.language.startsWith("zh") ? zhCn : en;
  // The engine removes Save in clean view mode. Keep its slot so the mode
  // switch stays under the pointer and a second click returns to editing.
  const showDisabledSave = editing && canEdit && !editingMode && !dirty;
  const [source, setSource] = useState(() => new Blob([bytes.slice()]));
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
    setSource(new Blob([bytes.slice()]));
  }, [bytes, initialSheet]);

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
    const next = new Uint8Array(await file.arrayBuffer());
    await editing.save(next);
    baseline.current = next;
    setError("");
  }, [extension]);

  // Excel reports changes only once a cell is committed. Block file-watcher
  // refreshes while the formula bar still holds an uncommitted draft.
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="office-viewer"
    onInput={event => {
      if (extension !== "xlsx" || !editing || !(event.target instanceof HTMLTextAreaElement)) return;
      editing.onDirty(true);
    }}
    onKeyDownCapture={event => {
      if (extension === "xlsx" && event.key === "Escape" && !controller.snapshot().dirty) {
        editing?.onDirty(false);
      }
    }}>
    <DocViewer className="office-viewer" controller={controller} icons={toolbarIcons} src={source} name={name} style={{ flex: 1, minHeight: 0 }}
      strings={{ ...strings, bar: { ...strings.bar, saveTitle: `${strings.bar.save} (Ctrl+S)` } }} theme="auto"
      toolbarExtra={<>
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
      onDirtyChange={editing?.onDirty}
      onSave={editing ? save : undefined}
      onError={cause => setError(cause.message)} />
    {error && <p role="alert" className="border-t p-2 text-sm text-destructive">{error}</p>}
    {error && !kind && fallback}
  </div>;
}
