import { useRef, useState, type ReactNode } from "react";
import { Check, ImagePlus, Paperclip, SquareSlash } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ContextResourceIcon, resourceKey, useTrayResources, type ContextResource } from "@/features/context";

export function MobileComposerTools({ resources, onAttach, onImages, onSlash, contextControl }: {
  resources: ContextResource[];
  onAttach?: (items: ContextResource[]) => void;
  onImages?: (files: File[]) => void;
  onSlash?: () => void;
  contextControl?: ReactNode;
}) {
  const { t } = useTranslation("agent");
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const tray = useTrayResources();
  const attached = new Set(resources.map(resourceKey));
  const row = "flex min-h-12 w-full items-center gap-3 rounded-xl px-3 text-left active:bg-accent";
  return <>
    <button type="button" aria-label={t("composer.tools")} aria-expanded={open} aria-haspopup="dialog"
      className="grid size-11 place-items-center rounded-full active:bg-accent" onClick={() => setOpen(true)}>
      <Paperclip className="size-5" />
    </button>
    <input type="file" hidden ref={picker} multiple accept="image/png,image/jpeg,image/webp,image/gif"
      onChange={event => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        if (files.length) onImages?.(files);
      }} />
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent side="bottom" className="gap-1 px-3" data-mobile-composer-tools="">
        <SheetHeader className="px-3 pb-1"><SheetTitle>{t("composer.tools")}</SheetTitle></SheetHeader>
        <div className="min-h-0 overflow-y-auto overscroll-contain">
          {onImages && <button type="button" className={row} onClick={() => {
            picker.current?.click();
            setOpen(false);
          }}><ImagePlus className="size-5" />{t("image.choose")}</button>}
          {onSlash && <button type="button" className={row} data-testid="composer-slash-trigger"
            onClick={() => { setOpen(false); onSlash(); }}>
            <SquareSlash className="size-5" />{t("composer.slashCommands")}
          </button>}
          {contextControl}
          {onAttach && tray.length > 0 && <>
            <h3 className="mt-2 border-t px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground">{t("context:tray.title")}</h3>
            {tray.map(item => {
              const key = resourceKey(item);
              return <button key={key} type="button" className={row} disabled={attached.has(key)}
                onClick={() => { onAttach([{ ...item }]); setOpen(false); }}>
                <ContextResourceIcon resource={item} className="size-5" />
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
                {attached.has(key) && <Check className="size-4 text-primary" />}
              </button>;
            })}
          </>}
        </div>
      </SheetContent>
    </Sheet>
  </>;
}
