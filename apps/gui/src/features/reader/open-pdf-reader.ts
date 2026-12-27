import { fetchBibFulltextRaw } from "@/gateway";
import type { BibArticle } from "@/types";
import { beginReaderSession, isReaderSession, type ReaderSearchTarget, type ReaderWorkspaceOptions } from "./reader-target";
import { openTxtReader } from "./txt-reader";

export type PdfReaderHandle = {
  close: () => void;
  toggleSidebar: () => void;
};

export type PdfReaderOptions = {
  articleId: string;
  title: string;
  article?: BibArticle | null;
  attachmentKey?: string | null;
  expectedHash?: string | null;
  search?: ReaderSearchTarget;
  sessionToken?: number;
  /** Legacy single-window mode: close every live reader before opening
   *  (mount harnesses). Workbench tabs omit this — readers coexist. */
  supersede?: boolean;
  host?: HTMLElement;
  onSelectionCapture?: ReaderWorkspaceOptions["onSelectionCapture"];
  onCollectMarkup?: ReaderWorkspaceOptions["onCollectMarkup"];
  onReference?: ReaderWorkspaceOptions["onReference"];
  onFormat?: (format: "pdf" | "txt") => void;
  onClosed?: () => void;
};

export async function openPdfReader(options: PdfReaderOptions): Promise<PdfReaderHandle> {
  const token = options.sessionToken ?? beginReaderSession({ supersede: options.supersede });
  // The stored format can be unknown until we receive the attachment.
  const raw = await fetchBibFulltextRaw(options.articleId, options.attachmentKey, options.expectedHash);
  if (!isReaderSession(token)) throw new DOMException("Reader opening superseded", "AbortError");
  const isPdf = /pdf/i.test(raw.contentType);
  options.onFormat?.(isPdf ? "pdf" : "txt");
  if (!isPdf) {
    return openTxtReader({ ...options, bytes: raw, sessionToken: token });
  }
  const { openPdfDocument } = await import("./pdf-reader");
  if (!isReaderSession(token)) throw new DOMException("Reader opening superseded", "AbortError");
  return openPdfDocument(options, raw, token);
}
