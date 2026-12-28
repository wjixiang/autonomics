import { excerptFields } from "@/lib/research-excerpt";
import { newId } from "@/lib/utils";
import { gatewayRequest, fetchBibFulltextRaw } from "@/gateway";
import type { ReaderEditorSpec } from "@/features/reader";
import type { BibArticle } from "@/types";

type Mark = {
  id: string;
  kind: string;
  attachment_key: string;
  page: number;
  rects: unknown[];
  content: string;
  comment: string;
  tags: string[];
  color?: string;
};
type Detail = {
  article: BibArticle;
  attachments: {
    key: string;
    storage_hash: string;
    original_filename: string;
  }[];
  annotations: Mark[];
};
export type Source = {
  article: string;
  title: string;
  citekey: string;
  key: string;
  hash: string;
  mark: Mark;
  pageLabel: string;
};
export type Paragraph = {
  id: string;
  source: Source;
  personal: string;
  ai: string;
  text: string;
  prior?: Source[];
};
export const columns = [
  "design",
  "sample",
  "conclusion",
  "limitations",
  "evidence",
] as const;
export type Field = (typeof columns)[number];
export type Cell = {
  value: string;
  paragraph: string;
  verified: boolean;
  edited?: boolean;
};
export type Relation = {
  from: string;
  to: string;
  kind: string;
  basis: string;
  checked: string;
};
export type ResearchNote = {
  id: string;
  revision: number;
  title: string;
  parent: string;
  text: string;
  paragraphs: Paragraph[];
  question: string;
  matrix: Record<string, Partial<Record<Field, Cell>>>;
  relations: Relation[];
};
export function newNote(parent = ""): ResearchNote {
  return {
    id: newId(),
    revision: 0,
    title: "",
    parent,
    text: "",
    paragraphs: [],
    question: "",
    matrix: {},
    relations: [],
  };
}
export async function notes(): Promise<ResearchNote[]> {
  return (await gatewayRequest("GET", "/bib/research-notes")).notes;
}
export async function saveNote(note: ResearchNote): Promise<ResearchNote> {
  const { revision } = await gatewayRequest("PUT", "/bib/research-notes", note);
  return { ...note, revision };
}
export function detail(id: string): Promise<Detail> {
  return gatewayRequest(
    "GET",
    "/bib/articles/" + encodeURIComponent(id) + "?limit=1",
  );
}
export function sources(d: Detail): Source[] {
  return d.annotations.flatMap((mark) => {
    const file = d.attachments.find((f) => f.key === mark.attachment_key);
    if (
      !file?.storage_hash ||
      !mark.page ||
      !mark.rects?.length ||
      !["highlight", "underline", "area", "comment"].includes(mark.kind)
    )
      return [];
    return [
      {
        article: d.article.id,
        title: d.article.title,
        citekey: d.article.citekey || d.article.id,
        key: file.key,
        hash: file.storage_hash,
        mark,
        pageLabel: String(mark.page),
      },
    ];
  });
}
// Read each selected edition once. A PDF without logical page labels uses
// its physical page number. Never infer a label from a nearby text match.
export async function withPageLabels(selected: Source[]) {
  const labels = new Map<string, string[] | null>();
  const output: Source[] = [];
  for (const source of selected) {
    if (!labels.has(source.hash)) {
      const { bytes, contentType } = await fetchBibFulltextRaw(
        source.article,
        source.key,
        source.hash,
      );
      let values: string[] | null = null;
      if (/pdf/i.test(contentType)) {
        const [pdf, worker] = await Promise.all([
          import("pdfjs-dist"),
          import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
        ]);
        pdf.GlobalWorkerOptions.workerSrc = worker.default;
        const task = pdf.getDocument({ data: bytes });
        try {
          const doc = await task.promise;
          values = await doc.getPageLabels();
        } finally {
          await task.destroy();
        }
      }
      labels.set(source.hash, values);
    }
    output.push({
      ...source,
      pageLabel:
        labels.get(source.hash)?.[source.mark.page - 1] || source.pageLabel,
    });
  }
  return output;
}

export function generate(note: ResearchNote, selected: Source[]) {
  const paragraphs = [...note.paragraphs];
  const changes: string[] = [];
  for (const source of selected) {
    const index = paragraphs.findIndex(
      (p) => p.source.mark.id === source.mark.id,
    );
    const old = paragraphs[index];
    if (!old) {
      paragraphs.push({
        id: newId(),
        source,
        personal: source.mark.comment || "",
        ai: "",
        text: "",
      });
      changes.push(
        "+ " +
          source.title +
          " · " +
          source.pageLabel +
          " · " +
          source.mark.content,
      );
    } else if (JSON.stringify(old.source) !== JSON.stringify(source)) {
      if (
        old.source.hash !== source.hash ||
        old.source.key !== source.key ||
        old.source.mark.page !== source.mark.page ||
        JSON.stringify(old.source.mark.rects) !==
          JSON.stringify(source.mark.rects)
      ) {
        changes.push(
          "选区或版本已变更，请手动修复 / Repair required · " + source.title,
        );
        continue;
      }
      changes.push(
        old.source.mark.content +
          " / " +
          old.source.mark.comment +
          " → " +
          source.mark.content +
          " / " +
          source.mark.comment,
      );
      paragraphs[index] = {
        ...old,
        prior: [...(old.prior ?? []), old.source],
        source,
        personal:
          old.personal === old.source.mark.comment
            ? source.mark.comment
            : old.personal,
      };
    }
  }
  return { changes, note: { ...note, paragraphs } };
}
export function matrixFor(note: ResearchNote) {
  const matrix: ResearchNote["matrix"] = {};
  const terms = note.question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const rank = (p: Paragraph) =>
    terms.filter((t) => p.source.mark.content.toLowerCase().includes(t)).length;
  for (const p of [...note.paragraphs].sort((a, b) => rank(b) - rank(a))) {
    const id = p.source.article;
    const row = (matrix[id] ??= {});
    const fields = excerptFields(
      ["highlight", "underline"].includes(p.source.mark.kind)
        ? p.source.mark.content
        : "",
    );
    for (const field of columns) {
      const old = note.matrix[id]?.[field];
      if (old?.edited || old?.verified) {
        row[field] = old;
        continue;
      }
      if (row[field]?.value) continue;
      const value = fields[field];
      row[field] = { value, paragraph: value ? p.id : "", verified: false };
    }
  }
  return matrix;
}
export function readerTarget(source: Source, d: Detail): ReaderEditorSpec {
  const file = d.attachments.find((a) => a.key === source.key);
  if (!file) throw Error("Attachment missing / 附件缺失");
  if (!source.hash || file.storage_hash !== source.hash)
    throw Error("Version changed / 附件版本已变更");
  const a = d.annotations.find(
    (a) => a.id === source.mark.id && a.attachment_key === source.key,
  );
  if (
    !a ||
    a.kind !== source.mark.kind ||
    a.page !== source.mark.page ||
    a.content !== source.mark.content ||
    !a.rects?.length ||
    JSON.stringify(a.rects) !== JSON.stringify(source.mark.rects)
  )
    throw Error("Selection changed / 原选区已失效");
  return {
    articleId: d.article.id,
    title: d.article.title,
    attachmentKey: file.key,
    expectedHash: source.hash,
    search: { annotationId: a.id, page: a.page },
  };
}
export async function resolve(source: Source) {
  const d = await detail(source.article).catch((e) => {
    throw Error(
      "Article unavailable or recycled / 条目不可用或在回收站 · " + String(e),
    );
  });
  const spec = readerTarget(source, d);
  const raw = await fetchBibFulltextRaw(
    spec.articleId,
    spec.attachmentKey,
    spec.expectedHash,
  ).catch((e) => {
    throw Error("Attachment unavailable / 原附件不可用 · " + String(e));
  });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new Uint8Array(raw.bytes),
  );
  const hash = Array.from(new Uint8Array(digest), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
  if (hash !== source.hash) throw Error("Version changed / 文件哈希不一致");
  return spec;
}
export function marker(note: ResearchNote, p: Paragraph) {
  return "#evidence-" + note.id + "." + p.id;
}
const literal = (s: string) =>
  s.replace(/[\\`*_{}[\]()<>#|!~]/g, "\\$&").replace(/\r?\n/g, " ");
export function markdown(note: ResearchNote, selected: Paragraph[]) {
  return selected
    .map((p) => {
      const s = p.source;
      return [
        "> " + literal(s.mark.content),
        literal(p.text),
        p.personal && "个人评论 / Comment · " + literal(p.personal),
        p.ai && "AI · " + literal(p.ai),
        "[@" +
          s.citekey +
          "] [p. " +
          literal(s.pageLabel) +
          "](" +
          marker(note, p) +
          ")",
      ]
        .filter(Boolean)
        .join("\n\n");
    })
    .join("\n\n");
}
export function references(text: string) {
  return Array.from(
    text.matchAll(/\]\(#evidence-([a-f0-9-]{36})\.([a-f0-9-]{36})\)/gi),
    (m) => ({ note: m[1], paragraph: m[2] }),
  );
}
export type Page = { id: string; title: string };
export function reverseIndex(
  data: ResearchNote[],
  pages: (Page & { content: string })[],
) {
  const index = new Map<string, Map<string, Page>>();
  for (const page of pages)
    for (const ref of references(page.content)) {
      const p = data
        .find((n) => n.id === ref.note)
        ?.paragraphs.find((p) => p.id === ref.paragraph);
      if (!p) continue;
      for (const key of [ref.note, p.id, p.source.mark.id, p.source.article]) {
        const links = index.get(key) ?? new Map<string, Page>();
        links.set(page.id, { id: page.id, title: page.title });
        index.set(key, links);
      }
    }
  return index;
}

// A relation points from the notice or newer study to the affected article.
export function reviewTasks(notes: ResearchNote[]) {
  const relations = notes
    .flatMap((n) => n.relations)
    .filter((r) =>
      ["refutes", "correction", "retraction", "new version"].includes(r.kind),
    );
  return relations.flatMap((relation) =>
    notes.flatMap((n) => {
      const paragraphs = n.paragraphs.filter(
        (p) => p.source.article === relation.to,
      );
      if (!paragraphs.length) return [];
      return [
        {
          relation,
          note: n.title,
          paragraphs,
          cells: Object.keys(n.matrix[relation.to] ?? {}),
        },
      ];
    }),
  );
}
