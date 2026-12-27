import { useEffect, useRef, useState } from "react";
import { unzipSync, strFromU8 } from "fflate";
import type { Annotation, Location, Attachment } from "./client";

function textOnly(bytes: Uint8Array) {
  // Detached template never mounts active content or loads snapshot resources.
  const tpl = document.createElement("template");
  tpl.innerHTML = strFromU8(bytes);
  tpl.content
    .querySelectorAll("script,style,iframe,object,embed,link,noscript,template")
    .forEach((el) => el.remove());
  tpl.content
    .querySelectorAll("br,p,h1,h2,h3,li,section,div")
    .forEach((el) => el.after("\n"));
  return tpl.content.textContent?.trim() ?? "";
}
function chapters(bytes: Uint8Array, kind: string) {
  if (kind === "html") return [{ anchor: "snapshot", text: textOnly(bytes) }];
  let total = 0;
  const book = unzipSync(bytes, {
    filter: (f) => {
      if (!/\.(xml|opf|x?html?|xht)$/i.test(f.name)) return false;
      total += f.originalSize;
      if (total > 32 * 1024 * 1024) throw Error("章节内容过大");
      return true;
    },
  });
  const xml = (path: string) =>
    new DOMParser().parseFromString(strFromU8(book[path]), "application/xml");
  const path = xml("META-INF/container.xml")
    .querySelector("rootfile")
    ?.getAttribute("full-path");
  if (!path) throw Error("无效的 EPUB");
  const doc = xml(path);
  const items = Array.from(doc.querySelectorAll("manifest item"));
  const list = Array.from(doc.querySelectorAll("spine itemref")).map((item) => {
    const ref = items
      .find((i) => i.id === item.getAttribute("idref"))
      ?.getAttribute("href");
    if (!ref) throw Error("缺失章节");
    const anchor = decodeURIComponent(
      new URL(ref, "https://book.invalid/" + path).pathname.slice(1),
    );
    if (!book[anchor]) throw Error("找不到章节 " + anchor);
    return { anchor, text: textOnly(book[anchor]) };
  });
  if (!list.length) throw Error("EPUB 无可读章节");
  return list;
}
type View = { anchor: string; text: string };
type Props = {
  file: Attachment;
  bytes: Uint8Array;
  locations: Location[];
  notes: Annotation[];
  save: (p: Location) => void;
  annotate?: (a: Annotation) => void;
  ink: boolean;
  close: () => void;
};
export default function Reader({
  file,
  bytes,
  locations,
  notes,
  save,
  annotate,
  ink,
  close,
}: Props) {
  const canvas = useRef<HTMLCanvasElement>(null),
    scroll = useRef<HTMLDivElement>(null);
  const [point, setPoint] = useState({ page: 1, scroll: 0, anchor: "" });
  const [pages, setPages] = useState<View[]>([]);
  const [pdf, setPdf] = useState<import("pdfjs-dist").PDFDocumentProxy>();
  const [error, fail] = useState("");
  const [excerpt, setExcerpt] = useState<{ page: number; value: string }>();
  const [text, edit] = useState("");
  const [draw, toggle] = useState(false);
  const [points, trace] = useState<number[][]>([]);
  useEffect(() => {
    let active = true;
    let destroy: (() => void) | undefined;
    async function load() {
      if (file.kind !== "pdf") {
        setPages(chapters(bytes, file.kind));
        return;
      }
      const lib = await import("pdfjs-dist");
      if (!active) return;
      lib.GlobalWorkerOptions.workerSrc = new URL(
        "pdf.worker.min.mjs",
        location.href,
      ).href;
      const task = lib.getDocument({
        data: bytes.slice(),
        disableAutoFetch: true,
      });
      destroy = () => void task.destroy();
      const doc = await task.promise;
      if (active) {
        setPdf(doc);
        setPages(
          Array.from({ length: doc.numPages }, (_, i) => ({
            anchor: "page-" + (i + 1),
            text: "",
          })),
        );
      }
    }
    void load().catch((e) => {
      if (active) fail(String(e));
    });
    return () => {
      active = false;
      destroy?.();
    };
  }, [bytes, file.kind]);
  const index = point.anchor
    ? pages.findIndex((p) => p.anchor === point.anchor)
    : point.page - 1;
  const view = pages[index];
  useEffect(() => {
    if (!view) return;
    let active = true;
    let cancel: (() => void) | undefined;
    async function render() {
      if (pdf) {
        const page = await pdf.getPage(index + 1);
        if (!active || !canvas.current) return;
        const el = canvas.current;
        const scale = 1280 / page.getViewport({ scale: 1 }).width;
        const viewport = page.getViewport({ scale });
        el.width = viewport.width;
        el.height = viewport.height;
        const task = page.render({ canvas: el, viewport });
        cancel = () => task.cancel();
        await task.promise;
      }
      if (active && scroll.current) scroll.current.scrollTop = point.scroll;
    }
    void render().catch((e) => {
      if (active) fail(String(e));
    });
    return () => {
      active = false;
      cancel?.();
    };
  }, [view, point, pdf, index]);
  const here = (): Location => ({
    page: index + 1,
    anchor: view.anchor,
    hash: file.hash,
    time: Date.now(),
    scroll: scroll.current?.scrollTop ?? 0,
  });
  function go(p: Location) {
    if (
      p.hash !== file.hash ||
      (!(p.page === 1 && !p.anchor) &&
        !pages.some((page) => page.anchor === p.anchor))
    ) {
      fail("原附件或锚点已变化，保留原批注");
      return;
    }
    trace([]);
    setPoint({ ...p });
  }
  function turn(page: number) {
    const next = { ...here(), page, anchor: pages[page - 1].anchor, scroll: 0 };
    go(next);
    save(next);
  }
  const quote = excerpt?.page === index ? excerpt.value : "";
  async function capture() {
    try {
      const text = pdf
        ? (await (await pdf.getPage(index + 1)).getTextContent()).items
            .map((item) => ("str" in item ? item.str : ""))
            .join(" ")
        : view.text;
      const value = text.trim().slice(0, 1200);
      if (!value) throw Error("本页没有可提取文本");
      setExcerpt({ page: index, value });
    } catch (e) {
      fail(String(e));
    }
  }
  function submit() {
    if (!annotate || (!quote && !text.trim() && points.length < 2)) return;
    annotate({
      ...here(),
      kind: points.length > 1 ? "ink" : "comment",
      points,
      text,
      quote,
    });
    setExcerpt(undefined);
    trace([]);
    edit("");
    toggle(false);
  }
  return (
    <section>
      <div>
        <button onClick={close}>返回列表</button>
        <strong>
          {file.kind.toUpperCase()} · {file.hash.slice(0, 10)}
        </strong>
      </div>
      {error && <p role="alert">{error}</p>}
      {view && (
        <>
          <div>
            <button disabled={!index} onClick={() => turn(index)}>
              上一页
            </button>
            <span>
              {index + 1} / {pages.length}
            </span>
            <button
              disabled={index + 1 >= pages.length}
              onClick={() => turn(index + 2)}
            >
              下一页
            </button>
            <button onClick={() => save(here())}>记住位置</button>
          </div>
          <div>
            {locations
              .filter((p) => p.hash === file.hash && Number.isFinite(p.time))
              .map((p, i) => (
                <button key={i} onClick={() => go(p)}>
                  恢复至 {p.page} · {new Date(p.time).toLocaleString()}
                </button>
              ))}
          </div>
          <div className="viewport" ref={scroll}>
            <article>
              {file.kind === "pdf" ? (
                <canvas ref={canvas} />
              ) : (
                <pre>{view.text}</pre>
              )}
              <svg
                style={{ pointerEvents: draw ? "auto" : "none" }}
                viewBox="0 0 1000 1000"
                preserveAspectRatio="none"
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  trace([]);
                }}
                onPointerMove={(e) => {
                  if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                  const box = e.currentTarget.getBoundingClientRect();
                  const xy = [
                    (1000 * (e.clientX - box.x)) / box.width,
                    (1000 * (e.clientY - box.y)) / box.height,
                  ];
                  trace((old) => [...old, xy]);
                }}
              >
                {[
                  ...notes
                    .filter(
                      (n) => n.anchor === view.anchor && n.hash === file.hash,
                    )
                    .map((n) => n.points ?? []),
                  points,
                ].map((line, i) => (
                  <polyline
                    key={i}
                    points={line.join(" ")}
                    fill="none"
                    stroke="#dd5035"
                    strokeWidth="2"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
              </svg>
            </article>
          </div>
          {annotate && (
            <div>
              {ink && (
                <button aria-pressed={draw} onClick={() => toggle(!draw)}>
                  手写
                </button>
              )}
              <input
                value={text}
                placeholder="评论"
                onChange={(e) => edit(e.target.value)}
              />
              {quote ? (
                <>
                  <blockquote>{quote}</blockquote>
                  <button onClick={() => setExcerpt(undefined)}>
                    移除摘录
                  </button>
                </>
              ) : (
                <button onClick={capture}>摘录本页前 1200 字</button>
              )}
              <button onClick={submit}>保存批注</button>
            </div>
          )}
          {notes
            .filter(
              (n) => Number.isInteger(n.page) && typeof n.hash === "string",
            )
            .map((n, i) => (
              <button key={i} onClick={() => go(n)}>
                回到 {n.page} · {n.text || (n.quote ? "摘录" : "手写")}{" "}
                {n.hash !== file.hash && "（旧版）"}
              </button>
            ))}
        </>
      )}
    </section>
  );
}
