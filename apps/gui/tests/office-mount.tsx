import { createRoot } from "react-dom/client";
import { LoadedFileViewer } from "../src/features/reader/attachment-viewer";
import { classifyAttachment } from "../src/features/reader/attachment-kind";

export function mountOffice(container: HTMLElement) {
  const root = createRoot(container);
  const state = { saved: null as number[] | null, dirty: false };
  function open({ extension, bytes, writable }: { extension: string; bytes: number[]; writable: boolean }) {
    const filename = "test." + extension;
    state.saved = null;
    const classified = classifyAttachment({ filename, fileFormat: "txt" });
    root.render(<LoadedFileViewer key={filename + writable} filename={filename} classified={classified}
      bytes={new Uint8Array(bytes)} contentType="" fallback={null}
      officeEditing={writable ? {
        onDirty: dirty => { state.dirty = dirty; },
        save: async data => { state.saved = Array.from(data); },
      } : undefined} />);
  }
  return { open, state };
}
