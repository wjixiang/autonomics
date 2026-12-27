import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useIsMobile } from "@/hooks/use-mobile";

// A host stays mounted across tab changes. Remember scroll offsets because
// display:none reports zero for scrollers in background tabs.
const hosts = new Map<string, HTMLElement>();
const positions = new WeakMap<Element, [number, number]>();

export function useMobilePreviewHost(id: string, host: HTMLElement) {
  const mobile = useIsMobile();
  useLayoutEffect(() => {
    if (!mobile) return;
    hosts.set(id, host);
    const remember = (event: Event) => {
      const el = event.target;
      if (el instanceof Element) positions.set(el, [el.scrollLeft, el.scrollTop]);
    };
    host.addEventListener("scroll", remember, true);
    return () => {
      host.removeEventListener("scroll", remember, true);
      hosts.delete(id);
    };
  }, [id, host, mobile]);
}

// Share the app's CSS across previews. Shadow DOM isolates IDs, selectors,
// form controls and editor-specific markup from the real workbench.
const sheets = new WeakMap<CSSStyleSheet, CSSStyleSheet>();
function previewSheets() {
  return Array.from(document.styleSheets).flatMap(sheet => {
    if (sheet.disabled) return [];
    let copy = sheets.get(sheet);
    if (!copy) {
      try {
        copy = new CSSStyleSheet();
        copy.replaceSync(Array.from(sheet.cssRules, rule => rule.cssText).join("\n"));
        sheets.set(sheet, copy);
      } catch {
        // Cross-origin stylesheets cannot be inspected.
        return [];
      }
    }
    return [copy];
  });
}

function snapshot(source: HTMLElement, target: HTMLElement) {
  const restore: Array<() => void> = [];
  // Bound work for long transcripts and large document viewers.
  let remaining = 4500;
  let pixels = 1_000_000;
  function copy(node: Node, parent: Element) {
    if (--remaining < 0) return;
    if (node.nodeType === Node.TEXT_NODE) {
      parent.append(node.textContent ?? "");
      return;
    }
    if (!(node instanceof Element) || node.localName.includes("-") || node.hasAttribute("is") ||
      node.matches("script,style,link,iframe,object,embed,video,audio,source,template,foreignObject,image,animate,set")) return;

    // Draw already loaded pixels only. Never reload a resource or start a
    // second PDF renderer, video player or embedded browser in the switcher.
    if (node instanceof HTMLCanvasElement || node instanceof HTMLImageElement) {
      const canvas = document.createElement("canvas");
      const width = node instanceof HTMLImageElement ? node.naturalWidth : node.width;
      const height = node instanceof HTMLImageElement ? node.naturalHeight : node.height;
      if (!width || !height || pixels <= 0) return;
      const ratio = Math.min(1, 480 / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * ratio));
      canvas.height = Math.max(1, Math.round(height * ratio));
      canvas.className = node.className;
      canvas.style.cssText = node.style.cssText;
      canvas.hidden = node.hidden;
      pixels -= canvas.width * canvas.height;
      try {
        canvas.getContext("2d")?.drawImage(node, 0, 0, canvas.width, canvas.height);
      } catch {
        // A retiring PDF tile or a partially decoded image may have no pixels.
        return;
      }
      parent.append(canvas);
      return;
    }
    const el = node.cloneNode(false) as Element;
    for (const attr of el.getAttributeNames()) {
      if (/^(on|autofocus|src|href|xlink:href|contenteditable|autoplay|is$)/i.test(attr)) el.removeAttribute(attr);
    }
    if (el instanceof HTMLInputElement) {
      el.removeAttribute("value");
      el.value = "";
    }
    if (el instanceof HTMLTextAreaElement) el.value = "";
    parent.append(el);
    const offset = positions.get(node);
    if (offset) restore.push(() => el.scrollTo(...offset));
    if (el instanceof HTMLTextAreaElement) return;
    for (let child = node.firstChild; child && remaining > 0; child = child.nextSibling) copy(child, el);
  }
  // Skip the outer editor body carrying hidden/inert/occlusion state.
  for (const child of source.childNodes) copy(child, target);
  for (const apply of restore) apply();
}

export function MobileTabPreview({ id, fallback }: { id: string; fallback: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const mount = ref.current;
    const body = hosts.get(id)?.firstElementChild;
    const zone = document.querySelector<HTMLElement>("[data-mobile] [data-editor-zone]");
    if (!mount || !(body instanceof HTMLElement) || !zone || !zone.clientWidth) return;
    const root = mount.shadowRoot ?? mount.attachShadow({ mode: "open" });
    const width = zone.clientWidth;
    const height = zone.clientHeight;
    const fit = () => {
      const page = root.lastElementChild;
      if (page instanceof HTMLElement) page.style.transform = `scale(${mount.clientWidth / width})`;
    };
    const resize = new ResizeObserver(fit);
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) {
        resize.disconnect();
        root.replaceChildren();
        delete mount.dataset.ready;
        return;
      }
      if (root.childElementCount) return;
      const page = document.createElement("div");
      page.className = "absolute left-0 top-0 flex flex-col overflow-hidden bg-background text-foreground origin-top-left";
      page.classList.toggle("dark", document.documentElement.classList.contains("dark"));
      page.dataset.mobile = "true";
      page.style.width = width + "px";
      page.style.height = height + "px";
      const style = document.createElement("style");
      style.textContent = "* { animation: none !important; transition: none !important; scrollbar-width: none !important; }";
      root.adoptedStyleSheets = previewSheets();
      root.replaceChildren(style, page);
      snapshot(body, page);
      mount.dataset.ready = "";
      fit();
      resize.observe(mount);
    }, { root: mount.closest('[role="listbox"]'), rootMargin: "160px 0px" });
    mount.style.aspectRatio = String(Math.min(1, width / height));
    observer.observe(mount);
    return () => {
      observer.disconnect();
      resize.disconnect();
      root.replaceChildren();
      delete mount.dataset.ready;
    };
  }, [id]);
  return (
    <span aria-hidden="true" className="relative block w-full overflow-hidden bg-background">
      <span ref={ref} inert data-mobile-tab-preview="" className="peer pointer-events-none relative block aspect-[2/3] w-full select-none" />
      <span className="absolute inset-0 grid place-items-center text-muted-foreground peer-data-ready:hidden">{fallback}</span>
    </span>
  );
}
