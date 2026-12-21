import { createRoot } from "react-dom/client";
import type { ContextLocation, ContextResource } from "@/features/context";
import { ImageMarkupDialog } from "@/components/image-markup/image-markup-dialog";
import type { MarkupHistory } from "@/components/image-markup/image-markup-view";
import { i18next } from "./i18n";

export function openPdfPageMarkupDialog({ bytes, title, page, location, history, noteIndex, onCollect, onChange, onClose }: {
  bytes: Uint8Array<ArrayBuffer>;
  title: string;
  page: number;
  location: ContextLocation;
  history?: MarkupHistory;
  noteIndex?: number;
  onCollect?: (resource: ContextResource) => boolean;
  onChange: (history: MarkupHistory) => void;
  onClose: () => void;
}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  root.render(
    <ImageMarkupDialog title={`${title} · ${i18next.t("reader:pageMarkup.title", { page })}`}
      description={i18next.t("reader:pageMarkup.storage")} bytes={bytes} contentType="image/png"
      contextSource={onCollect ? { source: location.uri, location: { ...location, page } } : undefined}
      initialNoteIndex={noteIndex} initialMode={noteIndex === undefined ? "grab" : "annotate"}
      initialHistory={history} onCollect={onCollect} onClose={onClose}
      onHistoryChange={onChange} testId="pdf-page-markup" />,
  );
  return () => {
    root.unmount();
    host.remove();
  };
}
