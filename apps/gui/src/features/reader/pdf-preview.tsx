import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { bundledPdfAssets } from "@/components/pdf-assets";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Maximize2,
  Minus,
  Plus,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { saveBinaryFile } from "@/gateway";
import "./pdf-preview.css";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

// Pages are rendered once they come near the viewport and stay rendered.
const LOOKAHEAD = "150% 0px";

/** A page's distance from the top of the scrolling area, whatever its
 * positioned ancestor is. */
function topIn(scroller: HTMLElement, element: HTMLElement) {
  return (
    element.getBoundingClientRect().top -
    scroller.getBoundingClientRect().top +
    scroller.scrollTop
  );
}

function PdfPage({
  document,
  number,
  zoom,
  width,
  height,
  render,
  register,
}: {
  document: pdfjs.PDFDocumentProxy;
  number: number;
  zoom: number;
  /** Page size in points; placeholders use the first page's size. */
  width: number;
  height: number;
  render: boolean;
  register: (element: HTMLDivElement | null) => void;
}) {
  const { t } = useTranslation("bibliography");
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!render) return;
    let alive = true;
    let task: pdfjs.RenderTask | undefined;
    setReady(false);
    void document
      .getPage(number)
      .then((page) => {
        if (!alive || !canvas.current) return;
        const viewport = page.getViewport({ scale: zoom });
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        const target = canvas.current;
        target.dataset.rendered = "false";
        target.width = viewport.width * ratio;
        target.height = viewport.height * ratio;
        target.style.width = `${viewport.width}px`;
        target.style.height = `${viewport.height}px`;
        task = page.render({
          canvas: target,
          viewport,
          transform: [ratio, 0, 0, ratio, 0, 0],
        });
        return task.promise.then(() => {
          if (alive) {
            target.dataset.rendered = "true";
            setReady(true);
          }
        });
      })
      .catch(() => {
        /* A cancelled or failed render leaves the page blank; zooming retries. */
      });
    return () => {
      alive = false;
      task?.cancel();
    };
  }, [document, number, zoom, render]);
  return (
    <div
      ref={register}
      data-page={number}
      className="file-pdf-page"
      style={{ width: width * zoom, height: height * zoom }}
    >
      <canvas
        ref={canvas}
        aria-label={t("pdfPreview.pageAria", { page: number })}
        hidden={!ready}
      />
      {!ready && <div className="file-pdf-page-pending">{number}</div>}
    </div>
  );
}

export function PdfPreview({
  bytes,
  title,
}: {
  bytes: Uint8Array;
  title: string;
}) {
  const { t } = useTranslation("bibliography");
  const preview = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const pages = useRef(new Map<number, HTMLDivElement>());
  const [fit, setFit] = useState(true);
  const [document, setDocument] = useState<pdfjs.PDFDocumentProxy | null>(null),
    [current, setCurrent] = useState(1),
    [zoom, setZoom] = useState(1),
    [size, setSize] = useState({ width: 595, height: 842 }),
    [rendered, setRendered] = useState<ReadonlySet<number>>(new Set()),
    [error, setError] = useState("");
  const count = document?.numPages ?? 0;

  useEffect(() => {
    const element = preview.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (!document || event.deltaY === 0) return;
      setFit(false);
      setZoom(current =>
        Math.max(0.2, Math.min(3, current * Math.exp(-event.deltaY * 0.002))),
      );
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [document]);

  useEffect(() => {
    setError("");
    setDocument(null);
    setCurrent(1);
    setRendered(new Set());
    let alive = true;
    const task = pdfjs.getDocument({
      data: bytes.slice(),
      verbosity: pdfjs.VerbosityLevel.ERRORS,
      // CJK text needs the character maps; without them only Latin fragments render.
      ...bundledPdfAssets,
    });
    void task.promise
      .then(async (pdf) => {
        const first = await pdf.getPage(1);
        const viewport = first.getViewport({ scale: 1 });
        if (alive) {
          setSize({ width: viewport.width, height: viewport.height });
          setDocument(pdf);
        }
      })
      .catch((error) => {
        if (alive) setError(String(error));
      });
    return () => {
      alive = false;
      void task.destroy();
    };
  }, [bytes]);

  // Fit the page width to the pane; a narrower pane or a new document refits.
  useEffect(() => {
    if (!document || !fit || !scroller.current) return;
    let alive = true;
    const resize = () => {
      if (alive && scroller.current)
        setZoom(
          Math.max(
            0.2,
            Math.min(3, (scroller.current.clientWidth - 44) / size.width),
          ),
        );
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(scroller.current);
    return () => {
      alive = false;
      observer.disconnect();
    };
  }, [document, size, fit]);

  // Render pages only as they approach the viewport.
  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entering = entries
          .filter((entry) => entry.isIntersecting)
          .map((entry) => Number((entry.target as HTMLElement).dataset.page));
        if (entering.length)
          setRendered((previous) => {
            const next = new Set(previous);
            for (const page of entering) next.add(page);
            return next.size === previous.size ? previous : next;
          });
      },
      { root, rootMargin: LOOKAHEAD },
    );
    for (const element of pages.current.values()) observer.observe(element);
    return () => observer.disconnect();
  }, [count]);

  // The page under the reading line is the one shown in the footer.
  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const probe = root.scrollTop + root.clientHeight * 0.28;
      let page = 1;
      for (const [number, element] of pages.current)
        if (topIn(root, element) <= probe) page = number;
      setCurrent(page);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    root.addEventListener("scroll", schedule, { passive: true });
    return () => {
      root.removeEventListener("scroll", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [count, zoom]);

  const goTo = (page: number) => {
    const root = scroller.current;
    const element = pages.current.get(Math.max(1, Math.min(count, page)));
    if (root) root.scrollTo({ top: element ? topIn(root, element) : 0, behavior: "smooth" });
    else if (element) element.scrollIntoView({ behavior: "smooth" });
  };
  const download = () => {
    void saveBinaryFile(`${title}.pdf`, bytes, "application/pdf").catch(
      (error) => setError(String(error)),
    );
  };
  return (
    <section ref={preview} className="file-pdf-preview" aria-label={t("pdfPreview.sectionAria")}>
      <div className="file-pdf-pane-heading">
        <span>
          <FileText size={14} /> {t("pdfPreview.heading")}
        </span>
        <div className="file-pdf-inline">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("pdfPreview.fitAria")}
            title={t("pdfPreview.fitTitle")}
            onClick={() => setFit(true)}
          >
            <Maximize2 />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            title={t("pdfPreview.zoomOutTitle")}
            aria-label={t("pdfPreview.zoomOutAria")}
            onClick={() => {
              setFit(false);
              setZoom(Math.max(0.2, zoom - 0.1));
            }}
          >
            <Minus />
          </Button>
          <span>{Math.round(zoom * 100)}%</span>
          <Button
            variant="ghost"
            size="icon-xs"
            title={t("pdfPreview.zoomInTitle")}
            aria-label={t("pdfPreview.zoomInAria")}
            onClick={() => {
              setFit(false);
              setZoom(Math.min(3, zoom + 0.1));
            }}
          >
            <Plus />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            title={t("pdfPreview.downloadTitle")}
            aria-label={t("pdfPreview.downloadAria")}
            onClick={download}
          >
            <Download />
          </Button>
        </div>
      </div>
      {error && (
        <p role="alert" className="file-pdf-error">
          {error}
        </p>
      )}
      {document && (
        <>
          <div ref={scroller} className="file-pdf-paper-scroll">
            {Array.from({ length: count }, (_, index) => index + 1).map((number) => (
              <PdfPage
                key={number}
                document={document}
                number={number}
                zoom={zoom}
                width={size.width}
                height={size.height}
                render={rendered.has(number)}
                register={(element) => {
                  if (element) pages.current.set(number, element);
                  else pages.current.delete(number);
                }}
              />
            ))}
          </div>
          <div className="file-pdf-pagination">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("pdfPreview.prevAria")}
              disabled={current <= 1}
              onClick={() => goTo(current - 1)}
            >
              <ChevronLeft />
            </Button>
            <span>
              {current} / {count}
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("pdfPreview.nextAria")}
              disabled={current >= count}
              onClick={() => goTo(current + 1)}
            >
              <ChevronRight />
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
