import { chromium } from "playwright";
import { createServer } from "vite";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

const origin = "http://127.0.0.1:1487";
const server = await createServer({ server: { host: "127.0.0.1", port: 1487, strictPort: true } });
let browser;
try {
  await server.listen();
  const executablePath = process.env.PDF_TEST_CHROMIUM || ["/usr/bin/chromium", "/opt/google/chrome/chrome"].find(existsSync);
  browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const pin = { id: "local", version: "v1" };
  const state = { installed: false, install_allowed: false, worker_available: true };
  const writes = [];
  await page.route(origin + "/", r => r.fulfill({ contentType: "text/html", body: '<html lang="en"><body></body></html>' }));
  await page.route("**/api/v1/embedding/**", async r => {
    const req = r.request();
    const path = new URL(req.url()).pathname.split("/embedding/")[1];
    if (req.method() === "POST") {
      writes.push([path, req.postDataJSON()]);
      if (path === "installations") {
        state.job = { job_id: "job", phase: "downloading", bytes: 1, total: 2, error: null };
      } else if (path === "profiles/local/probe") {
        state.pid = 42;
        state.batches = 1;
        return r.fulfill({ json: { elapsed_ms: 123 } });
      } else if (path === "runtime/unload") {
        state.pid = null;
      }
    } else if (req.method() === "DELETE") {
      writes.push(["DELETE:" + path, req.postDataJSON()]);
      state.installed = false;
      state.pid = null;
      state.job = null;
    }
    return r.fulfill({ json: path === "catalog" ? { builtin_default: pin } : state });
  });
  await page.goto(origin);
  await page.evaluate(async () => {
    await import("/src/app.css");
    const { default: refresh } = await import("/@react-refresh");
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => v => v;
    window.__vite_plugin_react_preamble_installed__ = true;
    (await import("/tests/managed-embedding-mount.tsx")).mount();
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const install = button("Install model");
  await page.getByText(/New installs are paused/).waitFor();
  await install.waitFor();
  assert(await install.isDisabled());
  assert.deepEqual(writes, []);
  state.install_allowed = true;
  state.download_configured = true;
  await button("Refresh").click();
  await install.click();
  await page.getByText(/Downloading.*50%/).waitFor();
  await page.getByRole("progressbar").waitFor();
  await button("Cancel installation").waitFor();
  Object.assign(state, { installed: true, install_allowed: false, job: { job_id: "job", phase: "ready", bytes: 2, total: 2, error: null } });
  await button("Refresh").click();
  await page.getByText(/installed, verified, and passed self-test/i).waitFor();
  await button("Run self-test").click();
  await button("Unload").waitFor();
  await page.getByText(/PID 42/).waitFor();
  await button("Clear model").click();
  await button("Confirm clear").click();
  await button("Install model").waitFor();
  assert.deepEqual(writes, [
    ["installations", pin],
    ["profiles/local/probe", pin],
    ["runtime/unload", pin],
    ["DELETE:installations/local", pin],
  ]);
  assert.deepEqual(errors, []);
  console.log("Model installation, progress, status and clear passed");
} finally {
  await browser?.close();
  await server.close();
}
