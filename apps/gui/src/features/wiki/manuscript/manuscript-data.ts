import { gatewayRequest, gatewayRequestOptional } from "@/gateway";
import { CITATION_GROUP } from "../citations";
import { markdownOf } from "../cell-kinds";
import type { WikiCell } from "../wiki-api";
import { isInsideSourceCode } from "../wikilink-suggest";

const KIND = "wiki-manuscript-v1";

export type ClaimAnchor = {
  cellId: string;
  text: string;
  context: string;
};

export type EvidenceBinding = {
  claimId: string;
  anchor: ClaimAnchor;
  source: string;
  locator: string;
  verifiedAt: string | null;
};

type Snapshot = {
  title: string;
  markdown: string;
  bibliography: string;
  claims: EvidenceBinding[];
};

type RecordData =
  | { type: "binding"; binding: EvidenceBinding }
  | { type: "remove"; claimId: string }
  | { type: "snapshot"; snapshot: Snapshot };

type ArtifactRow = { id: string; created_at: number; flow_json: string | null };

export type FrozenManuscript = Snapshot & { id: string; createdAt: number };

export function manuscriptCells(cells: WikiCell[]) {
  return cells.filter(cell => !cell.stored && cell.kind === "md" && typeof cell.body === "string")
    .sort((a, b) => a.position - b.position);
}

export function selectClaim(cell: WikiCell, from: number, to: number): ClaimAnchor | null {
  if (typeof cell.body !== "string") return null;
  const body = cell.body;
  if (from < 0 || to > body.length || from >= to) return null;
  const selection = body.slice(from, to);
  const text = selection.trim();
  if (!text) return null;
  const textStart = from + selection.length - selection.trimStart().length;
  const start = textStart === 0 ? 0 : body.lastIndexOf("\n", textStart - 1) + 1;
  const end = body.indexOf("\n", textStart + text.length);
  return { cellId: cell.id, text, context: body.slice(start, end === -1 ? undefined : end) };
}

export function anchorIsCurrent(anchor: ClaimAnchor, cells: WikiCell[]) {
  const cell = cells.find(candidate => candidate.id === anchor.cellId);
  if (typeof cell?.body !== "string") return false;
  const padded = `\n${cell.body}\n`;
  const context = `\n${anchor.context}\n`;
  const first = padded.indexOf(context);
  return first !== -1 && padded.indexOf(context, first + 1) === -1;
}

export function validEvidenceLink(value: string) {
  const url = URL.parse(value);
  return Boolean(url?.hostname && ["https:", "http:", "bib:", "wiki:", "wiki-cell:"].includes(url.protocol));
}

export async function loadManuscript(entryId: string) {
  const claims = new Map<string, EvidenceBinding>();
  const seenClaims = new Set<string>();
  const snapshots = new Map<string, FrozenManuscript>();
  let offset = 0;
  while (true) {
    const response = await gatewayRequest("GET", `/wiki/artifacts?entry_id=${encodeURIComponent(entryId)}&kind=${KIND}&offset=${offset}`) as { artifacts: ArtifactRow[] };
    for (const row of response.artifacts) {
      const record = JSON.parse(row.flow_json ?? "null") as RecordData | null;
      if (record?.type === "binding" && !seenClaims.has(record.binding.claimId)) {
        seenClaims.add(record.binding.claimId);
        claims.set(record.binding.claimId, record.binding);
      } else if (record?.type === "remove") {
        seenClaims.add(record.claimId);
      } else if (record?.type === "snapshot" && !snapshots.has(row.id)) {
        snapshots.set(row.id, { ...record.snapshot, id: row.id, createdAt: row.created_at });
      }
    }
    if (response.artifacts.length < 500) break;
    offset += response.artifacts.length;
  }
  return { claims: [...claims.values()], snapshots: [...snapshots.values()] };
}

export async function recordManuscript(entryId: string, record: RecordData) {
  await gatewayRequest("POST", "/wiki/artifacts", {
    entry_id: entryId,
    kind: KIND,
    label: `Manuscript ${crypto.randomUUID()}`,
    flow_json: record,
  });
}

export function manuscriptMarkdown(cells: WikiCell[]) {
  return cells.filter(cell => !cell.stored).sort((a, b) => a.position - b.position)
    .map(cell => (cell.kind === "md" && typeof cell.body === "string")
      ? cell.body
      : cell.kind === "image" ? markdownOf(cell) : "")
    .filter(body => body.trim()).join("\n\n") + "\n";
}

export async function manuscriptBibliography(markdown: string) {
  const keys = new Set<string>();
  for (const match of markdown.matchAll(new RegExp(CITATION_GROUP, "g"))) {
    if (isInsideSourceCode(markdown, match.index) || markdown[match.index - 1] === "\\") continue;
    for (const key of match[1].split(/[ \t]*;[ \t]*@/)) keys.add(key);
  }
  const ids: string[] = [];
  const missing: string[] = [];
  for (const key of keys) {
    const result = await gatewayRequestOptional<{ article: { id: string; citekey?: string } }>(`/bib/articles/${encodeURIComponent(key)}`);
    if (result?.article?.citekey === key) ids.push(result.article.id);
    else missing.push(key);
  }
  if (missing.length || !ids.length) return { missing, bibliography: "" };
  const response = await gatewayRequest("POST", "/bib/citations/render", {
    article_ids: ids, format: "bibtex", use_stored_citekeys: true,
  });
  if (typeof response?.export !== "string" || !response.export.trim()) {
    throw new Error("BibTeX export returned no records");
  }
  return { missing, bibliography: response.export };
}
