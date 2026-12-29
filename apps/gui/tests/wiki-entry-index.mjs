import assert from "node:assert/strict";
import { chromium } from "playwright";
import { existsSync } from "node:fs";
import { createServer } from "vite";

const server = await createServer({ server: { host: "127.0.0.1", port: 1448, strictPort: true } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({
    executablePath: process.env.PDF_TEST_CHROMIUM || ["/usr/bin/chromium", "/opt/google/chrome/chrome"].find(existsSync),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ locale: "zh-CN" });
  page.setDefaultTimeout(8000);
  let phase = "unbound";
  let revision;
  await page.route("http://127.0.0.1:1448/", route => route.fulfill({
    contentType: "text/html", body: '<div id="root" style="display:flex;height:100vh"></div>',
  }));
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/v1/**", route => {
    const entry = { id: "alpha", title: "语义检索", alias: [], tags: [], content: "测试中文分块。", ctime: 1798502400, mtime: 1798502400 };
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/entries/alpha")) return route.fulfill({ json: entry });
    if (path.endsWith("/cells")) return route.fulfill({ json: {
      mtime: 1798502400, cells: [{ id: "a", kind: "md", body: entry.content, position: 0, stored: false }], edges: [],
    } });
    return route.fulfill({ json: { entries: [], outgoing: [], incoming: [], mentions: [], assets: [] } });
  });
  await page.route("**/api/v1/wiki/search/semantic/v2/entries/alpha", route => {
    if (route.request().method() === "POST") {
      revision = route.request().headers()["if-match"];
      phase = "catching_up";
      return route.fulfill({ status: 202, json: { queued: true } });
    }
    return route.fulfill({ json: {
      revision: 5, phase, pending: phase === "catching_up",
      slot: phase === "unbound" ? null : { selection: { profile: { id: "managed.harrier-oss-v1-0.6b" }, include_md: true, include_notes: true } },
      chunks: phase === "ready" ? [
        { cell_id: null, position: -1, start: 0, end: 12, text: "语义检索", valid_vector: true },
        { cell_id: "a", position: 0, start: 0, end: 21, text: "测试中文分块。", valid_vector: true },
      ] : [],
    } });
  });
  await page.goto("http://127.0.0.1:1448/");
  await page.evaluate(async () => {
    const { default: refresh } = await import("/@react-refresh");
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    await import("/src/app.css");
    await import("/tests/wiki-entry-index-mount.tsx");
  });
  await page.getByRole("button", { name: "属性、关联与历史" }).click();
  await page.getByText("嵌入索引", { exact: true }).click();
  await page.getByText(/请在「设置 → 语义嵌入/).waitFor();
  phase = "ready";
  await page.getByText("刷新").click();
  await page.getByText(/查看分块/).click();
  await page.locator("details li").getByText("测试中文分块。").waitFor();
  if (process.env.INDEX_SCREENSHOT) await page.screenshot({ path: process.env.INDEX_SCREENSHOT, fullPage: true });
  await page.getByText("重新索引当前词条").click();
  await page.getByText("等待索引更新").waitFor();
  assert.equal(revision, '"5"');
  assert.equal(await page.getByText(/查看分块/).count(), 0);
  phase = "ready";
  await page.getByText("当前词条已重新索引。").waitFor();
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await server.close();
}
