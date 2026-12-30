const { app, BrowserWindow, Menu, WebContentsView, clipboard, dialog, ipcMain, nativeTheme, session, shell } = require("electron");
// Pass legacy settings through to the backend without overriding explicit values.
for (const [name, value] of Object.entries(process.env)) {
  if (name.startsWith("AUTONOMICS_")) process.env[name.replace(/^AUTONOMICS_/, "SCIFLEET_")] ??= value;
}
const { createProcessSampler } = require("./process-cpu.cjs");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const fs = require("node:fs/promises");
const { existsSync, readFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { applyBrowserViewport, viewportDimensions } = require("./browser-viewport.cjs");
const { canDiscardBrowserDocument } = require("./browser-memory-saver.cjs");
const { loadBrowserProfiles, TEMPORARY_PROFILE } = require("./browser-profiles.cjs");
const { inspectLibraryPage, downloadPdf } = require("./browser-library.cjs");
const { createBrowserDownloads } = require("./browser-downloads.cjs");
const { openWorkspaceApp, workspaceApps } = require("./workspace-apps.cjs");
const { startAgentBrowser } = require("./agent-browser/index.cjs");
const { startElementPicker, stopElementPicker } = require("./browser-element-picker.cjs");

const currentState = path.join(os.homedir(), ".scifleet");
const legacyState = path.join(os.homedir(), ".autonomics");
const stateDir = process.env.SCIFLEET_STATE_DIR ||
  (!existsSync(currentState) && existsSync(legacyState) ? legacyState : currentState);

// Keep the existing Electron profile and Chromium partitions together on upgrade.
const profile = app.getPath("userData");
const previousProfile = ["autonomics-desktop", "Autonomics ARE"]
  .map(name => path.join(app.getPath("appData"), name))
  .find(existsSync);
const usePreviousProfile = app.isPackaged && !existsSync(profile) && !!previousProfile;
if (usePreviousProfile) {
  app.setPath("userData", previousProfile);
  app.setPath("sessionData", previousProfile);
}
const partitionPrefix = usePreviousProfile ? "autonomics" : "scifleet";
function publishedAddress() {
  try {
    return readFileSync(path.join(stateDir, "gateway.addr"), "utf8").trim();
  } catch {
    return "";
  }
}
const useVite = !app.isPackaged && process.argv.includes("--vite");
let gateway;
let workbench;
let agentBrowser;

function resolveGatewayUrl() {
  const url = new URL(`http://${process.env.SCIFLEET_HTTP_API_ADDR || publishedAddress() || "127.0.0.1:8765"}`);
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  if (url.hostname === "[::]") url.hostname = "[::1]";
  return url;
}

function bundledBackendPath() {
  const name = process.platform === "win32" ? "scifleet.exe" : "scifleet";
  if (process.env.SCIFLEET_BACKEND_BINARY) return path.resolve(process.env.SCIFLEET_BACKEND_BINARY);
  return app.isPackaged ? path.join(process.resourcesPath, name) : "";
}

function runBackend(executable, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env: { ...process.env, SCIFLEET_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const capture = (current, chunk) => (current + chunk).slice(-64 * 1024);
    const timer = setTimeout(() => {
      settled = true;
      child.kill();
      reject(new Error(`${path.basename(executable)} ${args.join(" ")} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout = capture(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = capture(stderr, chunk); });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    };
    child.on("close", finish);
    child.on("exit", (code, signal) => {
      if (settled) return;
      clearTimeout(timer);
      // A detached gateway can inherit a pipe handle on Windows.
      // Give diagnostics time to drain without waiting for that gateway to exit.
      const drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, 100);
      child.once("close", () => clearTimeout(drain));
    });
  });
}

async function ensureBundledBackend() {
  if (useVite || process.env.SCIFLEET_HTTP_API_ADDR || process.env.SCIFLEET_HTTP_API_TOKEN) return;
  const executable = bundledBackendPath();
  if (!executable) return;
  if (!existsSync(executable)) {
    if (app.isPackaged) throw new Error(`Bundled SciFleet backend not found at ${executable}.`);
    return;
  }
  // Reuse a resident daemon started by an earlier launch.
  const status = await runBackend(executable, ["serve", "status"], 20_000);
  if (status.code === 0) return;
  // `scifleet serve` spawns the detached daemon and exits once it is ready.
  const started = await runBackend(executable, ["serve"], 120_000);
  if (started.code !== 0) {
    const detail = (started.stderr || started.stdout || "").trim().split("\n").slice(-15).join("\n");
    const reason = started.code === null ? `signal ${started.signal}` : `exit ${started.code}`;
    throw new Error(`SciFleet backend failed to start (${reason}).${detail ? `\n${detail}` : ""}`);
  }
}

async function gatewayToken() {
  return (
    process.env.SCIFLEET_HTTP_API_TOKEN ||
    (await fs.readFile(path.join(stateDir, "gateway.token"), "utf8").catch(() => ""))
  ).trim();
}

function isLoopbackHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost") return true;
  const family = net.isIP(host);
  if (family === 4) return host.split(".")[0] === "127";
  if (family === 6) return host === "::1" || host === "0:0:0:0:0:0:0:1";
  return false;
}

const PDF_EXTENSION_ID = "mhjfbmdgcfjbbpaeojofohoefgiehjai";
const PDF_VIEWER_URL = `chrome-extension://${PDF_EXTENSION_ID}/index.html`;
const PDF_STREAM_PATH = /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function allowedPage(address) {
  const url = URL.parse(address);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    return false;
  }
  // The dev proxy attaches the gateway token. Keep its port and the gateway
  // endpoint outside the guest session, including requests from subframes.
  return url.origin !== workbench.origin && url.origin !== gateway.origin
    && (!workbench.port || url.port !== workbench.port)
    && url.port !== String(agentBrowser?.port)
    && (!gateway.port || url.port !== gateway.port);
}

function allowedBlobUrl(address) {
  const url = URL.parse(address);
  return Boolean(url && url.protocol === "blob:" && allowedPage(url.pathname));
}

function allowedPdfViewerNavigation(event) {
  if (event.isMainFrame) return false;
  const target = URL.parse(event.url);
  if (!target || target.protocol !== "chrome-extension:" || target.host !== PDF_EXTENSION_ID) {
    return false;
  }
  if (!PDF_STREAM_PATH.test(target.pathname) || target.search || target.hash) return false;
  const viewer = event.frame?.parent;
  const hostUrl = viewer?.parent?.url;
  // Chromium's OOPIF PDF viewer hosts its stream in a child frame navigated from index.html.
  return viewer?.url === PDF_VIEWER_URL
    && event.initiator?.url === PDF_VIEWER_URL
    && (allowedPage(hostUrl) || allowedBlobUrl(hostUrl));
}

function allowedSubframeBlobNavigation(event) {
  if (event.isMainFrame || !allowedBlobUrl(event.url)) return false;
  const initiator = URL.parse(event.initiator?.url);
  const target = URL.parse(event.url);
  return Boolean(initiator && allowedPage(initiator.href) && initiator.origin === target?.origin);
}

function sameUrlWithoutHash(left, right) {
  const a = URL.parse(left);
  const b = URL.parse(right);
  if (!a || !b) return false;
  a.hash = "";
  b.hash = "";
  return a.href === b.href;
}

function isMainFramePdfViewer(page) {
  return !page.isDestroyed() && Boolean(page.mainFrame?.frames?.some(frame => frame.url === PDF_VIEWER_URL));
}

if (!app.requestSingleInstanceLock()) app.quit();

app.on("second-instance", () => {
  const window = BrowserWindow.getAllWindows()[0];
  if (window?.isMinimized()) window.restore();
  window?.focus();
});

app.whenReady().then(async () => {
  const icon = path.join(__dirname, "../public/icons/scifleet-512.png");
  app.dock?.setIcon(icon);
  await ensureBundledBackend();
  gateway = resolveGatewayUrl();
  workbench = useVite
    ? new URL(`http://127.0.0.1:${process.env.SCIFLEET_ELECTRON_DEV_PORT ?? "1420"}`)
    : gateway;

  const shellSession = session.fromPartition(`persist:${partitionPrefix}-workbench`);
  if (!useVite) {
    shellSession.webRequest.onBeforeSendHeaders({ urls: [`${gateway.origin}/api/v1/*`] },
      async (details, callback) => {
        if (URL.parse(details.url)?.origin !== gateway.origin) {
          callback({ requestHeaders: details.requestHeaders });
          return;
        }
        const token = process.env.SCIFLEET_HTTP_API_TOKEN ||
          await fs.readFile(path.join(stateDir, "gateway.token"), "utf8").catch(() => "");
        if (token.trim()) details.requestHeaders.Authorization = `Bearer ${token.trim()}`;
        callback({ requestHeaders: details.requestHeaders });
      });
  }
  const window = new BrowserWindow({
    icon,
    title: "SciFleet",
    width: 1280,
    height: 850,
    webPreferences: { session: shellSession, preload: path.join(__dirname, "preload.cjs"), sandbox: true, contextIsolation: true },
  });
  if (process.platform === "linux" || process.platform === "win32") {
    window.removeMenu();
  }
  const shellContents = window.webContents;
  const tabs = new Map();
  const sleepingTabs = new Map();
  const configuredIdle = Number(process.env.SCIFLEET_BROWSER_IDLE_MS ?? 4 * 60 * 60 * 1000);
  const idleMs = Number.isFinite(configuredIdle) && configuredIdle >= 0 ? configuredIdle : 4 * 60 * 60 * 1000;
  const downloadBlockedListeners = new Set();
  const notifyDownloadBlocked = (info) => {
    for (const listener of downloadBlockedListeners) {
      try {
        listener(info);
      } catch (error) {
        console.error("agent-browser download-blocked listener failed:", error);
      }
    }
  };
  const downloads = createBrowserDownloads({
    allowedPage,
    canDownload: (contents, profileId, item) => contents && [...tabs.values()].some(tab =>
      tab.page === contents && tab.profileId === profileId && !tab.destroyed && tab.view.getVisible() &&
      (item.hasUserGesture()
        || (tab.pendingLoad?.userInitiated && !tab.pendingLoad.stopped
          && tab.pendingLoad.address === item.getURLChain()[0])
        || (isMainFramePdfViewer(tab.page) && sameUrlWithoutHash(item.getURLChain()[0], tab.page.getURL())))),
    onBlocked: (contents, item) => {
      const owner = [...tabs.values()].find(tab => tab.page === contents && !tab.destroyed);
      if (owner) {
        notifyDownloadBlocked({
          tabId: owner.id,
          url: allowedPage(item.getURL()) ? item.getURL() : "",
          filename: item.getFilename() || "download",
        });
      }
    },
    notify: entries => {
      if (!shellContents.isDestroyed() && URL.parse(shellContents.getURL())?.origin === workbench.origin) {
        shellContents.send("browser:downloads-updated", entries);
      }
    },
    showInFolder: file => shell.showItemInFolder(file),
    downloadsDirectory: app.getPath("downloads"),
  });
  const profiles = await loadBrowserProfiles(path.join(app.getPath("userData"), "browser-profiles.json"), {
    session, partitionPrefix, allowedPage, onDownload: downloads.receive,
  });
  let pickerSequence = 0;
  const emptyBrowserState = () => ({
    url: "",
    title: "",
    favicon: "",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    error: "",
    sharedAgent: null,
    findResult: null,
    zoom: 100,
    pickingElement: false,
    profileId: TEMPORARY_PROFILE,
    viewport: null,
    discarded: false,
  });
  const validTabId = (tabId) => typeof tabId === "string" && tabId.length > 0 && tabId.length <= 256;
  const MAX_FAVICON_BYTES = 128 * 1024;
  const INLINE_FAVICON_RE = /^data:image\/(?:png|x-icon|vnd\.microsoft\.icon|jpeg|jpg|gif|webp|avif|svg\+xml)(?:;charset=[^;,]+)?(?:;base64)?,/i;
  const ALLOWED_FAVICON_MIME_RE = /^image\/(?:png|x-icon|vnd\.microsoft\.icon|jpeg|jpg|gif|webp|avif|svg\+xml)$/i;
  const FAVICON_MIME_BY_EXT = {
    ".ico": "image/x-icon",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".avif": "image/avif",
  };

  async function resolveFavicon(guest, favicons) {
    if (!Array.isArray(favicons)) return "";
    for (const candidate of favicons.slice(0, 4)) {
      if (typeof candidate !== "string" || !candidate) continue;
      if (INLINE_FAVICON_RE.test(candidate) && candidate.length <= MAX_FAVICON_BYTES) {
        return candidate;
      }
      if (!allowedPage(candidate)) continue;
      try {
        const response = await guest.fetch(candidate, {
          redirect: "follow",
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok || (response.url && !allowedPage(response.url))) continue;
        const length = Number(response.headers.get("content-length"));
        if (Number.isFinite(length) && length > MAX_FAVICON_BYTES) continue;
        let mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (!ALLOWED_FAVICON_MIME_RE.test(mime)) {
          const ext = path.extname(URL.parse(response.url || candidate)?.pathname || "").toLowerCase();
          mime = FAVICON_MIME_BY_EXT[ext] || "";
        }
        if (!ALLOWED_FAVICON_MIME_RE.test(mime)) continue;
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length === 0 || bytes.length > MAX_FAVICON_BYTES) continue;
        return `data:${mime};base64,${bytes.toString("base64")}`;
      } catch {
        // Ignore unreachable or timed-out favicon candidates and try the next one.
      }
    }
    return "";
  }

  const popupListeners = new Set();
  const notifyPopup = (info) => {
    for (const listener of popupListeners) {
      try {
        listener(info);
      } catch (error) {
        console.error("agent-browser popup listener failed:", error);
      }
    }
  };
  agentBrowser = await startAgentBrowser({
    listTabs: () => [...tabs.values()]
      .filter(tab => !tab.destroyed && !tab.page.isDestroyed())
      .map(tab => ({
        id: tab.id,
        url: tab.page.getURL(),
        title: tab.page.getTitle(),
        active: tab.active,
        loading: tab.page.isLoadingMainFrame(),
        profileId: tab.profileId,
      })),
    getPage: (tabId) => {
      const tab = tabs.get(tabId);
      return tab && !tab.destroyed && !tab.page.isDestroyed() ? tab.page : null;
    },
    isActive: (tabId) => Boolean(tabs.get(tabId)?.active),
    createTab: async ({ url }) => {
      const tabId = await openBrowserTabInWorkbench(url, { activate: true });
      if (!tabId) throw new Error("Workbench is not ready to open a browser tab.");
      return tabId;
    },
    closeTab: async (tabId) => {
      await closeTab(tabId);
    },
    activateTab: (tabId) => {
      if (!tabs.has(tabId)) return;
      if (!shellContents.isDestroyed() && URL.parse(shellContents.getURL())?.origin === workbench.origin) {
        shellContents.send("browser:open", { tabId, activate: true });
      }
    },
    navigate: async (tabId, url) => {
      const tab = tabs.get(tabId);
      if (!tab || tab.destroyed || tab.page.isDestroyed()) throw new Error("The shared browser tab is closed.");
      await loadPage(tab, url, false);
    },
    allowedPage,
    isUserTyping: (tabId) => {
      const tab = tabs.get(tabId);
      if (!tab || tab.destroyed || tab.page.isDestroyed() || !tab.view.getVisible()) return false;
      return Date.now() - (tab.lastUserKeyAt || 0) < 1500;
    },
    markAgentInput: (tabId, active) => {
      const tab = tabs.get(tabId);
      if (!tab) return;
      tab.agentInputDepth = Math.max(0, (tab.agentInputDepth || 0) + (active ? 1 : -1));
    },
    onPopup: (listener) => {
      popupListeners.add(listener);
      return () => popupListeners.delete(listener);
    },
    onDownloadBlocked: (listener) => {
      downloadBlockedListeners.add(listener);
      return () => downloadBlockedListeners.delete(listener);
    },
    publish: (tabId) => publish(tabs.get(tabId)),
  }, stateDir);
  const fromWorkbench = (event) => event.sender === shellContents && event.senderFrame === shellContents.mainFrame
    && URL.parse(event.senderFrame.url)?.origin === workbench.origin;

  function tabState(tab) {
    if (!tab || tab.destroyed || tab.page.isDestroyed()) return emptyBrowserState();
    return {
      url: allowedPage(tab.page.getURL()) ? tab.page.getURL() : "",
      title: tab.page.getTitle(),
      favicon: tab.favicon,
      loading: Boolean(tab.restoring) || tab.page.isLoading(),
      canGoBack: tab.page.navigationHistory.canGoBack(),
      canGoForward: tab.page.navigationHistory.canGoForward(),
      error: tab.error,
      sharedAgent: agentBrowser?.sharedAgentFor(tab.id) ?? null,
      findResult: tab.findResult,
      zoom: Math.round(tab.page.getZoomFactor() * 100),
      pickingElement: tab.picker !== null,
      profileId: tab.profileId,
      viewport: tab.viewport,
      discarded: false,
    };
  }

  function publish(tab) {
    if (!tab || tab.destroyed || tab.page.isDestroyed() || shellContents.isDestroyed()) return;
    shellContents.send("browser:state", tab.id, tabState(tab));
  }

  async function loadPage(tab, address, userInitiated = false) {
    const load = { stopped: false, address, userInitiated };
    tab.pendingLoad = load;
    try {
      await tab.page.loadURL(address);
    } catch (cause) {
      if (!load.stopped && !tab.destroyed && !tab.page.isDestroyed() && cause.code !== "ERR_ABORTED" && cause.errno !== -3) {
        throw cause;
      }
    } finally {
      if (tab.pendingLoad === load) tab.pendingLoad = undefined;
    }
  }

  function stopFind(tab) {
    if (tab.findRequestId === null) return;
    tab.findRequestId = null;
    tab.findResult = null;
    tab.page.stopFindInPage("clearSelection");
  }

  function cancelElementPick(tab) {
    const picker = tab.picker;
    if (picker === null) return;
    tab.picker = null;
    if (tab.page.isDestroyed()) return;
    void stopElementPicker(tab.page, picker).catch(() => {});
    publish(tab);
  }

  function pageSnapshot(tab, image, target) {
    if (!image || image.isEmpty()) throw new Error("Page snapshot unavailable");
    return {
      url: tab.page.getURL(), title: tab.page.getTitle(), profileId: tab.profileId,
      bytes: new Uint8Array(image.toPNG()), target,
    };
  }

  async function pickBrowserElementForMarkup(tab) {
    const { page } = tab;
    const pageUrl = page.getURL();
    if (tab.picker !== null || !tab.view.getVisible() || !allowedPage(pageUrl) || page.isLoadingMainFrame()) return;
    const picker = ++pickerSequence;
    tab.picker = picker;
    publish(tab);
    const current = () => tab.picker === picker && !page.isDestroyed() && tab.view.getVisible()
      && page.getURL() === pageUrl && !shellContents.isDestroyed();
    try {
      const element = await startElementPicker(page, picker);
      if (!element || !current()) return;
      const zoom = page.getZoomFactor() * tab.viewportScale;
      const screenshot = await page.capturePage().catch(() => null);
      if (!current()) return;
      const { point: _point, ...details } = element;
      shellContents.focus();
      // The picker reports CSS pixels while the image can be HiDPI.
      // Clip to the visible guest and hand off fractions of the capture.
      const view = tab.view.getBounds();
      const { x, y, width, height } = details.bounds;
      const fraction = (value, size) => Math.max(0, Math.min(1, value * zoom / size));
      return pageSnapshot(tab, screenshot, {
        selector: details.selector,
        left: fraction(x, view.width), right: fraction(x + width, view.width),
        top: fraction(y, view.height), bottom: fraction(y + height, view.height),
      });
    } finally {
      if (tab.picker === picker) cancelElementPick(tab);
    }
  }

  function ensureTab(tabId, profileId = TEMPORARY_PROFILE) {
    const existing = tabs.get(tabId);
    if (existing && !existing.destroyed && !existing.page.isDestroyed()) return existing;
    const guest = profiles.sessionFor(profileId);
    const view = new WebContentsView({
      webPreferences: { session: guest, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    view.setVisible(false);
    window.contentView.addChildView(view);
    const page = view.webContents;
    page.setZoomMode("isolated");
    const tab = {
      id: tabId, profileId, view, page, favicon: "", faviconSeq: 0, error: "",
      active: false, hiddenSince: Date.now(), bounds: null, checking: false, navigationSequence: 0,
      viewport: null, viewportScale: 1, viewportWork: Promise.resolve(),
      pendingLoad: undefined, destroyed: false, findRequestId: null, findResult: null, picker: null,
      lastUserKeyAt: 0, agentInputDepth: 0,
    };
    tabs.set(tabId, tab);

    page.setWindowOpenHandler(({ url, disposition }) => {
      if (allowedPage(url)) {
        void openBrowserTabInWorkbench(url, {
          activate: disposition !== "background-tab",
          sourceTabId: tab.id,
        }).catch(console.error);
      }
      return { action: "deny" };
    });
    page.on("will-frame-navigate", (event) => {
      if (!allowedPage(event.url) && !allowedPdfViewerNavigation(event) && !allowedSubframeBlobNavigation(event)) {
        event.preventDefault();
      }
    });
    page.on("will-redirect", (event) => {
      if (!allowedPage(event.url)) event.preventDefault();
    });
    for (const name of ["did-navigate", "did-navigate-in-page", "page-title-updated", "did-stop-loading"]) {
      page.on(name, () => publish(tab));
    }
    page.on("found-in-page", (_event, result) => {
      if (result.requestId !== tab.findRequestId || !result.finalUpdate) return;
      tab.findResult = { matches: result.matches, activeMatch: result.activeMatchOrdinal };
      publish(tab);
    });
    page.on("did-start-navigation", ({ isSameDocument, isMainFrame }) => {
      if (!isMainFrame) return;
      tab.navigationSequence++;
      cancelElementPick(tab);
      if (isSameDocument) return;
      if (tab.findRequestId !== null) {
        stopFind(tab);
        publish(tab);
      }
      tab.faviconSeq += 1;
      if (tab.favicon) {
        tab.favicon = "";
        publish(tab);
      }
    });
    page.on("page-favicon-updated", (_event, favicons) => {
      const seq = ++tab.faviconSeq;
      void resolveFavicon(guest, favicons).then((resolved) => {
        if (tab.destroyed || tab.page.isDestroyed() || tab.faviconSeq !== seq) return;
        if (resolved !== tab.favicon) {
          tab.favicon = resolved;
          publish(tab);
        }
      });
    });
    page.on("did-start-loading", () => {
      tab.error = "";
      publish(tab);
    });
    page.on("did-fail-load", (_event, code, description, _url, mainFrame) => {
      if (!mainFrame || code === -3 || tab.pendingLoad?.stopped) return;
      tab.error = description;
      publish(tab);
    });
    page.on("before-input-event", (event, input) => {
      if ((input.type === "keyDown" || input.type === "char") && tab.view.getVisible() && !tab.agentInputDepth) {
        tab.lastUserKeyAt = Date.now();
      }
      if (tab.picker !== null && input.type === "keyDown" && input.key === "Escape") {
        event.preventDefault();
        cancelElementPick(tab);
        return;
      }
      if (input.type !== "keyDown" || input.alt) return;
      const mod = process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
      if (!mod) return;
      const key = input.key.toLowerCase();
      if (!input.shift && (key === "f" || key === "l") && tab.view.getVisible()) {
        event.preventDefault();
        if (!shellContents.isDestroyed() && URL.parse(shellContents.getURL())?.origin === workbench.origin) {
          shellContents.focus();
          shellContents.send(key === "f" ? "browser:open-find" : "browser:focus-address", tab.id);
        }
      } else if (input.shift && key === "r" && allowedPage(page.getURL())) {
        event.preventDefault();
        page.reloadIgnoringCache();
      } else if (!input.shift && key === "t") {
        event.preventDefault();
        if (!shellContents.isDestroyed() && URL.parse(shellContents.getURL())?.origin === workbench.origin) {
          shellContents.send("browser:open", { tabId: randomUUID(), activate: true, sourceTabId: tab.id, profileId: tab.profileId });
        }
      }
    });
    page.on("context-menu", (_event, params) => {
      const isZh = app.getLocale().startsWith("zh");
      const items = [];
      if (params.linkURL && allowedPage(params.linkURL)) {
        items.push(
          {
            label: isZh ? "在新标签页中打开链接" : "Open link in new tab",
            click: () => {
              void openBrowserTabInWorkbench(params.linkURL, { activate: true, sourceTabId: tab.id }).catch(console.error);
            },
          },
          {
            label: isZh ? "复制链接地址" : "Copy link address",
            click: () => clipboard.writeText(params.linkURL),
          },
        );
      }
      if (params.selectionText.trim() && !params.isEditable) {
        if (items.length) items.push({ type: "separator" });
        items.push({ role: "copy" });
      }
      if (!items.length) return;
      Menu.buildFromTemplate(items).popup({ window });
    });
    return tab;
  }

  function applyTabViewport(tab, requested) {
    const work = tab.viewportWork.catch(() => {}).then(async () => {
      if (tab.page.isDestroyed()) return;
      const dimensions = requested === undefined ? tab.viewport : requested;
      const bounds = tab.bounds ?? tab.view.getBounds();
      const zoom = tab.page.getZoomFactor();
      // CDP dimensions are in DIPs, so compensate for the page zoom to preserve its CSS viewport.
      const metrics = dimensions && {
        width: Math.round(dimensions.width * zoom),
        height: Math.round(dimensions.height * zoom),
      };
      const scale = metrics && bounds.width && bounds.height
        ? Math.min(1, bounds.width / metrics.width, bounds.height / metrics.height) : 1;
      await applyBrowserViewport(tab.page, metrics, scale);
      tab.viewport = dimensions;
      tab.viewportScale = scale;
    });
    tab.viewportWork = work;
    return work;
  }

  function restoreTab(tabId) {
    const saved = sleepingTabs.get(tabId);
    if (!saved) return tabs.get(tabId);
    sleepingTabs.delete(tabId);
    const tab = ensureTab(tabId, saved.state.profileId);
    tab.viewport = saved.state.viewport;
    tab.favicon = saved.state.favicon;
    tab.page.setZoomFactor(saved.state.zoom / 100);
    tab.restoring = (async () => {
      try {
        try {
          await tab.page.navigationHistory.restore(saved.history);
        } catch {
          if (!tab.page.isDestroyed()) await loadPage(tab, saved.state.url);
        }
        if (tab.viewport) await applyTabViewport(tab);
      } catch (error) {
        if (!tab.page.isDestroyed()) tab.error = error.message;
      } finally {
        tab.restoring = null;
        publish(tab);
      }
    })();
    return tab;
  }

  function discardEligible(tab) {
    const { page } = tab;
    return !tab.active && !tab.destroyed && !page.isDestroyed() && !tab.view.getVisible()
      && Date.now() - tab.hiddenSince >= idleMs && !tab.pendingLoad && !tab.restoring
      && allowedPage(page.getURL()) && !page.isLoading() && !page.isCurrentlyAudible()
      // CDP viewport emulation keeps an internal capture active while attached.
      && (!page.isBeingCaptured() || tab.viewport !== null) && !page.isDevToolsOpened() && !tab.picker
      && !agentBrowser?.isTabShared(tab.id) && !downloads.hasActiveFor(page);
  }

  async function checkIdleTab(tab) {
    if (tab.checking || tab.discarding || !discardEligible(tab)) return;
    tab.checking = true;
    const { page } = tab;
    const navigation = tab.navigationSequence;
    try {
      if (!(await canDiscardBrowserDocument(page)) || !discardEligible(tab) || tab.navigationSequence !== navigation) return;
      const history = page.navigationHistory;
      const saved = {
        state: { ...tabState(tab), discarded: true, findResult: null },
        history: { entries: history.getAllEntries(), index: history.getActiveIndex() },
      };
      if (!saved.history.entries.length || saved.history.entries.some(entry => !allowedPage(entry.url))) return;
      tab.discarding = true;
      const blocked = () => {
        tab.discarding = false;
        tab.hiddenSince = Date.now();
        page.off("destroyed", discarded);
      };
      const discarded = () => {
        if (tabs.get(tab.id) !== tab) return;
        tabs.delete(tab.id);
        if (!window.isDestroyed()) window.contentView.removeChildView(tab.view);
        sleepingTabs.set(tab.id, saved);
        if (tab.active) {
          const restored = restoreTab(tab.id);
          restored.active = true;
          if (tab.bounds) {
            restored.bounds = tab.bounds;
            restored.view.setBounds(tab.bounds);
            restored.view.setVisible(true);
          }
        } else if (!shellContents.isDestroyed() && URL.parse(shellContents.getURL())?.origin === workbench.origin) {
          shellContents.send("browser:state", tab.id, saved.state);
        }
      };
      page.once("will-prevent-unload", blocked);
      page.once("destroyed", discarded);
      page.close({ waitForBeforeUnload: true });
    } finally {
      tab.checking = false;
    }
  }

  const memoryTimer = idleMs > 0 ? setInterval(() => {
    for (const tab of tabs.values()) void checkIdleTab(tab).catch(() => {});
  }, Math.max(100, Math.min(60_000, idleMs / 2))) : null;
  memoryTimer?.unref();

  async function closeTab(tabId) {
    sleepingTabs.delete(tabId);
    const tab = tabs.get(tabId);
    if (!tab) return;
    tabs.delete(tabId);
    tab.destroyed = true;
    cancelElementPick(tab);
    if (tab.pendingLoad) tab.pendingLoad.stopped = true;
    tab.view.setVisible(false);
    if (!window.isDestroyed()) window.contentView.removeChildView(tab.view);
    const revoke = agentBrowser?.isTabShared(tabId) ? agentBrowser.share(null, tabId) : Promise.resolve();
    if (!tab.page.isDestroyed()) tab.page.close();
    await revoke;
  }

  async function openBrowserTabInWorkbench(address, { activate = true, sourceTabId = null } = {}) {
    if (!allowedPage(address) || shellContents.isDestroyed() || URL.parse(shellContents.getURL())?.origin !== workbench.origin) {
      return null;
    }
    const tabId = randomUUID();
    const tab = ensureTab(tabId, tabs.get(sourceTabId)?.profileId);
    if (sourceTabId) notifyPopup({ sourceTabId, tabId, url: address });
    const loading = loadPage(tab, address);
    if (!shellContents.isDestroyed()) {
      shellContents.send("browser:open", { tabId, url: address, activate, sourceTabId, profileId: tab.profileId });
    }
    await loading;
    return tabId;
  }

  async function openWorkbenchLink(address, options = {}) {
    await openBrowserTabInWorkbench(address, { activate: options.activate ?? true });
  }

  shellContents.setWindowOpenHandler(({ url, disposition }) => {
    const target = URL.parse(url);
    if (target?.origin === "https://auth.openai.com"
        && target.pathname === "/api/accounts/authorize"
        && !target.username && !target.password) {
      void shell.openExternal(target.href).catch(() => {
        console.error("Could not open the system browser for ChatGPT sign-in.");
      });
    } else {
      void openWorkbenchLink(url, { activate: disposition !== "background-tab" }).catch(console.error);
    }
    return { action: "deny" };
  });
  for (const name of ["will-frame-navigate", "will-redirect"]) {
    shellContents.on(name, (event) => {
      if (URL.parse(event.url)?.origin === workbench.origin) return;
      event.preventDefault();
      if (name === "will-frame-navigate" && event.isMainFrame) {
        void openWorkbenchLink(event.url).catch(console.error);
      }
    });
  }
  shellContents.on("did-start-navigation", (event) => {
    if (event.isMainFrame && !event.isSameDocument) {
      for (const tab of tabs.values()) {
        tab.view.setVisible(false);
        tab.active = false;
        tab.hiddenSince = Date.now();
        cancelElementPick(tab);
        if (!tab.page.isDestroyed()) stopFind(tab);
      }
      agentBrowser?.revokeAll();
    }
  });

  ipcMain.handle("browser:library", async (event, tabId, url, pdfUrl) => {
    if (!fromWorkbench(event)) throw new Error("Unknown browser library sender");
    const tab = validTabId(tabId) ? tabs.get(tabId) : undefined;
    const current = () => tab && tabs.get(tabId) === tab && tab.active && !tab.page.isDestroyed()
      && !tab.page.isLoadingMainFrame() && tab.page.getURL() === url && allowedPage(url);
    if (!current()) throw new Error("Page unavailable");
    const metadata = await inspectLibraryPage(tab.page, allowedPage);
    if (!current()) throw new Error("Page changed");
    if (pdfUrl === undefined) return metadata;
    if (pdfUrl !== url && !metadata.links.some(link => link.url === pdfUrl)) throw new Error("Link unavailable");
    return downloadPdf(tab.page.session, pdfUrl, allowedPage);
  });

  ipcMain.handle("browser:snapshot", async (event, tabId, pickElement) => {
    if (!fromWorkbench(event)) throw new Error("Unknown browser snapshot sender");
    const tab = validTabId(tabId) ? tabs.get(tabId) : undefined;
    if (!tab || tab.page.isDestroyed()) return null;
    const { page, view } = tab;
    const url = page.getURL();
    const current = () => tabs.get(tabId) === tab && tab.active && !tab.destroyed && !page.isDestroyed()
      && view.getVisible() && !page.isLoadingMainFrame() && page.getURL() === url && tab.picker === null;
    if (!allowedPage(url) || !current()) return null;
    if (pickElement === true) return (await pickBrowserElementForMarkup(tab)) ?? null;
    const image = await page.capturePage();
    return current() ? pageSnapshot(tab, image) : null;
  });

  ipcMain.on("browser:theme", (event, mode) => {
    if (fromWorkbench(event) && ["system", "light", "dark"].includes(mode)) {
      nativeTheme.themeSource = mode;
    }
  });

  ipcMain.on("browser:activity", (event, tabId, active) => {
    if (!fromWorkbench(event) || !validTabId(tabId) || typeof active !== "boolean") return;
    const tab = active ? restoreTab(tabId) : tabs.get(tabId);
    if (tab && tab.active !== active) {
      tab.active = active;
      tab.hiddenSince = Date.now();
    }
  });

  ipcMain.on("browser:bounds", (event, tabId, bounds) => {
    if (!fromWorkbench(event) || !validTabId(tabId)) return;
    const tab = bounds === null ? tabs.get(tabId) : restoreTab(tabId);
    if (!tab || tab.destroyed || tab.page.isDestroyed()) return;
    if (bounds === null) {
      tab.view.setVisible(false);
      cancelElementPick(tab);
      return;
    }
    const { x, y, width, height } = bounds;
    if (![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 || width < 1 || height < 1) return;
    const [clientWidth, clientHeight] = window.getContentSize();
    if (x >= clientWidth || y >= clientHeight) return;
    tab.bounds = { x, y, width: Math.min(width, clientWidth - x), height: Math.min(height, clientHeight - y) };
    tab.view.setBounds(tab.bounds);
    tab.view.setVisible(true);
    if (tab.viewport && !tab.restoring) void applyTabViewport(tab).catch(() => {});
  });

  ipcMain.handle("browser:profiles", async (event, action, value) => {
    if (!fromWorkbench(event)) throw new Error("Unknown browser profiles sender");
    if (action === "list") return profiles.list();
    if (action === "create") {
      await profiles.create(value);
      return profiles.list();
    }
    if (action !== "clear" || !profiles.has(value)) throw new Error("Invalid browser profile action.");
    const isZh = app.getLocale().startsWith("zh");
    const confirmation = await dialog.showMessageBox(window, {
      type: "warning",
      message: isZh ? "清除此浏览器 Profile 的站点数据？" : "Clear site data for this browser profile?",
      detail: isZh ? "这会清除 Cookie、缓存和本地存储，并重新加载该 Profile 的标签页。"
        : "This clears cookies, cache, and local storage and reloads tabs using this profile.",
      buttons: isZh ? ["取消", "清除"] : ["Cancel", "Clear"],
      defaultId: 0,
      cancelId: 0,
    });
    if (confirmation.response === 1) {
      for (const tab of tabs.values()) {
        if (tab.profileId === value && agentBrowser?.isTabShared(tab.id)) {
          agentBrowser.revokeTab(tab.id);
          publish(tab);
        }
      }
      await profiles.sessionFor(value).clearData({
        dataTypes: ["backgroundFetch", "cache", "cookies", "fileSystems", "indexedDB", "localStorage", "serviceWorkers", "webSQL"],
      });
      for (const tab of tabs.values()) {
        if (tab.profileId === value && !tab.page.isDestroyed() && allowedPage(tab.page.getURL())) {
          tab.page.reloadIgnoringCache();
        }
      }
    }
    return profiles.list();
  });

  ipcMain.handle("browser:downloads", (event, action, id) => {
    if (!fromWorkbench(event)) throw new Error("Unknown browser downloads sender");
    if (action === "list") return downloads.list();
    if (typeof id !== "string" || !["cancel", "dismiss", "reveal"].includes(action)) {
      throw new Error("Invalid browser download action.");
    }
    return downloads.command(action, id);
  });

  ipcMain.handle("browser:command", async (event, tabId, action, address, initialProfileId) => {
    if (!fromWorkbench(event)) throw new Error("Unknown browser command sender");
    if (!validTabId(tabId)) throw new Error("Invalid browser tab identifier");
    if (action === "close") {
      await closeTab(tabId);
      return emptyBrowserState();
    }
    if (action === "find-stop") {
      const tab = tabs.get(tabId);
      if (tab && !tab.page.isDestroyed()) stopFind(tab);
      return tabState(tab);
    }
    if (action === "cancel-element-pick") {
      const tab = tabs.get(tabId);
      if (tab && !tab.page.isDestroyed()) {
        cancelElementPick(tab);
      }
      return tabState(tab);
    }
    if (action === "switch-profile") {
      if (!profiles.has(address)) throw new Error("Unknown browser profile.");
      const previous = restoreTab(tabId);
      if (!previous || previous.page.isDestroyed() || previous.profileId === address) return tabState(previous);
      const url = previous.pendingLoad?.address ?? previous.page.getURL();
      const visible = previous.view.getVisible();
      const bounds = previous.view.getBounds();
      const closing = closeTab(tabId);
      const replacement = ensureTab(tabId, address);
      replacement.active = previous.active;
      replacement.bounds = previous.bounds;
      replacement.viewport = previous.viewport;
      if (replacement.viewport) void applyTabViewport(replacement).catch(console.error);
      replacement.view.setBounds(bounds);
      replacement.view.setVisible(visible);
      publish(replacement);
      await Promise.all([closing, allowedPage(url) ? loadPage(replacement, url) : undefined]);
      return tabState(tabs.get(tabId));
    }
    const tab = restoreTab(tabId) ?? ensureTab(tabId, profiles.has(initialProfileId) ? initialProfileId : TEMPORARY_PROFILE);
    if (tab.restoring) await tab.restoring;
    if (tabs.get(tabId) !== tab || tab.page.isDestroyed()) return tabState(tabs.get(tabId));
    const page = tab.page;
    if (action === "viewport") {
      await applyTabViewport(tab, viewportDimensions(address));
      publish(tab);
    } else if (action === "find" || action === "find-next" || action === "find-previous") {
      if (typeof address !== "string" || address.length === 0 || address.length > 512) {
        throw new Error("Invalid browser search text");
      }
      if (allowedPage(page.getURL()) && !page.isLoadingMainFrame()) {
        // Electron uses findNext: true to start a search session.
        const start = action === "find" || tab.findRequestId === null;
        if (start) tab.findResult = null;
        tab.findRequestId = page.findInPage(address, { findNext: start, forward: action !== "find-previous" });
      }
    } else if (action === "zoom-in" || action === "zoom-out" || action === "zoom-reset") {
      if (allowedPage(page.getURL())) {
        const zoom = Math.round(page.getZoomFactor() * 100);
        const next = action === "zoom-reset" ? 100 : zoom + (action === "zoom-in" ? 10 : -10);
        page.setZoomFactor(Math.max(25, Math.min(500, next)) / 100);
        if (tab.viewport) await applyTabViewport(tab);
        publish(tab);
      }
    } else if (action === "hard-reload" && allowedPage(page.getURL())) {
      page.reloadIgnoringCache();
    } else if (action === "share") {
      if (address !== null && !allowedPage(page.getURL())) throw new Error("Open a page before sharing.");
      await agentBrowser.share(address, tabId);
      publish(tab);
    } else if (action === "go" || action === "start") {
      if (action === "start" && (tab.pendingLoad || allowedPage(page.getURL()) || page.isLoadingMainFrame())) {
        return tabState(tab);
      }
      if (typeof address !== "string" || !allowedPage(address)) {
        throw new Error("Enter an HTTP or HTTPS address outside the SciFleet service ports.");
      }
      await loadPage(tab, address, action === "go");
    } else if (action === "back" && page.navigationHistory.canGoBack()) {
      page.navigationHistory.goBack();
    } else if (action === "forward" && page.navigationHistory.canGoForward()) {
      page.navigationHistory.goForward();
    } else if (action === "reload" && page.getURL()) {
      page.reload();
    } else if (action === "stop" && page.isLoading()) {
      if (tab.pendingLoad) tab.pendingLoad.stopped = true;
      page.stop();
    }
    return tabState(tab);
  });

  ipcMain.handle("desktop:open-external-link", async (event, address) => {
    if (!fromWorkbench(event)) throw new Error("Untrusted external link request");
    const url = typeof address === "string" ? URL.parse(address) : null;
    if (!url || !["http:", "https:", "mailto:"].includes(url.protocol)) {
      throw new Error("Unsupported external link");
    }
    if (url.protocol === "mailto:") {
      await shell.openExternal(url.href);
    } else {
      if (!allowedPage(url.href)) throw new Error("Unsupported browser address");
      await openWorkbenchLink(url.href);
    }
  });

  ipcMain.handle("desktop:save-file", async (event, filename, bytes) => {
    if (!fromWorkbench(event) || typeof filename !== "string" || !(bytes instanceof Uint8Array)) {
      throw new Error("Invalid desktop save request");
    }
    const basename = path.win32.basename(path.posix.basename(filename)) || "export";
    const result = await dialog.showSaveDialog(window, { defaultPath: basename });
    if (result.canceled || !result.filePath) return null;
    await fs.writeFile(result.filePath, bytes);
    return result.filePath;
  });

  ipcMain.handle("desktop:open-acp-workspace-file", async (event, workspaceId, filePath, action) => {
    if (!fromWorkbench(event)) throw new Error("Invalid desktop file request");
    if (!isLoopbackHost(gateway.hostname)) {
      throw new Error("System file actions require a local ACP gateway.");
    }
    if (typeof workspaceId !== "string" || !/^[A-Za-z0-9_-]+$/.test(workspaceId)) {
      throw new Error("Invalid ACP workspace ID.");
    }
    const externalApp = workspaceApps.includes(action);
    if (
      typeof filePath !== "string" ||
      (!filePath && !externalApp) ||
      filePath.includes("\0") ||
      path.isAbsolute(filePath) ||
      (!externalApp && !["default_app", "containing_folder"].includes(action))
    ) {
      throw new Error("Invalid ACP workspace file path.");
    }
    const token = await gatewayToken();
    const response = await fetch(
      `${gateway.origin}/api/v1/acp/workspaces/${encodeURIComponent(workspaceId)}`,
      { headers: token ? { Authorization: `Bearer ${token}` } : {} },
    );
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(payload?.error ?? `${response.status} ${response.statusText}`);
    }
    const root = payload?.root_path;
    if (typeof root !== "string" || !path.isAbsolute(root)) {
      throw new Error("ACP workspace has no local root.");
    }
    const rootReal = await fs.realpath(root);
    if (!filePath) {
      if (!(await fs.stat(rootReal)).isDirectory()) throw new Error("ACP workspace has no local root.");
      return openWorkspaceApp(action, rootReal);
    }
    const fileReal = await fs.realpath(path.join(rootReal, filePath));
    const relative = path.relative(rootReal, fileReal);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("File is outside the ACP workspace or is not a regular file.");
    }
    const status = await fs.stat(fileReal);
    if (!status.isFile()) {
      throw new Error("File is outside the ACP workspace or is not a regular file.");
    }
    if (externalApp) return openWorkspaceApp(action, rootReal, fileReal);
    if (action === "default_app") {
      const failure = await shell.openPath(fileReal);
      if (failure) throw new Error(failure);
    } else {
      shell.showItemInFolder(fileReal);
    }
  });

  ipcMain.handle("desktop:pick-folder", async (event, title) => {
    if (!fromWorkbench(event)) throw new Error("Invalid desktop folder request");
    const result = await dialog.showOpenDialog(window, {
      properties: ["openDirectory", "createDirectory"],
      ...(typeof title === "string" && title ? { title: title.slice(0, 200) } : {}),
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return result.filePaths[0];
  });

  const sampleProcesses = createProcessSampler(() => app.getAppMetrics());
  ipcMain.handle("desktop:process-metrics", async (event) => {
    if (!fromWorkbench(event)) throw new Error("Invalid desktop process metrics request");
    const safeNum = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    const browserPids = new Set();
    const tabsByPid = new Map();
    const browserTabsRaw = [];
    for (const tab of tabs.values()) {
      if (tab.destroyed || tab.page.isDestroyed()) continue;
      let pid = null;
      try {
        const osPid = tab.page.getOSProcessId();
        if (typeof osPid === "number" && Number.isFinite(osPid) && osPid > 0) {
          pid = osPid;
          browserPids.add(osPid);
          const list = tabsByPid.get(osPid) || [];
          list.push(tab.id);
          tabsByPid.set(osPid, list);
        }
      } catch {
        // Ignore destroyed or not-yet-spawned guest webContents.
      }
      browserTabsRaw.push({
        tabId: tab.id,
        title: tab.page.getTitle() || "",
        url: tab.page.getURL() || "",
        pid,
        active: tab.active,
      });
    }

    const main = { cpu: 0, memory: 0, processCount: 0 };
    const renderer = { cpu: 0, memory: 0, processCount: 0 };
    const other = { cpu: 0, memory: 0, processCount: 0 };
    const browser = { cpu: 0, memory: 0, processCount: 0 };
    const metricsByPid = new Map();

    for (const metric of await sampleProcesses()) {
      const cpu = metric.cpuPercent;
      const memory = safeNum(metric.memory?.workingSetSize) * 1024;
      metricsByPid.set(metric.pid, { cpu, memory });
      const kind = typeof metric.type === "string" ? metric.type.toLowerCase() : "";
      let bucket = other;
      if (kind === "browser") {
        bucket = main;
      } else if (kind === "tab" || kind === "renderer") {
        bucket = browserPids.has(metric.pid) ? browser : renderer;
      }
      bucket.cpu += cpu;
      bucket.memory += memory;
      bucket.processCount += 1;
    }

    const browserTabs = browserTabsRaw.map((item) => {
      if (!item.pid) return { ...item, cpu: null, memory: null };
      const proc = metricsByPid.get(item.pid);
      if (!proc) return { ...item, cpu: null, memory: null };
      const sharedCount = Math.max(1, (tabsByPid.get(item.pid) || []).length);
      return {
        ...item,
        cpu: proc.cpu / sharedCount,
        memory: Math.round(proc.memory / sharedCount),
      };
    });

    return {
      collectedAt: Date.now(),
      app: {
        cpu: main.cpu + renderer.cpu + other.cpu,
        memory: main.memory + renderer.memory + other.memory,
        processCount: main.processCount + renderer.processCount + other.processCount,
        main,
        renderer,
        other,
      },
      browser,
      browserTabs,
    };
  });

  window.on("closed", () => {
    clearInterval(memoryTimer);
    sleepingTabs.clear();
    ipcMain.removeAllListeners("browser:activity");
    ipcMain.removeAllListeners("browser:bounds");
    ipcMain.removeAllListeners("browser:theme");
    ipcMain.removeHandler("browser:command");
    ipcMain.removeHandler("browser:library");
    ipcMain.removeHandler("browser:snapshot");
    ipcMain.removeHandler("browser:profiles");
    ipcMain.removeHandler("browser:downloads");
    ipcMain.removeHandler("desktop:open-external-link");
    ipcMain.removeHandler("desktop:save-file");
    ipcMain.removeHandler("desktop:open-acp-workspace-file");
    ipcMain.removeHandler("desktop:pick-folder");
    ipcMain.removeHandler("desktop:process-metrics");
    for (const tab of tabs.values()) {
      tab.destroyed = true;
      if (!tab.page.isDestroyed()) tab.page.close();
    }
    tabs.clear();
  });
  await window.loadURL(workbench.href);
}).catch((error) => {
  console.error("Unable to start the SciFleet desktop app.", error);
  if (app.isPackaged) dialog.showErrorBox("Unable to start SciFleet", error.message);
  app.exit(1);
});

app.on("window-all-closed", () => app.quit());

app.on("before-quit", (event) => {
  if (!agentBrowser) return;
  event.preventDefault();
  const bridge = agentBrowser;
  agentBrowser = undefined;
  void bridge.close().catch(console.error).finally(() => app.quit());
});
