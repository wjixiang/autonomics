import { chromium } from "playwright";
import { createServer } from "vite";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";

const origin = "http://127.0.0.1:1476";
const server = await createServer({ server: { host: "127.0.0.1", port: 1476, strictPort: true } });
let browser;
try {
  await server.listen();
  const executablePath = process.env.PDF_TEST_CHROMIUM || ["/usr/bin/chromium", "/opt/google/chrome/chrome"].find(existsSync);
  browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const entry = { id: "e", title: "Research", tags: [], alias: [], ctime: 1, mtime: 1 };
  let body = "基因表达";
  let committed = false;
  const source_hash = createHash("sha256").update(body).digest("hex");
  await page.route(origin + "/", r => r.fulfill({ contentType: "text/html", body: '<html lang="en"><body></body></html>' }));
  await page.route("**/api/v1/**", async r => {
    const req = r.request();
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const profile = { id: "local", version: "v1" };
    const json = data => r.fulfill({ json: data });
    if (path === "/wiki/entries") return json({ entries: [entry] });
    if (path === "/wiki/entries/e") return json(entry);
    if (path === "/wiki/entries/e/cells") return json({ cells: [{ id: "c", kind: "md", body }] });
    if (path === "/embedding/profiles") return json({ default_profile: profile });
    if (path === "/wiki/search/semantic/v2/plan") {
      assert.deepEqual(req.postDataJSON(), { profile, include_md: true, include_notes: false });
      return json({ revision: 0, plan_id: "preview", target: { selection: { profile } }, entries: 1, estimated_chunks: 2, vector_bytes: 8192 });
    }
    if (path === "/wiki/search/semantic/v2") {
      if (req.method() === "PUT") {
        assert.equal(req.headers()["if-match"], '"0"');
        assert.equal(req.postDataJSON().plan_id, "preview");
        committed = true;
      }
      return json(committed ? { total_entries: 1, revision: 2, enabled: true, authorized: true, phase: "ready", pending_entries: 0, indexed_chunks: 2 } : { total_entries: 0, revision: 0, phase: "unbound" });
    }
    if (path === "/wiki/search/v2") {
      const q = req.postDataJSON();
      assert.equal(q.mode, "hybrid");
      if (q.query === "fallback") return json({ hits: [], effective_mode: "lexical", reason: "index_stale" });
      return json({ effective_mode: "hybrid", hits: [{ entry_id: "e", semantic_rank: 1, evidence: { cell_id: "c", source_hash, snippet: "基因表达" } }] });
    }
    return json({});
  });
  await page.goto(origin);
  await page.evaluate(async () => {
    await import("/src/app.css");
    const { default: refresh } = await import("/@react-refresh");
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => v => v;
    window.__vite_plugin_react_preamble_installed__ = true;
    (await import("/tests/wiki-semantic-mount.tsx")).mount();
  });
  const button = name => page.getByRole("button", { name });
  await button("Local index").click();
  await page.evaluate(async () => (await import("/tests/managed-embedding-mount.tsx")).mountRequestedIndexSettings());
  await page.locator('[data-index-library="wiki"]').getByRole("switch").click();
  await page.getByRole("checkbox", { name: "Notes" }).uncheck();
  await button("Preview").click();
  await button("Confirm and build").waitFor();
  assert.equal(committed, false);
  await button("Confirm and build").click();
  await page.getByRole("checkbox", { name: "Hybrid" }).check();
  const input = page.getByRole("textbox", { name: "Search knowledge base" });
  await input.fill("expression");
  await page.getByText("基因表达").click();
  await page.waitForFunction(() => document.body.dataset.opened === "c");
  await page.evaluate(() => delete document.body.dataset.opened);
  body = "edited";
  await page.getByText("基因表达").click();
  await page.getByText("Content changed. Search again.").waitFor();
  assert.equal(await page.evaluate(() => document.body.dataset.opened), undefined);
  await input.fill("fallback");
  await page.getByText(/Keyword results only/).waitFor();
  assert.deepEqual(errors, []);
  console.log("Wiki index consent, hybrid results, evidence navigation, stale source and fallback passed");
} finally {
  await browser?.close();
  await server.close();
}
