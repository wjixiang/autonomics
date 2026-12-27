import { gatewayRequest } from "@/gateway";
import { listEntries } from "./wiki-api";
import type { EntrySummary } from "./wiki-types";

export const PAGE_SIZE = 200;
export type WikiEdge = { source: string; target: string };
type GraphPage = { nodes: EntrySummary[]; edges: WikiEdge[]; next_offset?: number | null };

// Graph pages already contain the dashboard's entry summaries. Resolve targets
// after the last page because a link can point into a later page.
export async function loadGlobalGraph(signal: AbortSignal, onFirstPage?: (entries: EntrySummary[]) => void) {
  const nodes = new Map<string, EntrySummary>();
  const edges: WikiEdge[] = [];
  let linksAvailable = true;
  let offset = 0;
  while (true) {
    signal.throwIfAborted();
    let page: GraphPage | undefined;
    if (linksAvailable) {
      try {
        page = await gatewayRequest("GET", `/wiki/graph?limit=${PAGE_SIZE}&offset=${offset}`, undefined, { signal });
        if (!Array.isArray(page?.nodes) || !Array.isArray(page.edges)) throw new Error("Invalid wiki graph response");
      } catch (error) {
        // An unavailable graph must not prevent browsing the dashboard.
        if (!onFirstPage || signal.aborted) throw error;
        linksAvailable = false;
        page = undefined;
      }
    }
    const entries = page?.nodes ?? await listEntries({ limit: PAGE_SIZE, offset });
    signal.throwIfAborted();
    const before = nodes.size;
    for (const entry of entries) nodes.set(entry.id, entry);
    if (page) for (const edge of page.edges) edges.push(edge);
    const next = page ? page.next_offset : entries.length === PAGE_SIZE ? offset + entries.length : null;
    if (next == null) break;
    if (next <= offset || before === nodes.size) throw new Error("Invalid wiki graph pagination");
    if (!offset) onFirstPage?.(entries);
    offset = next;
  }
  const seen = new Set<string>();
  return {
    nodes: [...nodes.values()],
    linksAvailable,
    edges: linksAvailable ? edges.filter(({ source, target }) => {
      const key = JSON.stringify([source, target]);
      if (!nodes.has(source) || !nodes.has(target) || seen.has(key)) return false;
      seen.add(key);
      return true;
    }) : [],
  };
}
