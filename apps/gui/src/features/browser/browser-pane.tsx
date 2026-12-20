import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ChevronDown, ChevronUp, Download, LoaderCircle, Minus, MousePointer2, Plus, RotateCw, Search, UserRound, X, Zap } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ThemeMode } from "@/lib/theme";
import { clearSelectionAssistant, openSelectionAssistant, selectionResource } from "@/features/context";
import { readBrowserPreferences, resolveBrowserInput } from "./browser-preferences";
import { BrowserDownloads, BrowserProfiles, type BrowserDownload, type BrowserProfile } from "./browser-session-controls";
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
  findResult: { matches: number; activeMatch: number } | null;
  zoom: number;
  pickingElement: boolean;
  profileId: string;
};

export type BrowserOpenRequest = {
  tabId?: string;
  url?: string;
  activate?: boolean;
  sourceTabId?: string | null;
  profileId?: string;
};

type Bounds = { x: number; y: number; width: number; height: number };
type Action = "state" | "go" | "start" | "back" | "forward" | "reload" | "stop" | "share" | "close"
  | "hard-reload" | "find" | "find-next" | "find-previous" | "find-stop"
  | "zoom-in" | "zoom-out" | "zoom-reset" | "pick-element" | "cancel-element-pick" | "switch-profile";
type PagePoint = { selector: string; childNodeIndex: number | null; offset: number };
type PageSelection = {
  title: string;
  pageUrl: string;
  frameUrl: string;
  anchor: { x: number; y: number; height: number } | null;
  preview: string | null;
} & ({
  kind?: undefined;
  text: string;
  start: PagePoint;
  end: PagePoint;
} | {
  kind: "element";
  element: {
    selector: string;
    tag: string;
    text: string;
    html: string;
    styles: Record<string, string>;
    bounds: Bounds;
  };
});

declare global {
  interface Window {
    autonomicsBrowser?: {
      setBounds(tabId: string, bounds: Bounds | null): void;
      setTheme?(mode: ThemeMode): void;
      command(tabId: string, action: Action, address?: string | null, initialProfileId?: string): Promise<BrowserState>;
      profiles(action: "list" | "create" | "clear", value?: string): Promise<BrowserProfile[]>;
      downloads(action: "list" | "cancel" | "dismiss" | "reveal", id?: string): Promise<BrowserDownload[]>;
      onDownloadsUpdated(listener: (downloads: BrowserDownload[]) => void): () => void;
      subscribe(listener: (tabId: string, state: BrowserState) => void): () => void;
      selection(tabId: string): Promise<PageSelection | null>;
      onOpen(listener: (request?: BrowserOpenRequest) => void): () => void;
      onOpenFind(listener: (tabId: string) => void): () => void;
      onSelectionOpened(listener: (tabId: string, selection: PageSelection) => void): () => void;
    };
  }
}

export function BrowserPane({
  tabId,
  initialUrl = "",
  initialProfileId,
  onNewTab,
}: {
  tabId: string;
  initialUrl?: string;
  initialProfileId?: string;
  onNewTab?: () => void;
}) {
  const { t } = useTranslation("context");
  const bridge = window.autonomicsBrowser;
  const viewport = useRef<HTMLDivElement>(null);
  const initialTab = useRef({ url: initialUrl, profileId: initialProfileId });
  initialTab.current = { url: initialUrl, profileId: initialProfileId };
  const [state, setState] = useState<BrowserState>();
  const [address, setAddress] = useState(initialUrl);
  const [commandError, setCommandError] = useState("");
  const [selectionPreview, setSelectionPreview] = useState<{ url: string; src: string } | null>(null);
  const [profilesOpen, setProfilesOpen] = useState(false);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [downloadEntries, setDownloadEntries] = useState<BrowserDownload[]>([]);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const findInput = useRef<HTMLInputElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const url = state?.url;
  const loading = state?.loading ?? false;
  const findReady = Boolean(url) && !loading;
  const zoom = state?.zoom ?? 100;

  const openPageSelection = useCallback((selection: PageSelection) => {
    const owner = viewport.current;
    if (!owner?.getClientRects().length) return;
    setSelectionPreview(selection.preview ? { url: selection.pageUrl, src: selection.preview } : null);
    const element = selection.kind === "element" ? selection.element : null;
    const location = {
      uri: selection.frameUrl,
      pageUrl: selection.pageUrl,
      ...(selection.kind === "element"
        ? { selector: selection.element.selector, bounds: selection.element.bounds }
        : { start: selection.start, end: selection.end }),
    };
    const resource = selectionResource({
      title: selection.title || selection.pageUrl,
      source: selection.frameUrl,
      location,
    }, selection.kind === "element" ? JSON.stringify(selection.element, null, 2) : selection.text);
    openSelectionAssistant({
      owner,
      resource: element ? { ...resource, scope: t("browser.selectedElement") } : resource,
      anchor: () => {
        const rect = owner.getBoundingClientRect();
        const point = selection.anchor;
        return new DOMRect(rect.left + (point?.x ?? 10), rect.top + (point?.y ?? 10), 1, point?.height ?? 1);
      },
    });
  }, [t]);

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
    const targetUrl = initialTab.current.url || readBrowserPreferences().homePage;
    void bridge.command(tabId, targetUrl ? "start" : "state", targetUrl, initialTab.current.profileId).then(update, (error: Error) => {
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

  const run = useCallback((action: Action, target?: string | null) => {
    setCommandError("");
    void bridge?.command(tabId, action, target).then(setState, (error: Error) => setCommandError(error.message));
  }, [bridge, tabId]);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const unsubscribe = bridge.onDownloadsUpdated(setDownloadEntries);
    void bridge.downloads("list").then(entries => {
      if (active) setDownloadEntries(entries);
    }, () => {});
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  const openFind = useCallback(() => {
    setFindOpen(true);
    findInput.current?.select();
  }, []);

  useEffect(() => bridge?.onOpenFind(incomingTabId => {
    if (incomingTabId === tabId) openFind();
  }), [bridge, openFind, tabId]);

  useEffect(() => {
    if (findOpen && findReady && query) run("find", query);
  }, [findOpen, findReady, query, run, url]);

  useEffect(() => () => {
    void bridge?.command(tabId, "find-stop").catch(() => {});
  }, [bridge, tabId]);

  function closeFind() {
    setFindOpen(false);
    setQuery("");
    run("find-stop");
    findButton.current?.focus();
  }

  if (!bridge) return <p className="p-4 text-sm">The browser preview is available in the Electron desktop shell.</p>;

  const error = state?.error || commandError;
  const loadButtonLabel = t(loading ? "browser.stopLoading" : "browser.reload");
  const findResult = state?.findResult;
  return (
    <section
      className="flex h-full min-h-0 flex-col bg-background"
      aria-label="Browser"
      data-browser-tab-id={tabId}
      onKeyDown={(event) => {
        if (state?.pickingElement && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          run("cancel-element-pick");
          return;
        }
        if (findOpen && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeFind();
          return;
        }
        if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
        const key = event.key.toLowerCase();
        if (!event.shiftKey && key === "t" && onNewTab) {
          event.preventDefault();
          onNewTab();
        } else if (!event.shiftKey && key === "f" && url) {
          event.preventDefault();
          openFind();
        } else if (event.shiftKey && key === "r" && url) {
          event.preventDefault();
          run("hard-reload");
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
        <button type="button" aria-label={t("browser.hardReload")} title={t("browser.hardReload")}
          disabled={!url || loading} onClick={() => run("hard-reload")} className="p-1 disabled:opacity-40">
          <Zap aria-hidden size={15} />
        </button>
        <input aria-label="Address" autoFocus value={address} onChange={(event) => setAddress(event.target.value)}
          placeholder={t("browser.addressPlaceholder")} className="min-w-0 flex-1 rounded border bg-muted px-2 py-1 text-sm" />
        <button type="button" aria-label={t(state?.pickingElement ? "browser.cancelElementPick" : "browser.pickElement")}
          title={t(state?.pickingElement ? "browser.cancelElementPick" : "browser.pickElement")}
          aria-pressed={state?.pickingElement ?? false} disabled={!url || loading}
          onClick={() => run(state?.pickingElement ? "cancel-element-pick" : "pick-element")}
          className="rounded p-1 aria-pressed:bg-accent disabled:opacity-40">
          <MousePointer2 aria-hidden size={16} />
        </button>
        <button type="button" ref={findButton} aria-label={t("browser.find")} title={t("browser.find")}
          aria-expanded={findOpen} disabled={!url} onClick={findOpen ? closeFind : openFind} className="p-1 disabled:opacity-40">
          <Search aria-hidden size={16} />
        </button>
        <button type="button" aria-label={t("browser.zoomOut")} title={t("browser.zoomOut")}
          disabled={!url || zoom <= 25} onClick={() => run("zoom-out")} className="p-1 disabled:opacity-40">
          <Minus aria-hidden size={14} />
        </button>
        <button type="button" aria-label={t("browser.resetZoom", { zoom })} title={t("browser.resetZoom", { zoom })}
          disabled={!url} onClick={() => run("zoom-reset")} className="shrink-0 text-xs tabular-nums disabled:opacity-40">
          {zoom}%
        </button>
        <button type="button" aria-label={t("browser.zoomIn")} title={t("browser.zoomIn")}
          disabled={!url || zoom >= 500} onClick={() => run("zoom-in")} className="p-1 disabled:opacity-40">
          <Plus aria-hidden size={14} />
        </button>
        <button type="button" aria-label={t("browser.profiles")} title={t("browser.profiles")}
          aria-expanded={profilesOpen} onClick={() => setProfilesOpen(open => !open)} className="p-1">
          <UserRound aria-hidden size={16} />
        </button>
        <button type="button" aria-label={t("browser.downloads")} title={t("browser.downloads")}
          aria-expanded={downloadsOpen} onClick={() => setDownloadsOpen(open => !open)}
          className="relative p-1">
          <Download aria-hidden size={16} />
          {downloadEntries.some(entry => entry.state === "progressing" || entry.state === "interrupted") &&
            <span aria-hidden className="absolute right-0 top-0 size-1.5 rounded-full bg-primary" />}
        </button>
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
      {profilesOpen && (
        <BrowserProfiles profileId={state?.profileId ?? initialProfileId ?? "temporary"} onSwitch={profileId => {
          if (viewport.current) clearSelectionAssistant(viewport.current);
          setSelectionPreview(null);
          run("switch-profile", profileId);
        }} />
      )}
      {downloadsOpen && <BrowserDownloads entries={downloadEntries} />}
      {state?.pickingElement && (
        <p role="status" className="border-b px-3 py-1 text-xs text-muted-foreground">{t("browser.elementPickHint")}</p>
      )}
      {findOpen && (
        <div role="search" aria-label={t("browser.find")} className="flex items-center gap-2 border-b px-2 py-1">
          <input ref={findInput} type="search" autoFocus aria-label={t("browser.find")} placeholder={t("browser.find")}
            maxLength={512} value={query} className="min-w-0 flex-1 rounded border bg-muted px-2 py-1 text-sm"
            onChange={(event) => {
              setQuery(event.target.value);
              if (!event.target.value) run("find-stop");
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (findReady && query) run(event.shiftKey ? "find-previous" : "find-next", query);
            }} />
          <output aria-live="polite" className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {query && findReady && findResult && t("browser.findCount", { active: Math.max(0, findResult.activeMatch), count: findResult.matches })}
          </output>
          <button type="button" aria-label={t("browser.previousMatch")} title={t("browser.previousMatch")}
            disabled={!findReady || !findResult?.matches} onClick={() => run("find-previous", query)} className="p-1 disabled:opacity-40">
            <ChevronUp aria-hidden size={16} />
          </button>
          <button type="button" aria-label={t("browser.nextMatch")} title={t("browser.nextMatch")}
            disabled={!findReady || !findResult?.matches} onClick={() => run("find-next", query)} className="p-1 disabled:opacity-40">
            <ChevronDown aria-hidden size={16} />
          </button>
          <button type="button" aria-label={t("browser.closeFind")} title={t("browser.closeFind")} onClick={closeFind} className="p-1">
            <X aria-hidden size={16} />
          </button>
        </div>
      )}
      {error && <p role="alert" className="px-3 py-1 text-xs text-destructive">{error}</p>}
      <div ref={viewport} className="group relative min-h-0 flex-1 overflow-hidden" aria-label={state?.title || "Web page"}>
        {selectionPreview?.url === url && selectionPreview && <img
          src={selectionPreview.src} alt="" aria-hidden
          className="pointer-events-none absolute inset-0 hidden size-full select-none object-fill group-data-[selection-preview]:block" />}
      </div>
    </section>
  );
}
