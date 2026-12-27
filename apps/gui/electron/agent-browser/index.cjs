// Desktop agent browser bridge (protocol v1).
//
// Starts a loopback HTTP server whose descriptor (`electron-browser.json`)
// lives for the lifetime of the Electron app. Commands are authorized against
// an in-memory grant table (`grants.cjs`) and serialized per tab (`sessions.cjs`).

const { randomBytes } = require("node:crypto");
const { createServer } = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");

const { BridgeHttpError, checkArgumentKeys, checkTransport, invalidArgument, parseCommand, readJsonBody } = require("./http.cjs");
const { accessibilitySnapshot, operateOnReference } = require("./ax.cjs");
const { NOT_SHARED, failure } = require("./errors.cjs");
const { createGrantStore } = require("./grants.cjs");
const { createSessionStore } = require("./sessions.cjs");
const { pageOperation } = require("./commands/dom.cjs");
const { liveGrantedTabs, resolveTargetTab, tabClose, tabCreate, tabCurrent, tabInfo, tabList, tabSwitch } = require("./commands/tabs.cjs");
const { runNavigation } = require("./commands/nav.cjs");
const { runConsole, runLocate, runRead, runScreenshot, runSnapshot } = require("./commands/snapshot.cjs");
const {
  runCheck,
  runClick,
  runFill,
  runFocus,
  runHover,
  runPress,
  runScroll,
  runScrollIntoView,
  runSelect,
  runType,
} = require("./commands/input.cjs");
const { runWait } = require("./commands/wait.cjs");
const { runDialog } = require("./commands/dialog.cjs");

const PROTOCOL = 1;
const COMMANDS = [
  "status",
  "tab list",
  "tab current",
  "tab create",
  "tab switch",
  "tab close",
  "goto",
  "back",
  "forward",
  "reload",
  "snapshot",
  "read",
  "locate",
  "screenshot",
  "console",
  "click",
  "dblclick",
  "fill",
  "type",
  "press",
  "select",
  "check",
  "uncheck",
  "hover",
  "focus",
  "scroll",
  "scrollintoview",
  "wait",
  "dialog accept",
  "dialog dismiss",
];

function normalizeHost(hostOrGetPage, allowedPage) {
  if (typeof hostOrGetPage === "function") {
    return {
      getPage: hostOrGetPage,
      allowedPage,
    };
  }
  return hostOrGetPage;
}

async function startAgentBrowser(hostOrGetPage, stateDir, legacyAllowedPage) {
  const host = normalizeHost(hostOrGetPage, legacyAllowedPage);
  const descriptor = path.join(stateDir, "electron-browser.json");
  const token = randomBytes(32).toString("hex");
  const grants = createGrantStore();
  const sessions = createSessionStore(grants);

  const unsubscribePopup = typeof host.onPopup === "function"
    ? host.onPopup(({ sourceTabId, tabId, url }) => sessions.recordPopup(sourceTabId, tabId, url))
    : null;
  const unsubscribeDownloadBlocked = typeof host.onDownloadBlocked === "function"
    ? host.onDownloadBlocked(({ tabId, url, filename }) => sessions.recordDownloadBlocked(tabId, { url, filename }))
    : null;

  async function writeDescriptor(port) {
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    const temporary = `${descriptor}.${token}`;
    try {
      await fs.writeFile(
        temporary,
        JSON.stringify({ protocol: PROTOCOL, port, token, pid: process.pid }),
        { mode: 0o600 },
      );
      await fs.rename(temporary, descriptor);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  // Remove the descriptor only if it is still ours: a newer bridge may have
  // replaced it while this one was shutting down.
  async function removeDescriptor() {
    const current = await fs.readFile(descriptor, "utf8").catch(() => "");
    if (current) {
      try {
        if (JSON.parse(current).token === token) await fs.rm(descriptor, { force: true });
      } catch {
        // Leave corrupt files untouched rather than deleting another process's file.
      }
    }
  }

  async function runCommand(body) {
    const request = parseCommand(body);
    if (!COMMANDS.includes(request.command)) {
      throw invalidArgument(
        `Unknown command "${request.command}".`,
        ["Run autonomics browser guide --topic commands."],
      );
    }
    if (!grants.hasAnyGrant(request.agent)) throw NOT_SHARED();

    switch (request.command) {
      case "status": {
        checkArgumentKeys("status", request.args, []);
        const tabs = liveGrantedTabs(host, grants, request.agent)
          .map(({ tabId, page }) => tabInfo(host, grants, request.agent, tabId, page));
        const mayCreate = grants.mayCreate(request.agent);
        return {
          result: {
            protocol: PROTOCOL,
            agent: request.agent,
            granted: tabs.length > 0 || mayCreate,
            mayCreate,
            tabs,
            commands: COMMANDS,
          },
          effects: {},
        };
      }
      case "tab list":
        return tabList(host, grants, request);
      case "tab current":
        return tabCurrent(host, grants, request);
      case "tab create":
        return tabCreate(host, grants, sessions, request);
      case "tab switch":
        return tabSwitch(host, grants, request);
      case "tab close":
        return tabClose(host, grants, sessions, request);
      case "goto":
      case "back":
      case "forward":
      case "reload":
        return runNavigation(host, grants, sessions, request);
      case "snapshot":
        return runSnapshot(host, grants, sessions, request);
      case "read":
        return runRead(host, grants, sessions, request);
      case "locate":
        return runLocate(host, grants, sessions, request);
      case "screenshot":
        return runScreenshot(host, grants, sessions, request);
      case "console":
        return runConsole(host, grants, sessions, request);
      case "click":
        return runClick(host, grants, sessions, request, { doubleClick: false });
      case "dblclick":
        return runClick(host, grants, sessions, request, { doubleClick: true });
      case "fill":
        return runFill(host, grants, sessions, request);
      case "type":
        return runType(host, grants, sessions, request);
      case "press":
        return runPress(host, grants, sessions, request);
      case "select":
        return runSelect(host, grants, sessions, request);
      case "check":
        return runCheck(host, grants, sessions, request, true);
      case "uncheck":
        return runCheck(host, grants, sessions, request, false);
      case "hover":
        return runHover(host, grants, sessions, request);
      case "focus":
        return runFocus(host, grants, sessions, request);
      case "scroll":
        return runScroll(host, grants, sessions, request);
      case "scrollintoview":
        return runScrollIntoView(host, grants, sessions, request);
      case "wait":
        return runWait(host, grants, sessions, request);
      case "dialog accept":
      case "dialog dismiss":
        return runDialog(host, grants, sessions, request);
      default:
        throw invalidArgument(`Unknown command "${request.command}".`);
    }
  }

  // Deprecated `/current-page` endpoint kept for one transition cycle so
  // legacy callers continue to work against the new grant table and sessions.
  async function handleLegacy(body, send) {
    const { agent: caller, input } = body;
    if (typeof caller !== "string" || !grants.hasAnyGrant(caller)) {
      return send(403, { error: "Share the browser with this agent in the workbench first." });
    }
    const hasRef = input?.ref != null;
    const hasSelector = typeof input?.selector === "string" && input.selector.length > 0 && input.selector.length <= 1024;
    if (!input || !["read", "snapshot", "locate", "click", "type", "scroll"].includes(input.action) ||
        (hasRef && (typeof input.ref !== "string" || !/^e[0-9]{1,16}$/.test(input.ref) || input.selector != null ||
          !["locate", "click", "type"].includes(input.action))) ||
        (input.action === "locate" && !hasRef) ||
        (["click", "type"].includes(input.action) && !hasRef && !hasSelector) ||
        (input.action === "type" && (typeof input.text !== "string" || input.text.length > 4096)) ||
        (input.action === "scroll" && (!Number.isInteger(input.delta) || Math.abs(input.delta) > 4000))) {
      return send(400, { error: "Invalid browser action" });
    }
    let resolved;
    try {
      resolved = resolveTargetTab(host, grants, caller, null);
    } catch {
      return send(409, { error: "Open a page and wait for it to finish loading." });
    }
    const { tabId, page } = resolved;
    if (!page || page.isDestroyed() || !host.allowedPage(page.getURL()) || page.isLoadingMainFrame()) {
      return send(409, { error: "Open a page and wait for it to finish loading." });
    }
    const isRead = ["read", "snapshot", "locate"].includes(input.action);
    const runner = isRead ? sessions.runRead : sessions.runWrite;
    try {
      const outcome = await runner(tabId, page, caller, 15000, async ({ session, checkAccess }) => {
        checkAccess();
        sessions.assertNoDialog(session);
        if (page.isDestroyed() || !host.allowedPage(page.getURL()) || page.isLoadingMainFrame()) {
          throw failure("browser_page_loading", "Open a page and wait for it to finish loading.");
        }
        const revision = session.revision;
        const url = page.getURL();
        const isCurrent = () => session.revision === revision && !page.isDestroyed() && !page.isLoadingMainFrame() && page.getURL() === url;
        if (input.action === "snapshot") {
          const sendCdp = await sessions.ensureDebugger(session, page);
          const snap = await accessibilitySnapshot(sendCdp, () => sessions.nextRef(session));
          checkAccess();
          if (!isCurrent()) throw failure("browser_page_loading", "Shared page changed. Take a new snapshot.");
          sessions.setAgentRefs(session, caller, revision, snap.references);
          return { status: 200, payload: { url, title: page.getTitle(), nodes: snap.tree, truncated: snap.truncated } };
        }
        if (hasRef) {
          const entry = sessions.getAgentRef(session, caller, input.ref);
          if (!entry || input.url !== url) {
            return { status: 409, payload: { error: "Element reference expired or page changed. Take a new snapshot." } };
          }
          const sendCdp = await sessions.ensureDebugger(session, page);
          const result = await operateOnReference(sendCdp, entry.backendNodeId, input, pageOperation, isCurrent);
          if (result === null || (input.action === "locate" && !isCurrent())) {
            return { status: 409, payload: { error: "Element reference expired or page changed. Take a new snapshot." } };
          }
          return { status: 200, payload: result };
        }
        const result = await page.executeJavaScriptInIsolatedWorld(1001, [{
          code: `(${pageOperation})(${JSON.stringify(input)})`,
        }], input.action !== "read");
        return { status: 200, payload: result };
      });
      return send(outcome.status, outcome.payload);
    } catch (error) {
      if (error.code === "browser_share_revoked" || error.code === "browser_not_shared") {
        return send(403, { error: error.message });
      }
      if (error.code === "browser_busy" || error.code === "browser_page_loading" || error.code === "browser_stale_ref" || error.code === "browser_dialog_open") {
        return send(409, { error: error.message });
      }
      return send(400, { error: error.message });
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response);
  });

  async function handle(request, response) {
    const legacy = request.url === "/current-page";
    const send = (status, value) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(value));
    };
    const fail = (status, code, message, nextSteps = []) => legacy
      ? send(status, { error: message })
      : send(status === 403 || status === 413 ? status : 200, { ok: false, error: { code, message, nextSteps } });
    try {
      if (request.method !== "POST" || (!legacy && request.url !== "/v1/command")) {
        return fail(403, "bridge_unavailable", "Access denied");
      }
      checkTransport(request, port, token);
      const body = await readJsonBody(request);
      if (!legacy) {
        try {
          const { result, effects } = await runCommand(body);
          return send(200, { ok: true, result, effects: effects ?? {} });
        } catch (error) {
          if (error instanceof BridgeHttpError) return fail(error.status, error.code, error.message, error.nextSteps);
          if (error.code) return send(200, { ok: false, error: { code: error.code, message: error.message, nextSteps: error.nextSteps ?? [] } });
          return send(200, { ok: false, error: { code: "bridge_transport", message: error.message || "Unexpected bridge error", nextSteps: [] } });
        }
      }
      return await handleLegacy(body, send);
    } catch (error) {
      if (error instanceof BridgeHttpError) return fail(error.status, error.code, error.message, error.nextSteps);
      return fail(400, "invalid_argument", error.message);
    }
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await writeDescriptor(port);

  // Backwards-compatible share helper used by the existing single-select UI.
  function share(nextAgent, tabId = null) {
    try {
      if (nextAgent === null) {
        if (tabId) grants.revokeTab(tabId);
        else grants.revokeAll();
      } else {
        if (!grants.isValidAgent(nextAgent)) throw new Error("Select an agent first.");
        if (typeof tabId !== "string" || !tabId) throw new Error("Select a browser tab first.");
        for (const existing of grants.agentsForTab(tabId)) {
          if (existing !== nextAgent) grants.revokeTab(tabId, existing);
        }
        grants.grantTab(nextAgent, tabId);
        const page = host.getPage(tabId);
        if (page && !page.isDestroyed()) sessions.ensure(tabId, page);
      }
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  return {
    port,
    share,
    grantTab(agentId, tabId, options) {
      grants.grantTab(agentId, tabId, options);
      const page = host.getPage(tabId);
      if (page && !page.isDestroyed()) sessions.ensure(tabId, page);
    },
    revokeTab(tabId, agentId = null) {
      grants.revokeTab(tabId, agentId);
    },
    revokeAgent(agentId) {
      grants.revokeAgent(agentId);
    },
    revokeAll() {
      grants.revokeAll();
    },
    setMayCreate(agentId, allowed) {
      grants.setMayCreate(agentId, allowed);
    },
    isTabShared: grants.isTabShared,
    sharedAgentFor: grants.sharedAgentFor,
    agentsForTab: grants.agentsForTab,
    mayCreate: grants.mayCreate,
    ownerOf: grants.ownerOf,
    recordPopup: sessions.recordPopup,
    recordDownloadBlocked: sessions.recordDownloadBlocked,
    async close() {
      unsubscribePopup?.();
      unsubscribeDownloadBlocked?.();
      sessions.close();
      server.close();
      await removeDescriptor();
    },
  };
}

module.exports = { COMMANDS, PROTOCOL, startAgentBrowser };
