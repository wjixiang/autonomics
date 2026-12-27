import { ResearchNotes as NoteDialog } from "@/features/bibliography";
import { useEffect, useState } from "react";
import {
  notes,
  references,
  resolve,
  reverseIndex,
  type Page,
  type ResearchNote,
  type Paragraph,
} from "@/features/research";
import {
  hasReaderOpener,
  openReaderEditor,
  openPdfReader,
} from "@/features/reader";
import { getCells, listEntries, putCells } from "./wiki-api";
import { bumpWikiRevision } from "./wiki-state";

export async function wikiPages() {
  const pages: Page[] = [];
  for (;;) {
    const chunk = await listEntries({ limit: 50, offset: pages.length });
    pages.push(...chunk.map(({ id, title }) => ({ id, title })));
    if (chunk.length < 50) return pages;
  }
}
export async function rebuildLinks(data: ResearchNote[], pages: Page[]) {
  const indexed = [];
  for (const page of pages) {
    const { cells } = await getCells(page.id);
    indexed.push({
      ...page,
      content: cells
        .filter((c) => c.kind === "md")
        .map((c) => c.body)
        .join("\n"),
    });
  }
  return reverseIndex(data, indexed);
}
export async function appendEvidence(page: string, body: string) {
  const current = await getCells(page);
  const cells = current.cells.map(({ id, kind, body, layout, stored }) => ({
    id: id || undefined,
    kind,
    body,
    layout,
    stored,
  }));
  if (cells.some((c) => c.kind === "md" && c.body === body)) return;
  await putCells(page, current.mtime, [...cells, { kind: "md", body }]);
  bumpWikiRevision();
}
export async function returnToSource(p: Paragraph) {
  const spec = await resolve(p.source);
  if (hasReaderOpener()) openReaderEditor(spec);
  else await openPdfReader(spec);
}
export function EvidenceLinks({ content }: { content: string }) {
  const [data, load] = useState<ResearchNote[]>([]);
  const [error, fail] = useState("");
  const [repair, edit] = useState<{
    note: string;
    paragraph: string;
    article: string;
  }>();
  const [loaded, ready] = useState(false);
  const refs = references(content);
  useEffect(() => {
    if (!references(content).length) return;
    let live = true;
    notes()
      .then((n) => {
        if (live) {
          load(n);
          ready(true);
        }
      })
      .catch((e) => fail(String(e)));
    return () => {
      live = false;
    };
  }, [content, repair]);
  if (!refs.length) return null;
  return (
    <details
      data-evidence
      className="max-h-48 shrink-0 overflow-auto border-b px-4 py-1 text-xs"
    >
      <summary className="cursor-pointer">
        原文证据 · Evidence ({refs.length})
      </summary>
      {repair && (
        <NoteDialog
          ids={[repair.article]}
          initial={repair}
          close={() => {
            edit(undefined);
            fail("");
          }}
        />
      )}

      {error && (
        <p role="alert">
          {error} · 在文献库研究笔记中重新选择批注 / Repair in Research notes
        </p>
      )}
      {refs.map((r, i) => {
        const note = data.find((n) => n.id === r.note);
        const p = note?.paragraphs.find((p) => p.id === r.paragraph);
        if (!p || !note)
          return (
            <p key={i}>
              {loaded ? "笔记或段落缺失 / Missing note or paragraph" : "…"}{" "}
              {r.note}
            </p>
          );
        return (
          <details key={i} id={"evidence-" + r.note + "." + p.id}>
            <summary>
              {note.title} · {p.source.title} · p. {p.source.pageLabel}
            </summary>
            <blockquote>{p.source.mark.content}</blockquote>
            <button
              className="mr-3 underline"
              onClick={() =>
                edit({
                  note: note.id,
                  paragraph: p.id,
                  article: p.source.article,
                })
              }
            >
              笔记与修复 · Repair
            </button>
            <button
              data-source
              className="underline"
              onClick={() => {
                fail("");
                void returnToSource(p).catch((e) => fail(String(e)));
              }}
            >
              返回原文 · Open source
            </button>
          </details>
        );
      })}
    </details>
  );
}
