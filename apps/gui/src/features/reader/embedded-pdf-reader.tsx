import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useContextCollector } from "@/features/context";
import { openStandalonePdf } from "./pdf-reader";
import type { PdfReaderHandle } from "./open-pdf-reader";

export default function EmbeddedPdfReader({ bytes, title, markupSource, readerRef, onClose }: {
  bytes: Uint8Array;
  title: string;
  markupSource?: string;
  readerRef: RefObject<PdfReaderHandle | null>;
  onClose: () => void;
}) {
  const { t } = useTranslation("workbench");
  const onCollectMarkup = useContextCollector();
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const controller = new AbortController();
    const { signal } = controller;
    let handle: PdfReaderHandle | null = null;
    setError(null);
    void openStandalonePdf(bytes, title, {
      host, markupSource, onCollectMarkup,
      onClosed: () => {
        if (!signal.aborted) onClose();
      },
    }, signal).then((reader) => {
      if (signal.aborted) {
        reader.close();
        return;
      }
      handle = reader;
      readerRef.current = reader;
    }).catch((cause: unknown) => {
      if (!signal.aborted) setError(String(cause));
    });

    return () => {
      controller.abort();
      if (readerRef.current === handle) readerRef.current = null;
      handle?.close();
    };
  }, [bytes, title, markupSource, readerRef, onClose, onCollectMarkup]);

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" ref={hostRef}>
      {error && <p role="alert" className="p-4 text-destructive">{t("reader.openFailed", { error })}</p>}
    </div>
  );
}
