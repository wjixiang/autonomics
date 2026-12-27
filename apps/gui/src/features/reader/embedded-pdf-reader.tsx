import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useContextCollector } from "@/features/context";
import { isEditingElsewhere } from "@/lib/utils";
import { openStandalonePdf, type StandalonePdfReaderHandle } from "./pdf-reader";
import type { PdfReaderHandle } from "./open-pdf-reader";
import type { PdfViewportState } from "./reader-target";

export default function EmbeddedPdfReader({ bytes, title, markupSource, visible = true, readerRef, viewportRef, onClose }: {
  bytes: Uint8Array;
  title: string;
  markupSource?: string;
  visible?: boolean;
  readerRef: RefObject<PdfReaderHandle | null>;
  viewportRef?: MutableRefObject<PdfViewportState | null>;
  onClose: () => void;
}) {
  const { t } = useTranslation("workbench");
  const onCollectMarkup = useContextCollector();
  const hostRef = useRef<HTMLDivElement>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const internalViewportRef = useRef<PdfViewportState | null>(null);
  const savedViewportRef = viewportRef ?? internalViewportRef;
  const activeHandleRef = useRef<StandalonePdfReaderHandle | null>(null);
  const latestBytesRef = useRef(bytes);
  latestBytesRef.current = bytes;
  const openedBytesRef = useRef<Uint8Array | null>(null);
  const reloadControllerRef = useRef<AbortController | null>(null);
  const hadLoadedRef = useRef(Boolean(savedViewportRef.current));
  const suppressCloseRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [reopenTick, setReopenTick] = useState(0);

  // Capture live viewport state before DOM removal if the component unmounts.
  useLayoutEffect(() => () => {
    const active = activeHandleRef.current;
    if (active && hostRef.current?.isConnected) {
      savedViewportRef.current = active.getViewportState();
    }
  }, [savedViewportRef]);

  const closeSilently = (reader: StandalonePdfReaderHandle) => {
    suppressCloseRef.current = true;
    try {
      reader.dispose();
    } finally {
      suppressCloseRef.current = false;
    }
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const controller = new AbortController();
    const { signal } = controller;
    let handle: StandalonePdfReaderHandle | null = null;
    const initialBytes = latestBytesRef.current;
    setError(null);
    void openStandalonePdf(initialBytes, title, {
      host,
      markupSource,
      onCollectMarkup,
      initialViewport: savedViewportRef.current,
      autoFocus: () =>
        !hadLoadedRef.current &&
        visibleRef.current &&
        !host.closest("[inert], [hidden]") &&
        !isEditingElsewhere(host),
      onViewportChange: (viewport) => {
        savedViewportRef.current = viewport;
      },
      onClosed: () => {
        if (!signal.aborted && !suppressCloseRef.current) onClose();
      },
    }, signal).then((reader) => {
      if (signal.aborted) {
        closeSilently(reader);
        return;
      }
      hadLoadedRef.current = true;
      handle = reader;
      activeHandleRef.current = reader;
      readerRef.current = reader;
      openedBytesRef.current = initialBytes;
      if (latestBytesRef.current !== initialBytes) {
        const nextBytes = latestBytesRef.current;
        const reloadController = new AbortController();
        reloadControllerRef.current = reloadController;
        void reader.reload(nextBytes, reloadController.signal).then(() => {
          if (!reloadController.signal.aborted) openedBytesRef.current = nextBytes;
        }).catch((cause: unknown) => {
          if (reloadController.signal.aborted || signal.aborted) return;
          if (host.isConnected) savedViewportRef.current = reader.getViewportState();
          if (activeHandleRef.current === reader) activeHandleRef.current = null;
          if (readerRef.current === reader) readerRef.current = null;
          handle = null;
          closeSilently(reader);
          setError(String(cause));
        });
      }
    }).catch((cause: unknown) => {
      if (!signal.aborted) setError(String(cause));
    });

    return () => {
      controller.abort();
      reloadControllerRef.current?.abort();
      reloadControllerRef.current = null;
      if (handle && activeHandleRef.current === handle && host.isConnected) {
        savedViewportRef.current = handle.getViewportState();
      }
      if (activeHandleRef.current === handle) activeHandleRef.current = null;
      if (readerRef.current === handle) readerRef.current = null;
      if (handle) closeSilently(handle);
    };
  }, [title, markupSource, readerRef, savedViewportRef, onClose, onCollectMarkup, reopenTick]);

  useEffect(() => {
    if (error) {
      setError(null);
      setReopenTick((tick) => tick + 1);
      return;
    }
    const active = activeHandleRef.current;
    if (!active || openedBytesRef.current === bytes) return;
    reloadControllerRef.current?.abort();
    const controller = new AbortController();
    reloadControllerRef.current = controller;
    void active.reload(bytes, controller.signal).then(() => {
      if (!controller.signal.aborted) openedBytesRef.current = bytes;
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (hostRef.current?.isConnected) savedViewportRef.current = active.getViewportState();
      if (activeHandleRef.current === active) activeHandleRef.current = null;
      if (readerRef.current === active) readerRef.current = null;
      closeSilently(active);
      setError(String(cause));
    });
    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bytes]);

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" ref={hostRef}>
      {error && <p role="alert" className="p-4 text-destructive">{t("reader.openFailed", { error })}</p>}
    </div>
  );
}
