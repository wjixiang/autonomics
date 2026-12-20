import { Dialog as Primitive } from "@base-ui/react/dialog";
import { createRoot } from "react-dom/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { ImageMarkupView, type MarkupHistory } from "@/components/image-markup/image-markup-view";
import { i18next } from "./i18n";

export function openPdfPageMarkupDialog({ bytes, page, history, onChange, onClose }: {
  bytes: Uint8Array<ArrayBuffer>;
  page: number;
  history?: MarkupHistory;
  onChange: (history: MarkupHistory) => void;
  onClose: () => void;
}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const title = i18next.t("reader:pageMarkup.title", { page });
  root.render(
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogPortal>
        <DialogOverlay className="z-[230]" />
        <Primitive.Popup className="fixed inset-3 z-[230] flex min-h-0 flex-col gap-2 rounded-xl border bg-popover p-3 text-popover-foreground shadow-xl outline-none sm:inset-8">
          <div className="flex items-center justify-between gap-2">
            <div>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription className="mt-1 text-xs text-muted-foreground">
                {i18next.t("reader:pageMarkup.storage")}
              </DialogDescription>
            </div>
            <Button size="sm" onClick={onClose}>{i18next.t("reader:pageMarkup.done")}</Button>
          </div>
          <ImageMarkupView title={title} bytes={bytes} contentType="image/png" initialHistory={history}
            onHistoryChange={onChange} testId="pdf-page-markup"
            renderHeader={controls => controls} />
        </Primitive.Popup>
      </DialogPortal>
    </Dialog>,
  );
  return () => {
    root.unmount();
    host.remove();
  };
}
