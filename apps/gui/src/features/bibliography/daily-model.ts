import { gatewayRequest } from "@/gateway";
import type { BibArticle } from "@/types";
import { parseImportIdentifier } from "./import-identifier";

export type ManagedFile = {
  id: string;
  key: string;
  title: string;
  original: string;
  hash: string;
  size: number;
  preferred: boolean;
  added: string;
  status: string;
  chars: number;
  missing?: boolean;
};
export type Inventory = {
  tags?: BibArticle[];
  files: ManagedFile[];
  orphans?: string[];
  pending: string[];
};
export async function inventory(scan = false): Promise<Inventory> {
  const data = await gatewayRequest("POST", "/bib/maintenance/attachments", {
    scan,
  });
  return { ...data, files: data.files ?? [], pending: data.pending ?? [] };
}
export async function catalog() {
  const articles: BibArticle[] = [];
  while (true) {
    const page = await gatewayRequest(
      "GET",
      `/bib/articles?limit=100&offset=${articles.length}`,
    );
    articles.push(...page.articles);
    if (!page.articles.length || articles.length >= page.total) return articles;
  }
}
export function readSetting<T>(key: string, initial: T): T {
  try {
    return (
      JSON.parse(localStorage.getItem("bib.daily." + key) ?? "null") ?? initial
    );
  } catch {
    return initial;
  }
}
export function saveSetting(key: string, value: unknown) {
  localStorage.setItem("bib.daily." + key, JSON.stringify(value));
}
export type Identity = { kind: string; value: string };
export function identifier(line: string): Identity {
  const isbn = line
    .replace(/^isbn(?:-1[03])?:?\s*/i, "")
    .replace(/[\s-]/g, "")
    .toUpperCase();
  if (/^(?:\d{9}[\dX]|97[89]\d{10})$/.test(isbn)) {
    const sum = [...isbn].reduce(
      (n, c, i) =>
        n +
        (c === "X" ? 10 : Number(c)) *
          (isbn.length === 10 ? 10 - i : i % 2 ? 3 : 1),
      0,
    );
    if (sum % (isbn.length === 10 ? 11 : 10)) throw Error("Invalid ISBN");
    return { kind: "isbn", value: isbn };
  }
  const { id_type, id } = parseImportIdentifier(line);
  return { kind: id_type, value: id };
}
const normalize = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, "");
export function matchLibrary(
  items: BibArticle[],
  ids: Identity[],
  title: string,
  filename: string,
) {
  const entries = items
    .map((article) => {
      const keys = (article.identifiers ?? []).map((k) =>
        k.kind === "other" && /^isbn:/i.test(k.value)
          ? { kind: "isbn", value: k.value.slice(5) }
          : k,
      );
      if (article.extra_fields?.isbn)
        keys.push({
          kind: "isbn",
          value: article.extra_fields.isbn.replace(/[\s-]/g, ""),
        });
      const exact = ids.some((i) =>
        keys.some(
          (k) => k.kind === i.kind && normalize(k.value) === normalize(i.value),
        ),
      );
      const conflict = ids.some((i) =>
        keys.some(
          (k) => k.kind === i.kind && normalize(k.value) !== normalize(i.value),
        ),
      );
      return { article, exact, conflict };
    })
    .filter(
      (row) => row.exact || normalize(row.article.title) === normalize(title),
    );
  const one = entries.length === 1 ? entries[0] : null;
  const cautious =
    /supplement|appendix|supporting|补充|附录|preprint|version|\bv\d+\b/i.test(
      filename + " " + title,
    );
  return {
    candidates: entries.map((r) => r.article),
    strong:
      !!one?.exact &&
      !one.conflict &&
      !cautious &&
      new Set(ids.map((i) => i.kind)).size === ids.length &&
      !ids.some((i) => i.kind === "isbn") &&
      (!title || normalize(one.article.title) === normalize(title)),
  };
}

async function recognize(canvas: HTMLCanvasElement) {
  const [{ createWorker }, core, worker] = await Promise.all([
    import("tesseract.js"),
    import("tesseract.js-core/tesseract-core-lstm.wasm.js?url"),
    import("tesseract.js/dist/worker.min.js?url"),
  ]);
  const langPath = import.meta.env.DEV
    ? "/node_modules/@tesseract.js-data/eng/4.0.0_best_int"
    : "/assets/ocr";
  // The worker resolves `<language>.traineddata.gz` relative to this directory.
  const engine = await new Promise<Awaited<ReturnType<typeof createWorker>>>(
    (resolve, reject) => {
      createWorker("eng", 1, {
        langPath,
        corePath: core.default,
        workerPath: worker.default,
        workerBlobURL: false,
        errorHandler: reject,
      }).then(resolve, reject);
    },
  );
  try {
    return (await engine.recognize(canvas)).data.text;
  } finally {
    await engine.terminate();
  }
}
export async function inspectPdf(file: File) {
  const [pdf, worker] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);
  pdf.GlobalWorkerOptions.workerSrc = worker.default;
  const task = pdf.getDocument({ data: await file.arrayBuffer() });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const info = (await doc.getMetadata()).info as {
      Title?: string;
      Author?: string;
    };
    let text = (await page.getTextContent()).items
      .map((item) =>
        "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "",
      )
      .join("");
    const ocr = !text.trim();
    if (ocr) {
      const canvas = document.createElement("canvas");
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({
        scale: Math.min(3, 2400 / Math.max(base.width, base.height)),
      });
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({
        canvas,
        canvasContext: canvas.getContext("2d")!,
        viewport,
      }).promise;
      text = await recognize(canvas);
    }
    const lines = text
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const ids: Identity[] = [];
    for (const m of text.matchAll(
      /10\.\d{4,9}\/[^\s<>"']+|PMID\s*:?\s*\d+/gi,
    )) {
      const k = identifier(
        m[0].replace(/^PMID\s*:?\s*/i, "pmid:").replace(/[.,;]+$/, ""),
      );
      if (!ids.some((i) => i.kind === k.kind && i.value === k.value))
        ids.push(k);
    }
    const title =
      info.Title?.trim() ||
      lines.find((l) => l.length > 5 && !/10\.\d{4}|pmid|^abstract/i.test(l)) ||
      "";
    const author =
      info.Author ||
      lines
        .find((l) => /^by |^authors?:/i.test(l))
        ?.replace(/^(by |authors?:)/i, "")
        .trim() ||
      "";
    return { ids, title, author, ocr };
  } finally {
    await task.destroy();
  }
}

export async function droppedFiles(data: DataTransfer) {
  const fallback = Array.from(data.files);
  const roots = Array.from(data.items, (i) => i.webkitGetAsEntry?.()).filter(
    (e): e is FileSystemEntry => !!e,
  );
  if (!roots.length) return fallback;
  const files: File[] = [];
  async function walk(entry: FileSystemEntry) {
    if (entry.isFile)
      files.push(
        await new Promise<File>((ok, fail) =>
          (entry as FileSystemFileEntry).file(ok, fail),
        ),
      );
    else {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      while (true) {
        const batch = await new Promise<FileSystemEntry[]>((ok, fail) =>
          reader.readEntries(ok, fail),
        );
        if (!batch.length) break;
        for (const child of batch) await walk(child);
      }
    }
  }
  for (const entry of roots) await walk(entry);
  return files;
}
