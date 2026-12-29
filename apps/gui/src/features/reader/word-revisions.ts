import { CitationFields, type WordWritingTools } from "./word-citation-fields";
import { diffArrays } from "diff";
import type { DocumentClient, ParaDirty, RunSet } from "@p10node/office-engine";
import { paragraphAddresses, reviewLive, type LiveChange } from "./word-live-review";
import { deflateSync, inflateSync, strFromU8, strToU8, unzipSync, zipSync } from "fflate";

const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const part = "word/document.xml";
const author = "Autonomics";
const serializer = new XMLSerializer();
const xml = (node: Node) => serializer.serializeToString(node);
const child = (node: Element | undefined, name: string) =>
  node && Array.from(node.children).find(el => el.namespaceURI === word && el.localName === name);
const elements = (node: Document | Element, name: string) => Array.from(node.getElementsByTagNameNS(word, name));
const make = (doc: Document, name: string) => doc.createElementNS(word, "w:" + name);
const copy = (node: Element) => node.cloneNode(true) as Element;
const ours = (node?: Element | null) => node?.getAttributeNS(word, "author") === author;

function parse(bytes: Uint8Array) {
  const files = unzipSync(bytes, { filter: file => file.name === part });
  if (!files[part]) return;
  // The editor can introduce the first relationship into a text-only file.
  let source = strFromU8(files[part]);
  if (source.includes("r:embed=") && !source.includes("xmlns:r=")) {
    source = source.replace("<w:document", '<w:document xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"');
  }
  const doc = new DOMParser().parseFromString(source, "application/xml");
  if (doc.documentElement.localName === "document" && !doc.querySelector("parsererror")) return doc;
}

function write(bytes: Uint8Array, doc: Document) {
  const files = unzipSync(bytes);
  files[part] = strToU8(xml(doc));
  return zipSync(files) as Uint8Array<ArrayBuffer>;
}

// The session retains the original archive for image previews and undo.
// Only the worker's result buffer can be transferred without detaching it.
async function writeArchive(bytes: Uint8Array, doc: Document, parts?: Record<string, Uint8Array>) {
  const worker = new Worker(new URL("./word-archive.worker.ts", import.meta.url), { type: "module" });
  try {
    return await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => reject(new Error(event.message || "Cannot write Word archive"));
      worker.onmessageerror = () => reject(new Error("Cannot read Word archive result"));
      worker.postMessage({ bytes, source: xml(doc), parts });
    });
  } finally {
    worker.terminate();
  }
}

function properties(node: Element, name: string) {
  const existing = child(node, name);
  if (existing) return existing;
  const props = make(node.ownerDocument, name);
  node.prepend(props);
  return props;
}

function paragraphMark(p: Element) {
  const r = child(child(p, "pPr"), "rPr");
  return child(r, "ins") ?? child(r, "del");
}

function image(run: Element) {
  return child(run, "drawing") ?? child(run, "pict");
}

function changes(doc: Document) {
  return elements(doc, "*").filter(el => {
    if (!ours(el)) return false;
    if (["rPrChange", "pPrChange"].includes(el.localName)) return true;
    if (!["ins", "del"].includes(el.localName)) return false;
    const run = child(el, "r");
    return run ? !!image(run) : el.parentElement?.parentElement?.localName === "pPr";
  });
}

// Include ordinary text revisions in the same reading order as structural
// changes. Leave compound/nested edits to the editor's native review tools.
function textMark(el: Element) {
  return ["ins", "del"].includes(el.localName) && !!child(el, "r") &&
    !!el.closest("*|p") && !el.parentElement?.closest("*|ins, *|del") &&
    !el.querySelector("*|ins, *|del, *|drawing, *|pict") &&
    !!el.querySelector("*|t, *|delText, *|noBreakHyphen, *|softHyphen, *|tab, *|ptab");
}

function groups(doc: Document) {
  const result: Element[][] = [];
  const structural = new Set(changes(doc));
  for (const el of elements(doc, "*")) {
    if (!structural.has(el) && !textMark(el)) continue;
    const last = result.at(-1)?.[0];
    // Word can write the insertion on either side of a replacement.
    if (last && last.nextElementSibling === el && child(last, "r") && child(el, "r") &&
        last.localName !== el.localName && last.getAttributeNS(word, "author") === el.getAttributeNS(word, "author") &&
        structural.has(last) === structural.has(el)) result.at(-1)!.push(el);
    else result.push([el]);
  }
  return result;
}

function formatDetails(mark: Element, zh: boolean) {
  const before = mark.firstElementChild;
  const after = mark.parentElement;
  if (!before || !after) return [];
  const labels: Record<string, string> = zh ? {
    b: "加粗", i: "斜体", u: "下划线", strike: "删除线", sz: "字号", color: "文字颜色",
    rFonts: "字体", highlight: "突出显示", jc: "对齐", spacing: "间距", ind: "缩进",
    pStyle: "段落样式", rStyle: "字符样式", numPr: "列表", vertAlign: "上下标",
  } : {
    b: "Bold", i: "Italic", u: "Underline", strike: "Strikethrough", sz: "Font size", color: "Color",
    rFonts: "Font", highlight: "Highlight", jc: "Alignment", spacing: "Spacing", ind: "Indentation",
    pStyle: "Paragraph style", rStyle: "Character style", numPr: "List", vertAlign: "Baseline",
  };
  const values: Record<string, string> = zh ? {
    left: "左对齐", right: "右对齐", center: "居中", both: "两端对齐", single: "单线", none: "无",
    before: "段前", after: "段后", line: "行距", firstLine: "首行", hanging: "悬挂",
  } : {};
  function display(el?: Element) {
    if (!el) return zh ? "默认" : "Default";
    const value = el.getAttributeNS(word, "val");
    switch (el.localName) {
      case "b": case "i": case "strike":
        return ["0", "false", "off"].includes(value ?? "") ? (zh ? "关" : "Off") : (zh ? "开" : "On");
      case "sz": return Number(value) / 2 + " pt";
      case "color": return value === "auto" ? (zh ? "自动" : "Auto") : "#" + value;
      case "numPr": return child(el, "numId")?.getAttributeNS(word, "val") ?? "–";
    }
    if (value) return values[value] ?? value;
    return [...new Set(Array.from(el.attributes, attr => {
      if (el.localName === "rFonts") return attr.value;
      const n = attr.localName;
      if (n === "line" && (el.getAttributeNS(word, "lineRule") ?? "auto") === "auto") return Number(attr.value) / 240 + "×";
      return (values[n] ?? n) + " " + (Number.isFinite(+attr.value) ? +attr.value / 20 + " pt" : attr.value);
    }))].join(", ") || "–";
  }
  return Object.entries(labels).flatMap(([name, label]) => {
    const from = display(child(before, name)), to = display(child(after, name));
    return from === to ? [] : [{ label, from, to }];
  });
}

// Resolve only embedded raster parts. Never follow external image links.
function picturePreviews(bytes: Uint8Array) {
  const rels = "word/_rels/document.xml.rels";
  const files = unzipSync(bytes, { filter: f => f.name === rels });
  const paths = new Map<string, string>();
  if (files[rels]) {
    const doc = new DOMParser().parseFromString(strFromU8(files[rels]), "application/xml");
    for (const el of Array.from(doc.getElementsByTagNameNS("*", "Relationship"))) {
      const target = el.getAttribute("Target") ?? "";
      if (el.getAttribute("TargetMode") === "External" || !/^media\/[^/]+\.(png|jpeg|jpg|webp|gif)$/i.test(target)) continue;
      paths.set(el.getAttribute("Id")!, "word/" + target);
    }
  }
  const wanted = new Set(paths.values());
  const media = unzipSync(bytes, { filter: f => wanted.has(f.name) && f.originalSize <= 12_000_000 });
  return (mark?: Element) => {
    const id = mark?.getElementsByTagNameNS("*", "blip")[0]?.getAttributeNS(
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships", "embed");
    const path = id && paths.get(id);
    if (!path || !media[path]) return;
    return new Blob([media[path].slice()], { type: "image/" + path.split(".").pop()!.toLowerCase().replace("jpg", "jpeg") });
  };
}

function imageDetails(el?: Element) {
  const extent = el?.getElementsByTagNameNS("*", "extent")[0];
  const prop = el?.getElementsByTagNameNS("*", "docPr")[0];
  const cm = (key: string) => +(Number(extent?.getAttribute(key)) / 360000).toFixed(2);
  return [prop?.getAttribute("descr") || prop?.getAttribute("name"), extent && cm("cx") + " × " + cm("cy") + " cm"]
    .filter(Boolean).join(" · ");
}

function restoreDeletedText(deleted: Element) {
  const restored = make(deleted.ownerDocument, deleted.localName === "delInstrText" ? "instrText" : "t");
  restored.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
  restored.textContent = deleted.textContent;
  deleted.replaceWith(restored);
}

function resolve(doc: Document, accept: boolean, marks = changes(doc)) {
  for (const mark of marks.reverse()) {
    const parent = mark.parentElement!;
    if (mark.localName.endsWith("Change")) {
      if (accept) mark.remove();
      else {
        const restored = mark.firstElementChild!;
        if (parent.localName === "pPr") {
          const section = child(parent, "sectPr");
          const boundary = paragraphMark(parent.parentElement!);
          if (boundary) properties(restored, "rPr").append(boundary);
          if (section) restored.append(section);
        }
        parent.replaceWith(restored);
      }
    } else if (parent.localName === "rPr") {
      const p = parent.parentElement!.parentElement!;
      mark.remove();
      if (!parent.childElementCount) parent.remove();
      if ((mark.localName === "del") === accept) {
        const next = p.nextElementSibling;
        if (next?.localName !== "p") throw Error("Cannot join these Word paragraphs");
        child(p, "pPr")?.remove();
        next.prepend(...Array.from(p.childNodes));
        p.remove();
        const props = child(next, "pPr");
        if (props) next.prepend(props);
      }
    } else if ((mark.localName === "ins") === accept) {
      for (const deleted of elements(mark, "delText")) restoreDeletedText(deleted);
      for (const deleted of elements(mark, "delInstrText")) restoreDeletedText(deleted);
      mark.replaceWith(...Array.from(mark.childNodes));
    }
    else mark.remove();
  }
}

type Token = {
  key: string;
  node: Element;
  offset: number;
  mark?: Element;
  previous?: Element;
  removed?: Token[];
};

// Align characters independently of run boundaries. Word splits a single run
// into several when a selection is formatted. The final paragraph mark is fixed.
function tokens(doc: Document, citations?: CitationFields) {
  const list = citations?.bibliographyParagraph(doc);
  const result: Token[] = [];
  for (const p of elements(doc, "p")) {
    if (p === list) continue;
    for (const run of elements(p, "r")) {
      if (run.closest("*|p") !== p) continue;
      const drawing = image(run);
      if (drawing) {
        const parent = run.parentElement!;
        const refs = Array.from(drawing.getElementsByTagName("*"))
          .filter(el => ["blip", "extent", "imagedata", "shape", "srcRect", "xfrm"].includes(el.localName));
        result.push({ key: "image:" + refs.map(xml).join(""), node: run, offset: 0,
          mark: ours(parent) ? parent : undefined });
        continue;
      }
      const previous = child(child(run, "rPr"), "rPrChange");
      for (const text of Array.from(run.children).filter(n => ["t", "delText"].includes(n.localName))) {
        let offset = 0;
        for (const key of text.textContent ?? "") {
          result.push({ key, node: text, offset, previous: ours(previous) ? previous : undefined });
          offset += key.length;
        }
      }
    }
    const mark = paragraphMark(p);
    const previous = child(child(p, "pPr"), "pPrChange");
    const following = p.nextElementSibling === list ? list.nextElementSibling : p.nextElementSibling;
    result.push({ key: following?.localName === "p" ? "break" : "end", node: p, offset: 0,
      mark: ours(mark) ? mark : undefined, previous: ours(previous) ? previous : undefined });
  }
  return result;
}

function plainProperties(node: Element, name: string) {
  const props = child(node, name);
  const clean = props ? copy(props) : make(node.ownerDocument, name);
  child(clean, name + "Change")?.remove();
  if (name === "pPr") {
    const r = child(clean, "rPr");
    for (const kind of ["ins", "del"]) child(r, kind)?.remove();
    if (r && !r.childElementCount) r.remove();
    child(clean, "sectPr")?.remove();
  }
  return clean;
}

const owner = (t: Token) => t.node.localName === "p" ? t.node : t.node.parentElement!;
const structural = (t: Token) => t.key === "break" || t.node.localName === "r";

// Split at a revision boundary without losing run styles or surrounding fields.
function split(text: Element, offset: number) {
  const run = text.parentElement!;
  if (!offset && (!text.previousElementSibling || text.previousElementSibling.localName === "rPr")) return run;
  const right = run.cloneNode(false) as Element;
  const style = child(run, "rPr");
  if (style) right.append(copy(style));
  const tail = copy(text);
  tail.textContent = text.textContent!.slice(offset);
  text.textContent = text.textContent!.slice(0, offset);
  for (const el of [text, tail]) el.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
  right.append(tail);
  while (text.nextSibling) right.append(text.nextSibling);
  run.after(right);
  return right;
}

function insertDeleted(token: Token, before: Element, mark: Element) {
  const p = before.localName === "p" ? before : before.closest("*|p")!;
  let anchor: Element | null = before === p ? null : before;
  while (anchor && anchor.parentElement !== p) anchor = anchor.parentElement;
  if (token.key === "break") {
    const left = make(p.ownerDocument, "p");
    const style = plainProperties(token.node, "pPr");
    left.append(style);
    properties(style, "rPr").append(mark);
    for (const n of Array.from(p.children)) {
      if (n === anchor) break;
      if (n.localName !== "pPr") left.append(n);
    }
    p.before(left);
  } else {
    const run = make(p.ownerDocument, "r");
    const style = child(token.node, "rPr");
    if (style) run.append(copy(style));
    run.append(copy(image(token.node)!));
    mark.append(run);
    p.insertBefore(mark, anchor);
  }
}

function annotate(old: Document, doc: Document, tracking: boolean, citations?: CitationFields) {
  const a = tokens(old, citations);
  const b = tokens(doc, citations);
  const diff = diffArrays(a.map(t => t.key), b.map(t => t.key), { maxEditLength: 20000 });
  if (!diff) throw Error("Too many changes to compare Word revisions");
  let id = 0;
  for (const el of elements(doc, "*")) id = Math.max(id, Number(el.getAttributeNS(word, "id")) || 0);
  const date = new Date().toISOString();
  const drawingIds = new Set(Array.from(doc.getElementsByTagNameNS("*", "docPr"), el => el.getAttribute("id")));
  let nextDrawing = 1;
  function mark(kind: string, prior?: Element) {
    const el = make(doc, kind);
    el.setAttributeNS(word, "w:id", String(++id));
    el.setAttributeNS(word, "w:author", author);
    el.setAttributeNS(word, "w:date", prior?.getAttributeNS(word, "date") ?? date);
    return el;
  }
  let i = 0, j = 0;
  let removed: Token[] = [];
  let lastOld: Element | undefined, lastNew: Element | undefined, previous: Element | undefined;
  for (const chunk of diff) {
    for (let k = 0; k < chunk.count; k++) {
      const from = chunk.added ? undefined : a[i++];
      if (chunk.removed) {
        if (from && structural(from) && from.mark?.localName !== "ins" && (tracking || from.mark)) removed.push(from);
        continue;
      }
      const to = b[j++];
      // Keep a previously deleted picture with its replacement even if
      // ordinary text has since been typed immediately before the picture.
      const beforeReplacement = chunk.added && a[i]?.mark?.localName === "ins" &&
        removed.at(-1)?.mark?.localName === "del" && a[i].node.localName === "r";
      if (removed.length && !beforeReplacement) {
        to.removed = removed;
        removed = [];
      }
      if (structural(to)) {
        if (from?.mark?.localName === "ins" || (!from && tracking)) to.mark = mark("ins", from?.mark);
        if (to.node.localName === "r") continue;
      }
      if (!from || (!tracking && !from.previous)) continue;
      const left = owner(from), right = owner(to);
      if (left !== lastOld || right !== lastNew) {
        lastOld = left;
        lastNew = right;
        const name = right.localName === "p" ? "pPr" : "rPr";
        const original = from.previous?.firstElementChild ?? plainProperties(left, name);
        const now = plainProperties(right, name);
        previous = undefined;
        if (!original.isEqualNode(now) && (tracking || plainProperties(left, name).isEqualNode(now))) {
          previous = mark(name + "Change", from.previous);
          previous.append(copy(original));
        }
      }
      to.previous = previous;
    }
  }
  // Work backwards so offsets still address the original text nodes.
  for (let n = b.length - 1; n >= 0; n--) {
    const t = b[n];
    const prev = b[n - 1];
    let anchor = t.node;
    if (anchor.localName === "p") {
      if (t.mark) properties(properties(anchor, "pPr"), "rPr").append(t.mark);
      if (t.previous) properties(anchor, "pPr").append(t.previous);
    } else if (anchor.localName === "r") {
      if (t.mark) {
        anchor.before(t.mark);
        t.mark.append(anchor);
        anchor = t.mark;
      }
    } else {
      if (!t.removed && prev?.node === t.node && prev.previous === t.previous) continue;
      if (!t.removed && !t.previous && !(prev?.node === t.node && prev.previous)) continue;
      anchor = split(t.node, t.offset);
      if (t.previous) properties(anchor, "rPr").append(copy(t.previous));
    }
    for (const deleted of t.removed ?? []) {
      const deletion = mark("del", deleted.mark);
      insertDeleted(deleted, anchor, deletion);
      for (const drawing of Array.from(deletion.getElementsByTagNameNS("*", "docPr"))) {
        if (drawingIds.has(drawing.getAttribute("id"))) {
          while (drawingIds.has(String(nextDrawing))) nextDrawing++;
          drawing.setAttribute("id", String(nextDrawing));
        }
        drawingIds.add(drawing.getAttribute("id"));
      }
    }
  }
}

function originalRun(props: Element): RunSet {
  const value = (name: string) => child(props, name)?.getAttributeNS(word, "val") ?? null;
  const toggle = (name: string) => child(props, name) ? !["0", "false", "off"].includes(value(name) ?? "") : null;
  const font = child(props, "rFonts");
  return {
    b: toggle("b"), i: toggle("i"), strike: toggle("strike"), u: value("u"),
    sz: value("sz") ? Number(value("sz")) / 2 : null,
    color: value("color") && value("color") !== "auto" ? "#" + value("color") : null,
    font: font?.getAttributeNS(word, "ascii") ?? font?.getAttributeNS(word, "eastAsia") ?? null,
    hl: value("highlight"), va: value("vertAlign") === "superscript" ? "sup" : value("vertAlign") === "subscript" ? "sub" : null,
  };
}

function originalParagraph(props: Element, current: Element): ParaDirty {
  const result: ParaDirty = {};
  const align = child(props, "jc")?.getAttributeNS(word, "val");
  if (align || child(current, "jc")) result.align = align === "both" ? "justify" : align as ParaDirty["align"] ?? null;
  if (child(props, "pStyle") || child(current, "pStyle")) result.style = child(props, "pStyle")?.getAttributeNS(word, "val") ?? "";
  for (const key of ["before", "after", "line"] as const) {
    const amount = child(props, "spacing")?.getAttributeNS(word, key);
    if (amount || child(current, "spacing")?.hasAttributeNS(word, key)) {
      result[key] = amount ? Number(amount) / (key === "line" ? 240 : 20) : null;
    }
  }
  if (child(props, "ind") || child(current, "ind")) result.indL = Number(child(props, "ind")?.getAttributeNS(word, "left") ?? 0) / 20;
  if (child(props, "numPr") || child(current, "numPr")) {
    const num = child(props, "numPr");
    result.list = num ? "number" : "none";
    result.ilvl = Number(child(num, "ilvl")?.getAttributeNS(word, "val") ?? 0);
  }
  return result;
}

// Word offsets count UTF-16 units and one position per inline object.
// Deleted paragraph marks and pictures are absent from the live final view.
function runText(run: Element) {
  const children = Array.from(run.children);
  const text = children.map(el => {
    if (el.localName === "t" || el.localName === "delText") return el.textContent ?? "";
    if (el.localName === "noBreakHyphen") return "\u2011";
    if (el.localName === "softHyphen") return "\u00ad";
    if (el.localName === "tab" || el.localName === "ptab") return "\t";
    if (["br", "cr"].includes(el.localName)) return "\n";
    return ["drawing", "pict", "sym", "footnoteReference", "endnoteReference"].includes(el.localName) ? "\uFFFC" : "";
  }).join("");
  // The engine keeps a run containing only field codes as one opaque inline,
  // even when several instructions share it. Result runs already have text.
  if (!text && children.some(el => ["fldChar", "instrText", "delInstrText"].includes(el.localName))) return "\uFFFC";
  return text;
}

function revisionText(mark: Element) {
  return elements(mark, "r").map(runText).join("");
}

// Rewriting a paragraph can split an imported revision into a separate
// w:ins/w:del per field code and styled run. Only its first part keeps the
// original ID. Remember the complete range, reserving other IDs as boundaries.
function fieldRevisions(doc: Document) {
  const original = new Map<string, string>();
  if (!doc.querySelector("*|ins *|fldChar, *|del *|fldChar")) return original;
  for (const mark of [...elements(doc, "ins"), ...elements(doc, "del")]) {
    const id = mark.getAttributeNS(word, "id");
    if (!id) continue;
    const field = !original.has(id) && mark.querySelector("*|fldChar") && textMark(mark);
    original.set(id, field ? revisionText(mark) : "");
  }
  return original;
}

function restoreFieldRevisions(doc: Document, original: Map<string, string>) {
  if (!original.size) return false;
  let changed = false;
  for (const mark of [...elements(doc, "ins"), ...elements(doc, "del")]) {
    const expected = original.get(mark.getAttributeNS(word, "id") ?? "");
    if (!expected) continue;
    let text = revisionText(mark);
    const parts: Element[] = [];
    let next = mark.nextElementSibling;
    while (next && text.length < expected.length) {
      const id = next.getAttributeNS(word, "id");
      if (!id || original.has(id) || next.namespaceURI !== word || next.localName !== mark.localName ||
          next.getAttributeNS(word, "author") !== mark.getAttributeNS(word, "author") ||
          next.getAttributeNS(word, "date") !== mark.getAttributeNS(word, "date") || !child(next, "r")) break;
      parts.push(next);
      text += revisionText(next);
      next = next.nextElementSibling;
    }
    if (text !== expected) continue;
    for (const part of parts) {
      mark.append(...Array.from(part.childNodes));
      part.remove();
      changed = true;
    }
  }
  // Native undo/redo restores opaque runs verbatim, even after unwrapping
  // the deletion. Reactivate instructions in the exported document too.
  for (const deleted of elements(doc, "delInstrText")) {
    if (deleted.closest("*|del, *|moveFrom")) continue;
    restoreDeletedText(deleted);
    changed = true;
  }
  return changed;
}

function revisionOffset(p: Element, anchor: Element, boundary: boolean) {
  let offset = 0;
  let part: Element | null = p;
  while (part) {
    for (const run of elements(part, "r")) {
      if (part === p && !boundary && (run === anchor || anchor.contains(run))) break;
      if (image(run) && ours(run.parentElement) && run.parentElement?.localName === "del") continue;
      offset += runText(run).length;
    }
    const prev: Element | null = part.previousElementSibling;
    const mark: Element | undefined = prev ? paragraphMark(prev) : undefined;
    part = prev && mark?.localName === "del" && ours(mark) ? prev : null;
  }
  return offset;
}

function liveChange(group: Element[], paragraph: number, bytes: Uint8Array): LiveChange {
  const el = group[0];
  const p = el.closest("*|p")!;
  const isText = textMark(el);
  const boundary = el.parentElement?.localName === "rPr" && !el.localName.endsWith("Change");
  const anchor = el.localName === "rPrChange" ? el.parentElement!.parentElement! : el;
  const offset = revisionOffset(p, anchor, boundary);
  const change: LiveChange = { paragraph, offset, length: 0 };
  if (isText) {
    change.revisionId = el.getAttributeNS(word, "id") ?? undefined;
    change.text = group.map(revisionText).join("");
    change.length = change.text.length;
  } else if (el.localName === "rPrChange") {
    change.length = runText(anchor).length;
    change.format = originalRun(el.firstElementChild!);
  } else if (el.localName === "pPrChange") {
    change.paragraphStyle = originalParagraph(el.firstElementChild!, el.parentElement!);
  } else if (boundary) {
    change.boundary = el.localName === "ins" ? "split" : "join";
  } else {
    const remove = group.some(mark => mark.localName === "ins");
    const old = group.find(mark => mark.localName === "del");
    change.length = remove ? 1 : 0;
    change.picture = { remove };
    if (old) {
      const rid = old.getElementsByTagNameNS("*", "blip")[0]?.getAttributeNS(
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships", "embed");
      const extent = old.getElementsByTagNameNS("*", "extent")[0];
      const path = "word/_rels/document.xml.rels";
      const rels = unzipSync(bytes, { filter: file => file.name === path })[path];
      const doc = new DOMParser().parseFromString(strFromU8(rels), "application/xml");
      const rel = Array.from(doc.getElementsByTagNameNS("*", "Relationship")).find(r => r.getAttribute("Id") === rid);
      const target = rel?.getAttribute("Target");
      if (!rid || !target || !extent || rel?.getAttribute("TargetMode") === "External") throw Error("Cannot restore this picture");
      change.picture.old = { t: "img", target: "word/" + target, rid,
        w: Number(extent.getAttribute("cx")) / 12700, h: Number(extent.getAttribute("cy")) / 12700 };
    }
  }
  return change;
}

export class WordRevisions {
  private linked = false;
  private readonly originalFields: Map<string, string>;
  private reviewGroups: Element[][] = [];
  private doc?: Document;
  private bytes: Uint8Array;
  private tracking = false;

  constructor(bytes: Uint8Array, private citations?: CitationFields) {
    this.bytes = bytes;
    // Leave unsupported or invalid input to the viewer's normal error UI.
    try { this.doc = parse(bytes); } catch { this.doc = undefined; }
    this.originalFields = this.doc ? fieldRevisions(this.doc) : new Map();
    if (this.doc && citations) this.linked = citations.prepare(bytes, this.doc);
  }

  // Feed the engine the final view. Keep unsupported revision markup outside
  // its serializer, which would otherwise erase it when rewriting a paragraph.
  view() {
    if (!this.doc) return this.bytes;
    const structural = changes(this.doc).length > 0;
    const clean = structural ? this.doc.cloneNode(true) as Document : this.doc;
    if (structural) resolve(clean, true);
    return structural || this.linked ? write(this.bytes, clean) : this.bytes;
  }

  async update(bytes: Uint8Array<ArrayBuffer>, tracking = this.tracking, exportFile = true, packet = this.citations?.packet) {
    if (!this.doc && !tracking && !this.tracking) return bytes;
    const next = parse(bytes);
    if (!next || !this.doc) throw Error("Cannot read Word revisions");
    const restored = restoreFieldRevisions(next, this.originalFields);
    if (this.tracking || changes(this.doc).length) annotate(this.doc, next, this.tracking, this.citations);
    this.doc = next;
    this.tracking = tracking;
    this.bytes = bytes;
    if (exportFile && packet && this.citations) {
      const copy = next.cloneNode(true) as Document;
      const parts = this.citations.export(copy, bytes, packet);
      return writeArchive(bytes, copy, parts);
    }
    return exportFile && (restored || changes(next).length) ? writeArchive(bytes, next) : bytes;
  }

  list(zh: boolean, client?: DocumentClient) {
    if (!this.doc) return [];
    const paragraphs = new Map<Element, number>();
    let line = 1;
    for (const p of elements(this.doc, "p")) {
      paragraphs.set(p, line);
      const boundary = paragraphMark(p);
      if (!ours(boundary) || boundary?.localName !== "del") line++;
    }
    const addresses = client ? paragraphAddresses(client) : [];
    let preview: ReturnType<typeof picturePreviews> | undefined;
    this.reviewGroups = groups(this.doc);
    return this.reviewGroups.map((group, id) => {
      const el = group[0];
      const p = el.closest("*|p")!;
      const kind = el.localName;
      const inserted = group.find(m => m.localName === "ins");
      const deleted = group.find(m => m.localName === "del");
      const text = textMark(el);
      const picture = !text && !!child(el, "r");
      if (picture) preview ??= picturePreviews(this.bytes);
      const format = kind.endsWith("Change");
      const label = text ? (group.length === 2 ? (zh ? "替换文字" : "Text replaced")
        : inserted ? (zh ? "插入文字" : "Text inserted") : (zh ? "删除文字" : "Text deleted"))
        : group.length === 2 ? (zh ? "修改图片" : "Image changed")
        : kind === "rPrChange" ? (zh ? "文字格式" : "Text formatting")
        : kind === "pPrChange" ? (zh ? "段落格式" : "Paragraph formatting")
        : picture ? (inserted ? (zh ? "插入图片" : "Image inserted") : (zh ? "删除图片" : "Image deleted"))
        : inserted ? (zh ? "拆分段落" : "Paragraph split") : (zh ? "合并段落" : "Paragraphs joined");
      const context = kind === "rPrChange" ? el.parentElement?.parentElement : p;
      const boundary = !format && !text && !picture;
      const paragraph = paragraphs.get(p) ?? 1;
      return {
        id, label, paragraph, pa: addresses[paragraph - 1] ?? String(paragraph - 1),
        offset: revisionOffset(p, kind === "rPrChange" ? el.parentElement!.parentElement! : el, boundary),
        type: text ? "text" : picture ? "image" : format ? "format" : "paragraph",
        author: el.getAttributeNS(word, "author"),
        date: el.getAttributeNS(word, "date")?.slice(0, 10),
        paragraphCount: line - 1,
        context: boundary ? p.textContent?.slice(-40) : context?.textContent,
        following: boundary ? p.nextElementSibling?.textContent?.slice(0, 40) : undefined,
        beforePicture: picture ? preview?.(deleted) : undefined,
        afterPicture: picture ? preview?.(inserted) : undefined,
        from: text && deleted ? revisionText(deleted) : picture ? imageDetails(deleted) : undefined,
        to: text && inserted ? revisionText(inserted) : picture ? imageDetails(inserted) : undefined,
        details: format ? formatDetails(el, zh) : [],
      };
    });
  }

  decide(client: DocumentClient, items: ReturnType<WordRevisions["list"]>, accept: boolean, zh: boolean, index?: number) {
    const doc = this.doc!;
    const first = index ?? 0;
    const selected = index === undefined ? this.reviewGroups : this.reviewGroups.slice(first, first + 1);
    if (!selected.length) return items;
    const edits = selected.map((group, i) => liveChange(group, items[first + i].paragraph, this.bytes));
    const structural = edits.some(edit => edit.text === undefined);
    // Text edits are fully represented by native history. For unsupported
    // marks retain only compressed document XML, never a copy of the media.
    const before = structural && deflateSync(strToU8(xml(doc)), { level: 1 });
    let after: Uint8Array;
    reviewLive(client, edits, accept, before ? undo => {
      this.doc = new DOMParser().parseFromString(strFromU8(inflateSync(undo ? before : after)), "application/xml");
    } : undefined);
    for (const group of selected.reverse()) resolve(doc, accept, group);
    if (before) after = deflateSync(strToU8(xml(doc)), { level: 1 });
    if (index === undefined) {
      this.reviewGroups = [];
      return [];
    }
    if (structural) return this.list(zh, client);
    this.reviewGroups.splice(index, 1);
    const removed = (accept ? items[index].from : items[index].to)?.length ?? 0;
    return items.flatMap((item, i) => i === index ? [] : [
      i > index && item.paragraph === items[index].paragraph ? { ...item, offset: item.offset - removed } : item,
    ]);
  }

}

// Queue snapshots in request order, including when a save immediately follows
// a toggle. The worker returns a Blob without committing the editor's dirty flag.
export class WordSession {
  revisions: WordRevisions;
  readonly citations: CitationFields;
  client?: import("@p10node/office-engine").DocumentClient;
  tracking = false;
  private pending = Promise.resolve();

  constructor(bytes: Uint8Array, writing: WordWritingTools) {
    this.citations = new CitationFields(writing);
    this.revisions = new WordRevisions(bytes, this.citations);
  }

  snapshot(file: Promise<Blob>, exportFile = false) {
    const tracking = this.tracking;
    const packet = this.citations.packet;
    const bytes = file.then(blob => blob.arrayBuffer()).then(buffer => new Uint8Array(buffer));
    const result = Promise.all([this.pending, bytes]).then(([, data]) => this.revisions.update(data, tracking, exportFile, packet));
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }
}
