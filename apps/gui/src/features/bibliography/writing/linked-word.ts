import { gatewayRequest } from "@/gateway";
import { lookup, type RecordItem } from "./model";

export { cluster, newDoc, proposal } from "./model";
export { catalog } from "./styles";
export { citationPart, storeCitationPart, tag } from "./word-file";

export function libraryItems(ids: string[], signal?: AbortSignal) {
  return lookup((method, path, body) => gatewayRequest(method, "/bib" + path, body, { signal }), ids);
}

// A merged library record can resolve to a new article ID. Remap the old
// document keys as well as replacing their metadata, including in clusters.
export async function libraryUpdates(records: RecordItem[], signal: AbortSignal) {
  const ids = [...new Set(records.flatMap(item => item.article ? [item.article] : []))];
  const items = await libraryItems(ids, signal);
  const resolved = new Map(ids.map((id, i) => [id, items[i]]));
  return new Map(records.flatMap(item => {
    const updated = item.article && resolved.get(item.article);
    return updated ? [[item.id, updated] as const] : [];
  }));
}
