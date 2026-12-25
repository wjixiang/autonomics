// Agent browser bridge protocol v1, driven without Electron: the bridge only
// needs a page-shaped object, so the transport checks, the share gate, the
// descriptor lifecycle and the read commands are covered here. Real rendering
// (accessibility tree against Chromium, reference expiry) is covered by
// electron-browser.mjs.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const { startAgentBrowser } = require("../electron/agent-browser/index.cjs");

const stateDir = await mkdtemp(join(tmpdir(), "autonomics-agent-bridge-"));
const descriptor = join(stateDir, "electron-browser.json");
const agent = "acp:37e0a1c9-1aa5-42d3-910e-43950542890e";
const url = "https://example.com/page";

// A page as the bridge sees it. `read` runs the bridge's own page script
// against a minimal DOM; `snapshot` answers CDP with a canned AX tree.
function fakePage(id = "tab-1") {
  const page = new EventEmitter();
  let url_ = url;
  const state = { loading: false, destroyed: false, title: "Example page" };
  page.executeJavaScriptInIsolatedWorld = async (_world, [{ code }], _gesture) => vm.runInNewContext(code, {
    document: { querySelectorAll: () => [], title: state.title, body: { innerText: "Visible fixture text" } },
    location: { href: url_ },
    window: {},
  });
  page.debugger = {
    attached: false,
    attach() { this.attached = true; },
    detach() { this.attached = false; },
    isAttached() { return this.attached; },
    async sendCommand(method) {
      assert.equal(method, "Accessibility.getFullAXTree");
      return { nodes: [
        { nodeId: "a", role: { value: "heading" }, name: { value: "Example" }, properties: [{ name: "level", value: { value: 1 } }], childIds: ["b", "c"] },
        { nodeId: "b", parentId: "a", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 11 },
        { nodeId: "c", parentId: "a", role: { value: "button" }, name: { value: "Off" }, backendDOMNodeId: 12, properties: [{ name: "disabled", value: { value: true } }] },
      ] };
    },
  };
  page.getURL = () => url_;
  page.getTitle = () => state.title;
  page.isLoadingMainFrame = () => state.loading;
  page.isDestroyed = () => state.destroyed;
  page.id = id;
  page.set = (key, value) => { if (key === "url") url_ = value; else state[key] = value; };
  return page;
}

const pages = new Map();
const bridge = await startAgentBrowser(tabId => pages.get(tabId) ?? null, stateDir, address => /^https?:/.test(address));

let port;
const call = (command, options = {}) => {
  const body = { agent, command, ...options };
  const headers = { Authorization: `Bearer ${bridge.token ?? ""}`, "Content-Type": "application/json", ...options.headers };
  delete body.headers;
  return fetch(`http://127.0.0.1:${port}/v1/command`, { method: "POST", headers, body: JSON.stringify(body) });
};

try {
  ({ port } = JSON.parse(await readFile(descriptor, "utf8")));
  const saved = JSON.parse(await readFile(descriptor, "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), ["pid", "port", "protocol", "token"]);
  assert.equal(saved.protocol, 1);
  assert.equal(saved.pid, process.pid);
  assert.equal(saved.port, bridge.port);
  assert.match(saved.token, /^[0-9a-f]{64}$/);
  if (process.platform !== "win32") assert.equal((await stat(descriptor)).mode & 0o777, 0o600);
  bridge.token = saved.token;

  // Transport gate: token, Host, Origin and method are checked before anything else.
  const denied = async options => {
    const response = await call("status", options);
    assert.equal(response.status, 403, await response.clone().text());
    assert.equal((await response.json()).error.code, "bridge_unavailable");
  };
  await denied({ headers: { Authorization: "Bearer incorrect" } });
  await denied({ headers: { Origin: "https://evil.example" } });
  await denied({ headers: { Origin: "null" } });
  // fetch() will not send a forged Host, so DNS-rebinding style requests go
  // out through a raw socket: same path, same token, different authority.
  for (const host of ["evil.example:1", `localhost:${port}`, `127.0.0.1:${port + 1}`]) {
    const status = await new Promise((resolve, reject) => {
      const request = httpRequest(`http://127.0.0.1:${port}/v1/command`, {
        method: "POST", headers: { Host: host, Authorization: `Bearer ${bridge.token}` },
      }, response => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      request.on("error", reject);
      request.end(JSON.stringify({ agent, command: "status" }));
    });
    assert.equal(status, 403, `Host: ${host}`);
  }
  const wrongPath = await fetch(`http://127.0.0.1:${port}/v1/commands`, {
    method: "POST", headers: { Authorization: `Bearer ${bridge.token}` }, body: "{}",
  });
  assert.equal(wrongPath.status, 403);
  const get = await fetch(`http://127.0.0.1:${port}/v1/command`, { headers: { Authorization: `Bearer ${bridge.token}` } });
  assert.equal(get.status, 403);
  const oversized = await call("status", { args: { pad: "x".repeat(70000) } });
  assert.equal(oversized.status, 413);
  const notJson = await fetch(`http://127.0.0.1:${port}/v1/command`, {
    method: "POST", headers: { Authorization: `Bearer ${bridge.token}` }, body: "[1]",
  });
  assert.equal(notJson.status, 200);
  assert.equal((await notJson.json()).error.code, "invalid_argument");

  // Nothing shared: every command, `status` included, is refused with the
  // same code, so an agent learns that it must ask for a share.
  let response = await call("status");
  assert.equal(response.status, 200);
  let envelope = await response.json();
  assert.deepEqual(envelope, {
    ok: false,
    error: {
      code: "browser_not_shared",
      message: "No browser tab is shared with this agent.",
      nextSteps: ["Ask the user to share a browser tab with this agent from the workbench."],
    },
  });
  for (const command of ["tab list", "tab current", "snapshot", "read"]) {
    envelope = await (await call(command)).json();
    assert.equal(envelope.ok, false, command);
    assert.equal(envelope.error.code, "browser_not_shared", command);
  }
  envelope = await (await call("status", { agent: "/root/someone-else" })).json();
  assert.equal(envelope.error.code, "browser_not_shared");
  // The legacy endpoint keeps its own shape and rules.
  const legacy = () => fetch(`http://127.0.0.1:${port}/current-page`, {
    method: "POST", headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ agent, input: { action: "read" } }),
  });
  assert.equal((await legacy()).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/current-page`, {
    method: "POST", headers: { Authorization: `Bearer ${bridge.token}`, Origin: "https://evil.example" }, body: "{}",
  })).status, 403);

  // Shared with a tab that does not exist yet.
  await bridge.share(agent, "tab-1");
  envelope = await (await call("read")).json();
  assert.equal(envelope.error.code, "browser_no_tab");
  envelope = await (await call("status")).json();
  assert.deepEqual(envelope.result, { protocol: 1, agent, granted: false, tabs: [], commands: ["status", "tab list", "tab current", "snapshot", "read"] });
  await assert.rejects(bridge.share("not-an-agent", "tab-1"), /Select an agent/);
  await assert.rejects(bridge.share(agent, null), /Select a browser tab/);

  const page = fakePage();
  pages.set("tab-1", page);
  envelope = await (await call("status")).json();
  assert.deepEqual(envelope.result.tabs, [{ page: "tab-1", url, title: "Example page", loading: false }]);
  assert.equal(envelope.result.granted, true);
  for (const command of ["tab list", "tab current"]) {
    envelope = await (await call(command)).json();
    assert.deepEqual(envelope.result, { tabs: [{ page: "tab-1", url, title: "Example page", loading: false }] });
  }

  // Argument validation happens before the page is touched.
  const rejected = async (command, options, message) => {
    const envelope = await (await call(command, options)).json();
    assert.equal(envelope.ok, false, JSON.stringify(envelope));
    assert.equal(envelope.error.code, "invalid_argument", JSON.stringify(envelope));
    if (message) assert.match(envelope.error.message, message);
  };
  await rejected("click", { args: { ref: "e1" } }, /Unknown command/);
  await rejected("snapshot", { args: { interactive: "yes" } }, /interactive/);
  await rejected("read", { args: { selector: "a" } }, /unknown argument/);
  await rejected("status", { args: { extra: 1 } }, /unknown argument/);
  await rejected("read", { page: 42 }, /tab id/);
  await rejected("read", { timeoutMs: 0 }, /timeoutMs/);
  await rejected("read", { expectUrl: "" }, /expectUrl/);
  envelope = await (await call("read", { page: "tab-other" })).json();
  assert.equal(envelope.error.code, "browser_tab_not_found");

  envelope = await (await call("read")).json();
  const { revision, ...rest } = envelope.result ?? {};
  assert.deepEqual(envelope.ok ? rest : envelope, {
    url, title: "Example page", text: "Visible fixture text", page: "tab-1", framesIncluded: false,
  });
  // The revision counts grants and navigations; it only has to be stable
  // while the document is and change when it is not.
  const beforeNavigation = revision;
  assert.ok(Number.isInteger(beforeNavigation) && beforeNavigation > 0);
  assert.equal((await (await call("read", { page: "tab-1" })).json()).ok, true);
  assert.equal((await (await call("read", { expectUrl: "example.com/pa" })).json()).ok, true);
  envelope = await (await call("read", { expectUrl: "other.example" })).json();
  assert.equal(envelope.error.code, "browser_url_mismatch");
  assert.match(envelope.error.message, /other\.example/);

  envelope = await (await call("snapshot")).json();
  assert.deepEqual(envelope.result.nodes, [
    { parent: null, role: "heading", name: "Example", level: 1 },
    { parent: 0, role: "button", name: "Go", ref: "e1" },
    { parent: 0, role: "button", name: "Off", disabled: true },
  ]);
  assert.equal(envelope.result.truncated, false);
  assert.equal(envelope.result.revision, beforeNavigation);
  assert.equal(page.debugger.attached, false, "the debugger is released after each command");
  envelope = await (await call("snapshot", { args: { interactive: true } })).json();
  // References are never reused, so a stale ref cannot hit a new node.
  assert.deepEqual(envelope.result.nodes, [{ role: "button", name: "Go", ref: "e2" }]);

  // Loading, navigation away from a web page, closing and unsharing.
  page.set("loading", true);
  assert.equal((await (await call("read")).json()).error.code, "browser_page_loading");
  assert.equal((await (await call("snapshot")).json()).error.code, "browser_page_loading");
  assert.equal((await (await call("tab list")).json()).result.tabs[0].loading, true);
  page.set("loading", false);
  page.set("url", "about:blank");
  assert.equal((await (await call("read")).json()).error.code, "browser_no_tab");
  assert.equal((await (await call("tab list")).json()).result.tabs[0].url, "", "non-web URLs are not disclosed");
  page.set("url", url);
  page.emit("did-start-navigation", { isMainFrame: true });
  assert.equal((await (await call("read")).json()).result.revision, beforeNavigation + 1);
  page.set("destroyed", true);
  assert.equal((await (await call("read")).json()).error.code, "browser_no_tab");
  page.set("destroyed", false);

  // The legacy endpoint shares the same single-tab grant.
  let legacyRead = await (await legacy()).json();
  assert.equal(legacyRead.title, "Example page");
  assert.match(legacyRead.text, /Visible fixture text/);
  assert.deepEqual(legacyRead.elements, []);

  await bridge.share(null);
  assert.equal((await legacy()).status, 403);
  assert.equal((await (await call("read")).json()).error.code, "browser_not_shared");
  assert.equal(JSON.parse(await readFile(descriptor, "utf8")).token, bridge.token, "unsharing keeps the descriptor");

  // A busy bridge refuses instead of queueing (one command at a time).
  pages.set("tab-1", page);
  await bridge.share(agent, "tab-1");
  const original = page.executeJavaScriptInIsolatedWorld;
  let release;
  page.executeJavaScriptInIsolatedWorld = (...args) => new Promise(resolve => { release = () => resolve(original(...args)); });
  const held = call("read");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await (await call("read")).json()).error.code, "browser_busy");
  assert.equal((await legacy()).status, 409);
  release();
  assert.equal((await (await held).json()).ok, true);
  page.executeJavaScriptInIsolatedWorld = original;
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
