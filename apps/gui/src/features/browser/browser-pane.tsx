import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, LoaderCircle, Plus, RotateCw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ThemeMode } from "@/lib/theme";
import { clearSelectionAssistant, openSelectionAssistant, selectionResource } from "@/features/context";
import { readBrowserPreferences, resolveBrowserInput } from "./browser-preferences";
import { setBrowserTabFavicon } from "./browser-tab-icon";

export type BrowserState = {
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string;
  sharedAgent: string | null;
};

export type BrowserOpenRequest = {
  tabId?: string;
  url?: string;
  activate?: boolean;
  sourceTabId?: string | null;
};

type Bounds = { x: number; y: number; width: number; height: number };
type Action = "state" | "go" | "start" | "back" | "forward" | "reload" | "stop" | "share" | "close";
type PagePoint = { selector: string; childNodeIndex: number | null; offset: number };
type PageSelection = {
  text: string;
  title: string;
  pageUrl: string;
  frameUrl: string;
  start: PagePoint;
  end: PagePoint;
  anchor: { x: number; y: number; height: number } | null;
  preview: string | null;
};

declare global {
  interface Window {
    autonomicsBrowser?: {
      setBounds(tabId: string, bounds: Bounds | null): void;
      setTheme?(mode: ThemeMode): void;
      command(tabId: string, action: Action, address?: string | null): Promise<BrowserState>;
      subscribe(listener: (tabId: string, state: BrowserState) => void): () => void;
      selection(tabId: string): Promise<PageSelection | null>;
      onOpen(listener: (request?: BrowserOpenRequest) => void): () => void;
      onSelectionOpened(listener: (tabId: string, selection: PageSelection) => void): () => void;
    };
  }
}

export function BrowserPane({
  tabId,
  initialUrl = "",
  onNewTab,
}: {
  tabId: string;
  initialUrl?: string;
  onNewTab?: () => void;
}) {
  const { t } = useTranslation("context");
  const bridge = window.autonomicsBrowser;
  const viewport = useRef<HTMLDivElement>(null);
  const initialUrlRef = useRef(initialUrl);
  initialUrlRef.current = initialUrl;
  const [state, setState] = useState<BrowserState>();
  const [address, setAddress] = useState(initialUrl);
  const [commandError, setCommandError] = useState("");
  const [selectionPreview, setSelectionPreview] = useState<{ url: string; src: string } | null>(null);
  const url = state?.url;

  const openPageSelection = useCallback((selection: PageSelection) => {
    const owner = viewport.current;
    if (!owner?.getClientRects().length) return;
    setSelectionPreview(selection.preview ? { url: selection.pageUrl, src: selection.preview } : null);
    openSelectionAssistant({
      owner,
      resource: selectionResource({
        title: selection.title || selection.pageUrl,
        source: selection.frameUrl,
        location: { uri: selection.frameUrl, pageUrl: selection.pageUrl, start: selection.start, end: selection.end },
      }, selection.text),
      anchor: () => {
        const rect = owner.getBoundingClientRect();
        const point = selection.anchor;
        return new DOMRect(rect.left + (point?.x ?? 10), rect.top + (point?.y ?? 10), 1, point?.height ?? 1);
      },
    });
  }, []);

  useEffect(() => {
    const owner = viewport.current;
    const unsubscribe = bridge?.onSelectionOpened((incomingTabId, selection) => {
      if (incomingTabId === tabId) openPageSelection(selection);
    });
    return () => {
      unsubscribe?.();
      if (owner) clearSelectionAssistant(owner);
    };
  }, [bridge, openPageSelection, tabId]);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const update = (next: BrowserState) => {
      if (!active) return;
      setState(next);
      setBrowserTabFavicon(tabId, next.favicon);
    };
    const unsubscribe = bridge.subscribe((incomingTabId, next) => {
      if (incomingTabId === tabId) update(next);
    });
    const targetUrl = initialUrlRef.current || readBrowserPreferences().homePage;
    void (targetUrl ? bridge.command(tabId, "start", targetUrl) : bridge.command(tabId, "state")).then(update, (error: Error) => {
      if (active) setCommandError(error.message);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge, tabId]);

  useEffect(() => {
    if (url) setAddress(url);
    else if (url === "" && !state?.loading) setAddress("");
  }, [url, state?.loading]);

  useEffect(() => {
    if (!bridge || !url || !viewport.current) return;
    const element = viewport.current;
    let frame = 0;
    let previous = "";
    const sync = () => {
      const rect = element.getBoundingClientRect();
      const x = Math.ceil(Math.max(0, rect.left));
      const y = Math.ceil(Math.max(0, rect.top));
      const width = Math.floor(Math.min(innerWidth, rect.right)) - x;
      const height = Math.floor(Math.min(innerHeight, rect.bottom)) - y;
      // Native child views sit above the DOM. Hide the guest when an overlay
      // such as the command palette covers its viewport.
      const covered = [...document.querySelectorAll<HTMLElement>('[data-selection-assistant="popup"]')].some(popup => {
        if (!popup.getClientRects().length || getComputedStyle(popup).visibility !== "visible") return false;
        const overlay = popup.getBoundingClientRect();
        return overlay.left < x + width && overlay.right > x && overlay.top < y + height && overlay.bottom > y;
      });
      element.toggleAttribute("data-selection-preview", covered);
      const visible = width > 0 && height > 0 && !covered
        && document.elementFromPoint(x + width / 2, y + height / 2) === element;
      const bounds = visible ? { x, y, width, height } : null;
      const signature = JSON.stringify(bounds);
      if (signature !== previous) {
        bridge.setBounds(tabId, bounds);
        previous = signature;
      }
      frame = requestAnimationFrame(sync);
    };
    sync();
    return () => {
      cancelAnimationFrame(frame);
      bridge.setBounds(tabId, null);
    };
  }, [bridge, tabId, url]);

  function run(action: Action, target?: string | null) {
    setCommandError("");
    void bridge?.command(tabId, action, target).then(setState, (error: Error) => setCommandError(error.message));
  }

  if (!bridge) return <p className="p-4 text-sm">The browser preview is available in the Electron desktop shell.</p>;

  const error = state?.error || commandError;
  const loading = state?.loading ?? false;
  const loadButtonLabel = t(loading ? "browser.stopLoading" : "browser.reload");
  return (
    <section
      className="flex h-full min-h-0 flex-col bg-background"
      aria-label="Browser"
      data-browser-tab-id={tabId}
      onKeyDown={(event) => {
        if (onNewTab && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "t") {
          event.preventDefault();
          onNewTab();
        }
      }}
    >
      <form
        className="tab-header flex items-center gap-2 border-b px-2"
        onSubmit={(event) => {
          event.preventDefault();
          const input = address.trim();
          if (input) run("go", resolveBrowserInput(input));
        }}
      >
        <button type="button" aria-label="Back" disabled={!state?.canGoBack} onClick={() => run("back")} className="p-1 disabled:opacity-40"><ArrowLeft size={16} /></button>
        <button type="button" aria-label="Forward" disabled={!state?.canGoForward} onClick={() => run("forward")} className="p-1 disabled:opacity-40"><ArrowRight size={16} /></button>
        <button type="button" aria-label={loadButtonLabel} title={loadButtonLabel}
          disabled={!loading && !url} onClick={() => run(loading ? "stop" : "reload")}
          className="relative grid size-6 shrink-0 place-items-center disabled:opacity-40">
          {loading ? (
            <>
              <LoaderCircle aria-hidden size={20} strokeWidth={1.75} className="absolute animate-spin" />
              <X aria-hidden size={11} />
            </>
          ) : <RotateCw aria-hidden size={16} />}
        </button>
        <input aria-label="Address" autoFocus value={address} onChange={(event) => setAddress(event.target.value)}
          placeholder={t("browser.addressPlaceholder")} className="min-w-0 flex-1 rounded border bg-muted px-2 py-1 text-sm" />
        {onNewTab && (
          <button
            type="button"
            aria-label={t("browser.newTab")}
            title={t("browser.newTab")}
            onClick={onNewTab}
            className="grid size-6 shrink-0 place-items-center rounded hover:bg-accent"
          >
            <Plus aria-hidden size={16} />
          </button>
        )}
      </form>
      {error && <p role="alert" className="px-3 py-1 text-xs text-destructive">{error}</p>}
      <div ref={viewport} className="group relative min-h-0 flex-1 overflow-hidden" aria-label={state?.title || "Web page"}>
        {selectionPreview?.url === url && selectionPreview && <img
          src={selectionPreview.src} alt="" aria-hidden
          className="pointer-events-none absolute inset-0 hidden size-full select-none object-fill group-data-[selection-preview]:block" />}
      </div>
    </section>
  );
}
