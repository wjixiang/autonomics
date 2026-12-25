// Per-tab session state: document revision, per-agent element references,
// popup tracking, and a serialized per-page command queue with RW locking.

const { SHARE_REVOKED, failure } = require("./errors.cjs");

const MAX_QUEUE_DEPTH = 8;

function createSessionStore(grants) {
  const sessions = new Map();

  function detach(session) {
    if (session.watchedPage && !session.watchedPage.isDestroyed()) {
      session.watchedPage.off("did-start-navigation", session.onNavigation);
      session.watchedPage.off("render-process-gone", session.onCrash);
      session.watchedPage.off("destroyed", session.onDestroyed);
    }
    session.watchedPage = null;
  }

  function createSession(tabId) {
    const session = {
      tabId,
      revision: 0,
      referenceSequence: 0,
      // Map<`${agent}:${ref}`, { backendNodeId, revision, role }>
      refs: new Map(),
      watchedPage: null,
      activeWrite: null,
      activeReaders: 0,
      readWaiters: [],
      writeQueue: [],
      pendingNewTabs: [],
      navigationSequence: 0,
      onNavigation: null,
      onCrash: null,
      onDestroyed: null,
    };

    function bumpRevision() {
      session.revision++;
      session.refs.clear();
    }

    session.onNavigation = ({ isMainFrame, isSameDocument }) => {
      if (!isMainFrame) return;
      session.navigationSequence++;
      if (!isSameDocument) bumpRevision();
    };
    session.onCrash = () => {
      session.navigationSequence++;
      bumpRevision();
    };
    session.onDestroyed = () => {
      session.navigationSequence++;
      bumpRevision();
      rejectAllQueued(session, failure("browser_no_tab", "The shared browser tab was closed.", ["Run tab list."]));
      detach(session);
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

  function recordPopup(sourceTabId, tabId, url) {
    const session = sessions.get(sourceTabId);
    if (!session) return;
    session.pendingNewTabs.push({ page: tabId, url });
    if (session.pendingNewTabs.length > 32) {
      session.pendingNewTabs.splice(0, session.pendingNewTabs.length - 32);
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
            item.resolve(value);
            drain(session);
          },
          error => {
            session.activeWrite = null;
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
          waiter.resolve(value);
          drain(session);
        },
        error => {
          session.activeReaders--;
          waiter.reject(error);
          drain(session);
        },
      );
  }

  // Enqueue a mutating/action command for this tab. Commands run one at a time
  // per tab and never overlap with read commands on the same tab.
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

  // Run a read-only command (`snapshot`, `read`, `locate`). Reads do not count
  // toward the write queue cap, can run concurrently with each other, and wait
  // if a write is currently in flight so CDP calls never interleave.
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
      // Reject pending queued commands belonging to the revoked agent(s).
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
    MAX_QUEUE_DEPTH,
    clearAgentRefs,
    close,
    ensure,
    get,
    getAgentRef,
    nextRef,
    recordPopup,
    removeTab,
    runRead,
    runWrite,
    setAgentRefs,
  };
}

module.exports = { MAX_QUEUE_DEPTH, createSessionStore };
