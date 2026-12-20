import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { Paperclip } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useContextBasket } from "./context-basket";
import { ContextResourceIcon } from "./context-resource-icon";
import type { ContextResource } from "./context-model";

export function contextDropTargetAt(x: number, y: number) {
  return document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-context-drop]") ?? null;
}

export function activateContextDropTarget(target: HTMLElement) {
  if (target.role === "tab" || target.hasAttribute("data-acp-session-row")) target.click();
}

// Keep snapshots in memory. Pointer capture also allows dragging images and
// selections on touch screens without exposing their contents to other apps.
export function useContextDrag(onLoaded: () => void) {
  const { t } = useTranslation("context");
  const basket = useContextBasket();
  const start = useRef<{
    id: number; x: number; y: number; resources: ContextResource[]; moving: boolean; right: boolean; element: HTMLDivElement;
  } | null>(null);
  const suppressMenuUntil = useRef(0);
  const [ghost, setGhost] = useState<{
    x: number; y: number; count: number; resource?: ContextResource; rect?: DOMRect;
  } | null>(null);

  const clearDrag = useCallback(() => {
    const drag = start.current;
    start.current = null;
    if (!drag) return;
    if (drag.right) {
      suppressMenuUntil.current = performance.now() + 500;
      if (drag.moving) delete document.documentElement.dataset.selectionDragCursor;
    }
    if (drag.element.hasPointerCapture(drag.id)) drag.element.releasePointerCapture(drag.id);
  }, []);

  const cancel = useCallback(() => {
    clearDrag();
    setGhost(null);
  }, [clearDrag]);

  useEffect(() => {
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    window.addEventListener("blur", cancel, { signal: events.signal });
    document.addEventListener("contextmenu", event => {
      if (event.button === 2 && (start.current?.right || performance.now() < suppressMenuUntil.current)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, options);
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && start.current?.right) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    }, options);
    return () => {
      events.abort();
      clearDrag();
    };
  }, [cancel, clearDrag]);

  function handlers(resources: ContextResource[]) {
    return {
      onPointerDown(event: PointerEvent<HTMLDivElement>) {
        const right = event.button === 2 && event.pointerType === "mouse";
        if (!event.isPrimary || (!right && event.button !== 0) || (event.target as Element).closest("button,input")) return;
        if (right) event.preventDefault();
        const element = event.currentTarget;
        element.setPointerCapture(event.pointerId);
        start.current = { id: event.pointerId, x: event.clientX, y: event.clientY, resources, moving: false, right, element };
      },
      onPointerMove(event: PointerEvent<HTMLDivElement>) {
        const drag = start.current;
        if (!drag || drag.id !== event.pointerId) return;
        const { clientX: x, clientY: y } = event;
        if (!drag.moving && Math.hypot(x - drag.x, y - drag.y) < 5) return;
        drag.moving = true;
        const rect = contextDropTargetAt(x, y)?.getBoundingClientRect();
        if (drag.right) document.documentElement.dataset.selectionDragCursor = rect ? "copy" : "grabbing";
        setGhost({ x, y, count: drag.resources.length, resource: drag.right ? drag.resources[0] : undefined, rect });
      },
      onPointerUp(event: PointerEvent<HTMLDivElement>) {
        const drag = start.current;
        if (!drag || drag.id !== event.pointerId) return;
        cancel();
        if (!drag.moving || !basket) return;
        const target = contextDropTargetAt(event.clientX, event.clientY);
        const scope = target?.dataset.contextDrop;
        if (!target || !scope) return;
        basket.forScope(scope, "").addMany(drag.resources.map(item => ({ ...item })));
        activateContextDropTarget(target);
        onLoaded();
      },
      onLostPointerCapture: cancel,
      onPointerCancel: cancel,
    };
  }

  const rect = ghost?.rect;
  const overlay = ghost && createPortal(
    <div className="pointer-events-none fixed inset-0 z-[100] overflow-hidden">
      {rect && <div className="absolute rounded bg-primary/10 ring-2 ring-inset ring-primary"
        style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }} />}
      <div className="absolute flex items-center gap-2 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg"
        style={{ left: Math.min(ghost.x + 12, window.innerWidth - 210), top: Math.min(ghost.y + 14, window.innerHeight - 48) }}>
        {ghost.resource ? <ContextResourceIcon resource={ghost.resource} className="size-3.5" /> : <Paperclip className="size-3.5" />}
        {ghost.resource && ghost.count === 1 ? <span className="max-w-40 truncate">{ghost.resource.title}</span> : ghost.count}
        <span>· {t(rect ? "tray.release" : "tray.drag")}</span>
      </div>
    </div>, document.body,
  );
  return { handlers, overlay };
}
