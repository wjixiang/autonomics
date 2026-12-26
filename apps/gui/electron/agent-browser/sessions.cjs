// Per-tab session state: document revision, per-agent element references,
// persistent CDP debugger attachment (console/dialog events), popup/download
// tracking, and a serialized per-page command queue with RW locking.

const { holdAgentDebugger, releaseAgentDebugger } = require("../browser-viewport.cjs");
const { DIALOG_OPEN, SHARE_REVOKED, failure } = require("./errors.cjs");

const MAX_QUEUE_DEPTH = 8;
const MAX_CONSOLE_ENTRIES = 100;
const DEBUGGER_IDLE_MS = 60_000;

function formatRemoteArg(arg) {
  if (!arg || typeof arg !== "object") return String(arg ?? "");
  if (arg.type === "string" || arg.type === "number" || arg.type === "boolean") {
    return String(arg.value);
  }
  if (arg.type === "undefined") return "undefined";
  if (arg.subtype === "null") return "null";
  if (typeof arg.description === "string" && arg.description) return arg.description;
  if (arg.value !== undefined) {
    try {
      return JSON.stringify(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  return arg.type || "";
}

function createSessionStore(grants) {
  const sessions = new Map();

  function clearIdleTimer(session) {
    if (session.debuggerIdleTimer) {
      clearTimeout(session.debuggerIdleTimer);
      session.debuggerIdleTimer = null;
    }
  }

  function detachDebugger(session) {
    clearIdleTimer(session);
    const page = session.debuggerPage;
    session.debuggerPage = null;
    session.debuggerSend = null;
    session.debuggerReady = null;
    if (!page) return;
    if (typeof page.debugger?.off === "function") {
      page.debugger.off("message", session.onDebuggerMessage);
      page.debugger.off("detach", session.onDebuggerDetach);
    }
    if (!page.isDestroyed()) {
      try { page.setBackgroundThrottling?.(true); } catch {}
    }
    releaseAgentDebugger(page);
  }

  function touchDebuggerIdle(session) {
    clearIdleTimer(session);
    if (!session.debuggerPage) return;
    session.debuggerIdleTimer = setTimeout(() => {
      session.debuggerIdleTimer = null;
      if (session.activeWrite || session.activeReaders > 0 || session.dialog) {
        touchDebuggerIdle(session);
        return;
      }
      detachDebugger(session);
    }, DEBUGGER_IDLE_MS);
    session.debuggerIdleTimer.unref?.();
  }

  async function ensureDebugger(session, page) {
    if (!page || page.isDestroyed()) {
      throw failure("browser_no_tab", "The shared browser tab is closed.", ["Run tab list."]);
    }
    if (session.debuggerPage && (session.debuggerPage !== page || !page.debugger.isAttached())) {
      detachDebugger(session);
    }
    if (session.debuggerPage === page && session.debuggerReady) {
      touchDebuggerIdle(session);
      await session.debuggerReady;
      return session.debuggerSend;
    }

    let send;
    try {
      send = holdAgentDebugger(page);
    } catch (error) {
      throw failure(
        "browser_busy",
        error.message || "The page debugger is unavailable.",
        ["Close DevTools on this tab and retry."],
      );
    }
    session.debuggerPage = page;
    session.debuggerSend = send;
    try { page.setBackgroundThrottling?.(false); } catch {}
    if (typeof page.debugger.on === "function") {
      page.debugger.on("message", session.onDebuggerMessage);
      page.debugger.on("detach", session.onDebuggerDetach);
    }
    session.debuggerReady = (async () => {
      try {
        await send("Page.enable");
        await send("Runtime.enable");
      } catch (error) {
        // Detach only if the page disappeared; fakePages in unit tests may
        // not implement every domain enable call.
        if (page.isDestroyed() || !page.debugger.isAttached()) {
          detachDebugger(session);
          throw error;
        }
      }
    })();
    touchDebuggerIdle(session);
    await session.debuggerReady;
    return session.debuggerSend;
  }

  function detach(session) {
    detachDebugger(session);
    if (session.watchedPage && !session.watchedPage.isDestroyed()) {
      session.watchedPage.off("did-start-navigation", session.onNavigation);
      session.watchedPage.off("did-finish-load", session.onFinishLoad);
      session.watchedPage.off("render-process-gone", session.onCrash);
      session.watchedPage.off("destroyed", session.onDestroyed);
    }
    session.watchedPage = null;
  }

  function pushConsole(session, level, text) {
    const entry = {
      seq: ++session.consoleSeq,
      level,
      text: String(text ?? "").slice(0, 500),
      timestamp: Date.now(),
    };
    session.consoleRing.push(entry);
    if (session.consoleRing.length > MAX_CONSOLE_ENTRIES) {
      session.consoleRing.splice(0, session.consoleRing.length - MAX_CONSOLE_ENTRIES);
    }
  }

  function notifyDialogWaiters(session, dialog) {
    const waiters = session.dialogWaiters.splice(0, session.dialogWaiters.length);
    for (const resolve of waiters) resolve(dialog);
  }

  function createSession(tabId) {
    const session = {
      tabId,
      revision: 0,
      referenceSequence: 0,
      // Map<`${agent}:${ref}`, { backendNodeId, revision, role }>
      refs: new Map(),
      watchedPage: null,
      debuggerPage: null,
      debuggerSend: null,
      debuggerReady: null,
      debuggerIdleTimer: null,
      activeWrite: null,
      activeReaders: 0,
      readWaiters: [],
      writeQueue: [],
      pendingNewTabs: [],
      blockedDownloads: [],
      consoleRing: [],
      consoleSeq: 0,
      dialog: null,
      dialogWaiters: [],
      navigationSequence: 0,
      onNavigation: null,
      onFinishLoad: null,
      onCrash: null,
      onDestroyed: null,
      onDebuggerMessage: null,
      onDebuggerDetach: null,
    };

    function bumpRevision() {
      session.revision++;
      session.refs.clear();
    }

    session.onNavigation = ({ isMainFrame, isSameDocument }) => {
      if (!isMainFrame) return;
      session.navigationSequence++;
      if (!isSameDocument) {
        session.dialog = null;
        bumpRevision();
      }
    };
    session.onFinishLoad = () => {
      if (session.debuggerPage && !session.debuggerPage.isDestroyed() && session.debuggerSend) {
        void session.debuggerSend("Page.enable").catch(() => {});
        void session.debuggerSend("Runtime.enable").catch(() => {});
      }
    };
    session.onCrash = () => {
      session.navigationSequence++;
      session.dialog = null;
      detachDebugger(session);
      bumpRevision();
    };
    session.onDestroyed = () => {
      session.navigationSequence++;
      session.dialog = null;
      bumpRevision();
      rejectAllQueued(session, failure("browser_no_tab", "The shared browser tab was closed.", ["Run tab list."]));
      detach(session);
    };
    session.onDebuggerMessage = (_event, method, params) => {
      if (method === "Page.javascriptDialogOpening") {
        session.dialog = {
          type: params?.type || "alert",
          message: String(params?.message ?? "").slice(0, 1000),
          defaultPrompt: typeof params?.defaultPrompt === "string" ? params.defaultPrompt : "",
          url: typeof params?.url === "string" ? params.url : "",
        };
        notifyDialogWaiters(session, session.dialog);
      } else if (method === "Page.javascriptDialogClosed") {
        session.dialog = null;
      } else if (method === "Runtime.consoleAPICalled") {
        const level = typeof params?.type === "string" ? params.type : "log";
        const text = Array.isArray(params?.args)
          ? params.args.map(formatRemoteArg).join(" ")
          : "";
        pushConsole(session, level, text);
      } else if (method === "Runtime.exceptionThrown") {
        const details = params?.exceptionDetails;
        const text = details?.exception?.description || details?.text || "Uncaught exception";
        pushConsole(session, "error", text);
      }
    };
    session.onDebuggerDetach = () => {
      session.dialog = null;
      clearIdleTimer(session);
      session.debuggerPage = null;
      session.debuggerSend = null;
      session.debuggerReady = null;
    };

    sessions.set(tabId, session);
    return session;
  }

  function ensure(tabId, page) {
    let session = sessions.get(tabId);
    if (!session) session = createSession(tabId);
    if (page && session.watchedPage !== page) {
      detach(session);
      session.watchedPage = page;
      session.revision++;
      session.refs.clear();
      if (!page.isDestroyed()) {
        page.on("did-start-navigation", session.onNavigation);
        page.on("did-finish-load", session.onFinishLoad);
        page.on("render-process-gone", session.onCrash);
        page.on("destroyed", session.onDestroyed);
      }
    }
    return session;
  }

  function get(tabId) {
    return sessions.get(tabId) ?? null;
  }

  function nextRef(session) {
    return `e${++session.referenceSequence}`;
  }

  function clearAgentRefs(session, agent) {
    const prefix = `${agent}:`;
    for (const key of session.refs.keys()) {
      if (key.startsWith(prefix)) session.refs.delete(key);
    }
  }

  function setAgentRefs(session, agent, revision, entries) {
    clearAgentRefs(session, agent);
    for (const [ref, entry] of entries.entries()) {
      const value = typeof entry === "object" && entry !== null
        ? { backendNodeId: entry.backendNodeId, revision, role: entry.role ?? null }
        : { backendNodeId: entry, revision, role: null };
      session.refs.set(`${agent}:${ref}`, value);
    }
  }

  function getAgentRef(session, agent, ref) {
    const entry = session.refs.get(`${agent}:${ref}`);
    if (!entry || entry.revision !== session.revision) return null;
    return entry;
  }

  function waitForDialogOpen(session) {
    if (session.dialog) return { promise: Promise.resolve(session.dialog), cancel: () => {} };
    let resolveFn;
    const promise = new Promise(resolve => {
      resolveFn = resolve;
      session.dialogWaiters.push(resolve);
    });
    const cancel = () => {
      const index = session.dialogWaiters.indexOf(resolveFn);
      if (index !== -1) session.dialogWaiters.splice(index, 1);
    };
    return { promise, cancel };
  }

  function assertNoDialog(session) {
    if (session.dialog) throw DIALOG_OPEN(session.dialog);
  }

  function recordPopup(sourceTabId, tabId, url) {
    const session = sessions.get(sourceTabId);
    if (!session) return;
    session.pendingNewTabs.push({ page: tabId, url });
    if (session.pendingNewTabs.length > 32) {
      session.pendingNewTabs.splice(0, session.pendingNewTabs.length - 32);
    }
  }

  function recordDownloadBlocked(tabId, info) {
    const session = sessions.get(tabId);
    if (!session) return;
    session.blockedDownloads.push(info);
    if (session.blockedDownloads.length > 32) {
      session.blockedDownloads.splice(0, session.blockedDownloads.length - 32);
    }
  }

  function rejectAllQueued(session, error) {
    const queued = session.writeQueue.splice(0, session.writeQueue.length);
    for (const item of queued) {
      if (item.timer) clearTimeout(item.timer);
      item.reject(error);
    }
    const readers = session.readWaiters.splice(0, session.readWaiters.length);
    for (const waiter of readers) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  function drain(session) {
    if (session.activeWrite) return;
    if (session.writeQueue.length > 0) {
      if (session.activeReaders > 0) return;
      const item = session.writeQueue.shift();
      if (item.timer) clearTimeout(item.timer);
      if (item.revoked || !grants.hasTab(item.agent, session.tabId)) {
        item.reject(SHARE_REVOKED());
        drain(session);
        return;
      }
      session.activeWrite = item;
      const checkAccess = () => {
        if (item.revoked || !grants.hasTab(item.agent, session.tabId)) {
          throw SHARE_REVOKED();
        }
      };
      Promise.resolve()
        .then(() => item.fn({ session, checkAccess }))
        .then(
          value => {
            session.activeWrite = null;
            touchDebuggerIdle(session);
            item.resolve(value);
            drain(session);
          },
          error => {
            session.activeWrite = null;
            touchDebuggerIdle(session);
            item.reject(error);
            drain(session);
          },
        );
      return;
    }
    while (session.readWaiters.length > 0 && !session.activeWrite && session.writeQueue.length === 0) {
      const waiter = session.readWaiters.shift();
      if (waiter.timer) clearTimeout(waiter.timer);
      if (waiter.revoked || !grants.hasTab(waiter.agent, session.tabId)) {
        waiter.reject(SHARE_REVOKED());
        continue;
      }
      startRead(session, waiter);
    }
  }

  function startRead(session, waiter) {
    session.activeReaders++;
    const checkAccess = () => {
      if (waiter.revoked || !grants.hasTab(waiter.agent, session.tabId)) {
        throw SHARE_REVOKED();
      }
    };
    Promise.resolve()
      .then(() => waiter.fn({ session, checkAccess }))
      .then(
        value => {
          session.activeReaders--;
          touchDebuggerIdle(session);
          waiter.resolve(value);
          drain(session);
        },
        error => {
          session.activeReaders--;
          touchDebuggerIdle(session);
          waiter.reject(error);
          drain(session);
        },
      );
  }

  function runWrite(tabId, page, agent, timeoutMs, fn) {
    const session = ensure(tabId, page);
    if (session.writeQueue.length >= MAX_QUEUE_DEPTH) {
      return Promise.reject(failure(
        "browser_busy",
        "Too many commands are queued for this browser tab.",
        ["Wait for earlier commands to finish, then retry."],
      ));
    }
    return new Promise((resolve, reject) => {
      const item = { agent, fn, resolve, reject, revoked: false, timer: null };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        item.timer = setTimeout(() => {
          const index = session.writeQueue.indexOf(item);
          if (index !== -1) {
            session.writeQueue.splice(index, 1);
            reject(failure("browser_busy", "Timed out waiting in the tab command queue.", ["Retry shortly."]));
          }
        }, timeoutMs);
        item.timer.unref?.();
      }
      session.writeQueue.push(item);
      drain(session);
    });
  }

  function runRead(tabId, page, agent, timeoutMs, fn) {
    const session = ensure(tabId, page);
    return new Promise((resolve, reject) => {
      const waiter = { agent, fn, resolve, reject, revoked: false, timer: null };
      if (!session.activeWrite && session.writeQueue.length === 0) {
        startRead(session, waiter);
        return;
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = session.readWaiters.indexOf(waiter);
          if (index !== -1) {
            session.readWaiters.splice(index, 1);
            reject(failure("browser_busy", "Timed out waiting for the active action to finish.", ["Retry shortly."]));
          }
        }, timeoutMs);
        waiter.timer.unref?.();
      }
      session.readWaiters.push(waiter);
    });
  }

  function handleRevoke({ agent, tabId, all }) {
    const targets = all
      ? [...sessions.values()]
      : tabId && sessions.has(tabId) ? [sessions.get(tabId)] : [];

    for (const session of targets) {
      session.revision++;
      if (agent) {
        clearAgentRefs(session, agent);
      } else {
        session.refs.clear();
      }
      for (let i = session.writeQueue.length - 1; i >= 0; i--) {
        const item = session.writeQueue[i];
        if (all || !agent || item.agent === agent) {
          session.writeQueue.splice(i, 1);
          if (item.timer) clearTimeout(item.timer);
          item.revoked = true;
          item.reject(SHARE_REVOKED());
        }
      }
      for (let i = session.readWaiters.length - 1; i >= 0; i--) {
        const waiter = session.readWaiters[i];
        if (all || !agent || waiter.agent === agent) {
          session.readWaiters.splice(i, 1);
          if (waiter.timer) clearTimeout(waiter.timer);
          waiter.revoked = true;
          waiter.reject(SHARE_REVOKED());
        }
      }
      if (session.activeWrite && (all || !agent || session.activeWrite.agent === agent)) {
        session.activeWrite.revoked = true;
      }
      if (all || grants.agentsForTab(session.tabId).length === 0) {
        detachDebugger(session);
      }
    }
  }

  const unsubscribeRevoke = grants.onRevoke(handleRevoke);

  function close() {
    unsubscribeRevoke();
    for (const session of sessions.values()) {
      rejectAllQueued(session, failure("bridge_unavailable", "The desktop browser bridge is shutting down."));
      detach(session);
    }
    sessions.clear();
  }

  function removeTab(tabId) {
    const session = sessions.get(tabId);
    if (!session) return;
    rejectAllQueued(session, failure("browser_no_tab", "The shared browser tab was closed.", ["Run tab list."]));
    detach(session);
    sessions.delete(tabId);
  }

  return {
    DEBUGGER_IDLE_MS,
    MAX_QUEUE_DEPTH,
    assertNoDialog,
    clearAgentRefs,
    close,
    detachDebugger,
    ensure,
    ensureDebugger,
    get,
    getAgentRef,
    nextRef,
    recordDownloadBlocked,
    recordPopup,
    removeTab,
    runRead,
    runWrite,
    setAgentRefs,
    waitForDialogOpen,
  };
}

module.exports = { DEBUGGER_IDLE_MS, MAX_QUEUE_DEPTH, createSessionStore };
