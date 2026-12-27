// Agent browser bridge protocol v1 tests (M0 + M1 + M2), driven without Electron.
// Covers transport checks, multi-tab/multi-agent grant table, per-agent ref
// isolation, per-page queueing, revocation abort, tab lifecycle, navigation,
// CDP trusted input + occlusion + user_busy, dialog handling, console capture,
// wait, screenshot, snapshot options, effects, and legacy /current-page.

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
    className: opts.className ?? "",
    type: opts.type ?? "text",
    value: opts.value ?? "",
    readOnly: Boolean(opts.readOnly),
    disabled: Boolean(opts.disabled),
    checked: Boolean(opts.checked),
    isContentEditable: Boolean(opts.contentEditable),
    options: opts.options ?? [],
    innerText: opts.label ?? "",
    isConnected: true,
    ownerDocument: null,
    clickedCount: 0,
    rect: opts.rect ?? { left: 10, top: 20, width: 80, height: 30 },
    contains(other) { return other === this; },
    getAttribute(name) {
      if (name === "aria-label") return opts.label ?? null;
      if (name === "name") return opts.name ?? null;
      if (name === "placeholder") return opts.placeholder ?? null;
      if (name === "role") return opts.role ?? null;
      if (name === "aria-disabled") return opts.ariaDisabled ?? null;
      if (name === "aria-checked") return opts.ariaChecked ?? null;
      if (name === "href") return opts.href ?? null;
      return null;
    },
    getClientRects() { return opts.hidden ? [] : [this.rect]; },
    getBoundingClientRect() { return this.rect; },
    matches(selector) { return selector === ":disabled" ? Boolean(this.disabled) : false; },
    scrollIntoView() {},
    focus() {},
    select() {},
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
    backgroundThrottling: true,
    history: [{ url: initialUrl, title: initialTitle }],
    historyIndex: 0,
    focusedElement: null,
    cdpEvents: [],
    dialogsHandled: [],
  };

  class FakeHTMLElement {}
  class FakeHTMLInputElement extends FakeHTMLElement {}
  class FakeHTMLTextAreaElement extends FakeHTMLElement {}
  class FakeHTMLLabelElement extends FakeHTMLElement {}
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

  const btn = Object.assign(new FakeHTMLElement(), fakeElement("button", { id: "go", label: "Go", rect: { left: 10, top: 20, width: 80, height: 30 } }));
  const off = Object.assign(new FakeHTMLElement(), fakeElement("button", { id: "off", label: "Off", disabled: true, rect: { left: 10, top: 60, width: 80, height: 30 } }));
  const covered = Object.assign(new FakeHTMLElement(), fakeElement("button", { id: "covered", label: "Covered", rect: { left: 200, top: 20, width: 80, height: 30 } }));
  const blocker = Object.assign(new FakeHTMLElement(), fakeElement("div", { id: "overlay", className: "modal mask", rect: { left: 200, top: 20, width: 80, height: 30 } }));
  const input = Object.assign(new FakeHTMLInputElement(), fakeElement("input", { id: "note", label: "Note", type: "text", rect: { left: 10, top: 100, width: 120, height: 24 } }));
  input.value = "";
  const check = Object.assign(new FakeHTMLInputElement(), fakeElement("input", { id: "agree", label: "Agree", type: "checkbox", checked: false, rect: { left: 10, top: 140, width: 20, height: 20 } }));
  const select = Object.assign(new FakeHTMLElement(), fakeElement("select", {
    id: "color", label: "Color", value: "red",
    options: [{ value: "red", disabled: false }, { value: "blue", disabled: false }],
    rect: { left: 10, top: 180, width: 100, height: 24 },
  }));
  const link = Object.assign(new FakeHTMLElement(), fakeElement("a", { id: "docs", label: "Docs", href: "https://example.com/docs", rect: { left: 10, top: 220, width: 80, height: 20 } }));

  btn.focus = () => { state.focusedElement = btn; };
  input.focus = () => { state.focusedElement = input; };
  check.focus = () => { state.focusedElement = check; };

  const elementsByBackendId = new Map([
    [11, btn], [12, off], [13, input], [14, covered], [15, blocker], [16, check], [17, select], [18, link],
  ]);
  const elementsBySelector = new Map([
    ["#go", btn], ["#off", off], ["#note", input], ["#covered", covered], ["#overlay", blocker], ["#agree", check], ["#color", select], ["#docs", link],
  ]);
  const nodeIdToBackend = new Map([
    [101, 11], [102, 12], [103, 13], [104, 14], [105, 15], [106, 16], [107, 17], [108, 18],
  ]);
  const selectorToNodeId = new Map([
    ["#go", 101], ["#off", 102], ["#note", 103], ["#covered", 104], ["#overlay", 105], ["#agree", 106], ["#color", 107], ["#docs", 108],
  ]);

  const doc = {
    get title() { return state.title; },
    body: { get innerText() { return state.bodyText ?? `Visible fixture text (${state.title})`; } },
    documentElement: { scrollHeight: 2000 },
    querySelectorAll() { return [btn, input, check, select, link]; },
    querySelector(sel) { return elementsBySelector.get(sel) ?? (state.extraSelectors?.has(sel) ? btn : null); },
  };
  for (const el of elementsByBackendId.values()) el.ownerDocument = doc;

  const sandboxGlobals = {
    document: doc,
    location: { get href() { return state.url; } },
    window: {
      get scrollY() { return state.scrollY; },
      innerWidth: 800,
      innerHeight: 600,
      scrollBy(_x, dy) { state.scrollY += dy; },
    },
    HTMLElement: FakeHTMLElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    HTMLLabelElement: FakeHTMLLabelElement,
    InputEvent: class InputEvent { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    Event: class Event { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    CSS: { escape: value => value },
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
  };

  page.elements = { btn, off, input, covered, blocker, check, select, link };
  page.state = state;
  page.setBackgroundThrottling = value => { state.backgroundThrottling = value; };

  page.executeJavaScriptInIsolatedWorld = async (_world, [{ code }], _gesture) =>
    vm.runInNewContext(code, sandboxGlobals);

  const dbg = new EventEmitter();
  dbg.attached = false;
  dbg.attach = () => { dbg.attached = true; };
  dbg.detach = () => { dbg.attached = false; dbg.emit("detach", {}, "target_closed"); };
  dbg.isAttached = () => dbg.attached;
  dbg.sendCommand = async (method, params = {}) => {
    state.cdpEvents.push({ method, params });
    if (method === "Page.enable" || method === "Runtime.enable" || method === "DOM.scrollIntoViewIfNeeded") {
      return {};
    }
    if (method === "Accessibility.getFullAXTree") {
      return {
        nodes: [
          { nodeId: "a", role: { value: "heading" }, name: { value: state.title }, properties: [{ name: "level", value: { value: 1 } }], childIds: ["b", "c", "d", "e", "f", "g", "h"] },
          { nodeId: "b", parentId: "a", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 11 },
          { nodeId: "c", parentId: "a", role: { value: "button" }, name: { value: "Off" }, backendDOMNodeId: 12, properties: [{ name: "disabled", value: { value: true } }] },
          { nodeId: "d", parentId: "a", role: { value: "textbox" }, name: { value: "Note" }, backendDOMNodeId: 13 },
          { nodeId: "e", parentId: "a", role: { value: "button" }, name: { value: "Covered" }, backendDOMNodeId: 14 },
          { nodeId: "f", parentId: "a", role: { value: "checkbox" }, name: { value: "Agree" }, backendDOMNodeId: 16, properties: [{ name: "checked", value: { value: check.checked } }] },
          { nodeId: "g", parentId: "a", role: { value: "combobox" }, name: { value: "Color" }, backendDOMNodeId: 17 },
          { nodeId: "h", parentId: "a", role: { value: "link" }, name: { value: "Docs" }, backendDOMNodeId: 18 },
        ],
      };
    }
    if (method === "Accessibility.getPartialAXTree") {
      const targetEl = elementsByBackendId.get(params.backendNodeId);
      return {
        nodes: targetEl
          ? [{ nodeId: "p1", role: { value: "button" }, name: { value: targetEl.innerText || "Target" }, backendDOMNodeId: params.backendNodeId }]
          : [],
      };
    }
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
    if (method === "DOM.querySelector") return { nodeId: selectorToNodeId.get(params.selector) ?? 0 };
    if (method === "DOM.describeNode") {
      const backendNodeId = params.backendNodeId ?? nodeIdToBackend.get(params.nodeId);
      const el = elementsByBackendId.get(backendNodeId);
      const attributes = el?.getAttribute("href") ? ["href", el.getAttribute("href")] : [];
      return { node: { backendNodeId, attributes } };
    }
    if (method === "DOM.getContentQuads") {
      const el = elementsByBackendId.get(params.backendNodeId);
      if (!el) return { quads: [] };
      const r = el.rect;
      return { quads: [[r.left, r.top, r.left + r.width, r.top, r.left + r.width, r.top + r.height, r.left, r.top + r.height]] };
    }
    if (method === "DOM.getNodeForLocation") {
      // Simulate `#overlay` occluding `#covered` around (240, 35).
      if (params.x >= 200 && params.x <= 280 && params.y >= 20 && params.y <= 50) {
        return { backendNodeId: 15 };
      }
      for (const [bid, el] of elementsByBackendId.entries()) {
        const r = el.rect;
        if (params.x >= r.left && params.x <= r.left + r.width && params.y >= r.top && params.y <= r.top + r.height) {
          return { backendNodeId: bid };
        }
      }
      return {};
    }
    if (method === "DOM.focus") {
      const el = elementsByBackendId.get(params.backendNodeId);
      if (el) state.focusedElement = el;
      return {};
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
      const args = (params.arguments ?? []).map(arg => {
        if (arg.objectId) return elementsByBackendId.get(Number(arg.objectId.replace("obj-", "")));
        return arg.value;
      });
      try {
        const value = fn.apply(el, args);
        return { result: { value } };
      } catch (error) {
        return { exceptionDetails: { exception: { description: error.message } } };
      }
    }
    if (method === "Input.dispatchMouseEvent") {
      if (params.type === "mouseReleased") {
        // Trigger hit element click (checkbox toggles checked state).
        for (const [bid, el] of elementsByBackendId.entries()) {
          if (bid === 15) continue;
          const r = el.rect;
          if (params.x >= r.left && params.x <= r.left + r.width && params.y >= r.top && params.y <= r.top + r.height) {
            if (el === check) check.checked = !check.checked;
            el.click();
            break;
          }
        }
      } else if (params.type === "mouseWheel") {
        state.scrollY += params.deltaY;
      }
      return {};
    }
    if (method === "Input.dispatchKeyEvent") {
      if (params.type === "keyDown" && state.focusedElement === input) {
        if (params.key === "Backspace") input.value = "";
        else if (params.text && params.text !== "\r") input.value += params.text;
      }
      return {};
    }
    if (method === "Input.insertText") {
      if (state.focusedElement === input) input.value += params.text;
      return {};
    }
    if (method === "Page.handleJavaScriptDialog") {
      state.dialogsHandled.push(params);
      dbg.emit("message", {}, "Page.javascriptDialogClosed", { result: params.accept });
      return {};
    }
    if (method === "Page.captureScreenshot") {
      return { data: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-png")]).toString("base64") };
    }
    throw new Error(`Unexpected CDP method: ${method}`);
  };
  page.debugger = dbg;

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
let userTypingTab = null;
const popupListeners = new Set();
const downloadListeners = new Set();

const host = {
  getPage: tabId => pages.get(tabId) ?? null,
  isActive: tabId => tabId === activeTabId,
  allowedPage: address => /^https?:/.test(address),
  isUserTyping: tabId => userTypingTab === tabId,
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
  onDownloadBlocked: listener => {
    downloadListeners.add(listener);
    return () => downloadListeners.delete(listener);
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
  assert.equal((await call("status", { args: { pad: "x".repeat(70000) } })).status, 413);

  // --- Unshared gate ---
  assert.equal((await (await call("status")).json()).error.code, "browser_not_shared");
  const legacy = (caller = agent, input = { action: "read" }) => fetch(`http://127.0.0.1:${port}/current-page`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ agent: caller, input }),
  });
  assert.equal((await legacy()).status, 403);

  // --- Live tab: snapshot options (--urls, --selector, --depth) & persistent debugger ---
  await bridge.share(agent, "tab-1");
  const page1 = fakePage("tab-1", url, "Example page");
  pages.set("tab-1", page1);

  const snapWithUrls = await (await call("snapshot", { args: { interactive: true, urls: true } })).json();
  assert.equal(snapWithUrls.ok, true, JSON.stringify(snapWithUrls));
  const linkNode = snapWithUrls.result.nodes.find(n => n.role === "link");
  assert.equal(linkNode.url, "https://example.com/docs");
  assert.equal(page1.debugger.attached, true, "persistent debugger stays attached while granted");
  assert.equal(page1.state.backgroundThrottling, false, "background throttling disabled while attached");

  const partialSnap = await (await call("snapshot", { args: { selector: "#go" } })).json();
  assert.equal(partialSnap.ok, true, JSON.stringify(partialSnap));
  assert.equal(partialSnap.result.nodes.length, 1);

  const depthSnap = await (await call("snapshot", { args: { depth: 1 } })).json();
  assert.equal(depthSnap.ok, true);

  // Refresh refs for interaction tests.
  const snap1 = await (await call("snapshot", { args: { interactive: true } })).json();
  const refOf = name => snap1.result.nodes.find(n => n.name === name).ref;

  // --- CDP Click, Dblclick, Occlusion, Fill, Type, Press, Select, Check/Uncheck, Hover, Focus, Scroll ---
  page1.elements.btn.click = () => {
    page1.elements.btn.clickedCount++;
    for (const listener of popupListeners) {
      listener({ sourceTabId: "tab-1", tabId: "popup-1", url: "https://example.com/popup" });
    }
    for (const listener of downloadListeners) {
      listener({ tabId: "tab-1", url: "https://example.com/file.zip", filename: "file.zip" });
    }
    page1.debugger.emit("message", {}, "Runtime.consoleAPICalled", {
      type: "error",
      args: [{ type: "string", value: "boom on click" }],
    });
  };
  const clickEnv = await (await call("click", { args: { ref: `@${refOf("Go")}` } })).json();
  assert.equal(clickEnv.ok, true, JSON.stringify(clickEnv));
  assert.equal(page1.elements.btn.clickedCount, 1);
  assert.deepEqual(clickEnv.effects.newTabs, [{ page: "popup-1", url: "https://example.com/popup" }]);
  assert.deepEqual(clickEnv.effects.downloadsBlocked, [{ url: "https://example.com/file.zip", filename: "file.zip" }]);
  assert.deepEqual(clickEnv.effects.consoleErrors, ["boom on click"]);

  // Occluded button rejected with occluding element description
  const occludedEnv = await (await call("click", { args: { ref: refOf("Covered") } })).json();
  assert.equal(occludedEnv.error.code, "browser_element_not_interactable");
  assert.match(occludedEnv.error.message, /occluded by <div#overlay/i);

  // Double click
  page1.elements.btn.click = () => { page1.elements.btn.clickedCount++; };
  const dblEnv = await (await call("dblclick", { args: { selector: "#go" } })).json();
  assert.equal(dblEnv.ok, true, JSON.stringify(dblEnv));
  assert.equal(page1.elements.btn.clickedCount, 3); // 1 + 2 releases

  // User typing gate (`browser_user_busy`) blocks keyboard commands but not click/read
  userTypingTab = "tab-1";
  assert.equal((await (await call("fill", { args: { ref: refOf("Note"), value: "blocked" } })).json()).error.code, "browser_user_busy");
  assert.equal((await (await call("type", { args: { input: "hi" } })).json()).error.code, "browser_user_busy");
  assert.equal((await (await call("press", { args: { key: "Enter" } })).json()).error.code, "browser_user_busy");
  assert.equal((await (await call("focus", { args: { ref: refOf("Note") } })).json()).error.code, "browser_user_busy");
  assert.equal((await (await call("read")).json()).ok, true);
  userTypingTab = null;

  // Fill + Type + Press
  const fillEnv = await (await call("fill", { args: { ref: refOf("Note"), value: "hello" } })).json();
  assert.equal(fillEnv.ok, true, JSON.stringify(fillEnv));
  assert.equal(page1.elements.input.value, "hello");
  const typeEnv = await (await call("type", { args: { input: " world" } })).json();
  assert.equal(typeEnv.ok, true);
  assert.equal(page1.elements.input.value, "hello world");
  const pressEnv = await (await call("press", { args: { key: "Control+a" } })).json();
  assert.equal(pressEnv.ok, true);

  // Select, Check/Uncheck, Hover, Focus, ScrollIntoView, Scroll
  const selEnv = await (await call("select", { args: { ref: refOf("Color"), value: "blue" } })).json();
  assert.equal(selEnv.ok, true, JSON.stringify(selEnv));
  assert.equal(page1.elements.select.value, "blue");
  const badSel = await (await call("select", { args: { ref: refOf("Color"), value: "green" } })).json();
  assert.equal(badSel.error.code, "browser_element_not_interactable");

  const chk1 = await (await call("check", { args: { ref: refOf("Agree") } })).json();
  assert.equal(chk1.ok, true);
  assert.equal(page1.elements.check.checked, true);
  const chkAgain = await (await call("check", { args: { ref: refOf("Agree") } })).json();
  assert.equal(chkAgain.result.changed, false);
  const unchk = await (await call("uncheck", { args: { ref: refOf("Agree") } })).json();
  assert.equal(unchk.ok, true);
  assert.equal(page1.elements.check.checked, false);

  assert.equal((await (await call("hover", { args: { ref: refOf("Go") } })).json()).ok, true);
  assert.equal((await (await call("focus", { args: { ref: refOf("Note") } })).json()).ok, true);
  assert.equal((await (await call("scrollintoview", { args: { ref: refOf("Go") } })).json()).ok, true);
  assert.equal((await (await call("scroll", { args: { direction: "down", amount: 250 } })).json()).ok, true);
  assert.equal(page1.state.scrollY, 250);

  // --- Console command ---
  const consoleEnv = await (await call("console", { args: { limit: 10 } })).json();
  assert.equal(consoleEnv.ok, true);
  assert.ok(consoleEnv.result.entries.some(e => e.level === "error" && e.text.includes("boom on click")));

  // --- Dialog opening, blocking other commands, and dialog accept/dismiss ---
  page1.debugger.emit("message", {}, "Page.javascriptDialogOpening", {
    type: "prompt", message: "Your name?", defaultPrompt: "anon", url,
  });
  assert.equal((await (await call("read")).json()).error.code, "browser_dialog_open");
  assert.equal((await (await call("click", { args: { selector: "#go" } })).json()).error.code, "browser_dialog_open");
  const accepted = await (await call("dialog accept", { args: { text: "Alice" } })).json();
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.deepEqual(page1.state.dialogsHandled.at(-1), { accept: true, promptText: "Alice" });
  // Page is unblocked again!
  assert.equal((await (await call("read")).json()).ok, true);
  // Calling dialog dismiss with no open dialog returns invalid_argument
  assert.equal((await (await call("dialog dismiss")).json()).error.code, "invalid_argument");

  // --- Wait command ---
  setTimeout(() => {
    page1.state.bodyText = "Visible fixture text + Async Done";
    page1.state.extraSelectors = new Set(["#ready-banner"]);
  }, 80);
  const waited = await (await call("wait", { args: { text: "Async Done", selector: "#ready-banner" }, timeoutMs: 2000 })).json();
  assert.equal(waited.ok, true, JSON.stringify(waited));
  const waitTimeout = await (await call("wait", { args: { text: "Never Appears" }, timeoutMs: 150 })).json();
  assert.equal(waitTimeout.error.code, "browser_page_loading");

  // --- Screenshot command ---
  const shot = await (await call("screenshot")).json();
  assert.equal(shot.ok, true, JSON.stringify(shot));
  assert.equal(shot.result.mimeType, "image/png");
  assert.ok(Buffer.from(shot.result.dataBase64, "base64").subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));

  // --- Navigation & stale ref ---
  const gotoEnv = await (await call("goto", { args: { url: url2 } })).json();
  assert.equal(gotoEnv.ok, true);
  assert.equal(gotoEnv.effects.url, url2);
  assert.equal((await (await call("click", { args: { ref: refOf("Go") } })).json()).error.code, "browser_stale_ref");
  assert.equal((await (await call("back")).json()).result.url, url);
  assert.equal((await (await call("forward")).json()).result.url, url2);
  assert.equal((await (await call("reload")).json()).ok, true);

  // --- Multi-agent isolation, ambiguity, tab create/close ---
  const page2 = fakePage("tab-2", "https://other.example/", "Other page");
  pages.set("tab-2", page2);
  bridge.grantTab(agentB, "tab-2");
  assert.equal((await (await call("read", { page: "tab-2" })).json()).error.code, "browser_tab_not_found");
  bridge.grantTab(agent, "tab-2");
  assert.equal((await (await call("read")).json()).error.code, "browser_target_ambiguous");
  assert.equal((await (await call("tab switch", { page: "tab-2" })).json()).ok, true);
  assert.equal(activeTabId, "tab-2");
  bridge.setMayCreate(agent, true);
  const created = await (await call("tab create", { args: { url: "https://new.example/" } })).json();
  assert.equal(created.ok, true);
  assert.equal((await (await call("tab close", { page: created.result.page })).json()).ok, true);
  bridge.setMayCreate(agent, false);

  // --- Revocation detaches persistent debugger & cancels queued commands ---
  bridge.revokeTab("tab-2", agent);
  let releaseFirst;
  const originalSend = page1.debugger.sendCommand;
  let blockNext = true;
  page1.debugger.sendCommand = (...args) => {
    if (blockNext && args[0] === "Input.dispatchMouseEvent") {
      blockNext = false;
      return new Promise(resolve => { releaseFirst = () => resolve(originalSend(...args)); });
    }
    return originalSend(...args);
  };
  const first = call("scroll", { args: { direction: "down", amount: 10 } });
  await new Promise(resolve => setTimeout(resolve, 20));
  const queued = [];
  for (let i = 0; i < 8; i++) queued.push(call("scroll", { args: { direction: "down", amount: 10 } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await (await call("scroll", { args: { direction: "down", amount: 10 } })).json()).error.code, "browser_busy");

  bridge.revokeTab("tab-1", agent);
  assert.equal(page1.debugger.attached, false, "revoking all grants detaches the persistent debugger");
  assert.equal(page1.state.backgroundThrottling, true, "background throttling restored on detach");
  for (const res of await Promise.all(queued.map(p => p.then(r => r.json())))) {
    assert.equal(res.error.code, "browser_share_revoked");
  }
  releaseFirst();
  assert.equal((await (await first).json()).error.code, "browser_share_revoked");
  page1.debugger.sendCommand = originalSend;
} finally {
  await bridge.close();
}

await assert.rejects(readFile(descriptor), { code: "ENOENT" });
await rm(stateDir, { recursive: true, force: true });
console.log("agent-browser-bridge: ok");
