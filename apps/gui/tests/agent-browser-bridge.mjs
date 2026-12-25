// Agent browser bridge protocol v1 tests (M0 + M1), driven without Electron.
// Covers transport checks, multi-tab/multi-agent grant table, per-agent ref
// isolation, per-page queueing, revocation abort, tab lifecycle, navigation,
// click/fill/scroll, effects (url/title/newTabs/page), and legacy /current-page.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const { COMMANDS, startAgentBrowser } = require("../electron/agent-browser/index.cjs");

const stateDir = await mkdtemp(join(tmpdir(), "autonomics-agent-bridge-"));
const descriptor = join(stateDir, "electron-browser.json");
const agent = "acp:37e0a1c9-1aa5-42d3-910e-43950542890e";
const agentB = "acp:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const url = "https://example.com/page";
const url2 = "https://example.com/second";

function fakeElement(tag, opts = {}) {
  return {
    tagName: tag.toUpperCase(),
    localName: tag.toLowerCase(),
    id: opts.id ?? "",
    type: opts.type ?? "text",
    value: opts.value ?? "",
    readOnly: Boolean(opts.readOnly),
    disabled: Boolean(opts.disabled),
    checked: Boolean(opts.checked),
    innerText: opts.label ?? "",
    isConnected: true,
    ownerDocument: null, // assigned in fakePage
    clickedCount: 0,
    getAttribute(name) {
      if (name === "aria-label") return opts.label ?? null;
      if (name === "name") return opts.name ?? null;
      if (name === "placeholder") return opts.placeholder ?? null;
      return null;
    },
    getClientRects() { return opts.hidden ? [] : [{ x: 10, y: 20, width: 80, height: 30 }]; },
    getBoundingClientRect() { return { x: 10, y: 20, width: 80, height: 30 }; },
    matches(selector) { return selector === ":disabled" ? Boolean(this.disabled) : false; },
    scrollIntoView() {},
    focus() {},
    click() {
      this.clickedCount++;
      opts.onClick?.();
    },
    dispatchEvent() {},
  };
}

function fakePage(id = "tab-1", initialUrl = url, initialTitle = "Example page") {
  const page = new EventEmitter();
  const state = {
    url: initialUrl,
    title: initialTitle,
    loading: false,
    destroyed: false,
    scrollY: 0,
    history: [{ url: initialUrl, title: initialTitle }],
    historyIndex: 0,
  };

  class FakeHTMLElement {}
  class FakeHTMLInputElement extends FakeHTMLElement {}
  class FakeHTMLTextAreaElement extends FakeHTMLElement {}
  Object.defineProperty(FakeHTMLInputElement.prototype, "value", {
    get() { return this._value ?? ""; },
    set(v) { this._value = String(v); },
    configurable: true,
  });
  Object.defineProperty(FakeHTMLTextAreaElement.prototype, "value", {
    get() { return this._value ?? ""; },
    set(v) { this._value = String(v); },
    configurable: true,
  });

  const btn = Object.assign(new FakeHTMLElement(), fakeElement("button", { id: "go", label: "Go" }));
  const off = Object.assign(new FakeHTMLElement(), fakeElement("button", { id: "off", label: "Off", disabled: true }));
  const input = Object.assign(new FakeHTMLInputElement(), fakeElement("input", { id: "note", label: "Note", type: "text" }));
  input.value = "";

  const elementsByBackendId = new Map([[11, btn], [12, off], [13, input]]);
  const elementsBySelector = new Map([["#go", btn], ["#off", off], ["#note", input]]);

  const doc = {
    get title() { return state.title; },
    body: { get innerText() { return `Visible fixture text (${state.title})`; } },
    querySelectorAll() { return [btn, input]; },
    querySelector(sel) { return elementsBySelector.get(sel) ?? null; },
  };
  for (const el of elementsByBackendId.values()) el.ownerDocument = doc;

  const sandboxGlobals = {
    document: doc,
    location: { get href() { return state.url; } },
    window: { scrollBy(_x, dy) { state.scrollY += dy; } },
    HTMLElement: FakeHTMLElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    InputEvent: class InputEvent { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    Event: class Event { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    CSS: { escape: value => value },
    getComputedStyle: () => ({ visibility: "visible" }),
  };

  page.elements = { btn, off, input };
  page.state = state;

  page.executeJavaScriptInIsolatedWorld = async (_world, [{ code }], _gesture) =>
    vm.runInNewContext(code, sandboxGlobals);

  page.debugger = {
    attached: false,
    attach() { this.attached = true; },
    detach() { this.attached = false; },
    isAttached() { return this.attached; },
    async sendCommand(method, params) {
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "a", role: { value: "heading" }, name: { value: state.title }, properties: [{ name: "level", value: { value: 1 } }], childIds: ["b", "c", "d"] },
            { nodeId: "b", parentId: "a", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 11 },
            { nodeId: "c", parentId: "a", role: { value: "button" }, name: { value: "Off" }, backendDOMNodeId: 12, properties: [{ name: "disabled", value: { value: true } }] },
            { nodeId: "d", parentId: "a", role: { value: "textbox" }, name: { value: "Note" }, backendDOMNodeId: 13 },
          ],
        };
      }
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "DOM.resolveNode") {
        const el = elementsByBackendId.get(params.backendNodeId);
        if (!el || !el.isConnected) throw new Error("No node with given id found");
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      }
      if (method === "Runtime.callFunctionOn") {
        const backendId = Number(params.objectId.replace("obj-", ""));
        const el = elementsByBackendId.get(backendId);
        const fn = vm.runInNewContext(`(${params.functionDeclaration})`, sandboxGlobals);
        try {
          const value = fn.call(el, params.arguments[0].value);
          return { result: { value } };
        } catch (error) {
          return { exceptionDetails: { exception: { description: error.message } } };
        }
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    },
  };

  function navigateTo(nextUrl, nextTitle, pushHistory = true) {
    page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    state.url = nextUrl;
    state.title = nextTitle ?? `Title for ${nextUrl}`;
    if (pushHistory) {
      state.history = state.history.slice(0, state.historyIndex + 1);
      state.history.push({ url: state.url, title: state.title });
      state.historyIndex = state.history.length - 1;
    }
    page.emit("did-stop-loading");
  }

  page.loadURL = async nextUrl => {
    navigateTo(nextUrl, `Loaded ${new URL(nextUrl).pathname}`, true);
  };
  page.reload = () => {
    page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    page.emit("did-stop-loading");
  };
  page.navigationHistory = {
    canGoBack: () => state.historyIndex > 0,
    canGoForward: () => state.historyIndex < state.history.length - 1,
    goBack: () => {
      if (state.historyIndex > 0) {
        state.historyIndex--;
        const entry = state.history[state.historyIndex];
        navigateTo(entry.url, entry.title, false);
      }
    },
    goForward: () => {
      if (state.historyIndex < state.history.length - 1) {
        state.historyIndex++;
        const entry = state.history[state.historyIndex];
        navigateTo(entry.url, entry.title, false);
      }
    },
  };

  page.getURL = () => state.url;
  page.getTitle = () => state.title;
  page.isLoadingMainFrame = () => state.loading;
  page.isDestroyed = () => state.destroyed;
  page.id = id;
  page.set = (key, value) => { state[key] = value; };
  return page;
}

const pages = new Map();
let activeTabId = "tab-1";
let createdSeq = 0;
const popupListeners = new Set();

const host = {
  getPage: tabId => pages.get(tabId) ?? null,
  isActive: tabId => tabId === activeTabId,
  allowedPage: address => /^https?:/.test(address),
  createTab: async ({ url: nextUrl }) => {
    const id = `created-${++createdSeq}`;
    pages.set(id, fakePage(id, nextUrl, `Created ${id}`));
    activeTabId = id;
    return id;
  },
  closeTab: async tabId => {
    const page = pages.get(tabId);
    if (page) {
      page.set("destroyed", true);
      page.emit("destroyed");
      pages.delete(tabId);
    }
  },
  activateTab: tabId => { activeTabId = tabId; },
  navigate: async (tabId, nextUrl) => {
    await pages.get(tabId).loadURL(nextUrl);
  },
  onPopup: listener => {
    popupListeners.add(listener);
    return () => popupListeners.delete(listener);
  },
};

const bridge = await startAgentBrowser(host, stateDir);

let port;
const call = (command, options = {}) => {
  const { headers: extraHeaders, ...rest } = options;
  const body = { agent, command, ...rest };
  const headers = { Authorization: `Bearer ${bridge.token ?? ""}`, "Content-Type": "application/json", ...extraHeaders };
  return fetch(`http://127.0.0.1:${port}/v1/command`, { method: "POST", headers, body: JSON.stringify(body) });
};

try {
  const saved = JSON.parse(await readFile(descriptor, "utf8"));
  port = saved.port;
  assert.deepEqual(Object.keys(saved).sort(), ["pid", "port", "protocol", "token"]);
  assert.equal(saved.protocol, 1);
  assert.equal(saved.pid, process.pid);
  assert.equal(saved.port, bridge.port);
  assert.match(saved.token, /^[0-9a-f]{64}$/);
  if (process.platform !== "win32") assert.equal((await stat(descriptor)).mode & 0o777, 0o600);
  bridge.token = saved.token;

  // --- Transport gate ---
  const denied = async options => {
    const response = await call("status", options);
    assert.equal(response.status, 403, await response.clone().text());
    assert.equal((await response.json()).error.code, "bridge_unavailable");
  };
  await denied({ headers: { Authorization: "Bearer incorrect" } });
  await denied({ headers: { Origin: "https://evil.example" } });
  await denied({ headers: { Origin: "null" } });
  for (const hostHeader of ["evil.example:1", `localhost:${port}`, `127.0.0.1:${port + 1}`]) {
    const status = await new Promise((resolve, reject) => {
      const request = httpRequest(`http://127.0.0.1:${port}/v1/command`, {
        method: "POST", headers: { Host: hostHeader, Authorization: `Bearer ${bridge.token}` },
      }, response => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      request.on("error", reject);
      request.end(JSON.stringify({ agent, command: "status" }));
    });
    assert.equal(status, 403, `Host: ${hostHeader}`);
  }
  assert.equal((await fetch(`http://127.0.0.1:${port}/v1/commands`, {
    method: "POST", headers: { Authorization: `Bearer ${bridge.token}` }, body: "{}",
  })).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/v1/command`, {
    headers: { Authorization: `Bearer ${bridge.token}` },
  })).status, 403);
  assert.equal((await call("status", { args: { pad: "x".repeat(70000) } })).status, 413);
  const notJson = await fetch(`http://127.0.0.1:${port}/v1/command`, {
    method: "POST", headers: { Authorization: `Bearer ${bridge.token}` }, body: "[1]",
  });
  assert.equal(notJson.status, 200);
  assert.equal((await notJson.json()).error.code, "invalid_argument");

  // --- Unshared gate ---
  let envelope = await (await call("status")).json();
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "browser_not_shared");
  for (const cmd of ["tab list", "tab current", "snapshot", "read", "goto", "click"]) {
    envelope = await (await call(cmd)).json();
    assert.equal(envelope.error.code, "browser_not_shared", cmd);
  }
  const legacy = (caller = agent, input = { action: "read" }) => fetch(`http://127.0.0.1:${port}/current-page`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ agent: caller, input }),
  });
  assert.equal((await legacy()).status, 403);

  // --- Grant validation and missing tab ---
  await assert.rejects(bridge.share("not-an-agent", "tab-1"), /Select an agent/);
  await assert.rejects(bridge.share(agent, null), /Select a browser tab/);
  await bridge.share(agent, "tab-1");
  assert.equal((await (await call("read")).json()).error.code, "browser_no_tab");
  envelope = await (await call("status")).json();
  assert.deepEqual(envelope.result, {
    protocol: 1, agent, granted: false, mayCreate: false, tabs: [], commands: COMMANDS,
  });

  // --- Live tab: status, tab list/current, read, snapshot ---
  const page1 = fakePage("tab-1", url, "Example page");
  pages.set("tab-1", page1);
  envelope = await (await call("status")).json();
  assert.equal(envelope.result.granted, true);
  assert.equal(envelope.result.mayCreate, false);
  assert.deepEqual(envelope.result.tabs, [
    { page: "tab-1", url, title: "Example page", loading: false, active: true, owned: false },
  ]);

  const readEnv = await (await call("read", { args: { includeElements: true } })).json();
  assert.equal(readEnv.ok, true);
  assert.match(readEnv.result.text, /Visible fixture text/);
  assert.ok(Array.isArray(readEnv.result.elements));
  assert.equal((await (await call("read", { expectUrl: "other.example" })).json()).error.code, "browser_url_mismatch");

  const snap1 = await (await call("snapshot", { args: { interactive: true } })).json();
  assert.equal(snap1.ok, true);
  assert.deepEqual(snap1.result.nodes, [
    { role: "button", name: "Go", ref: "e1" },
    { role: "textbox", name: "Note", ref: "e2" },
  ]);
  assert.equal(page1.debugger.attached, false);

  // --- Click, Fill, Scroll, Locate, Effects (including newTabs) ---
  // Wire a popup during click to verify effects.newTabs capture.
  page1.elements.btn.click = () => {
    page1.elements.btn.clickedCount++;
    for (const listener of popupListeners) {
      listener({ sourceTabId: "tab-1", tabId: "popup-1", url: "https://example.com/popup" });
    }
  };
  const clickEnv = await (await call("click", { args: { ref: "@e1" } })).json();
  assert.equal(clickEnv.ok, true, JSON.stringify(clickEnv));
  assert.equal(clickEnv.result.clicked, "e1");
  assert.equal(page1.elements.btn.clickedCount, 1);
  assert.deepEqual(clickEnv.effects.newTabs, [{ page: "popup-1", url: "https://example.com/popup" }]);
  assert.equal(clickEnv.effects.page, "changed");

  const fillEnv = await (await call("fill", { args: { ref: "e2", value: "typed value" } })).json();
  assert.equal(fillEnv.ok, true, JSON.stringify(fillEnv));
  assert.equal(page1.elements.input.value, "typed value");
  assert.equal(fillEnv.effects.page, "changed");

  const locEnv = await (await call("locate", { args: { ref: "@e1" } })).json();
  assert.equal(locEnv.ok, true);
  assert.equal(locEnv.result.tag, "button");

  const scrollEnv = await (await call("scroll", { args: { direction: "down", amount: 300 } })).json();
  assert.equal(scrollEnv.ok, true);
  assert.equal(page1.state.scrollY, 300);
  const scrollUp = await (await call("scroll", { args: { delta: -100 } })).json();
  assert.equal(scrollUp.ok, true);
  assert.equal(page1.state.scrollY, 200);

  // Disabled/missing selector -> browser_element_not_interactable
  const disabledClick = await (await call("click", { args: { selector: "#off" } })).json();
  assert.equal(disabledClick.error.code, "browser_element_not_interactable");

  // --- Navigation (goto, back, forward, reload) & browser_stale_ref ---
  const badGoto = await (await call("goto", { args: { url: "javascript:alert(1)" } })).json();
  assert.equal(badGoto.error.code, "invalid_argument");

  const gotoEnv = await (await call("goto", { args: { url: url2 } })).json();
  assert.equal(gotoEnv.ok, true, JSON.stringify(gotoEnv));
  assert.equal(gotoEnv.result.url, url2);
  assert.equal(gotoEnv.effects.url, url2);
  assert.equal(gotoEnv.effects.page, "changed");

  // Old ref from before navigation must fail with browser_stale_ref!
  const staleAfterGoto = await (await call("click", { args: { ref: "e1" } })).json();
  assert.equal(staleAfterGoto.error.code, "browser_stale_ref");

  const backEnv = await (await call("back")).json();
  assert.equal(backEnv.ok, true);
  assert.equal(backEnv.result.url, url);
  assert.equal(backEnv.effects.url, url);
  const backAtStart = await (await call("back")).json();
  assert.equal(backAtStart.result.navigated, false);
  assert.equal(backAtStart.effects.page, "unchanged");

  const fwdEnv = await (await call("forward")).json();
  assert.equal(fwdEnv.ok, true);
  assert.equal(fwdEnv.result.url, url2);

  const reloadEnv = await (await call("reload")).json();
  assert.equal(reloadEnv.ok, true);

  // --- Multi-agent isolation & multi-tab ambiguity ---
  const page2 = fakePage("tab-2", "https://other.example/", "Other page");
  pages.set("tab-2", page2);
  bridge.grantTab(agentB, "tab-2");

  // Agent A cannot see tab-2; Agent B cannot see tab-1.
  assert.equal((await (await call("read", { page: "tab-2" })).json()).error.code, "browser_tab_not_found");
  assert.equal((await (await call("read", { agent: agentB, page: "tab-1" })).json()).error.code, "browser_tab_not_found");
  assert.equal((await (await call("read", { agent: agentB })).json()).result.title, "Other page");

  // Grant tab-2 to Agent A as well -> Agent A now has 2 tabs, so omitting --page is ambiguous.
  bridge.grantTab(agent, "tab-2");
  assert.equal((await (await call("tab list")).json()).result.tabs.length, 2);
  assert.equal((await (await call("read")).json()).error.code, "browser_target_ambiguous");
  assert.equal((await (await call("tab current")).json()).error.code, "browser_target_ambiguous");
  assert.equal((await (await call("read", { page: "tab-2" })).json()).result.title, "Other page");

  // Per-agent ref isolation on the same shared tab (`tab-2`):
  const snapA = await (await call("snapshot", { page: "tab-2", args: { interactive: true } })).json();
  const snapB = await (await call("snapshot", { agent: agentB, page: "tab-2", args: { interactive: true } })).json();
  const refA = snapA.result.nodes[0].ref;
  const refB = snapB.result.nodes[0].ref;
  assert.notEqual(refA, refB, "refs are monotonically increasing per page");
  // Agent A cannot use Agent B's ref, and Agent A's ref still works after Agent B took a snapshot!
  assert.equal((await (await call("locate", { page: "tab-2", args: { ref: refB } })).json()).error.code, "browser_stale_ref");
  assert.equal((await (await call("locate", { page: "tab-2", args: { ref: refA } })).json()).ok, true);
  assert.equal((await (await call("locate", { agent: agentB, page: "tab-2", args: { ref: refB } })).json()).ok, true);

  // Switch tab
  const sw = await (await call("tab switch", { page: "tab-2" })).json();
  assert.equal(sw.ok, true);
  assert.equal(activeTabId, "tab-2");

  // --- tab create / tab close ownership ---
  assert.equal((await (await call("tab create", { args: { url: "https://new.example/" } })).json()).error.code, "browser_not_shared");
  // Cannot close a user-owned tab
  assert.equal((await (await call("tab close", { page: "tab-1" })).json()).error.code, "browser_not_shared");

  bridge.setMayCreate(agent, true);
  const created = await (await call("tab create", { args: { url: "https://new.example/" } })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.result.owned, true);
  const createdId = created.result.page;
  assert.equal(created.effects.newTabs[0].page, createdId);
  const closed = await (await call("tab close", { page: createdId })).json();
  assert.equal(closed.ok, true);
  assert.equal(closed.result.closed, createdId);
  assert.equal(pages.has(createdId), false);
  bridge.setMayCreate(agent, false);

  // --- Per-page command queue (max 8) and revocation abort ---
  bridge.revokeTab("tab-2", agent);
  let releaseFirst;
  const originalExec = page1.executeJavaScriptInIsolatedWorld;
  let blockNext = true;
  page1.executeJavaScriptInIsolatedWorld = (...args) => {
    if (blockNext) {
      blockNext = false;
      return new Promise(resolve => { releaseFirst = () => resolve(originalExec(...args)); });
    }
    return originalExec(...args);
  };

  // Start 1 active + 8 queued writes -> 9th queued write fails immediately with browser_busy.
  const first = call("scroll", { args: { direction: "down", amount: 10 } });
  await new Promise(resolve => setImmediate(resolve));
  const queued = [];
  for (let i = 0; i < 8; i++) {
    queued.push(call("scroll", { args: { direction: "down", amount: 10 } }));
  }
  await new Promise(resolve => setImmediate(resolve));
  const overflow = await (await call("scroll", { args: { direction: "down", amount: 10 } })).json();
  assert.equal(overflow.error.code, "browser_busy");

  // Revoking access rejects all 8 queued commands immediately with browser_share_revoked,
  // and the in-flight first command fails with browser_share_revoked on its next check!
  bridge.revokeTab("tab-1", agent);
  const queuedResults = await Promise.all(queued.map(p => p.then(r => r.json())));
  for (const res of queuedResults) {
    assert.equal(res.error.code, "browser_share_revoked", JSON.stringify(res));
  }
  releaseFirst();
  const firstResult = await (await first).json();
  assert.equal(firstResult.error.code, "browser_share_revoked", JSON.stringify(firstResult));
  page1.executeJavaScriptInIsolatedWorld = originalExec;

  // --- Legacy endpoint still works against the grant store ---
  bridge.grantTab(agent, "tab-1");
  const legacyRead = await (await legacy(agent, { action: "read" })).json();
  assert.match(legacyRead.text, /Visible fixture text/);
  bridge.revokeTab("tab-1");
  assert.equal((await legacy(agent, { action: "read" })).status, 403);
  assert.equal(JSON.parse(await readFile(descriptor, "utf8")).token, bridge.token, "unsharing keeps the descriptor");
} finally {
  await bridge.close();
}

await assert.rejects(readFile(descriptor), { code: "ENOENT" });

// A descriptor written by a newer bridge survives an older bridge's shutdown.
const second = await startAgentBrowser(() => null, stateDir, () => true);
await writeFile(descriptor, JSON.stringify({ protocol: 1, port: 1, token: "someone-else", pid: process.pid }));
await second.close();
assert.equal(JSON.parse(await readFile(descriptor, "utf8")).token, "someone-else");
await rm(stateDir, { recursive: true, force: true });
console.log("agent-browser-bridge: ok");
