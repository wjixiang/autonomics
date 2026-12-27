import { strToU8, zipSync } from "fflate";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { BibArticle } from "@/types";
import { buildZoteroBundle } from "./zotero-bundle-model";
import { annotationPages } from "./zotero-geometry";

type Row = Record<string, any>;
type Pdf = { view(page: number): Promise<number[]>; close(): Promise<void> };
const digest = (value: string) => bytesToHex(sha256(strToU8(value)));

function metadata(article: BibArticle & { month?: number }) {
  const extra = article.extra_fields ?? {};
  const source = JSON.parse(extra["zotero.raw"] || "{}");
  const row = source.data ?? source;
  const creators = Array.isArray(row.creators) ? row.creators : [];
  const originalAuthors = creators.filter((c: Row) => !c.creatorType || c.creatorType === "author");
  const authors = (article.authors ?? []).map((a, index) => {
    const old = originalAuthors[index];
    const same =
      (old?.name ?? old?.lastName) === a.last_name && (old?.firstName || null) === (a.fore_name || null);
    return {
      ...(same ? old : {}),
      creatorType: "author",
      ORCID: (a as Row).orcid,
      ...(old?.name === a.last_name && !a.fore_name
        ? { name: a.last_name }
        : { lastName: a.last_name, firstName: a.fore_name }),
    };
  });
  const roles: Record<string, string> = {
    editors: "editor",
    translators: "translator",
    compilers: "compiler",
    inventors: "inventor",
  };
  const ordered: Row[] = [];
  let index = 0;
  for (const creator of creators) {
    if (!creator.creatorType || creator.creatorType === "author") {
      if (authors[index]) ordered.push(authors[index++]);
    } else if (
      !Object.entries(roles).some(
        ([field, role]) =>
          field in extra &&
          (role === creator.creatorType || (role === "editor" && creator.creatorType === "seriesEditor")),
      )
    ) {
      ordered.push(creator);
    }
  }
  ordered.push(...authors.slice(index));
  for (const [field, creatorType] of Object.entries(roles)) {
    for (const name of extra[field]?.split("\n").filter(Boolean) ?? []) {
      const [lastName, ...first] = name.split(", ");
      ordered.push(first.length ? { lastName, firstName: first.join(", "), creatorType } : { name, creatorType });
    }
  }
  const kind = article.pub_types?.[0];
  const itemType =
    kind === "Web Page"
      ? "webpage"
      : kind === "Software"
        ? "computerProgram"
        : kind
          ? kind[0].toLowerCase() + kind.slice(1).replaceAll(" ", "")
          : row.itemType;
  const id = (kind: string) => article.identifiers?.find((i) => i.kind === kind)?.value;
  const date =
    extra.publication_date ??
    (Number(String(row.date ?? "").match(/\d{4}/)?.[0]) === article.year ? row.date : article.year?.toString());
  const fields = Object.fromEntries(Object.entries(extra).filter(([key]) => !key.startsWith("zotero.")));
  return {
    ...row,
    key: extra["zotero.key"] || article.id,
    itemType,
    title: article.title,
    abstractNote: article.abstract_text,
    volume: article.volume,
    issue: article.issue,
    pages: article.pages,
    ISSN: article.issn,
    language: article.language,
    publicationTitle: article.journal,
    date,
    DOI: id("doi"),
    PMID: id("pmid"),
    ISBN: id("isbn") ?? extra["zotero.ISBN"],
    publisher: extra.publisher,
    place: extra.place,
    edition: extra.edition,
    bookTitle: extra.book_title,
    university: extra.university,
    institution: extra.institution,
    reportType: extra.report_type,
    patentNumber: extra.patent_number,
    websiteTitle: extra.website_title,
    accessDate: extra.access_date,
    url: extra.url,
    originalDate: extra.original_date ?? row.originalDate,
    series: extra.series ?? row.series,
    conferenceName: extra.conference_name ?? row.conferenceName,
    creators: ordered,
    tags: article.keywords?.map((tag) => ({ tag })),
    notes: [] as Row[],
    attachments: [] as Row[],
    autonomicsV1: {
      fields,
      authors: article.authors,
      identifiers: article.identifiers,
      month: article.month,
      year: article.year,
      essn: article.essn,
      pub_types: article.pub_types,
      journal: article.journal,
    },
  };
}

// Source-scoped export. Never follow paths or URLs supplied by imported JSON.
export async function exportZoteroLibrary(
  library: string,
  get: (path: string) => Promise<any>,
  read: (id: string, key: string, hash: string) => Promise<Uint8Array>,
  openPdf: (file: File) => Promise<Pdf>,
) {
  const files: Record<string, Uint8Array> = Object.create(null);
  const items: Row[] = [],
    differences: Row[] = [];
  const byId = new Map<string, Row>(),
    noteKeys = new Set<string>();
  const scope = digest(library).slice(0, 16);
  const collections = (await get("/bib/collections")).collections.filter((c: Row) => !c.deleted);
  const included = new Set<string>(
    collections
      .filter((c: Row) => c.description?.startsWith("Zotero import " + scope + ":"))
      .map((c: Row) => c.id),
  );
  // A reused record keeps its pre-existing metadata, so it need not have a
  // zotero.library field. Reconcile it with the migration journal.
  const targets = new Map<string, string>();
  const checkpoints = new URLSearchParams({ source_library: library });
  let generation: number | undefined;
  for (;;) {
    const job = await get("/bib/import/zotero-migration?" + checkpoints);
    generation ??= job.generation;
    if (generation !== job.generation) throw new Error("Migration changed during export");
    if (job.state === "rolled_back") break;
    for (const checkpoint of job.checkpoints) {
      for (const edge of checkpoint.mappings ?? []) {
        if (edge.type !== "article" || !edge.target) continue;
        if (targets.has(edge.target))
          differences.push({ key: edge.key, reason: "shared-record", target: edge.target });
        else targets.set(edge.target, edge.key);
      }
    }
    if (job.next_after == null) break;
    checkpoints.set("after", String(job.next_after));
  }
  const notes = new Map<string, Row[]>();
  const query = new URLSearchParams({ source_library: library });
  for (;;) {
    const page = await get("/bib/import/zotero-notes?" + query);
    for (const n of page.notes) {
      const path = "/bib/import/zotero-notes/" + encodeURIComponent(n.key);
      const source = await get(path);
      const current = {
        ...source,
        itemType: "note",
        key: source.key || n.key,
        note: (await get(path + "/view")).html,
      };
      noteKeys.add(n.key);
      if (!n.article_id) items.push(current);
      else notes.set(n.article_id, [...(notes.get(n.article_id) ?? []), current]);
    }
    if (!page.next_after) break;
    query.set("after", page.next_after);
  }
  let offset = 0;
  for (;;) {
    const page = await get("/bib/articles?limit=100&offset=" + offset);
    for (const row of page.articles) {
      if (row.extra_fields?.["zotero.library"] !== library && !targets.has(row.id)) continue;
      const detail = await get("/bib/articles/" + encodeURIComponent(row.id));
      if (byId.has(row.id) || detail.article.id !== row.id) throw new Error("Library changed during export");
      const item = metadata(detail.article);
      item.key = targets.get(row.id) ?? item.key;
      targets.delete(row.id);
      byId.set(row.id, item);
      const raw = JSON.parse(detail.article.extra_fields?.["zotero.raw"] ?? "{}");
      const originals = (raw.data ?? raw).attachments ?? [];
      item.collections = page.associations
        .filter((a: Row) => a.article_id === row.id)
        .map((a: Row) => a.collection_id);
      for (const id of item.collections) included.add(id);
      item.notes = notes.get(row.id) ?? [];
      notes.delete(row.id);
      for (const n of detail.annotations) {
        if (n.attachment_key || noteKeys.has(n.item_key)) continue;
        item.notes.push({
          key: n.item_key || n.id,
          itemType: "note",
          note: "<p>" + n.content.replaceAll("&", "&amp;").replaceAll("<", "&lt;") + "</p>",
          autonomicsAnnotation: n,
        });
      }
      for (const file of detail.attachments) {
        if (file.source_url && !file.vfs_path) {
          differences.push({ key: file.key, reason: "external-link-only", url: file.source_url });
          continue;
        }
        if (!file.storage_hash) throw new Error("Missing file digest " + file.key);
        const bytes = await read(row.id, file.key, file.storage_hash);
        if (bytesToHex(sha256(bytes)) !== file.storage_hash) throw new Error("File digest mismatch " + file.key);
        const name = (file.original_filename || "attachment")
          .split(/[\\/]/)
          .pop()
          .replace(/[^\p{L}\p{N}._-]/gu, "_");
        const path = "files/" + digest(file.key) + "/" + (!name || /^\.+$/.test(name) ? "attachment" : name);
        files[path] = bytes;
        const old = originals.find((a: Row) =>
          [item.key, null].some((parent) => "zt-" + digest(JSON.stringify([scope, parent, a.key])) === file.key),
        );
        const original = new Map<string, Row>();
        const annotations: Row[] = [];
        for (const a of old?.annotations ?? []) {
          if (!["highlight", "note"].includes(a.annotationType)) {
            annotations.push(a);
            differences.push({ key: a.key, reason: "unsupported-annotation-retained" });
            continue;
          }
          try {
            for (const { page } of annotationPages(a))
              original.set(
                "zotero-annotation:" + scope + ":" + digest(JSON.stringify([old.key, a.key, page, file.key])),
                a,
              );
          } catch {
            annotations.push(a);
            differences.push({ key: a.key, reason: "invalid-geometry-retained" });
          }
        }
        let pdf: Pdf | undefined;
        try {
          for (const n of detail.annotations.filter((n: Row) => n.attachment_key === file.key)) {
            const source = original.get(n.tags.find((tag: string) => original.has(tag)));
            if (!n.page || !n.rects?.length || n.rects.some((r: Row) => r.space !== "pdf")) {
              differences.push({ key: n.id, reason: "non-pdf-anchor-retained", annotation: n });
              continue;
            }
            pdf ??= await openPdf(new File([new Uint8Array(bytes)], name));
            const [x, y, right, top] = await pdf.view(n.page);
            const rects = n.rects.map((r: Row) => [
              x + r.left * (right - x),
              y + r.top * (top - y),
              x + (r.left + r.width) * (right - x),
              y + (r.top + r.height) * (top - y),
            ]);
            annotations.push({
              ...source,
              key: n.item_key || n.id,
              itemType: "annotation",
              parentItem: old?.key ?? file.key,
              annotationType: n.kind === "highlight" ? "highlight" : "note",
              annotationColor: n.color,
              annotationText: n.kind === "highlight" ? n.content : undefined,
              annotationComment: n.kind === "highlight" ? n.comment : n.content,
              annotationPosition: JSON.stringify({ pageIndex: n.page - 1, rects }),
              autonomicsRects: n.rects,
              tags: n.tags
                .filter((tag: string) => !tag.startsWith("zotero-annotation:") && !tag.startsWith("edition-"))
                .map((tag: string) => ({ tag })),
              autonomicsOriginal: source?.autonomicsOriginal ?? source,
            });
          }
        } finally {
          await pdf?.close();
        }
        const entry = {
          ...old,
          key: old?.key ?? file.key,
          path,
          title: file.title,
          itemType: "attachment",
          annotations,
          autonomicsHash: file.storage_hash,
        };
        if (file.key === detail.fulltext?.attachment_key) item.attachments.unshift(entry);
        else item.attachments.push(entry);
      }
      items.push(item);
    }
    offset += page.articles.length;
    if (offset >= page.total) break;
    if (!page.articles.length) throw new Error("Incomplete article page");
  }
  if (notes.size) throw new Error("Source notes refer to records outside this export");
  for (const id of included) {
    const parent = collections.find((c: Row) => c.id === id)?.parent_id;
    if (parent) included.add(parent);
  }
  if (!items.length) throw new Error("No items in this source library");
  const tree = collections
    .filter((c: Row) => included.has(c.id))
    .map((c: Row) => ({ key: c.id, name: c.name, parentCollection: c.parent_id }));
  for (const [target, key] of targets) differences.push({ key, target, reason: "no-longer-active" });
  const current = { items, collections: tree };
  buildZoteroBundle(current);
  files["zotero.json"] = strToU8(JSON.stringify(current));
  files["differences.json"] = strToU8(JSON.stringify(differences));
  return zipSync(files, { level: 0 });
}
