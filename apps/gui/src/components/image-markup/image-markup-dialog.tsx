import { Dialog as Primitive } from "@base-ui/react/dialog";
import { useState, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { ImageMarkupView } from "./image-markup-view";

export function ImageMarkupDialog({ onClose, description, footer, ...image }: {
  onClose: () => void;
  description: string;
  footer?: ReactNode;
} & Omit<ComponentProps<typeof ImageMarkupView>, "renderHeader" | "onEditingChange">) {
  const [editing, setEditing] = useState(false);
  const { t } = useTranslation("reader");
  return (
    <Dialog open onOpenChange={open => { if (!open && !editing) onClose(); }}>
      <DialogPortal>
        <DialogOverlay className="z-[230]" />
        <Primitive.Popup className="fixed inset-2 z-[230] flex min-h-0 flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-xl outline-none sm:inset-6">
          <ImageMarkupView {...image} onEditingChange={setEditing}
            renderHeader={controls => (
              <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-3 py-2">
                <div className="min-w-0 flex-1 basis-44">
                  <DialogTitle className="truncate" title={image.title}>{image.title}</DialogTitle>
                  <DialogDescription className="text-xs text-muted-foreground">{description}</DialogDescription>
                </div>
                <div className="order-last flex w-full min-w-0 sm:order-none sm:w-auto">{controls}</div>
                <Button size="sm" disabled={editing} onClick={onClose}>{t("pageMarkup.done")}</Button>
              </header>
            )} />
          {footer}
        </Primitive.Popup>
      </DialogPortal>
    </Dialog>
  );
}
