import { PDFDocument, PDFHexString } from "pdf-lib";
import type { ReaderAnnotation } from "./annotation-inspector";

// Always parse a copy and preserve any existing PDF annotations.
export async function annotatedCopy(
  bytes: Uint8Array,
  annotations: ReaderAnnotation[],
) {
  const doc = await PDFDocument.load(bytes.slice(), { updateMetadata: false });
  for (const a of annotations) {
    const subtype = {
      highlight: "Highlight",
      underline: "Underline",
      area: "Square",
      comment: "Text",
    }[a.kind ?? "highlight"];
    if (!a.page || !a.rects?.length || !subtype) continue;
    const page = doc.getPage(a.page - 1);
    const { x, y, width, height } = page.getCropBox();
    const color = /^#[0-9a-f]{6}$/i.test(a.color ?? "") ? a.color! : "#ffd400";
    const rgb = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255);
    for (const r of a.rects) {
      if (r.space === "char") continue;
      const left = x + r.left * width,
        right = left + r.width * width;
      const bottom =
        y + (r.space === "pdf" ? r.top : 1 - r.top - r.height) * height;
      const top = bottom + r.height * height;
      const dict = doc.context.obj({
        Type: "Annot",
        Subtype: subtype,
        Rect: [left, bottom, right, top],
        C: rgb,
        F: 4,
        Contents: PDFHexString.fromText(
          [a.content, a.comment, ...(a.tags ?? [])].filter(Boolean).join("\n"),
        ),
        ...(subtype === "Underline" || subtype === "Highlight"
          ? { QuadPoints: [left, top, right, top, left, bottom, right, bottom] }
          : {}),
      });
      page.node.addAnnot(doc.context.register(dict));
    }
  }
  return doc.save();
}
