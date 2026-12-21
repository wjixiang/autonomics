import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ImageSize } from "./drawing";

export function useImageZoom(natural: ImageSize | undefined, wheelZoom: boolean) {
  const scroller = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [viewport, setViewport] = useState<ImageSize>({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number | null>(null);
  const anchor = useRef<{ x: number; y: number; u: number; v: number } | null>(null);
  const fit = natural ? Math.min(1, Math.max(1, viewport.width - 32) / natural.width, Math.max(1, viewport.height - 32) / natural.height) : 1;
  const scale = zoom ?? fit;

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const changeZoom = useCallback((factor: number, clientX?: number, clientY?: number) => {
    const view = scroller.current?.getBoundingClientRect();
    const before = image.current?.getBoundingClientRect();
    if (!view || !before?.width || !before.height) return;
    const x = clientX ?? view.left + view.width / 2;
    const y = clientY ?? view.top + view.height / 2;
    anchor.current = { x, y, u: (x - before.left) / before.width, v: (y - before.top) / before.height };
    setZoom(current => Math.max(Math.min(fit, 0.05), Math.min(16, (current ?? fit) * factor)));
  }, [fit]);

  useLayoutEffect(() => {
    const point = anchor.current;
    const after = image.current?.getBoundingClientRect();
    if (point && after) {
      scroller.current?.scrollBy(after.left + after.width * point.u - point.x, after.top + after.height * point.v - point.y);
    }
    anchor.current = null;
  }, [scale]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    function onWheel(event: WheelEvent) {
      if (!wheelZoom && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (natural && event.deltaY) changeZoom(event.deltaY < 0 ? 1.25 : 0.8, event.clientX, event.clientY);
    }
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [changeZoom, natural, wheelZoom]);

  function resetZoom(value: 1 | null) {
    anchor.current = null;
    setZoom(value);
  }
  return { scroller, image, scale, zoom, changeZoom, resetZoom };
}
