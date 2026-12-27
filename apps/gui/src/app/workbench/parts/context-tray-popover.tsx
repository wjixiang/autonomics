import { useState } from "react";
import { createPortal } from "react-dom";
import { Layers, Paperclip, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { ContextResourceIcon, ContextTray, useSelectionTrayDrop, useTrayResources } from "@/features/context";
import { acpFileReference } from "@/features/acp";
import { cn } from "@/lib/utils";
import { editorTabDragResource } from "../editor-context-resource";

function workbenchDragResource(target: Element) {
  const row = target.closest<HTMLElement>("[data-file-row]");
  const workspaceId = row?.closest<HTMLElement>("[data-context-workspace-id]")?.dataset.contextWorkspaceId;
  const path = row?.dataset.fileRow;
  if (row && workspaceId && path) {
    return acpFileReference(workspaceId, path, row.hasAttribute("data-file-directory"));
  }
  return editorTabDragResource(target);
}

export function ContextTrayPopover({ mobile = false }: { mobile?: boolean }) {
  const { t } = useTranslation("context");
  const [open, setOpen] = useState(false);
  const count = useTrayResources().length;
  const { targetRef, dropZoneRef, dragState, dragResource, previewRef } = useSelectionTrayDrop(!mobile, workbenchDragResource);
  const previewLabel = dragResource?.kind === "file" ? dragResource.content.split("/").at(-1)
    : dragResource?.kind === "editor" || dragResource?.kind === "article" || dragResource?.kind === "knowledge" ? dragResource.title : undefined;
  const isDragging = dragState !== "idle";
  const label = count ? `${t("tray.title")} (${count})` : t("tray.title");

  return (
    <Popover open={open || isDragging} onOpenChange={next => { if (!isDragging) setOpen(next); }}>
      <PopoverTrigger render={<button ref={targetRef} type="button" data-selection-tray-drop={mobile ? undefined : dragState} aria-label={label} title={mobile ? label : `${label} · ${t("tray.capture")}`} className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded px-1 tabular-nums text-sidebar-foreground/80 outline-hidden hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-ring",
        "data-open:bg-sidebar-accent data-open:text-sidebar-foreground",
        isDragging && dragState !== "over" && "ring-1 ring-primary",
        dragState === "over" && "bg-primary text-primary-foreground ring-2 ring-primary",
        mobile ? "size-11 justify-center text-xs" : "h-5 text-[11px]",
      )} />}>
        {mobile ? <Layers className="size-5" aria-hidden /> : <Paperclip className="size-3" aria-hidden />}
        {(!mobile || count > 0) && <span aria-hidden>{count}</span>}
      </PopoverTrigger>
      <PopoverContent side={mobile ? "bottom" : "top"} align="end" initialFocus={isDragging ? false : undefined}
        positionerClassName="has-[[data-context-dragging]]:pointer-events-none has-[[data-context-dragging]]:opacity-0"
        className="max-h-[min(70dvh,var(--available-height))] w-[420px] max-w-[calc(100vw-32px)] gap-0 p-0"
        data-testid="context-tray-popover">
        <div className="flex items-center justify-between border-b px-3 py-2">
          <PopoverTitle>{t("tray.title")}</PopoverTitle>
          <Button size="icon-xs" variant="ghost" aria-label={t("tray.close")} onClick={() => setOpen(false)}><X /></Button>
        </div>
        {isDragging && (
          <div ref={dropZoneRef} data-testid="selection-tray-drop-zone" role="status" className={cn(
            "mx-3 my-2 flex min-h-16 shrink-0 items-center justify-center gap-2 rounded-md border-2 border-dashed border-primary/60 bg-primary/5 px-3 py-2 text-center text-sm font-medium",
            dragState === "over" && "border-primary bg-primary/15",
          )}>
            <Paperclip className="size-4 shrink-0" aria-hidden />
            {t(dragState === "over" ? "tray.releaseSelection" : dragState === "agent" ? "tray.releaseDraftSelection" : "tray.dropSelection")}
          </div>
        )}
        <ContextTray canDropSelection={!mobile} onLoaded={() => setOpen(false)} />
      </PopoverContent>
      {dragResource && createPortal(
        <div ref={previewRef} aria-hidden="true" data-testid="context-drag-preview"
          className={cn(
            "pointer-events-none fixed left-0 top-0 z-[100] flex h-7 w-max max-w-[min(18rem,calc(100vw-16px))] items-center gap-1.5 rounded-md border bg-popover px-1.5 text-xs text-popover-foreground shadow-md",
            (dragState === "over" || dragState === "agent") && "border-primary bg-primary/10 text-primary",
          )}>
          <ContextResourceIcon resource={dragResource} className="size-4" />
          {previewLabel && <span className="truncate">{previewLabel}</span>}
        </div>,
        document.body,
      )}
    </Popover>
  );
}
