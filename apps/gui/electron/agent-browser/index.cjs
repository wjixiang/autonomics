const { randomBytes } = require("node:crypto");
const { createServer } = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { BridgeHttpError, checkArgumentKeys, checkTransport, invalidArgument, parseCommand, readJsonBody } = require("./http.cjs");
const { accessibilitySnapshot, operateOnReference, withPageDebugger } = require("./ax.cjs");

function pageOperation(input, resolvedElement) {
  if (input.action === "read") {
    function selectorFor(element) {
      const parts = [];
      for (let node = element; node && node !== document.body; node = node.parentElement) {
        if (node.id) {
          const id = `#${CSS.escape(node.id)}`;
          if (document.querySelectorAll(id).length === 1) return [id, ...parts].join(" > ");
        }
        const siblings = Array.from(node.parentElement?.children ?? []).filter(child => child.localName === node.localName);
        parts.unshift(`${node.localName}:nth-of-type(${siblings.indexOf(node) + 1})`);
      }
      return ["body", ...parts].join(" > ");
    }
    const elements = Array.from(document.querySelectorAll("a[href], button, input, textarea, select, [role=button]"))
      .filter(element => element.getClientRects().length && getComputedStyle(element).visibility === "visible")
      .slice(0, 60)
      .map(element => ({
        tag: element.tagName.toLowerCase(),
        selector: selectorFor(element),
        name: element.getAttribute("name"),
        label: (element.getAttribute("aria-label") || element.innerText || element.getAttribute("placeholder") || "").slice(0, 140),
      }));
    return { url: location.href, title: document.title, text: document.body?.innerText.slice(0, 24000) ?? "", elements };
  }
  if (input.url !== location.href) throw new Error("Page changed. Read the current page before acting.");
  if (input.action === "scroll") {
    window.scrollBy(0, input.delta);
    return { scrolled: input.delta };
  }
  const element = resolvedElement ?? document.querySelector(input.selector);
  if (resolvedElement && (!element.isConnected || element.ownerDocument !== document)) return null;
  if (!(element instanceof HTMLElement) || !element.getClientRects().length ||
      getComputedStyle(element).visibility !== "visible" || element.matches(":disabled")) {
    throw new Error("No visible enabled element matches the target.");
  }
  const target = input.ref ?? input.selector;
  if (input.action === "locate") {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { ref: target, tag: element.localName, bounds: { x, y, width, height } };
  }
  element.scrollIntoView({ block: "center", inline: "nearest" });
  if (input.action === "click") {
    element.click();
    return { clicked: target };
  }
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
    : element instanceof HTMLInputElement && ["text", "search", "url", "tel", "email", "number"].includes(element.type)
      ? HTMLInputElement.prototype : null;
  if (!prototype || element.readOnly) throw new Error("Select an editable text field.");
  element.focus();
  Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, input.text);
  element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: input.text }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return { typed: target };
}

// Commands the `/v1/command` endpoint accepts. Page commands need a shared,
// loaded tab; `status` answers without one.
const PAGE_COMMANDS = ["tab list", "tab current", "snapshot", "read"];
const COMMANDS = ["status", ...PAGE_COMMANDS];
const PROTOCOL = 1;

function failure(code, message, nextSteps = []) {
  return Object.assign(new Error(message), { code, nextSteps });
}

const NOT_SHARED = () => failure(
  "browser_not_shared",
  "No browser tab is shared with this agent.",
  ["Ask the user to share a browser tab with this agent from the workbench."],
);

async function startAgentBrowser(getPage, stateDir, allowedPage) {
  const descriptor = path.join(stateDir, "electron-browser.json");
  const token = randomBytes(32).toString("hex");
  let agent = null;
  let sharedTabId = null;
  let busy = false;
  let documentRevision = 0;
  let referenceSequence = 0;
  let references = new Map();
  let referencePage = null;
  let watchedPage = null;

  function invalidateReferences() {
    documentRevision++;
    references = new Map();
    referencePage = null;
  }

  function watchPage(page) {
    if (watchedPage && !watchedPage.isDestroyed()) {
      watchedPage.off("did-start-navigation", onNavigation);
      watchedPage.off("render-process-gone", invalidateReferences);
    }
    watchedPage = page;
    if (page) {
      page.on("did-start-navigation", onNavigation);
      page.on("render-process-gone", invalidateReferences);
    }
    invalidateReferences();
  }

  function onNavigation({ isMainFrame }) {
    if (isMainFrame) invalidateReferences();
  }

  async function writeDescriptor() {
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    const temporary = `${descriptor}.${token}`;
    try {
      await fs.writeFile(temporary, JSON.stringify({ protocol: PROTOCOL, port, token, pid: process.pid }), { mode: 0o600 });
      await fs.rename(temporary, descriptor);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  // Remove the descriptor only if it is still ours: a newer bridge may have
  // replaced it while this one was shutting down.
  async function removeDescriptor() {
    const current = await fs.readFile(descriptor, "utf8").catch(() => "");
    if (current && JSON.parse(current).token === token) await fs.rm(descriptor, { force: true });
  }

  function sharedPage(requested) {
    const page = sharedTabId ? getPage(sharedTabId) : null;
    if (!page || page.isDestroyed()) {
      throw failure("browser_no_tab", "The shared browser tab is closed.", ["Ask the user to open a page and share it."]);
    }
    if (requested && requested !== sharedTabId) {
      throw failure("browser_tab_not_found", `Tab "${requested}" is not shared with this agent.`, ["Run tab list."]);
    }
    return page;
  }

  function tabInfo(page) {
    const url = page.getURL();
    return {
      page: sharedTabId,
      url: allowedPage(url) ? url : "",
      title: page.getTitle(),
      loading: page.isLoadingMainFrame(),
    };
  }

  async function runCommand(body) {
    const request = parseCommand(body);
    if (!PAGE_COMMANDS.includes(request.command) && request.command !== "status") {
      throw invalidArgument(`Unknown command "${request.command}".`, ["Run autonomics browser guide --topic commands."]);
    }
    if (!agent || request.agent !== agent) throw NOT_SHARED();
    if (request.command === "status") {
      checkArgumentKeys("status", request.args, []);
      const page = sharedTabId ? getPage(sharedTabId) : null;
      const granted = Boolean(page) && !page.isDestroyed();
      return {
        protocol: PROTOCOL,
        agent,
        granted,
        tabs: granted ? [tabInfo(page)] : [],
        commands: COMMANDS,
      };
    }
    const page = sharedPage(request.page);
    const listing = request.command === "tab list" || request.command === "tab current";
    checkArgumentKeys(request.command, request.args, request.command === "snapshot" ? ["interactive"] : []);
    const interactive = request.args.interactive;
    if (interactive !== undefined && typeof interactive !== "boolean") {
      throw invalidArgument("snapshot: interactive must be true or false.");
    }
    if (listing) return { tabs: [tabInfo(page)] };
    if (!allowedPage(page.getURL())) {
      throw failure("browser_no_tab", "The shared tab is not showing a web page.", ["Ask the user to open a web page in the shared tab."]);
    }
    if (page.isLoadingMainFrame()) {
      throw failure("browser_page_loading", "The page is still loading.", ["Retry once loading finishes."]);
    }
    const url = page.getURL();
    if (request.expectUrl && !url.includes(request.expectUrl)) {
      throw failure("browser_url_mismatch", `The page is ${url}, which does not contain "${request.expectUrl}".`,
        ["Read the page again; it is not the page you expected."]);
    }
    if (busy) throw failure("browser_busy", "The browser is executing another action.", ["Retry shortly."]);
    if (watchedPage !== page) watchPage(page);
    busy = true;
    try {
      const header = { page: sharedTabId, revision: documentRevision, framesIncluded: false };
      if (request.command === "snapshot") {
        const snapshot = await withPageDebugger(page, send => accessibilitySnapshot(send, () => `e${++referenceSequence}`));
        const isCurrent = documentRevision === header.revision && !page.isDestroyed() && page.getURL() === url;
        if (!isCurrent) throw failure("browser_page_loading", "The page changed while it was being read.", ["Retry."]);
        references = snapshot.references;
        referencePage = page;
        // Interactive-only output is a flat list: parents that are not kept
        // would only point at rows the reader cannot see.
        const nodes = interactive ? snapshot.tree.filter(node => node.ref).map(({ parent, ...node }) => node) : snapshot.tree;
        return { url, title: page.getTitle(), nodes, truncated: snapshot.truncated, ...header };
      }
      const { text } = await page.executeJavaScriptInIsolatedWorld(1001, [{
        code: `(${pageOperation})(${JSON.stringify({ action: "read" })})`,
      }], false);
      const isCurrent = documentRevision === header.revision && !page.isDestroyed() && page.getURL() === url;
      if (!isCurrent) throw failure("browser_page_loading", "The page changed while it was being read.", ["Retry."]);
      return { url, title: page.getTitle(), text, ...header };
    } finally {
      busy = false;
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
    // The legacy endpoint keeps its flat `{error}` shape. `/v1/command` always
    // answers with an envelope: HTTP 200 for command failures, so clients
    // branch on `ok`; 403 and 413 stay, since the body was never a command.
    const fail = (status, code, message, nextSteps = []) => legacy
      ? send(status, { error: message })
      : send(status === 403 || status === 413 ? status : 200, { ok: false, error: { code, message, nextSteps } });
    let executing = false;
    try {
      if (request.method !== "POST" || (!legacy && request.url !== "/v1/command")) {
        return fail(403, "bridge_unavailable", "Access denied");
      }
      checkTransport(request, port, token);
      const body = await readJsonBody(request);
      if (!legacy) {
        try {
          return send(200, { ok: true, result: await runCommand(body), effects: {} });
        } catch (error) {
          if (error instanceof BridgeHttpError) return fail(error.status, error.code, error.message, error.nextSteps);
          if (error.code) return send(200, { ok: false, error: { code: error.code, message: error.message, nextSteps: error.nextSteps } });
          throw error;
        }
      }
      const { agent: caller, input } = body;
      if (!agent || caller !== agent) return fail(403, "browser_not_shared", "Share the browser with this agent in the workbench first.");
      if (busy) return send(409, { error: "The browser is executing another action." });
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
      const page = sharedTabId ? getPage(sharedTabId) : null;
      if (!page || page.isDestroyed() || !allowedPage(page.getURL()) || page.isLoadingMainFrame()) {
        return send(409, { error: "Open a page and wait for it to finish loading." });
      }
      if (watchedPage !== page) watchPage(page);
      busy = executing = true;
      const revision = documentRevision;
      const url = page.getURL();
      const isCurrent = () => documentRevision === revision && !page.isDestroyed() && !page.isLoadingMainFrame() && page.getURL() === url;
      if (input.action === "snapshot") {
        const snapshot = await withPageDebugger(page, send => accessibilitySnapshot(send, () => `e${++referenceSequence}`));
        if (!isCurrent()) return send(409, { error: "Shared page changed. Take a new snapshot." });
        references = snapshot.references;
        referencePage = page;
        return send(200, { url, title: page.getTitle(), nodes: snapshot.tree, truncated: snapshot.truncated });
      }
      if (hasRef) {
        const backendNodeId = referencePage === page ? references.get(input.ref) : undefined;
        if (!backendNodeId || input.url !== url) {
          return send(409, { error: "Element reference expired or page changed. Take a new snapshot." });
        }
        const result = await withPageDebugger(page, send =>
          operateOnReference(send, backendNodeId, input, pageOperation, isCurrent));
        if (result === null || (input.action === "locate" && !isCurrent())) {
          return send(409, { error: "Element reference expired or page changed. Take a new snapshot." });
        }
        return send(200, result);
      }
      // A dedicated world uses browser DOM APIs without sharing the page's JavaScript globals.
      const result = await page.executeJavaScriptInIsolatedWorld(1001, [{
        code: `(${pageOperation})(${JSON.stringify(input)})`,
      }], input.action !== "read");
      send(200, result);
    } catch (error) {
      if (error instanceof BridgeHttpError) return fail(error.status, error.code, error.message, error.nextSteps);
      send(400, { error: error.message });
    } finally {
      if (executing) busy = false;
    }
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await writeDescriptor();

  // The descriptor exists for the whole life of the app: it names the bridge,
  // not a share. A share only decides which agent may call.
  function share(nextAgent, tabId = null) {
    if (nextAgent !== null && (typeof nextAgent !== "string" || (!nextAgent.startsWith("/") && !/^acp:[0-9a-f-]{36}$/.test(nextAgent)) || nextAgent.length > 512)) {
      return Promise.reject(new Error("Select an agent first."));
    }
    if (nextAgent !== null && (typeof tabId !== "string" || !tabId)) {
      return Promise.reject(new Error("Select a browser tab first."));
    }
    agent = nextAgent;
    sharedTabId = nextAgent === null ? null : tabId;
    watchPage(sharedTabId ? getPage(sharedTabId) : null);
    return Promise.resolve();
  }

  return {
    port,
    share,
    get agent() { return agent; },
    get tabId() { return sharedTabId; },
    async close() {
      server.close();
      await removeDescriptor();
    },
  };
}

module.exports = { startAgentBrowser };
