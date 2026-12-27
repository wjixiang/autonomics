import { JSONParser } from "@streamparser/json";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { buildZoteroBundle, metadataBatches, type ZoteroBundle, type ZoteroObject } from "./zotero-bundle-model";

export async function* sourceChunks(input: Blob | string) {
  const blob = typeof input === "string" ? new Blob([input]) : input;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let pending = "";
  // Keep historical archive boundaries independent of browser stream chunk sizes.
  for (let offset = 0; offset < blob.size; offset += 65536) {
    pending += decoder.decode(await blob.slice(offset, offset + 65536).arrayBuffer(), { stream: true });
    while (pending.length >= 16384) {
      const end = /[\ud800-\udbff]/.test(pending[16383]) ? 16383 : 16384;
      yield pending.slice(0, end);
      pending = pending.slice(end);
    }
  }
  pending += decoder.decode();
  if (pending) yield pending;
}

export async function sourceDigest(input: Blob | string) {
  const hash = sha256.create();
  const encoder = new TextEncoder();
  for await (const chunk of sourceChunks(input)) hash.update(encoder.encode(chunk));
  return bytesToHex(hash.digest());
}

async function* rows(input: Blob, root: ZoteroObject) {
  let parser: JSONParser | undefined;
  const queue: ZoteroObject[] = [];
  let first = true;
  for await (let chunk of sourceChunks(input)) {
    if (first) chunk = chunk.replace(/^\uFEFF/, "");
    first = false;
    if (!parser) {
      if (!chunk.trim()) continue;
      const array = chunk.trimStart().startsWith("[");
      parser = new JSONParser({
        paths: array ? ["$.*"] : ["$.items.*", "$.collections"],
        keepStack: false,
        stringBufferSize: 65536,
      });
      parser.onValue = ({ key, value, parent }) => {
        if (!array && key === "collections" && !Array.isArray(parent)) root.collections = value;
        else if (Array.isArray(parent) && value && typeof value === "object" && !Array.isArray(value))
          queue.push(value as ZoteroObject);
        else throw new Error("Invalid Zotero item");
      };
    }
    parser.write(chunk);
    yield* queue;
    queue.length = 0;
  }
  if (!parser?.isEnded) parser?.end();
}

function child(data: ZoteroObject) {
  return ["note", "attachment", "annotation"].includes(String(data.itemType));
}

// Retain the relationship graph, not the potentially large article fields.
// The immutable File can be replayed for preview and commit in bounded batches.
export async function scanZoteroFile(input: Blob) {
  const items: ZoteroObject[] = [];
  const root = { items };
  for await (const row of rows(input, root)) {
    const data = (row.data ?? row) as ZoteroObject;
    const { key, itemKey, itemID, id, uri, notes, attachments, collections } = data;
    items.push(
      child(data)
        ? row
        : { key: row.key, data: { key, itemKey, itemID, id, uri, notes, attachments, collections } },
    );
  }
  return buildZoteroBundle(root);
}

export async function* streamBatches(plan: ZoteroBundle, input: Blob | string) {
  if (typeof input === "string") {
    yield* metadataBatches(plan);
    return;
  }
  let offset = 0,
    bytes = 0;
  const records: ZoteroBundle["records"] = [];
  const flush = () => {
    const batches = metadataBatches({ ...plan, records }).map((batch) => ({
      ...batch,
      offset: offset + batch.offset,
    }));
    offset += records.length;
    records.length = bytes = 0;
    return batches;
  };
  for await (const source of rows(input, {})) {
    if (child((source.data ?? source) as ZoteroObject)) continue;
    records.push({ ...plan.records[offset + records.length], source });
    bytes += JSON.stringify(source).length;
    if (records.length >= 2000 || bytes >= 4 * 1024 * 1024) yield* flush();
  }
  if (records.length || !offset) yield* flush();
  if (offset !== plan.records.length) throw new Error("Zotero source changed");
}
