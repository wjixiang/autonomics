import { diffArrays } from "diff";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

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

// A resized or replaced picture is represented by two native Word marks.
// Resolve the adjacent deletion and insertion together in the review list.
function groups(doc: Document) {
  const result: Element[][] = [];
  for (const el of changes(doc)) {
    const last = result.at(-1)?.[0];
    if (last?.localName === "del" && el.localName === "ins" && last.nextElementSibling === el &&
        child(last, "r") && child(el, "r")) result.at(-1)!.push(el);
    else result.push([el]);
  }
  return result;
}

function resolve(doc: Document, accept: boolean, index?: number) {
  const marks = index === undefined ? changes(doc) : groups(doc)[index];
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
    } else if ((mark.localName === "ins") === accept) mark.replaceWith(...Array.from(mark.childNodes));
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
function tokens(doc: Document) {
  const result: Token[] = [];
  for (const p of elements(doc, "p")) {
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
    result.push({ key: p.nextElementSibling?.localName === "p" ? "break" : "end", node: p, offset: 0,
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

function annotate(old: Document, doc: Document, tracking: boolean) {
  const a = tokens(old);
  const b = tokens(doc);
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

export class WordRevisions {
  private doc?: Document;
  private bytes: Uint8Array;
  private tracking = false;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    // Leave unsupported or invalid input to the viewer's normal error UI.
    try { this.doc = parse(bytes); } catch { this.doc = undefined; }
  }

  // Feed the engine the final view. Keep unsupported revision markup outside
  // its serializer, which would otherwise erase it when rewriting a paragraph.
  view() {
    if (!this.doc || !changes(this.doc).length) return this.bytes;
    const clean = this.doc.cloneNode(true) as Document;
    resolve(clean, true);
    return write(this.bytes, clean);
  }

  update(bytes: Uint8Array<ArrayBuffer>, tracking = this.tracking) {
    if (!this.doc && !tracking && !this.tracking) return bytes;
    const next = parse(bytes);
    if (!next || !this.doc) throw Error("Cannot read Word revisions");
    if (this.tracking || changes(this.doc).length) annotate(this.doc, next, this.tracking);
    this.doc = next;
    this.tracking = tracking;
    this.bytes = bytes;
    return changes(next).length ? write(bytes, next) : bytes;
  }

  list(zh: boolean) {
    if (!this.doc) return [];
    const paragraphs = elements(this.doc, "p");
    return groups(this.doc).map(group => {
      const el = group[0];
      const p = el.closest("*|p")!;
      const kind = el.localName;
      const label = group.length === 2 ? (zh ? "修改图片" : "Image changed")
        : kind === "rPrChange" ? (zh ? "文字格式" : "Text formatting")
        : kind === "pPrChange" ? (zh ? "段落格式" : "Paragraph formatting")
        : child(el, "r") ? (kind === "ins" ? (zh ? "插入图片" : "Image inserted") : (zh ? "删除图片" : "Image deleted"))
        : kind === "ins" ? (zh ? "拆分段落" : "Paragraph split") : (zh ? "合并段落" : "Paragraphs joined");
      const context = kind === "rPrChange" ? el.parentElement?.parentElement : p;
      return { label, paragraph: paragraphs.indexOf(p) + 1, text: context?.textContent?.slice(0, 60) };
    });
  }

  decide(accept: boolean, index?: number) {
    const next = this.doc!.cloneNode(true) as Document;
    resolve(next, accept, index);
    this.bytes = write(this.bytes, next);
    this.doc = next;
    this.tracking = false;
    return this.view();
  }
}

// Queue snapshots in request order, including when a save immediately follows
// a toggle. The worker returns a Blob without committing the editor's dirty flag.
export class WordSession {
  revisions: WordRevisions;
  client?: import("@p10node/office-engine").DocumentClient;
  tracking = false;
  reviewed = false;
  private pending = Promise.resolve();

  constructor(bytes: Uint8Array) {
    this.revisions = new WordRevisions(bytes);
  }

  snapshot(file: Promise<Blob>, tracking = this.tracking) {
    const bytes = file.then(blob => blob.arrayBuffer()).then(buffer => new Uint8Array(buffer));
    const result = Promise.all([this.pending, bytes]).then(([, data]) => this.revisions.update(data, tracking));
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }
}
