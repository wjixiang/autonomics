import { Check, ChevronDown, ChevronUp, Redo2, Undo2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { WordRevisions } from "./word-revisions";
import "./word-review.css";

type Props = {
  items?: ReturnType<WordRevisions["list"]>;
  zh: boolean;
  viewer: RefObject<HTMLDivElement | null>;
  onDecide: (accept: boolean, index?: number) => void;
  onHistory: (redo: boolean) => void;
  canUndo: boolean;
  canRedo: boolean;
  onClose: () => void;
};

function Picture({ file, label }: { file: Blob; label: string }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <img src={src} alt={label} />;
}

// Reserve a visual gap without inserting controls into the editable document.
// The engine measures paragraphs independently and virtualizes offscreen pages.
function useInlineGap(viewer: Props["viewer"], box: RefObject<HTMLElement | null>,
  address: string, offset: number, length: number, total: number, active: unknown) {
  useLayoutEffect(() => {
    const root = viewer.current;
    const scroll = root?.querySelector<HTMLElement>(".de-scroll");
    const pages = scroll?.querySelector<HTMLElement>(".de-pages");
    const bar = box.current;
    if (!root || !bar || !scroll || !pages) return;
    let page: HTMLElement | null = null;
    let block: HTMLElement | null = null;
    let target: HTMLElement | null = null;
    let timer = 0, tries = 0, frame = 0;
    const ranges: Range[] = [];
    const highlight = CSS.highlights && (CSS.highlights.get("word-selection") ?? new Highlight());
    if (highlight) CSS.highlights.set("word-selection", highlight);
    function resetRanges() {
      for (const range of ranges) highlight?.delete(range);
      ranges.length = 0;
    }
    let low = 0, high = scroll.scrollHeight - scroll.clientHeight;
    let reveal = true;
    // Accepting or rejecting a long change can repaginate the next one after
    // the initial layout. Follow it until the reader scrolls or clicks.
    const stopReveal = () => { reveal = false; };

    function clear() {
      page?.classList.remove("wr-page");
      page?.style.removeProperty("--wr-zoom-gap");
      block?.classList.remove("wr-break");
      target?.classList.remove("wr-target");
      resetRanges();
      page = block = target = null;
    }

    const layout = () => {
      if (!block || !page || !target) return;
      // A scroll event can arrive after the engine has recycled this page.
      const inner = target.closest(".de-page-inner");
      if (!inner || !inner.isConnected) return;
      const bounds = scroll.getBoundingClientRect();
      const sheet = page.getBoundingClientRect();
      const zoom = Number(getComputedStyle(inner).zoom) || 1;
      const left = Math.max(bounds.left, sheet.left);
      const right = Math.min(bounds.right, sheet.right);
      bar.style.width = Math.max(0, right - left) + "px";
      bar.style.left = left - root.getBoundingClientRect().left + "px";
      const gap = bar.offsetHeight;
      pages.style.setProperty("--wr-gap", gap + "px");
      page.style.setProperty("--wr-zoom-gap", gap / zoom + "px");
      const top = block.getBoundingClientRect().top - gap - bounds.top;
      bar.style.top = top + "px";
      bar.style.visibility = "visible";
      if (reveal && (top < 4 || top + gap + Math.min(110, target.getBoundingClientRect().height) > bounds.height)) {
        scroll.scrollTop += top - Math.max(6, (bounds.height - gap) * 0.28);
      }
    };
    const locate = () => {
      const candidates = Array.from(pages.querySelectorAll<HTMLElement>(`.de-p[data-pa="${address}"]`));
      const next = candidates.filter(p => Number(p.dataset.from ?? 0) <= offset).at(-1);
      if (!next) {
        clear();
        bar.style.visibility = "hidden";
        if (!reveal || tries++ > 14) return;
        // The engine pins the caret's page even when it is far offscreen.
        // Only pages in the viewport tell us which way to search.
        const bounds = scroll.getBoundingClientRect();
        const visible = Array.from(pages.querySelectorAll<HTMLElement>(".de-page")).filter(sheet => {
          const rect = sheet.getBoundingClientRect();
          return rect.bottom > bounds.top && rect.top < bounds.bottom;
        }).flatMap(sheet => Array.from(sheet.querySelectorAll<HTMLElement>(".de-p[data-pa]"),
          p => Number(p.dataset.pa?.split(".")[0]))).filter(Number.isFinite);
        const index = Number(address.split(".")[0]);
        if (visible.length && high > low) {
          if (index < visible[0]) high = scroll.scrollTop;
          else if (index > visible[visible.length - 1]) low = scroll.scrollTop;
          scroll.scrollTop = tries === 1 ? high * index / Math.max(1, total) : (low + high) / 2;
        }
        clearTimeout(timer);
        timer = window.setTimeout(locate, 90);
        return;
      }
      clearTimeout(timer);
      if (next !== target) {
        clear();
        target = next;
        page = target.closest(".de-page");
        block = target.closest<HTMLElement>(".de-tbl-wrap, .de-page-cols") ?? target;
        page?.classList.add("wr-page");
        block.classList.add("wr-break");
        target.classList.add("wr-target");
      }
      resetRanges();
      if (highlight && length) {
        for (const run of candidates.flatMap(p => Array.from(p.querySelectorAll<HTMLElement>("[data-o]")))) {
          let start = Number(run.dataset.o);
          if (start >= offset + length) continue;
          const walker = document.createTreeWalker(run, NodeFilter.SHOW_TEXT);
          for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            const end = start + (text.textContent?.length ?? 0);
            if (start < offset + length && end > offset) {
              const range = document.createRange();
              range.setStart(text, Math.max(0, offset - start));
              range.setEnd(text, Math.min(end, offset + length) - start);
              highlight.add(range);
              ranges.push(range);
            }
            start = end;
          }
        }
      }
      layout();
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(locate);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(scroll);
    resize.observe(bar);
    resize.observe(pages);
    const mounted = new MutationObserver(schedule);
    mounted.observe(pages, { childList: true, subtree: true });
    scroll.addEventListener("scroll", layout);
    scroll.addEventListener("wheel", stopReveal, { passive: true });
    scroll.addEventListener("pointerdown", stopReveal);
    locate();
    return () => {
      resize.disconnect();
      mounted.disconnect();
      scroll.removeEventListener("scroll", layout);
      scroll.removeEventListener("wheel", stopReveal);
      scroll.removeEventListener("pointerdown", stopReveal);
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      clear();
      if (highlight && !highlight.size) CSS.highlights.delete("word-selection");
      pages.style.removeProperty("--wr-gap");
    };
  }, [viewer, box, address, offset, length, total, active]);
}

export default function WordReview({ items, zh, viewer, onDecide, onHistory, canUndo, canRedo, onClose }: Props) {
  const [position, setCurrent] = useState(0);
  const count = items?.length ?? 0;
  const current = Math.min(position, Math.max(0, count - 1));
  const panel = useRef<HTMLElement>(null);
  const box = useRef<HTMLElement>(null);
  const active = items?.[current];
  const title = zh ? "审阅修订" : "Review changes";
  // Object placeholders count toward the selection but have no preview text.
  const from = active?.from?.replaceAll("\uFFFC", "");
  const to = active?.to?.replaceAll("\uFFFC", "");
  const length = active?.type === "text"
    ? (active.from?.length ?? 0) + (active.to?.length ?? 0) : active?.type === "format" ? active.context?.length ?? 0 : 0;
  useInlineGap(viewer, box, active?.pa ?? "0",
    active?.offset ?? 0, length, active?.paragraphCount ?? 1, active);

  useLayoutEffect(() => {
    const header = panel.current!.querySelector("header")!;
    const root = viewer.current!;
    const update = () => root.style.paddingTop = header.offsetHeight + "px";
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    return () => { observer.disconnect(); root.style.removeProperty("padding-top"); };
  }, [viewer]);

  useEffect(() => {
    const root = viewer.current!;
    panel.current?.focus({ preventScroll: true });
    const select = (event: MouseEvent) => {
      const el = event.target as HTMLElement;
      if (!el.closest(".de-pages")) return;
      event.preventDefault();
      event.stopPropagation();
      const p = el.closest<HTMLElement>(".de-p[data-pa]");
      if (!items || !p) return;
      const offset = Number(el.closest<HTMLElement>("[data-o]")?.dataset.o ?? 0);
      const address = p.dataset.pa;
      const index = items.findIndex(item => item.pa === address && item.type === "text" &&
        item.offset <= offset && item.offset + (item.from?.length ?? 0) + (item.to?.length ?? 0) > offset);
      const destination = index >= 0 ? index : items.findIndex(item => item.pa === address);
      if (destination >= 0) setCurrent(destination);
    };
    const blockEdit = (event: Event) => event.preventDefault();
    root.addEventListener("beforeinput", blockEdit, true);
    root.addEventListener("mousedown", select, true);
    return () => {
      root.removeEventListener("beforeinput", blockEdit, true);
      root.removeEventListener("mousedown", select, true);
    };
  }, [viewer, items]);

  return <aside ref={panel} className="word-review" aria-label={title} tabIndex={-1}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") onClose();
      else if ((event.ctrlKey || event.metaKey) && ["z", "y"].includes(event.key.toLowerCase())) {
        const redo = event.shiftKey || event.key.toLowerCase() === "y";
        if (redo ? canRedo : canUndo) onHistory(redo);
      } else if (count && event.key === "ArrowDown") setCurrent(Math.min(count - 1, current + 1));
      else if (event.key === "ArrowUp") setCurrent(Math.max(0, current - 1));
      else return;
      event.preventDefault();
      event.stopPropagation();
    }}>
    <header>
      <strong>{title}</strong>
      {count > 0 && <>
        <span className="wr-count" role="status" aria-label={zh ? `待审阅 ${count} 条` : `${count} pending`}>{current + 1} / {count}</span>
        <button aria-label={zh ? "上一条" : "Previous change"} disabled={!current} onClick={() => setCurrent(current - 1)}><ChevronUp /></button>
        <button aria-label={zh ? "下一条" : "Next change"} disabled={current + 1 >= count} onClick={() => setCurrent(current + 1)}><ChevronDown /></button>
        <button className="wr-all" onClick={() => onDecide(true)}>{zh ? "接受剩余" : "Accept remaining"}</button>
        <button onClick={() => onDecide(false)}>{zh ? "拒绝剩余" : "Reject remaining"}</button>
      </>}
      {!count && <span role="status">{!items ? (zh ? "正在读取修订…" : "Loading changes…")
        : (zh ? "没有待处理的修订" : "No pending changes")}</span>}
      <button className="wr-undo" title={zh ? "撤销" : "Undo"} aria-label={zh ? "撤销" : "Undo"} disabled={!canUndo || !items} onClick={() => onHistory(false)}><Undo2 /></button>
      <button title={zh ? "重做" : "Redo"} aria-label={zh ? "重做" : "Redo"} disabled={!canRedo || !items} onClick={() => onHistory(true)}><Redo2 /></button>
      <button aria-label={zh ? "关闭" : "Close"} onClick={onClose}><X /></button>
    </header>
    <div className="wr-viewport">
      {active && <article ref={box}>
        <div className="wr-controls">
          <strong>{active.label}</strong>
          <small>{active.author} {active.date}</small>
          <button className="wr-accept" onClick={() => onDecide(true, current)}><Check />{zh ? "接受" : "Accept"}</button>
          <button className="wr-reject" onClick={() => onDecide(false, current)}><X />{zh ? "拒绝" : "Reject"}</button>
        </div>
        <div className="wr-detail">
          {active.beforePicture && <Picture file={active.beforePicture} label={zh ? "修改前" : "Before"} />}
          {from && <del>{from}</del>}
          {from && to && " → "}
          {active.afterPicture && <Picture file={active.afterPicture} label={zh ? "修改后" : "After"} />}
          {to && <ins>{to}</ins>}
          {active.details.map(detail => <span key={detail.label}>{detail.label} {detail.from} → <b>{detail.to}</b></span>)}
          {active.type === "paragraph" && <>{active.context} <b>¶</b> {active.following}</>}
        </div>
      </article>}
    </div>
  </aside>;
}
