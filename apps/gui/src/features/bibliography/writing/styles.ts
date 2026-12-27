import CSL from "citeproc";
import apa from "../csl/apa.csl?raw";
import vancouver from "../csl/nlm-citation-sequence.csl?raw";
import gb7714 from "../csl/china-national-standard-gb-t-7714-2015-numeric.csl?raw";
import authorDate from "../csl/china-national-standard-gb-t-7714-2015-author-date.csl?raw";
import en from "../csl/locales-en-US.xml?raw";
import zh from "../csl/locales-zh-CN.xml?raw";
import type { CslItem } from "../citation-renderer";

export type Style = {
  id: string;
  title: string;
  version: string;
  updated: string;
  locale: string;
  parent: string;
  match: string;
  xml: string;
};
export const bundled = { apa, vancouver, gb7714, authorDate };
const storageKey = "autonomics.csl.v1";

export function parseStyle(xml: string): Style {
  if (xml.length > 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml))
    throw Error("Unsafe or oversized CSL");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const root = doc.documentElement;
  const value = (selector: string) =>
    root.querySelector(selector)?.textContent?.trim() ?? "";
  const id = value("info > id"),
    title = value("info > title"),
    version = root.getAttribute("version") ?? "";
  const parent =
    root
      .querySelector('info > link[rel="independent-parent"]')
      ?.getAttribute("href") ?? "";
  if (
    doc.querySelector("parsererror") ||
    root.localName !== "style" ||
    root.namespaceURI !== "http://purl.org/net/xbiblio/csl" ||
    !id ||
    !title ||
    !/^1\.0(?:\.\d+)?$/.test(version)
  )
    throw Error("Invalid CSL namespace, title, ID or version");
  if (
    !parent &&
    (!root.querySelector("citation > layout > *") ||
      !root.querySelector("bibliography > layout > *"))
  )
    throw Error("CSL needs citation and bibliography layouts");
  const macros = new Map(
    Array.from(root.querySelectorAll("macro"), (m) => [
      m.getAttribute("name"),
      m,
    ]),
  );
  const visited = new Set<Element>();
  function check(node: Element, stack = new Set<Element>()) {
    if (stack.has(node) || stack.size > 64) throw Error("Circular CSL macro");
    if (visited.has(node)) return;
    stack.add(node);
    for (const ref of node.querySelectorAll("text[macro]")) {
      const macro = macros.get(ref.getAttribute("macro"));
      if (!macro) throw Error("Missing CSL macro");
      check(macro, stack);
    }
    stack.delete(node);
    visited.add(node);
  }
  check(root);
  const match = Array.from(
    root.querySelectorAll(
      "info > title,info > title-short,info > issn,info > eissn,info > issnl",
    ),
    (n) => n.textContent,
  ).join(" ");
  return {
    id,
    title,
    version,
    parent,
    updated: value("info > updated"),
    locale: root.getAttribute("default-locale") || "",
    match,
    xml,
  };
}
let builtins: Style[] | undefined;
export function catalog() {
  builtins ??= Object.values(bundled).map(parseStyle);
  const installed: string[] = JSON.parse(
    localStorage.getItem(storageKey) ?? "[]",
  );
  return [...builtins, ...installed.map(parseStyle)];
}
export function engine(
  style: Style,
  styles: Style[],
  items: CslItem[],
  locale = "",
) {
  const base = style.parent ? styles.find((s) => s.id === style.parent) : style;
  if (!base || base.parent)
    throw Error("Missing independent style: " + style.parent);
  const byId = new Map(items.map((item) => [item.id, item]));
  const processor = new CSL.Engine(
    {
      retrieveLocale: (language) => (language?.startsWith("zh") ? zh : en),
      retrieveItem: (id) => structuredClone(byId.get(String(id))),
    },
    base.xml,
    locale || style.locale || base.locale || "en-US",
    Boolean(locale || (style.parent && style.locale)),
  );
  processor.setOutputFormat("text");
  return processor;
}
export function install(xml: string) {
  const styles = catalog(),
    style = parseStyle(xml);
  if (styles.some((s) => s.id === style.id))
    throw Error("Duplicate CSL ID: " + style.id);
  const sample = {
    id: "sample",
    title: "示例 / Example",
    type: "article-journal",
    author: [{ literal: "Example Institute" }],
    issued: { "date-parts": [[2025]] },
  };
  const proc = engine(style, styles, [sample]);
  proc.updateItems(["sample"]);
  if (!proc.makeCitationCluster([{ id: "sample" }]) || !proc.makeBibliography())
    throw Error("CSL preview failed");
  localStorage.setItem(
    storageKey,
    JSON.stringify([...styles.slice(4).map((s) => s.xml), xml]),
  );
  return style;
}
export function removeStyle(id: string) {
  const styles = catalog();
  if (
    styles.slice(0, 4).some((s) => s.id === id) ||
    styles.some((s) => s.parent === id)
  )
    throw Error("Built-in or required by another style");
  localStorage.setItem(
    storageKey,
    JSON.stringify(
      styles
        .slice(4)
        .filter((s) => s.id !== id)
        .map((s) => s.xml),
    ),
  );
}
export function matchStyles(styles: Style[], search: string) {
  const key = (s: string) => s.toLowerCase().replace(/[\s-]/g, "");
  return styles.filter((s) => key(s.match + " " + s.id).includes(key(search)));
}
