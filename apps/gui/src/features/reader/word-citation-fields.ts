import type { Inline } from "@p10node/office-engine";
import type { loadWordCitations, Packet } from "@/features/bibliography";
import { newId } from "@/lib/utils";

export type WordWritingTools = Awaited<ReturnType<typeof loadWordCitations>>;
const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const children = (node: Document | Element, name: string) => Array.from(node.getElementsByTagNameNS(w, name));
const child = (node: Element, name: string) => Array.from(node.children).find(el => el.namespaceURI === w && el.localName === name);
const value = (node?: Element) => node?.getAttributeNS(w, "val");
const xmlText = (node: Element) => children(node, "*").map(el => {
  if (el.localName === "t") return el.textContent;
  if (el.localName === "br" || el.localName === "cr") return "\n";
  if (el.localName === "tab") return "\t";
  return "";
}).join("");

export function displayText(packet: Packet, key: string) {
  return key === "bibliography" ? packet.bibliography : packet.fields[key];
}

// The engine preserves internal link identities across paragraph splits, undo
// and worker conversions. Use a document-local namespace only in the editing
// copy. On disk these are the same content controls as in the Word add-in.
export class CitationFields {
  constructor(readonly writing: WordWritingTools) {}

  private readonly prefix = "_AC_" + newId() + "_";
  private templates = new Map<string, Element>();
  private listeners = new Set<() => void>();
  packet: Packet | null = null;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.packet;
  set(packet: Packet | null) {
    this.packet = packet;
    for (const listener of this.listeners) listener();
  }
  error = "";

  link(key: string) {
    return "a:" + this.prefix + key;
  }

  key(run: Inline) {
    return run.t === "text" && run.lk?.startsWith(this.link("")) ? run.lk.slice(this.link("").length) : undefined;
  }

  // A generated list is not an author-inserted paragraph break. Exclude it
  // from structural revision diffs, but keep any prose sharing the paragraph.
  bibliographyParagraph(doc: Document) {
    const link = children(doc, "hyperlink").find(el => el.getAttributeNS(w, "anchor") === this.prefix + "bibliography");
    const p = link?.parentElement;
    if (!link || p?.localName !== "p") return;
    const outside = Array.from(p.children).filter(el => el !== link && el.localName !== "pPr");
    if (!outside.length || (outside.length === 1 && /^(References|参考文献)\n$/.test(xmlText(outside[0])))) return p;
  }

  prepare(bytes: Uint8Array, doc: Document) {
    const { writing } = this;
    const owned = children(doc, "sdt").flatMap(control => {
      const props = child(control, "sdtPr");
      const key = props && value(child(props, "tag"));
      return key?.startsWith(writing.tag) ? [{ control, key: key.slice(writing.tag.length) }] : [];
    });
    try {
      const packet = writing.citationPart(bytes)?.packet;
      if (!packet && !owned.length) return false;
      if (!packet || packet.clusters.some(c => c.note)) throw Error("Unsupported citation fields");
      const expected = new Set(packet.clusters.map(c => c.id));
      if (packet.bibliography) expected.add("bibliography");
      const replacements = owned.map(({ control, key }) => {
        const content = child(control, "sdtContent");
        if (!content || !expected.delete(key) || control.parentElement?.localName !== "p" ||
            xmlText(content) !== displayText(packet, key) || content.querySelector("*|del, *|ins, *|sdt, *|drawing, *|hyperlink")) {
          throw Error("Inconsistent citation field");
        }
        return { control, content, key };
      });
      if (expected.size) throw Error("Missing citation fields");
      for (const { control, content, key } of replacements) {
        const link = doc.createElementNS(w, "w:hyperlink");
        link.setAttributeNS(w, "w:anchor", this.prefix + key);
        link.append(...Array.from(content.childNodes));
        this.templates.set(key, control);
        control.replaceWith(link);
      }
      this.packet = packet;
      return !!owned.length;
    } catch {
      // Keep the original XML intact for ordinary edits, including documents
      // with footnote citations the in-app editor cannot address.
      this.error = "Cannot link these citation fields. Check them in Word. / 请在 Word 中检查现有引用域";
      return false;
    }
  }

  export(doc: Document, bytes: Uint8Array, packet: Packet) {
    const { writing } = this;
    const expected = new Set(packet.clusters.map(c => c.id));
    if (packet.bibliography) expected.add("bibliography");
    const ids = new Set(children(doc, "id").map(value));
    for (const template of this.templates.values()) ids.add(value(children(template, "id")[0]));
    let id = 1;
    const make = (name: string, val?: string) => {
      const el = doc.createElementNS(w, "w:" + name);
      if (val) el.setAttributeNS(w, "w:val", val);
      return el;
    };
    for (const link of children(doc, "hyperlink")) {
      const anchor = link.getAttributeNS(w, "anchor");
      if (!anchor?.startsWith(this.prefix)) continue;
      const key = anchor.slice(this.prefix.length);
      if (!expected.delete(key) || xmlText(link) !== displayText(packet, key)) {
        throw Error("Citation changed during save. Retry or undo the field edit. / 引用已变动，请重试或撤销对引用域的编辑");
      }
      const template = this.templates.get(key);
      const control = template ? template.cloneNode(true) as Element : make("sdt");
      if (!template) {
        const props = make("sdtPr");
        while (ids.has(String(id))) id++;
        props.append(make("alias", "Autonomics"), make("tag", writing.tag + key), make("id", String(id++)));
        control.append(props, make("sdtContent"));
      }
      child(control, "sdtContent")!.replaceChildren(...Array.from(link.childNodes));
      link.replaceWith(control);
    }
    if (expected.size) throw Error("Citation missing during save. Retry or undo the field edit. / 引用域缺失，请重试或撤销编辑");
    return writing.storeCitationPart(bytes, packet);
  }
}
