import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ChevronDown, ChevronUp, Download, Ellipsis, LibraryBig, LoaderCircle, MessageSquarePlus, Minus, MousePointerSquareDashed, Plus, RotateCw, Search, TabletSmartphone, UserRound, X, Zap } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ThemeMode } from "@/lib/theme";
import { readBrowserPreferences, resolveBrowserInput } from "./browser-preferences";
import { BrowserDownloads, BrowserProfiles, type BrowserDownload, type BrowserProfile } from "./browser-session-controls";
import { BrowserMarkup, browserMarkup, clearBrowserMarkup, type BrowserSnapshot } from "./browser-markup";
import { BrowserLibrary, type LibraryPage } from "./browser-library";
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
  viewport: { width: number; height: number } | null;
  discarded: boolean;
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
  | "zoom-in" | "zoom-out" | "zoom-reset" | "cancel-element-pick" | "switch-profile" | "viewport";

declare global {
  interface Window {
    autonomicsBrowser?: {
      setActive(tabId: string, active: boolean): void;
      setBounds(tabId: string, bounds: Bounds | null): void;
      setTheme?(mode: ThemeMode): void;
      command(tabId: string, action: Action, address?: string | null, initialProfileId?: string): Promise<BrowserState>;
      profiles(action: "list" | "create" | "clear", value?: string): Promise<BrowserProfile[]>;
      downloads(action: "list" | "cancel" | "dismiss" | "reveal", id?: string): Promise<BrowserDownload[]>;
      onDownloadsUpdated(listener: (downloads: BrowserDownload[]) => void): () => void;
      subscribe(listener: (tabId: string, state: BrowserState) => void): () => void;
      library(tabId: string, url: string): Promise<LibraryPage>;
      library(tabId: string, url: string, pdfUrl: string): Promise<Uint8Array<ArrayBuffer>>;
      snapshot(tabId: string, pickElement: boolean): Promise<BrowserSnapshot | null>;
      onOpen(listener: (request?: BrowserOpenRequest) => void): () => void;
      onFocusAddress(listener: (tabId: string) => void): () => void;
      onOpenFind(listener: (tabId: string) => void): () => void;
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
  const [focusOnMount] = useState(() => !initialUrl && !readBrowserPreferences().homePage);
  const addressInput = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const editing = draft !== null;
  const [commandError, setCommandError] = useState("");
  const [capturing, setCapturing] = useState(false);
  const [snapshot, setSnapshot] = useState<BrowserSnapshot>();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [popoverOverlaps, setPopoverOverlaps] = useState(false);
  const toolsButton = useRef<HTMLButtonElement>(null);
  const [toolPanel, setToolPanel] = useState<"viewport" | "profiles" | "downloads" | "library" | null>(null);
  const viewportOpen = toolPanel === "viewport";
  const profilesOpen = toolPanel === "profiles";
  const downloadsOpen = toolPanel === "downloads";
  const [downloadEntries, setDownloadEntries] = useState<BrowserDownload[]>([]);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const findInput = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  const url = state?.url;
  const showPreview = (toolsOpen || popoverOverlaps) && !!url && !snapshot;
  const loading = state?.loading ?? false;
  const findReady = Boolean(url) && !loading;
  const zoom = state?.zoom ?? 100;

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
    bridge.setActive(tabId, true);
    return () => {
      active = false;
      bridge.setActive(tabId, false);
      unsubscribe();
    };
  }, [bridge, tabId]);

  const focusAddress = useCallback(() => {
    addressInput.current?.focus();
    addressInput.current?.select();
  }, []);

  useLayoutEffect(() => {
    if (editing) addressInput.current?.select();
  }, [editing]);

  useEffect(() => bridge?.onFocusAddress(incomingTabId => {
    if (incomingTabId === tabId) focusAddress();
  }), [bridge, focusAddress, tabId]);

  // WebContentsView stacks above DOM portals. Cover the viewport with its
  // last frame so the bounds observer hides the native view under the overlay.
  useEffect(() => {
    const canvas = preview.current;
    if (!bridge || !showPreview || !canvas || !url) return;
    let cancelled = false;
    void bridge.snapshot(tabId, false).then(async frame => {
      if (!frame || cancelled || frame.url !== url) return;
      const image = await createImageBitmap(new Blob([frame.bytes as BlobPart], { type: "image/png" }));
      if (!cancelled) {
        canvas.width = image.width;
        canvas.height = image.height;
        canvas.getContext("2d")?.drawImage(image, 0, 0);
      }
      image.close();
    }).catch(() => {
      // Overlays must remain usable even when the page cannot be captured.
    }).finally(() => {
      if (!cancelled) canvas.hidden = false;
    });
    return () => { cancelled = true; };
  }, [bridge, tabId, showPreview, url]);

  useEffect(() => {
    if (!bridge || snapshot || !url || !viewport.current) return;
    const element = viewport.current;
    // A live collection tracks portal mounts without scanning the workbench each frame.
    const overlays = [document.getElementsByClassName("ui-popover-content"), document.getElementsByClassName("browser-library-toast")];
    let overlapping = false;
    let frame = 0;
    let previous = "";
    const sync = () => {
      const rect = element.getBoundingClientRect();
      const x = Math.ceil(Math.max(0, rect.left));
      const y = Math.ceil(Math.max(0, rect.top));
      const width = Math.floor(Math.min(innerWidth, rect.right)) - x;
      const height = Math.floor(Math.min(innerHeight, rect.bottom)) - y;
      // Toasts and popovers can cover just a corner, missing the center hit test.
      let covered = false;
      outer: for (const group of overlays) for (const overlay of group) {
        const box = overlay.getBoundingClientRect();
        if (box.width && box.height && box.left < rect.right && box.right > rect.left
          && box.top < rect.bottom && box.bottom > rect.top) {
          covered = true;
          break outer;
        }
      }
      if (covered !== overlapping) {
        overlapping = covered;
        setPopoverOverlaps(covered);
      }
      // Keep the native view visible until we have captured its last frame.
      // Other overlays (e.g. the command palette) still use the center hit test.
      const visible = width > 0 && height > 0
        && (preview.current ? preview.current.hidden
          : covered || document.elementFromPoint(x + width / 2, y + height / 2) === element);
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
      if (overlapping) setPopoverOverlaps(false);
      bridge.setBounds(tabId, null);
    };
  }, [bridge, tabId, url, snapshot]);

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

  const closeTools = useCallback(() => {
    setToolsOpen(false);
    setToolPanel(null);
  }, []);

  function closeFind() {
    setFindOpen(false);
    setQuery("");
    run("find-stop");
    toolsButton.current?.focus();
  }

  if (!bridge) return <p className="p-4 text-sm">The browser preview is available in the Electron desktop shell.</p>;

  if (snapshot) return <BrowserMarkup tabId={tabId} snapshot={snapshot} onClose={() => setSnapshot(undefined)} />;

  const saved = browserMarkup(tabId, url, state?.profileId);
  const annotateLabel = t(saved ? "browser.resumeMarkup" : "browser.annotate");
  const annotate = async (pickElement = false) => {
    if (!bridge || !url || capturing) return;
    setCommandError("");
    setCapturing(true);
    try {
      const capture = saved ?? await bridge.snapshot(tabId, pickElement);
      if (pickElement && !capture) return;
      if (!capture || capture.url !== url || capture.profileId !== state?.profileId) throw new Error();
      closeTools();
      setSnapshot(capture);
    } catch {
      setCommandError(t("browser.captureFailed"));
    } finally {
      setCapturing(false);
    }
  };

  const error = state?.error || commandError;
  const loadButtonLabel = t(loading ? "browser.stopLoading" : "browser.reload");
  const findResult = state?.findResult;
  const hasActiveDownload = downloadEntries.some(entry => entry.state === "progressing" || entry.state === "interrupted");
  const address = url ?? initialUrl;
  const host = URL.parse(address)?.host || address;
  const pill = "rounded-full border border-foreground/[0.07] bg-background shadow-[0_2px_14px_rgba(0,0,0,0.045)]";
  const captureButton = "relative grid size-[34px] place-items-center rounded-full text-blue-600 transition-colors hover:bg-blue-500/10 aria-pressed:bg-blue-600 aria-pressed:text-white disabled:opacity-45 dark:text-blue-400 dark:aria-pressed:text-white";
  const iconButton = "relative grid size-8 shrink-0 @max-[360px]:size-7 place-items-center rounded-full transition-colors hover:bg-accent active:bg-muted aria-expanded:bg-accent disabled:pointer-events-none disabled:opacity-25";
  return (
    <section
      className="@container flex h-full min-h-0 flex-col bg-background"
      aria-label="Browser"
      data-browser-tab-id={tabId}
      onKeyDown={(event) => {
        if (state?.pickingElement && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          run("cancel-element-pick");
          return;
        }
        if (toolsOpen) return;
        if (findOpen && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeFind();
          return;
        }
        if (toolPanel && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeTools();
          toolsButton.current?.focus();
          return;
        }
        if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
        const key = event.key.toLowerCase();
        if (!event.shiftKey && key === "l") {
          event.preventDefault();
          focusAddress();
        } else if (!event.shiftKey && key === "t" && onNewTab) {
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
        className="flex h-12 shrink-0 items-center gap-1 border-b px-2 text-[13px] @min-[560px]:gap-2 [&_svg]:stroke-[1.65]"
        onSubmit={event => {
          event.preventDefault();
          const input = draft?.trim();
          if (!input) return;
          addressInput.current?.blur();
          run("go", resolveBrowserInput(input));
        }}
      >
        <div className="flex min-w-max flex-1 items-center gap-1">
          <div className={`${pill} flex h-[34px] items-center px-0.5`}>
            <button type="button" aria-label="Back" disabled={!state?.canGoBack} onClick={() => run("back")} className={iconButton}><ArrowLeft size={16} /></button>
            <button type="button" aria-label="Forward" disabled={!state?.canGoForward} onClick={() => run("forward")} className={iconButton}><ArrowRight size={16} /></button>
            <span className="mx-0.5 h-4 border-l" />
            <button type="button" aria-label={loadButtonLabel} title={loadButtonLabel}
              disabled={!loading && !url} onClick={() => run(loading ? "stop" : "reload")} className={iconButton}>
              {loading ? (
                <>
                  <LoaderCircle aria-hidden size={20} strokeWidth={1.75} className="absolute animate-spin" />
                  <X aria-hidden size={11} />
                </>
              ) : <RotateCw aria-hidden size={16} />}
            </button>
          </div>
          <button type="button" aria-label={t("browser.ask")} title={saved ? annotateLabel : t("browser.askHint")}
            aria-pressed={!!state?.pickingElement}
            disabled={!url || loading || (capturing && !state?.pickingElement)}
            onClick={() => state?.pickingElement ? run("cancel-element-pick") : void annotate(!saved)}
            className={captureButton}>
            <MousePointerSquareDashed aria-hidden size={16} />
          </button>
          <button type="button" aria-label={annotateLabel} title={annotateLabel}
            disabled={!url || loading || capturing || state?.pickingElement}
            className={captureButton}
            onClick={() => void annotate()}>
            {capturing && !state?.pickingElement ? <LoaderCircle aria-hidden size={16} className="animate-spin" /> : <MessageSquarePlus aria-hidden size={16} />}
            {saved && <span aria-hidden className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-blue-500" />}
          </button>
        </div>
        <input ref={addressInput} aria-label="Address" autoFocus={focusOnMount}
          value={draft ?? host} title={editing ? undefined : address} spellCheck={false} autoComplete="off"
          onFocus={() => setDraft(address)}
          onChange={event => setDraft(event.target.value)}
          onBlur={() => setDraft(null)}
          onKeyDown={event => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
            event.stopPropagation();
            event.currentTarget.blur();
          }}
          placeholder={t("browser.addressPlaceholder")}
          className={`${pill} h-[34px] w-full min-w-0 truncate px-3 text-center outline-none transition-[width,box-shadow] focus:w-full focus:border-blue-500/50 focus:text-left focus:ring-2 focus:ring-blue-500/15 @min-[560px]:w-[47%]`} />
        <div className="flex min-w-max flex-1 justify-end gap-1">
          <button type="button" aria-label={t("browser.library")} title={t("browser.library")}
            disabled={!findReady || !!error || capturing || state?.pickingElement} aria-expanded={toolPanel === "library"}
            onClick={() => setToolPanel(toolPanel === "library" ? null : "library")}
            className={`${pill} ${iconButton} size-[34px]`}>
            <LibraryBig aria-hidden size={16} />
          </button>
          <DropdownMenu open={toolsOpen} onOpenChange={setToolsOpen} modal={false}>
            <DropdownMenuTrigger ref={toolsButton} aria-label={t("browser.tools")} title={t("browser.tools")}
              disabled={capturing || state?.pickingElement}
              className={`${pill} ${iconButton} size-[34px]`}>
              <Ellipsis aria-hidden size={18} />
              {hasActiveDownload && <span aria-hidden className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-primary" />}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={6} className="w-56 data-closed:pointer-events-none" aria-label={t("browser.tools")}
              finalFocus={() => findInput.current ?? true}>
              <DropdownMenuGroup>
                {onNewTab && <DropdownMenuItem className="md:hidden" onClick={onNewTab}>
                  <Plus />{t("browser.newTab")}
                </DropdownMenuItem>}
                {saved ? (
                  <DropdownMenuItem onClick={() => {
                    if (window.confirm(t("browser.discardMarkup"))) clearBrowserMarkup(tabId);
                  }}>
                    <X />{t("browser.discardMarkup")}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem disabled={!url || loading || capturing} onClick={() => {
                    // Allow the bounds observer to restore the native view before picking.
                    requestAnimationFrame(() => void annotate(true));
                  }}>
                    <MousePointerSquareDashed />{t("browser.annotateElement")}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem disabled={!url || loading} onClick={() => run("hard-reload")}>
                  <Zap />{t("browser.hardReload")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!url} onClick={openFind}>
                  <Search />{t("browser.find")}
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuGroup className="grid grid-cols-3">
                <DropdownMenuItem aria-label={t("browser.zoomOut")} title={t("browser.zoomOut")}
                  disabled={!url || zoom <= 25} onClick={() => run("zoom-out")} className="justify-center">
                  <Minus />
                </DropdownMenuItem>
                <DropdownMenuItem aria-label={t("browser.resetZoom", { zoom })} title={t("browser.resetZoom", { zoom })}
                  disabled={!url} onClick={() => run("zoom-reset")} className="justify-center tabular-nums">
                  {zoom}%
                </DropdownMenuItem>
                <DropdownMenuItem aria-label={t("browser.zoomIn")} title={t("browser.zoomIn")}
                  disabled={!url || zoom >= 500} onClick={() => run("zoom-in")} className="justify-center">
                  <Plus />
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuItem disabled={!url} onClick={() => setToolPanel(viewportOpen ? null : "viewport")}>
                  <TabletSmartphone />{t("browser.viewport")}
                  {state?.viewport && <span aria-hidden className="ml-auto size-1.5 rounded-full bg-primary" />}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setToolPanel(profilesOpen ? null : "profiles")}>
                  <UserRound />{t("browser.profiles")}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setToolPanel(downloadsOpen ? null : "downloads")}>
                  <Download />{t("browser.downloads")}
                  {hasActiveDownload && <span aria-hidden className="ml-auto size-1.5 rounded-full bg-primary" />}
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </form>
      {viewportOpen && (
        <ViewportControls dimensions={state?.viewport ?? null} onApply={value => run("viewport", value)} />
      )}
      {profilesOpen && (
        <BrowserProfiles profileId={state?.profileId ?? initialProfileId ?? "temporary"} onSwitch={profileId => {
          clearBrowserMarkup(tabId);
          run("switch-profile", profileId);
        }} />
      )}
      {toolPanel === "library" && url && !loading && !error && (
        <BrowserLibrary key={url} tabId={tabId} url={url} close={closeTools} />
      )}
      {downloadsOpen && <BrowserDownloads entries={downloadEntries} />}
      {state?.pickingElement && (
        <p role="status" className="border-b px-3 py-1 text-xs text-muted-foreground">{t("browser.annotateElementHint")}</p>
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
      <div ref={viewport} className="relative min-h-0 flex-1 overflow-hidden" aria-label={state?.title || "Web page"}>
        {showPreview && <canvas key={url} hidden ref={preview} aria-hidden className="absolute inset-0 size-full" />}
      </div>
    </section>
  );
}


function ViewportControls({ dimensions, onApply }: {
  dimensions: BrowserState["viewport"];
  onApply: (dimensions: string | null) => void;
}) {
  const { t } = useTranslation("context");
  const [width, setWidth] = useState(String(dimensions?.width ?? 390));
  const [height, setHeight] = useState(String(dimensions?.height ?? 844));
  const inputClass = "w-20 rounded border bg-muted px-2 py-1";
  return (
    <form aria-label={t("browser.viewport")} className="flex flex-wrap items-center gap-2 border-b px-2 py-2 text-xs"
      onSubmit={event => {
        event.preventDefault();
        onApply(`${Number(width)}x${Number(height)}`);
      }}>
      <label className="flex items-center gap-1">
        {t("browser.viewportWidth")}
        <input type="number" min={200} max={2560} required value={width} onChange={event => setWidth(event.target.value)} className={inputClass} />
      </label>
      <label className="flex items-center gap-1">
        {t("browser.viewportHeight")}
        <input type="number" min={200} max={2560} required value={height} onChange={event => setHeight(event.target.value)} className={inputClass} />
      </label>
      <button type="submit" className="rounded border px-2 py-1 hover:bg-accent">{t("browser.applyViewport")}</button>
      <button type="button" onClick={() => onApply(null)} disabled={!dimensions}
        className="rounded border px-2 py-1 hover:bg-accent disabled:opacity-40">{t("browser.resetViewport")}</button>
      {dimensions && <output>{dimensions.width} × {dimensions.height} px</output>}
    </form>
  );
}
