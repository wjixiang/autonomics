import { strToU8, zipSync } from "fflate";
import { cleanItems, markdown, type Packet, type RecordItem } from "./model";
import { bundled, type Style } from "./styles";

const supported = new Set(
  "type title id author editor translator issued accessed original-date container-title publisher publisher-place DOI ISSN ISBN URL abstract volume issue page number edition editor collection-title collection-number language keyword note genre event-title PMID status shortTitle title-short citation-key compiler collection-editor".split(
    " ",
  ),
);
const bibFields = new Set(
  "author editor translator title journal journaltitle booktitle year date day month publisher organization school institution location address volume number pages edition series issn isbn doi url urldate note abstract keywords language howpublished".split(
    " ",
  ),
);

export async function readRecords(text: string) {
  const warnings = new Set<string>();
  let rows: Array<Record<string, unknown>>;
  if (
    text.trim().startsWith("@") ||
    (/^\s*%/m.test(text) && !text.trim().startsWith("["))
  ) {
    const { Cite, plugins } = await import("@citation-js/core");
    await import("@citation-js/plugin-bibtex");
    const entries = plugins.input.chainLink(text, "@biblatex/text");
    for (const entry of entries)
      for (const key in entry.properties)
        if (!bibFields.has(key)) warnings.add(entry.label + " · " + key);
    rows = new Cite(text, { forceType: "@biblatex/text" }).data;
    for (const row of rows) {
      delete row._graph;
      const fields = entries.find((e) => e.label === row.id)?.properties;
      for (const key of ["author", "editor", "translator"]) {
        const raw = String(fields?.[key] ?? "").split(/\s+and\s+/i);
        if (Array.isArray(row[key]))
          row[key] = row[key].map((name, i) =>
            /^\{.*\}$/.test(raw[i]?.trim())
              ? { literal: raw[i].trim().slice(1, -1) }
              : name,
          );
      }
    }
  } else {
    const value = JSON.parse(text);
    rows = Array.isArray(value) ? value : [value];
  }
  const ids = new Set<string>();
  const items = rows.map((row) => {
    if (!row?.id || !row.type || ids.has(String(row.id)))
      throw Error("Missing type or duplicate key: " + row?.id);
    ids.add(String(row.id));
    for (const key in row)
      if (!supported.has(key)) warnings.add(row.id + " · " + key);
    const { article, revision, alerts, ...metadata } = row;
    return { ...metadata, id: String(row.id) } as RecordItem;
  });
  if (!items.length) throw Error("No references");
  return { items, warnings: [...warnings] };
}
export async function bibtex(packet: Packet) {
  const { Cite } = await import("@citation-js/core");
  await import("@citation-js/plugin-bibtex");
  return new Cite(
    cleanItems(packet).map((i) => ({ ...i, "citation-key": i.id })),
  ).format("bibtex");
}
export function pandocFiles(packet: Packet, styles: Style[]) {
  const s = styles.find((s) => s.id === packet.style)!;
  const base = s.parent ? styles.find((t) => t.id === s.parent)! : s;
  // Pandoc 3.8 skips inherited initialization on an implicit author name.
  const xml =
    base.xml === bundled.vancouver
      ? base.xml.replace(
          '<names variable="author">',
          '<names variable="author"><!-- Autonomics: explicit default name for Pandoc, CC BY-SA 3.0 --><name/>',
        )
      : base.xml;
  return zipSync({
    "paper.md": strToU8(markdown(packet)),
    "references.json": strToU8(JSON.stringify(cleanItems(packet), null, 2)),
    "style.csl": strToU8(xml),
    "citations.json": strToU8(JSON.stringify(packet, null, 2)),
    "static.md": strToU8(markdown(packet, true)),
  });
}
export function download(name: string, content: Uint8Array | string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([typeof content === "string" ? content : new Uint8Array(content)]),
  );
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
