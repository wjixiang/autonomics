import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
const host = spawn(
  "../../target/debug/examples/bibliography_management_native",
);
const server = spawn(process.execPath, [
  "node_modules/vite/bin/vite.js",
  "--host",
  "127.0.0.1",
  "--port",
  "14589",
  "--strictPort",
  "--bypass-lock",
]);
const base = "http://127.0.0.1:14589";
let output = "",
  browser,
  page;
for (const child of [host, server])
  for (const pipe of [child.stdout, child.stderr])
    pipe.on("data", (v) => (output += v));
try {
  for (
    let n = 0;
    !output.includes(base) || !output.includes("BIB_MANAGEMENT_ADDR=");
    n++
  ) {
    if (n > 1200 || server.exitCode !== null || host.exitCode !== null)
      throw Error(output);
    await new Promise((r) => setTimeout(r, 75));
  }
  const backend = "http://" + output.match(/BIB_MANAGEMENT_ADDR=(\S+)/)[1];
  const api = async (path, body, method = body ? "POST" : "GET") => {
    const res = await fetch(backend + "/api/v1/bib/" + path, {
      method,
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
    if (!res.ok) throw Error(await res.text());
    return res.json();
  };
  const create = (title) =>
    api("articles/manual", {
      id: "",
      title,
      source: "manual",
      authors: [],
      keywords: ["fixture"],
      identifiers: [{ kind: "doi", value: "10.1000/" + title }],
      pub_types: [],
    });
  const a = (await create("Alpha")).article;
  const b = (await create("Beta")).article;
  browser = await chromium.launch({
    executablePath: process.env.PDF_TEST_CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  page = await browser.newPage({ viewport: { width: 1450, height: 950 } });
  page.setDefaultTimeout(45000);
  page.on("pageerror", (e) => console.log("page error", e.message));
  await page.route(base + "/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<html lang="en"><body></body></html>',
    }),
  );
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith("/api/v1/bib/"))
      return route.fulfill({ json: {} });
    try {
      const res = await route.fetch({
        url: backend + url.pathname + url.search,
      });
      await route.fulfill({ response: res });
    } catch {
      await route.abort().catch(() => {});
    }
  });
  const mount=async()=>{
  await page.goto(base);
  await page.evaluate(async () => {
    await import("/src/app.css");
    const { default: RefreshRuntime } = await import("/@react-refresh");
    RefreshRuntime.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => (t) => t;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { mountBibliography } =
      await import("/tests/bibliography-menu-mount.tsx");
    mountBibliography(document.body);
  });
  };
  await mount();
  const checks = await page.evaluate(async () => {
    const { matchLibrary } = await import("/src/features/bibliography/daily-model.ts");
    const ids = [{ kind: "doi", value: "10.1000/0001" }];
    const library = [{ id: "one", title: "Paper", identifiers: ids }];
    const match = (keys, title, filename) =>
      matchLibrary(library, keys, title, filename).strong;
    const manual = [
      match([], "", "untitled.pdf"),
      match([], "Paper", "paper.pdf"),
      match(ids, "Paper", "version2.pdf"),
      match(ids, "Paper", "附录.pdf"),
      match(ids, "Mismatch", "paper.pdf"),
      match([...ids, { kind: "doi", value: "10.1000/0002" }], "Paper", "paper.pdf"),
      matchLibrary([...library, ...library], ids, "Paper", "paper.pdf").strong,
    ];
    return { manual, strong: match(ids, "Paper", "paper.pdf") };
  });
  assert.deepEqual(checks, { manual: Array(7).fill(false), strong: true });
  console.log("PASS · ambiguous, unidentified and versioned inputs stay manual");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const menu = async (name) => {
    await button("Open library menu").click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  };
  for (const title of ["Alpha", "Beta"])
    await page
      .getByRole("checkbox", { name: "Select " + title, exact: true })
      .click();
  await button("Organize (2)").click();
  await page.getByLabel("Batch tags", { exact: true }).fill("test-tag");
  await button("Preview changes").click();
  await button("Apply").waitFor();
  async function modify(id, value) {
    const { article, revision } = await api("articles/" + id);
    await api(
      "articles/" + id,
      { ...article, journal: value, expected_revision: revision },
      "PUT",
    );
  }
  await modify(b.id, "changed");
  await button("Apply").click();
  await page.locator("dialog [role=alert]").first().waitFor();
  assert.ok(
    (await api("articles/" + a.id)).article.keywords.includes("test-tag"),
  );
  assert.ok(
    !(await api("articles/" + b.id)).article.keywords.includes("test-tag"),
  );
  await page.locator("dialog button").filter({ hasText: /Retry/i }).click();
  await button("Apply").click();
  await page
    .getByText("All selected articles updated.", { exact: true })
    .waitFor();
  await modify(a.id, "concurrent");
  await button("Undo last batch (2)").click();
  await page.locator("dialog [role=alert]").first().waitFor();
  assert.equal((await api("articles/" + a.id)).article.journal, "concurrent");
  assert.deepEqual((await api("articles/" + b.id)).article.keywords, [
    "fixture",
  ]);
  await button("Close").click();
  console.log(
    "PASS · preview, per-record conflict, failed retry and guarded undo",
  );
  const tag = page.getByRole("checkbox", { name: /test-tag/ });
  const settings = page.locator('summary[aria-label="test-tag Settings"]');
  await settings.click();
  await page.locator('select[aria-label="Shortcut"]:visible').selectOption("7");
  await settings.click();
  const keyAccepted = (isComposing) => page.evaluate(composing =>
    document.body.dispatchEvent(new KeyboardEvent("keydown", {
      key: "7", bubbles: true, cancelable: true, isComposing: composing,
    })), isComposing);
  assert.equal(await keyAccepted(true), true);
  assert.equal(await keyAccepted(false), false);
  await button("Preview changes").waitFor();
  await button("Close").click();
  console.log("PASS · tag shortcut ignored during IME composition");
  await tag.check();
  await page.waitForFunction(
    () =>
      document.querySelectorAll("button[data-bib-row-primary]").length === 1,
  );
  await button("Organize (2)").waitFor();
  await menu("Organize all matches");
  await page
    .getByText(/All matches/)
    .first()
    .waitFor();
  await button("Close").click();
  await tag.uncheck();
  await page.getByLabel("Pinned view").selectOption("abstract");
  assert.equal(
    await page.evaluate(() =>
      JSON.parse(localStorage.getItem("bib.daily.view")),
    ),
    "abstract",
  );
  await page.getByLabel("Pinned view").selectOption("");
  const doc = await browser.newPage();
  await doc.setContent(
    "<title>Alpha</title><h1>Alpha</h1><p>By Doe</p><p>10.1000/Alpha</p>",
  );
  const pdf = await doc.pdf();
  await doc.setContent('<canvas width="800" height="280"></canvas>');
  await doc.evaluate(() => {
    const ctx = document.querySelector("canvas").getContext("2d");
    ctx.font = "48px Arial";
    ctx.fillText("Synthetic Article", 20, 100);
    ctx.fillText("PMID: 12345678", 20, 180);
  });
  const scan = await doc.pdf();
  await doc.close();
  await menu("PDF & identifier inbox");
  const dialog = page.locator("dialog[open]");
  await dialog
    .getByLabel("DOI / PMID / ISBN")
    .fill("10.1000/Alpha\nISBN 978-0-306-40615-7");
  await button("Preview").click();
  await dialog.getByText("9780306406157", { exact: false }).first().waitFor();
  await dialog.getByRole("checkbox").first().check();
  const upload = dialog.locator("input[type=file]").first();
  await upload.setInputFiles([
    { name: "alpha.pdf", mimeType: "application/pdf", buffer: pdf },
    { name: "supplement.pdf", mimeType: "application/pdf", buffer: pdf },
    {
      name: "broken.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("damaged"),
    },
  ]);
  await button("Undo link").waitFor();
  await dialog.getByText("broken.pdf", { exact: true }).waitFor();
  await dialog.getByText(/Invalid PDF/).waitFor();
  await button("Undo link").click();
  await dialog
    .getByText("Unlinked, original retained", { exact: false })
    .waitFor();
  assert.equal((await api("articles/" + a.id)).attachments.length, 0);
  await upload.setInputFiles({
    name: "scan.pdf",
    mimeType: "application/pdf",
    buffer: scan,
  });
  await page.waitForFunction(() =>
    document.querySelector("dialog")?.innerText.includes("12345678"),
  );
  assert.match(await dialog.innerText(), /OCR/);
  assert.match(await dialog.innerText(), /12345678/);
  console.log(
    "PASS · DOI/ISBN, native PDF, supplementary, damaged PDF, OCR, automatic link and retained original",
  );
  if(process.env.BIB_DAILY_SCREENSHOT)await page.screenshot({path:process.env.BIB_DAILY_SCREENSHOT});
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"detached"});
  for(let n=0;n<51;n++)await create('Fixture'+n);
  await page.getByLabel("Pinned view").selectOption("abstract");
  await mount();
  await page.waitForFunction(()=>document.querySelector('select[aria-label="Pinned view"]')?.value==="abstract");
  await page.waitForFunction(()=>document.querySelector('[aria-setsize="53"]'));
  const rows=page.locator('[data-bib-row-primary]');
  const first=rows.first();
  await first.focus();
  await page.keyboard.press("Control+Space");
  await page.keyboard.press("End");
  await page.locator('[aria-posinset="53"] [data-bib-row-primary]').focus();
  await page.keyboard.press("Control+Space");
  await button("Organize (2)").waitFor();
  await menu("Organize all matches");
  await dialog.getByText(/All matches.*53/).waitFor();
  await button("Close").click();
  console.log("PASS · persisted pinned view, keyboard across pages and 2 selected vs 53 hits");
  await button("Subscriptions").click();
  await page.locator('summary').filter({hasText:'OPML'}).first().click();
  await page.getByLabel('OPML',{exact:true}).first().setInputFiles({name:'fixture.opml',mimeType:'text/xml',buffer:Buffer.from('<opml><body><outline text="Fixture feed" xmlUrl="https://example.invalid/rss"/><outline text="Duplicate" xmlUrl="https://example.invalid/rss"/></body></opml>')});
  await page.getByText("Fixture feed",{exact:true}).first().waitFor();
  const {feeds}=await api("rss/feeds");
  assert.equal(feeds.length,1);assert.equal(feeds[0].spec.enabled,false);
  console.log("PASS · duplicate OPML entries imported once and disabled");
} catch (e) {
  console.error(
    (
      await page
        ?.locator("body")
        .innerText({ timeout: 2000 })
        .catch(() => "")
    )?.slice(-1300),
  );
  throw e;
} finally {
  await browser?.close();
  for (const child of [host, server]) {
    child.kill();
    if (child.exitCode === null && child.signalCode === null)
      await once(child, "exit");
  }
}
