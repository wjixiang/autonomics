// Run from apps/gui with node tests/wiki-manuscript.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chromium } from "playwright";

const port = "1489";
const origin = `http://127.0.0.1:${port}`;
const server = spawn(
  process.execPath,
  ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", port, "--strictPort", "--bypass-lock"],
  { stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
let browser;
server.stdout.on("data", (chunk) => { output += chunk; });
server.stderr.on("data", (chunk) => { output += chunk; });

try {
  const deadline = Date.now() + 30_000;
  while (!output.includes(origin)) {
    if (server.exitCode !== null || Date.now() > deadline) throw new Error(`Vite did not start: ${output}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  browser = await chromium.launch({
    executablePath:
      process.env.PDF_TEST_CHROMIUM ||
      (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(60_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "en"));

  const now = Math.floor(Date.now() / 1000);
  const title = "Evidence for cover crops";
  const content = "The study observed one event.";
  const entry = {
    id: "11111111-1111-4111-8111-111111111111",
    title,
    alias: [],
    tags: [],
    content,
    ctime: now,
    mtime: 1,
    cells: [{ id: "claim-cell", kind: "md", body: content, position: 0, stored: false, layout: { x: 0, y: 0, width: 768 } }],
    edges: [],
  };
  const artifacts = [];
  const bibliography = "@article{demo2025, title={Field Trial}}\n";
  await page.route(`${origin}/api/session`, (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1/, "");
    if (path === "/events") return new Promise(() => {});
    if (path === "/state") return route.fulfill({ json: { last_seq: 0, agents: [], contexts: {} } });
    if (path === "/embedding-config") {
      return route.fulfill({ json: { enabled: false, base_url: "", model: "", batch_size: 32, timeout_secs: 30 } });
    }
    if (path === "/gateway/status") return route.fulfill({ json: { running: true } });
    if (path === "/acp/usage") {
      return route.fulfill({ json: { preferences: { status_bar_mode: "compact", pinned_providers: [], enabled_providers: {} }, providers: {} } });
    }
    if (path === "/bib/articles/demo2025") return route.fulfill({ json: { article: { id: "demo", citekey: "demo2025" } } });
    if (path === "/bib/citations/render") {
      assert.deepEqual(request.postDataJSON(), { article_ids: ["demo"], format: "bibtex", use_stored_citekeys: true });
      return route.fulfill({ json: { export: bibliography } });
    }
    if (path.startsWith("/bib/")) return route.fulfill({ json: { articles: [], collections: [], sources: [], items: [], total: 0 } });
    if (path.startsWith("/acp/") || ["/storage/agents", "/agents"].includes(path)) return route.fulfill({ json: [] });
    if (path === "/wiki/entries") return route.fulfill({ json: { entries: [entry], total: 1 } });
    if (path === `/wiki/entries/${entry.id}`) return route.fulfill({ json: entry });
    if (path === `/wiki/entries/${entry.id}/cells`) {
      if (request.method() === "PUT") {
        entry.cells = request.postDataJSON().cells;
        entry.mtime += 1;
      }
      return route.fulfill({ json: { id: entry.id, mtime: entry.mtime, cells: entry.cells, edges: entry.edges } });
    }
    if (path.endsWith("/links")) return route.fulfill({ json: { in_links: [], out_links: [] } });
    if (path.endsWith("/mentions")) return route.fulfill({ json: { count: 0, unlinked_mentions: [] } });
    if (path.endsWith("/attachments")) return route.fulfill({ json: { attachments: [] } });
    if (path.endsWith("/versions")) return route.fulfill({ json: { versions: [] } });
    if (path === "/wiki/artifacts") {
      if (request.method() === "POST") {
        const body = request.postDataJSON();
        assert.equal(body.entry_id, entry.id);
        assert.equal(body.kind, "wiki-manuscript-v1");
        const id = String(artifacts.length + 1).padStart(8, "0");
        artifacts.unshift({ id, flow_json: JSON.stringify(body.flow_json), created_at: now });
        return route.fulfill({ json: { id } });
      }
      return route.fulfill({ json: { artifacts } });
    }
    if (path === "/wiki/recycle") return route.fulfill({ json: { items: [] } });
    return route.fulfill({ status: 404, json: { error: `not mocked: ${path}` } });
  });

  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("main[data-workbench]").waitFor();
  await page.getByRole("navigation").getByRole("button", { name: /^(Wiki|Knowledge Base)$/i }).click();
  await page.getByRole("button", { name: new RegExp(title) }).first().click();
  await page.getByRole("heading", { name: title }).first().waitFor();

  const revised = "The study observed two events.";
  const node = page.locator('.wiki-canvas-node[data-cell-id="claim-cell"]');
  const editor = node.locator(".cm-content");
  const open = page.getByRole("button", { name: "Manuscript", exact: true });
  const dialog = page.getByRole("dialog", { name: "Manuscript" });
  const freeze = dialog.getByRole("button", { name: "Freeze saved version" });
  const verify = dialog.getByRole("button", { name: "Confirm evidence supports this passage" });

  await node.dblclick();
  await editor.press("Control+a");
  await open.click();
  await dialog.locator("blockquote").getByText(content).waitFor();
  await dialog.getByLabel("Evidence link").fill("bib://demo2025?page=6");
  await dialog.getByLabel("Source location").fill("Page 6, Table 2");
  await dialog.getByRole("button", { name: "Bind evidence" }).click();
  await verify.waitFor();
  assert.equal(await freeze.isDisabled(), true);
  await verify.click();
  await dialog.getByText("Verified", { exact: true }).waitFor();
  await freeze.click();
  await dialog.getByRole("button", { name: "Markdown" }).waitFor();
  await page.keyboard.press("Escape");

  await editor.press("Control+a");
  await page.keyboard.insertText(`${revised} [@demo2025]`);
  await editor.press("Shift+Enter");
  await editor.waitFor({ state: "hidden" });

  await open.click();
  await dialog.getByText("Needs rebinding").waitFor();
  assert.equal(await freeze.isDisabled(), true);
  await dialog.getByRole("button", { name: "Rebind", exact: true }).click();
  const savedText = dialog.getByRole("textbox", { name: "Select a passage in the saved Markdown." });
  await savedText.press("Control+a");
  await dialog.getByRole("button", { name: "Save new binding" }).click();
  await verify.click();
  await dialog.getByText("Verified", { exact: true }).waitFor();
  await freeze.click();
  await dialog.getByRole("button", { name: "BibTeX" }).waitFor();

  async function downloaded(button) {
    const download = page.waitForEvent("download");
    await button.click();
    return readFileSync(await (await download).path(), "utf8");
  }
  assert.equal(await downloaded(dialog.getByRole("button", { name: "Markdown" }).last()), `${content}\n`);
  assert.equal(await downloaded(dialog.getByRole("button", { name: "Markdown" }).first()), `${revised} [@demo2025]\n`);
  assert.equal(await downloaded(dialog.getByRole("button", { name: "BibTeX" })), bibliography);
  assert.deepEqual(errors, []);
  console.log("Wiki manuscript binding, re-verification and frozen exports passed");
} finally {
  await browser?.close();
  server.kill();
}
