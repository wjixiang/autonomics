import type { PageViewport, PDFDocumentProxy } from "pdfjs-dist";

export function downloadCopy(blob: Blob, filename: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}
type Region = {
  left: number;
  top: number;
  width: number;
  height: number;
  space: "pdf";
};

export async function regionPng(
  doc: PDFDocumentProxy,
  n: number,
  rect: Region,
) {
  const page = await doc.getPage(n);
  const viewport = page.getViewport({ scale: 2, rotation: 0 });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width * rect.width);
  canvas.height = Math.ceil(viewport.height * rect.height);
  await page.render({
    canvas,
    viewport,
    transform: [
      1,
      0,
      0,
      1,
      -rect.left * viewport.width,
      -(1 - rect.top - rect.height) * viewport.height,
    ],
  }).promise;
  canvas.toBlob((blob) => {
    if (blob) downloadCopy(blob, "region-" + n + ".png");
  });
}

export function captureRegion(
  event: PointerEvent,
  wrapper: HTMLElement,
  v: PageViewport,
  save: (rect: Region) => void,
) {
  event.preventDefault();
  event.stopPropagation();
  wrapper.setPointerCapture(event.pointerId);
  const bounds = wrapper.getBoundingClientRect();
  const preview = document.createElement("div");
  preview.style.cssText =
    "position:absolute;z-index:8;pointer-events:none;border:2px solid #3182ce;background:#3182ce22";
  wrapper.append(preview);
  const x = event.clientX - bounds.left,
    y = event.clientY - bounds.top;
  const move = (e: PointerEvent) => {
    const endX = Math.max(0, Math.min(bounds.width, e.clientX - bounds.left));
    const endY = Math.max(0, Math.min(bounds.height, e.clientY - bounds.top));
    Object.assign(preview.style, {
      left: Math.min(x, endX) + "px",
      top: Math.min(y, endY) + "px",
      width: Math.abs(x - endX) + "px",
      height: Math.abs(y - endY) + "px",
    });
    return v.convertToPdfPoint(
      (endX * v.width) / bounds.width,
      (endY * v.height) / bounds.height,
    );
  };
  const finish = (e: PointerEvent) => {
    if (e.pointerId !== event.pointerId) return;
    wrapper.removeEventListener("pointermove", move);
    wrapper.removeEventListener("pointerup", finish);
    wrapper.removeEventListener("lostpointercapture", finish);
    preview.remove();
    if (e.type !== "pointerup") return;
    const [a, b] = v.convertToPdfPoint(
      (x * v.width) / bounds.width,
      (y * v.height) / bounds.height,
    );
    const [c, d] = move(e);
    const [x0, y0, x1, y1] = v.viewBox;
    const rect = {
      space: "pdf" as const,
      left: (Math.min(a, c) - x0) / (x1 - x0),
      top: (Math.min(b, d) - y0) / (y1 - y0),
      width: Math.abs(c - a) / (x1 - x0),
      height: Math.abs(d - b) / (y1 - y0),
    };
    if (rect.width >= 0.003 && rect.height >= 0.003) save(rect);
  };
  wrapper.addEventListener("pointermove", move);
  wrapper.addEventListener("pointerup", finish);
  wrapper.addEventListener("lostpointercapture", finish);
}
