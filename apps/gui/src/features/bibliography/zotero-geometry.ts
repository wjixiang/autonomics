import type { ZoteroObject } from "./zotero-bundle-model";

// PDF.js page.view is the unrotated crop box. The reader applies rotation later.
export function annotationPages(item: ZoteroObject) {
  const raw = item.annotationPosition ?? item.position;
  const position = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!Number.isSafeInteger(position?.pageIndex) || position.pageIndex < 0) {
    throw new Error("Invalid annotation page");
  }
  const pages = [{ page: position.pageIndex + 1, boxes: position.rects }];
  if (position.nextPageRects?.length) pages.push({ page: position.pageIndex + 2, boxes: position.nextPageRects });
  return pages;
}

export function normalizeBoxes(boxes: unknown, view: number[]) {
  const [x0, y0, x1, y1] = view;
  if (!Array.isArray(boxes) || !boxes.length || !(x1 > x0 && y1 > y0)) {
    throw new Error("Invalid PDF geometry");
  }
  return boxes.map((box) => {
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite))
      throw new Error("Invalid rectangle");
    const [left, bottom, right, top] = box;
    if (left < x0 || bottom < y0 || right > x1 || top > y1 || right <= left || top <= bottom) {
      throw new Error("Annotation outside PDF crop box");
    }
    return {
      left: (left - x0) / (x1 - x0),
      top: (bottom - y0) / (y1 - y0),
      width: (right - left) / (x1 - x0),
      height: (top - bottom) / (y1 - y0),
      space: "pdf",
    };
  });
}
