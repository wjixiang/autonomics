/// <reference types="office-js" />
import { ns, part, parsePart, tag } from "./word-file";
import { download } from "./formats";
import type { Host, Snapshot } from "./host";
import { strToU8, strFromU8, unzipSync, zipSync } from "fflate";

type Anchor = { control: Word.ContentControl; range: Word.Range; note: number };
async function inspect(ctx: Word.RequestContext) {
  const doc = ctx.document;
  const parts = doc.customXmlParts.getByNamespace(ns).load("items");
  const body = doc.body.load("text");
  const cursor = doc.getSelection().getRange("End");
  const prefix = body.getRange("Start").expandTo(cursor).load("text");
  const main = body.contentControls.load("items/tag,items/text,items/id");
  const foot = body.footnotes.load("items");
  await ctx.sync();
  if (parts.items.length > 1) throw Error("Conflicting citation data");
  const metadata = parts.items[0];
  const xml = metadata?.getXml();
  const notePositions = foot.items.map((n) =>
    n.reference.compareLocationWith(cursor),
  );
  const groups = foot.items.map((n) =>
    n.body.contentControls.load("items/tag,items/text,items/id"),
  );
  await ctx.sync();
  const packet = xml ? parsePart(xml.value) : null;
  const owned = (c: Word.ContentControl) => c.tag.startsWith(tag);
  const rows: Anchor[] = main.items
    .filter(owned)
    .map((control) => ({ control, range: control.getRange("Start"), note: 0 }));
  const notes = groups.flatMap((group, i) =>
    group.items
      .filter(owned)
      .map((control) => ({
        control,
        range: foot.items[i].reference,
        note: i + 1,
      })),
  );
  const relative = notes.map((n) =>
    rows.map((r) => r.range.compareLocationWith(n.range)),
  );
  const positions = new Map(
    [...rows, ...notes].map((a) => [a, a.range.compareLocationWith(cursor)]),
  );
  await ctx.sync();
  const before = (
    p: OfficeExtension.ClientResult<Word.LocationRelation | string>,
  ) => /^before|adjacentbefore/i.test(p.value);
  notes.forEach((a, i) =>
    rows.splice(relative[i].filter(before).length + i, 0, a),
  );
  const controls = rows.map((a) => ({
    key: a.control.tag.slice(tag.length),
    text: a.control.text,
    note: a.note,
  }));
  const snapshot: Snapshot = {
    packet,
    controls,
    cursor: rows.filter(
      (a) =>
        a.control.tag !== tag + "bibliography" && before(positions.get(a)!),
    ).length,
    noteAtCursor: notePositions.filter(before).length + 1,
    stamp: JSON.stringify([
      body.text,
      prefix.text.length,
      notePositions.map((p) => p.value),
      xml?.value,
      controls,
      rows.map((a) => [a.control.id, positions.get(a)?.value]),
    ]),
  };
  return { metadata, rows, cursor, snapshot };
}

async function fileCopy() {
  const file = await new Promise<Office.File>((resolve, reject) =>
    Office.context.document.getFileAsync(
      Office.FileType.Compressed,
      { sliceSize: 65536 },
      (result) =>
        result.status === Office.AsyncResultStatus.Succeeded
          ? resolve(result.value)
          : reject(Error(result.error.message)),
    ),
  );
  try {
    const bytes = new Uint8Array(file.size);
    for (let i = 0; i < file.sliceCount; i++) {
      const slice = await new Promise<Office.Slice>((resolve, reject) =>
        file.getSliceAsync(i, (result) =>
          result.status === Office.AsyncResultStatus.Succeeded
            ? resolve(result.value)
            : reject(Error(result.error.message)),
        ),
      );
      bytes.set(slice.data, i * 65536);
    }
    return bytes;
  } finally {
    file.closeAsync();
  }
}
export function staticWord(bytes: Uint8Array) {
  const files = unzipSync(bytes);
  const remove = new Set<string>();
  for (const [name, data] of Object.entries(files)) {
    if (
      /^customXml\/item\d+\.xml$/.test(name) &&
      strFromU8(data).includes(ns)
    ) {
      remove.add(name);
      remove.add(name.replace("customXml/", "customXml/_rels/") + ".rels");
      const props = name.replace("/item", "/itemProps");
      if (files[props] && strFromU8(files[props]).includes(ns))
        remove.add(props);
      continue;
    }
    if (!/^word\/(document|footnotes|endnotes)\.xml$/.test(name)) continue;
    const doc = new DOMParser().parseFromString(
      strFromU8(data),
      "application/xml",
    );
    if (doc.querySelector("parsererror")) throw Error("Invalid Word document");
    for (const node of Array.from(doc.getElementsByTagNameNS("*", "sdt"))) {
      const props = Array.from(node.children).find(
        (n) => n.localName === "sdtPr",
      );
      const key = props?.getElementsByTagNameNS("*", "tag")[0];
      const content = Array.from(node.children).find(
        (n) => n.localName === "sdtContent",
      );
      if (
        content &&
        key &&
        Array.from(key.attributes).some(
          (a) => a.localName === "val" && a.value.startsWith(tag),
        )
      )
        node.replaceWith(...Array.from(content.childNodes));
    }
    files[name] = strToU8(new XMLSerializer().serializeToString(doc));
  }
  for (const name of remove) delete files[name];
  for (const key of ["word/_rels/document.xml.rels", "[Content_Types].xml"]) {
    const doc = new DOMParser().parseFromString(
      strFromU8(files[key]),
      "application/xml",
    );
    for (const el of Array.from(doc.documentElement.children)) {
      const target =
        el.getAttribute("Target") ?? el.getAttribute("PartName") ?? "";
      if (remove.has(target.replace(/^(\.\.\/|\/)/, ""))) el.remove();
    }
    files[key] = strToU8(new XMLSerializer().serializeToString(doc));
  }
  return zipSync(files);
}

export function wordHost(): Host {
  let backup: Uint8Array | undefined;
  async function restore() {
    if (!backup) throw Error("No snapshot");
    const bytes = backup;
    download("before-refresh.docx", bytes);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 16384)
      binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    await Word.run(async (ctx) => {
      ctx.application.createDocument(btoa(binary)).open();
      await ctx.sync();
    });
  }
  return {
    read: () => Word.run(async (ctx) => (await inspect(ctx)).snapshot),
    undo: restore,
    staticCopy: async () =>
      download("submission.docx", staticWord(await fileCopy())),
    async apply(expected, packet) {
      const copy = await fileCopy();
      let writing = false;
      try {
        await Word.run(async (ctx) => {
          const { metadata, rows, snapshot, cursor } = await inspect(ctx);
          if (snapshot.stamp !== expected)
            throw Error("Document changed. Preview again.");
          const map = new Map(
            rows.map((a) => [a.control.tag.slice(tag.length), a.control]),
          );
          const insert = packet.clusters.filter((c) => !map.has(c.id));
          if (insert.length > 1) throw Error("Insert one field at a time");
          const set = (
            control: Word.ContentControl,
            key: string,
            value: string,
          ) => {
            control.title = "Autonomics";
            control.tag = tag + key;
            control.insertText(value.replace(/\n/g, "\v"), "Replace");
          };
          for (const c of packet.clusters) {
            const existing = map.get(c.id);
            if (!existing) {
              const range = c.note
                ? cursor.insertFootnote().body.getRange("End")
                : cursor;
              set(range.insertContentControl(), c.id, packet.fields[c.id]);
            } else if (existing.text !== packet.fields[c.id])
              set(existing, c.id, packet.fields[c.id]);
          }
          const bib = map.get("bibliography");
          if (!bib || bib.text.replace(/[\r\v]/g, "\n") !== packet.bibliography)
            set(
              bib ??
                ctx.document.body
                  .insertParagraph("", "End")
                  .getRange("Start")
                  .insertContentControl(),
              "bibliography",
              packet.bibliography,
            );
          for (const [key, field] of map)
            if (key !== "bibliography" && !Object.hasOwn(packet.fields, key))
              field.delete(false);
          if (metadata) metadata.setXml(part(packet));
          else ctx.document.customXmlParts.add(part(packet));
          backup = copy;
          writing = true;
          await ctx.sync();
        });
      } catch (e) {
        if (writing) await restore();
        throw e;
      }
    },
  };
}
