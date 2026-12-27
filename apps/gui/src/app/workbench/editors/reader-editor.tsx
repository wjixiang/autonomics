/**
 * Reader editor body: hosts the imperative PDF/TXT reader inside a
 * keep-alive workbench editor tab. The reader independently owns its own
 * collapsible sidebar shell; Ctrl+B toggles it when this tab is focused.
 */

import { FileType } from "@/components/reui/file-type";
import { useEffect, useRef, useState } from "react";
import i18n from "@/i18n";
import { appAlert } from "@/app/app-alert-dialog";
import { FileText, Loader2, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { openPdfReader, readerSelectionReference, type PdfReaderHandle } from "@/features/reader";
import { registerReaderOpener } from "@/features/reader/reader-opener";
import type { ReaderSearchTarget, ReaderSelection } from "@/features/reader/reader-target";
import { gatewayRequest } from "@/gateway";
import type { BibArticle } from "@/types";
import {
  clearSelectionCapture, publishSelectionCapture, useContextBasket, useContextCollector,
} from "@/features/context";
import { registerEditorKind, type EditorContext } from "../editor-registry";
import { useEditorSidebarToggle } from "../sidebar-toggle-registry";
import { closeEditor, openEditor, patchEditorParams } from "../workbench-store";

export type ReaderEditorParams = {
  articleId: string;
  title: string;
  attachmentKey?: string | null;
  format?: "pdf" | "txt";
  expectedHash?: string | null;
  search?: ReaderSearchTarget | null;
};

function ReaderEditorBody({ editor }: EditorContext) {
  const params = editor.params as ReaderEditorParams;
  const basket = useContextBasket();
  const onCollectMarkup = useContextCollector();
  // The open effect captures callbacks once; reads of the basket must
  // always see the CURRENT agent scope (mirrors bibliography's
  // contextBasketRef pattern).
  const basketRef = useRef(basket);
  basketRef.current = basket;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<PdfReaderHandle | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reopenTick, setReopenTick] = useState(0);

  useEditorSidebarToggle(editor.id, () => {
    handleRef.current?.toggleSidebar();
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    setLoading(true);
    const selectionReference = (selection: ReaderSelection) => readerSelectionReference(params, selection);
    let disposed = false;
    let handle: PdfReaderHandle | null = null;
    void (async () => {
      try {
        // The reader's info pane renders article metadata when provided;
        // tolerate a failed fetch (null article = reader fetches less).
        let article: BibArticle | null = null;
        try {
          const response = await gatewayRequest("GET", `/bib/articles/${encodeURIComponent(params.articleId)}`);
          article = response?.article ?? null;
        } catch {
          article = null;
        }
        if (disposed) return;
        handle = await openPdfReader({
          // Tabs coexist: never supersede other live readers.
          supersede: false,
          onFormat: format => {
            if (!disposed && params.format !== format) patchEditorParams(editor.id, { format });
          },
          articleId: params.articleId,
          title: params.title,
          article,
          attachmentKey: params.attachmentKey ?? null,
          expectedHash: params.expectedHash ?? null,
          search: params.search ?? undefined,
          host,
          onCollectMarkup,
          onSelectionCapture: (owner, selection) => {
            if (!selection) {
              clearSelectionCapture(owner);
              return;
            }
            publishSelectionCapture({ owner, resource: selectionReference(selection) });
          },
          onReference: (selection) => {
            const current = basketRef.current;
            if (!current?.available) {
              void appAlert({ title: i18n.t("workbench:reader.selectAgentFirst") });
              return;
            }
            current.add(selectionReference(selection));
          },
          // The reader destroyed while we are still mounted (its own
          // close button) → close the tab. The wrapper's own cleanup sets
          // disposed first and swallows the event.
          onClosed: () => {
            if (!disposed) closeEditor(editor.id);
          },
        });
        if (disposed) {
          handle.close();
        } else {
          handleRef.current = handle;
          setLoading(false);
        }
      } catch (cause) {
        // AbortError = this tab was closed while the reader was still
        // loading — the unmount already happened, nothing to report.
        if (!disposed && !(cause instanceof DOMException && cause.name === "AbortError")) setError(String(cause));
      }
    })();
    return () => {
      disposed = true;
      if (handleRef.current === handle) handleRef.current = null;
      handle?.close();
      handle = null;
    };
    // The search target re-applies on change (evidence jumps into an
    // already-open attachment re-target the same tab).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.articleId, params.attachmentKey, params.title, params.expectedHash, JSON.stringify(params.search ?? null), reopenTick]);

  if (error) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="text-sm text-destructive">{i18n.t("workbench:reader.openFailed", { error })}</p>
        <Button variant="outline" size="sm" onClick={() => { setError(null); setReopenTick((tick) => tick + 1); }}>
          <RotateCw className="size-3.5" />{i18n.t("workbench:reader.retry")}
        </Button>
      </div>
    );
  }
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {loading && <Loader2 data-reader-loading="" className="pointer-events-none absolute left-1/2 top-1/2 -ml-4 -mt-4 size-8 animate-spin text-muted-foreground" />}
      <div ref={hostRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-reader-host={params.articleId} />
    </div>
  );
}

let registered = false;

/** Idempotent registration; called from registerWorkbenchEditorKinds. */
export function registerReaderEditorKind(): void {
  if (registered) return;
  registered = true;

  registerEditorKind({
    kind: "reader",
    agentContext: (editor) => {
      const params = editor.params as ReaderEditorParams;
      return { articleId: params.articleId, title: params.title, attachmentKey: params.attachmentKey ?? null, expectedHash: params.expectedHash ?? null, scope: "阅读器文档标识，不含全文或当前选区" };
    },
    title: (editor) => {
      const params = editor.params as ReaderEditorParams;
      return params.attachmentKey ? `${params.title} · ${params.attachmentKey}` : params.title;
    },
    name: (editor) => {
      const params = editor.params as ReaderEditorParams;
      return `${params.title}${params.attachmentKey ? ` (${params.attachmentKey})` : ""} — ${params.articleId}`;
    },
    icon: () => FileText,
    renderIcon: editor => {
      const { format } = editor.params as ReaderEditorParams;
      return <FileType type={format ?? "document"} size="mini" aria-hidden />;
    },
    body: ReaderEditorBody,
    // Keep-alive with visibility occlusion: tab switches keep the reader
    // instance (scroll/zoom/pages) fully alive.
    mount: "keep-alive",
    hideMode: "visibility",
  });

  // Reader opener bridge: bibliography asks for a reader, we open a tab.
  registerReaderOpener((spec) => {
    openEditor({
      kind: "reader",
      params: {
        articleId: spec.articleId,
        title: spec.title,
        attachmentKey: spec.attachmentKey ?? null,
        expectedHash: spec.expectedHash ?? null,
        search: spec.search ?? null,
      },
      activate: true,
    });
  });
}
