import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { GripVertical } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Point } from "./drawing";

const DEFAULT_TOOLBAR_POSITION = { x: 50, y: 100 };

function clampPercent(value: number) {
  return Math.min(100, Math.max(0, value));
}

export function MarkupToolbar({ children }: { children: ReactNode }) {
  const { t } = useTranslation("acp", { keyPrefix: "image" });
  const [toolbarPosition, setToolbarPosition] = useState(DEFAULT_TOOLBAR_POSITION);
  const toolbarBounds = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const toolbarDrag = useRef<{ pointer: number; offset: Point } | null>(null);

  // Keep the bottom of the image reachable when tools wrap in narrow panes.
  const [height, setHeight] = useState(38);
  useLayoutEffect(() => {
    const bar = toolbar.current;
    if (!bar) return;
    const measure = () => setHeight(bar.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  function startToolbarDrag(event: PointerEvent<HTMLButtonElement>) {
    const bounds = toolbar.current?.getBoundingClientRect();
    if (!bounds || !event.isPrimary || event.button !== 0) return;
    toolbarDrag.current = {
      pointer: event.pointerId,
      offset: { x: event.clientX - bounds.left, y: event.clientY - bounds.top },
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveToolbar(event: PointerEvent<HTMLButtonElement>) {
    const drag = toolbarDrag.current;
    const bounds = toolbarBounds.current?.getBoundingClientRect();
    const bar = toolbar.current?.getBoundingClientRect();
    if (drag?.pointer !== event.pointerId || !bounds || !bar) return;
    const freeWidth = bounds.width - bar.width;
    const freeHeight = bounds.height - bar.height;
    setToolbarPosition(current => ({
      x: freeWidth > 0 ? clampPercent((event.clientX - bounds.left - drag.offset.x) / freeWidth * 100) : current.x,
      y: freeHeight > 0 ? clampPercent((event.clientY - bounds.top - drag.offset.y) / freeHeight * 100) : current.y,
    }));
  }

  function stopToolbarDrag(event: PointerEvent<HTMLButtonElement>) {
    if (toolbarDrag.current?.pointer === event.pointerId) toolbarDrag.current = null;
  }

  return <>
    <div aria-hidden className="max-h-[40%] shrink-0" style={{ height: height + 10 }} />
    <div className="pointer-events-none absolute inset-2 z-20" ref={toolbarBounds}>
      <div ref={toolbar} role="group" aria-label={t("toolbar")}
        className="pointer-events-auto absolute flex max-h-full w-max max-w-full flex-wrap items-center justify-center gap-0.5 @min-[420px]/stage:gap-1 overflow-auto rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg"
        style={{
          left: `${toolbarPosition.x}%`,
          top: `${toolbarPosition.y}%`,
          transform: `translate(-${toolbarPosition.x}%, -${toolbarPosition.y}%)`,
        }}>
        <button type="button" aria-label={t("moveToolbar")} title={t("moveToolbar")}
          className="inline-flex size-7 shrink-0 touch-none cursor-grab items-center justify-center rounded-md text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
          onPointerDown={startToolbarDrag} onPointerMove={moveToolbar}
          onPointerUp={stopToolbarDrag} onPointerCancel={stopToolbarDrag} onLostPointerCapture={stopToolbarDrag}
          onDoubleClick={() => setToolbarPosition(DEFAULT_TOOLBAR_POSITION)}
          onKeyDown={event => {
            const step = event.shiftKey ? 20 : 5;
            switch (event.key) {
              case "ArrowLeft": setToolbarPosition(({ x, y }) => ({ x: clampPercent(x - step), y })); break;
              case "ArrowRight": setToolbarPosition(({ x, y }) => ({ x: clampPercent(x + step), y })); break;
              case "ArrowUp": setToolbarPosition(({ x, y }) => ({ x, y: clampPercent(y - step) })); break;
              case "ArrowDown": setToolbarPosition(({ x, y }) => ({ x, y: clampPercent(y + step) })); break;
              case "Home": setToolbarPosition(DEFAULT_TOOLBAR_POSITION); break;
              default: return;
            }
            event.preventDefault();
            event.stopPropagation();
          }}>
          <GripVertical className="size-4" aria-hidden="true" />
        </button>
        {children}
      </div>
    </div>
  </>;
}
