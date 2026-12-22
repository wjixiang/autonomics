import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import type { ImageSize } from "./drawing";

export type ImageViewportState = {
  zoom: number | null;
  scrollLeft: number;
  scrollTop: number;
};

export function useImageZoom(
  natural: ImageSize | undefined,
  wheelZoom: boolean,
  viewportRef?: MutableRefObject<ImageViewportState | null>,
  failed = false,
) {
  const scroller = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [viewport, setViewport] = useState<ImageSize>({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number | null>(() => viewportRef?.current?.zoom ?? null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const pendingRestoreRef = useRef(Boolean(viewportRef?.current));
  const anchor = useRef<{ x: number; y: number; u: number; v: number } | null>(null);
  const fit = natural ? Math.min(1, Math.max(1, viewport.width - 32) / natural.width, Math.max(1, viewport.height - 32) / natural.height) : 1;
  const scale = zoom ?? fit;

  useEffect(() => {
    if (failed && viewportRef?.current) {
      pendingRestoreRef.current = true;
    }
  }, [failed, viewportRef]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!pendingRestoreRef.current || !natural || failed) return;
    const element = scroller.current;
    const saved = viewportRef?.current;
    if (element && saved) {
      const maxLeft = Math.max(0, element.scrollWidth - element.clientWidth);
      const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
      element.scrollLeft = Math.min(Math.max(0, saved.scrollLeft), maxLeft);
      element.scrollTop = Math.min(Math.max(0, saved.scrollTop), maxTop);
    }
    pendingRestoreRef.current = false;
  }, [natural, failed, scale, viewportRef]);

  useEffect(() => {
    const element = scroller.current;
    if (!element || !viewportRef) return;
    const recordScroll = () => {
      if (pendingRestoreRef.current || !natural || failed) return;
      viewportRef.current = {
        zoom: zoomRef.current,
        scrollLeft: element.scrollLeft,
        scrollTop: element.scrollTop,
      };
    };
    element.addEventListener("scroll", recordScroll, { passive: true });
    return () => element.removeEventListener("scroll", recordScroll);
  }, [natural, failed, viewportRef]);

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
    if (viewportRef && !pendingRestoreRef.current && natural && !failed && scroller.current) {
      viewportRef.current = {
        zoom: zoomRef.current,
        scrollLeft: scroller.current.scrollLeft,
        scrollTop: scroller.current.scrollTop,
      };
    }
  }, [scale, natural, failed, viewportRef]);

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
