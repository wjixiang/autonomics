import { strToU8, strFromU8, zipSync, unzipSync } from "fflate";
import { newId } from "@/lib/utils";
import { validate, type Packet } from "./model";
export const ns = "urn:autonomics:citations:v1";
export const tag = "Autonomics:";
const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const rel =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const esc = (v: string) =>
  v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const xml = (v: string) =>
  strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + v);
export function part(packet: Packet) {
  return (
    '<citations xmlns="' +
    ns +
    '">' +
    esc(JSON.stringify(packet)) +
    "</citations>"
  );
}
export function parsePart(source: string): Packet {
  const root = new DOMParser().parseFromString(
    source,
    "application/xml",
  ).documentElement;
  if (root.namespaceURI !== ns) throw Error("Unrecognized citation data");
  const packet = JSON.parse(root.textContent!);
  validate(packet);
  return packet;
}
const runs = (text: string) =>
  text
    .split("\n")
    .map((s) => '<w:r><w:t xml:space="preserve">' + esc(s) + "</w:t></w:r>")
    .join("<w:r><w:br/></w:r>");
const relationship = (id: string, type: string, path: string) =>
  '<Relationship Id="' +
  id +
  '" Type="' +
  rel +
  type +
  '" Target="' +
  path +
  '"/>';
const relations = (body: string) =>
  xml(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      body +
      "</Relationships>",
  );
function itemProperties() {
  return xml(
    '<ds:datastoreItem ds:itemID="{' +
      newId().toUpperCase() +
      '}" xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml"><ds:schemaRefs><ds:schemaRef ds:uri="' +
      ns +
      '"/></ds:schemaRefs></ds:datastoreItem>',
  );
}
export function wordFile(packet: Packet, plain = false) {
  validate(packet);
  let number = 0,
    foot = "",
    counter = 0;
  const field = (id: string, text: string) =>
    plain
      ? runs(text)
      : '<w:sdt><w:sdtPr><w:alias w:val="Autonomics"/><w:tag w:val="' +
        tag +
        id +
        '"/><w:id w:val="' +
        ++counter +
        '"/></w:sdtPr><w:sdtContent>' +
        runs(text) +
        "</w:sdtContent></w:sdt>";
  const paragraphs = packet.clusters
    .map((c) => {
      let cite = field(c.id, packet.fields[c.id]);
      if (c.note) {
        ++number;
        foot +=
          '<w:footnote w:id="' +
          number +
          '"><w:p><w:r><w:footnoteRef/></w:r>' +
          cite +
          "</w:p></w:footnote>";
        cite = '<w:r><w:footnoteReference w:id="' + number + '"/></w:r>';
      }
      return "<w:p>" + runs(c.lead + " ") + cite + "</w:p>";
    })
    .join("");
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": xml(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' +
        (plain
          ? ""
          : '<Override PartName="/customXml/itemProps1.xml" ContentType="application/vnd.openxmlformats-officedocument.customXmlProperties+xml"/>') +
        "</Types>",
    ),
    "_rels/.rels": relations(
      relationship("rId1", "officeDocument", "word/document.xml"),
    ),
    "word/_rels/document.xml.rels": relations(
      relationship("rId1", "footnotes", "footnotes.xml") +
        (plain
          ? ""
          : relationship("rId2", "customXml", "../customXml/item1.xml")),
    ),
    "word/document.xml": xml(
      '<w:document xmlns:w="' +
        w +
        '"><w:body>' +
        paragraphs +
        "<w:p>" +
        field("bibliography", packet.bibliography) +
        "</w:p></w:body></w:document>",
    ),
    "word/footnotes.xml": xml(
      '<w:footnotes xmlns:w="' +
        w +
        '"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
        foot +
        "</w:footnotes>",
    ),
  };
  if (!plain) {
    files["customXml/item1.xml"] = xml(part(packet));
    files["customXml/_rels/item1.xml.rels"] = relations(
      relationship("rId1", "customXmlProps", "itemProps1.xml"),
    );
    files["customXml/itemProps1.xml"] = itemProperties();
  }
  return zipSync(files);
}
export function citationPart(bytes: Uint8Array) {
  const files = unzipSync(bytes, {
    filter: (f) =>
      /^customXml\/item\d+\.xml$/.test(f.name) && f.originalSize < 10_000_000,
  });
  let found: { path: string; packet: Packet } | undefined;
  for (const [path, file] of Object.entries(files)) {
    const source = strFromU8(file);
    if (!source.includes(ns)) continue;
    if (found) throw Error("Conflicting citation data");
    found = { path, packet: parsePart(source) };
  }
  return found;
}
export function readWord(bytes: Uint8Array) {
  const found = citationPart(bytes);
  if (found) return found.packet;
  throw Error("No Autonomics fields");
}

const types = "[Content_Types].xml";
const docRels = "word/_rels/document.xml.rels";

// Add just our custom XML part to an existing package. Item numbers and
// relationship IDs may already belong to other Word features or add-ins.
export function storeCitationPart(bytes: Uint8Array, packet: Packet) {
  const current = citationPart(bytes);
  const data = xml(part(packet));
  if (current) return { [current.path]: data };
  const names = new Set<string>();
  const files = unzipSync(bytes, {
    filter: f => {
      names.add(f.name);
      return f.name === types || f.name === docRels;
    },
  });
  let n = 1;
  while (names.has(`customXml/item${n}.xml`) || names.has(`customXml/itemProps${n}.xml`) ||
    names.has(`customXml/_rels/item${n}.xml.rels`)) n++;
  const item = `customXml/item${n}.xml`;
  const props = `itemProps${n}.xml`;
  const parse = (path: string, fallback: Uint8Array) => {
    const doc = new DOMParser().parseFromString(strFromU8(files[path] ?? fallback), "application/xml");
    if (doc.querySelector("parsererror")) throw Error("Invalid DOCX part " + path);
    return doc.documentElement;
  };
  const links = parse(docRels, relations(""));
  const content = parse(types, xml('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'));
  function append(root: Element, name: string, attrs: Record<string, string>) {
    const node = root.ownerDocument.createElementNS(root.namespaceURI, name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    root.append(node);
  }
  const ids = new Set(Array.from(links.children, el => el.getAttribute("Id")));
  let id = 1;
  while (ids.has("rId" + id)) id++;
  append(links, "Relationship", { Id: "rId" + id, Type: rel + "customXml", Target: "../" + item });
  append(content, "Override", { PartName: "/customXml/" + props,
    ContentType: "application/vnd.openxmlformats-officedocument.customXmlProperties+xml" });
  if (!Array.from(content.children).some(el => el.getAttribute("Extension") === "xml")) {
    append(content, "Override", { PartName: "/" + item, ContentType: "application/xml" });
  }
  const serializer = new XMLSerializer();
  return {
    [item]: data,
    [docRels]: xml(serializer.serializeToString(links)),
    [types]: xml(serializer.serializeToString(content)),
    [`customXml/_rels/item${n}.xml.rels`]: relations(relationship("rId1", "customXmlProps", props)),
    ["customXml/" + props]: itemProperties(),
  };
}
