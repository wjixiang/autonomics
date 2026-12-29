// From the repo root, cargo build --locked -p api-server --example bibliography_management_native
// Then run npm run test:word-citations from apps/gui.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { strToU8, strFromU8, zipSync, unzipSync } from "fflate";
import { chromium } from "playwright";

const host = spawn("../../target/debug/examples/bibliography_management_native");
const port = "1493";
const origin = "http://127.0.0.1:" + port;
const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", port, "--strictPort", "--bypass-lock"]);
let output = "";
for (const child of [host, vite]) {
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
}
let browser, page;
try {
  for (let i = 0; !output.includes(origin) || !output.includes("BIB_MANAGEMENT_ADDR="); i++) {
    if (host.exitCode !== null || vite.exitCode !== null || i > 600) throw Error(output);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const api = "http://" + output.match(/BIB_MANAGEMENT_ADDR=(\S+)/)[1];
  async function article(title, author, old) {
    const response = await fetch(api + "/api/v1/bib/articles/" + (old?.article.id ?? "manual"), {
      method: old ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: old?.article.id ?? "", expected_revision: old?.revision, source: "manual", title, year: 2024,
        authors: [{ last_name: author, fore_name: "Ada" }], journal: "Journal of Urban Ecology",
        keywords: [], pub_types: [], identifiers: [],
      }),
    });
    if (!response.ok) throw Error(await response.text());
    return response.json();
  }
  const first = await article("Urban forests and seasonal canopy cover", "Chen");
  const second = await article("Measuring tree density in urban parks", "Jones");
  const word = "word/document.xml";
  const prose = ["Introduction", "Urban forests provide shade in summer ", "Canopy cover varies with the season "];
  const data = zipSync({
    "[Content_Types].xml": strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    "_rels/.rels": strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    [word]: strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      prose.map((text, i) => '<w:p><w:pPr><w:spacing w:after="240" w:line="340"/></w:pPr><w:r><w:rPr>' +
        (i ? '<w:sz w:val="24"/>' : '<w:b/><w:sz w:val="32"/>') + '</w:rPr><w:t xml:space="preserve">' + text + '</w:t></w:r></w:p>').join("") + '</w:body></w:document>'),
    "customXml/item1.xml": strToU8("<other/>"),
    "word/media/test.png": new Uint8Array([1, 2, 3]),
    "word/_rels/document.xml.rels": strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXml" Target="../customXml/item1.xml"/></Relationships>'),
  });
  browser = await chromium.launch({ executablePath: process.env.PDF_TEST_CHROMIUM || "/usr/bin/chromium", args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: { width: 1230, height: 780 } });
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", e => { errors.push(e.message); console.error(e); });
  await page.route(origin + "/", route => route.fulfill({ contentType: "text/html", body: '<body style="height:100vh;display:flex;margin:0"></body>' }));
  await page.route("**/api/v1/bib/**", async route => {
    const url = new URL(route.request().url());
    try { await route.fulfill({ response: await route.fetch({ url: api + url.pathname + url.search }) }); }
    catch { await route.abort().catch(() => {}); }
  });
  await page.goto(origin);
  await page.evaluate(async () => {
    await import("/src/app.css");
    const { default: refresh } = await import("/@react-refresh");
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { mountOffice } = await import("/tests/office-mount.tsx");
    window.office = mountOffice(document.body);
  });
  const editor = page.locator("[contenteditable=true]");
  const para = n => editor.locator('[data-pa="' + n + '"]');
  const button = name => page.getByRole("button", { name, exact: true });
  const panel = page.getByRole("complementary", { name: "Citations and references" });
  const search = panel.getByRole("searchbox");
  async function open(bytes) {
    await page.evaluate(bytes => window.office.open({ bytes, extension: "docx", writable: true }), Array.from(bytes));
    await editor.waitFor();
  }
  async function caret(n) {
    await para(n).click();
    await page.keyboard.press("End");
  }
  async function save() {
    await page.evaluate(() => { window.office.state.saved = null; });
    await button("Save").click();
    await page.waitForFunction(() => window.office.state.saved && !window.office.state.dirty);
    return new Uint8Array(await page.evaluate(() => window.office.state.saved));
  }
  async function cite(query) {
    await search.fill(query);
    await panel.getByRole("checkbox", { name: new RegExp(query, "i") }).check();
    await button("Insert citation · 1").click();
    await panel.getByText("Citation inserted and references updated").waitFor();
  }
  const text = async () => await editor.innerText();
  await open(data);
  await caret(2);
  await button("Citations").click();
  await cite("seasonal");

  await para(3).filter({ hasText: /Urban forests and seasonal/ }).waitFor();
  await page.keyboard.insertText(".");
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await para(3).waitFor({ state: "detached" });
  assert.equal((await para(2).innerText()).trim(), prose[2].trim());
  await page.keyboard.press("Control+y");
  await para(3).waitFor();
  await page.keyboard.insertText(".");
  await caret(1);
  await cite("density");

  await page.keyboard.insertText(".");
  assert.match(await para(1).innerText(), /summer\s+\(1\)\./);
  assert.match(await para(2).innerText(), /season\s+\(2\)\./);
  assert.ok((await para(3).innerText()).indexOf("Jones") < (await para(3).innerText()).indexOf("Chen"));
  await search.fill("");
  await panel.getByRole("checkbox", { name: /seasonal/ }).waitFor();
  if (process.env.WORD_CITATION_SCREENSHOT) {
    await button("In text · 2").click();
    await page.waitForTimeout(750);
    await page.screenshot({ path: process.env.WORD_CITATION_SCREENSHOT });
  }
  const saved = await save();
  if (process.env.WORD_CITATION_SAMPLE) writeFileSync(process.env.WORD_CITATION_SAMPLE, saved);
  const parts = unzipSync(saved);
  const source = strFromU8(parts[word]);
  assert.equal(strFromU8(parts["customXml/item1.xml"]), "<other/>");
  assert.deepEqual(parts["word/media/test.png"], new Uint8Array([1, 2, 3]));
  assert.ok(parts["customXml/item2.xml"]);
  assert.match(strFromU8(parts["word/_rels/document.xml.rels"]), /rId2/);
  assert.equal(source.match(/<w:sdt>/g)?.length, 3);
  assert.doesNotMatch(source, /_AC_/);
  await page.evaluate(bytes => window.office.open({ bytes, extension: "docx", writable: false }), Array.from(saved));
  await editor.waitFor({ state: "detached" });
  await open(saved);
  await button("Citations").click();
  await button("In text · 2").waitFor();
  // Offline refresh must keep the linked snapshot and leave the file clean.
  const offline = "**/api/v1/bib/articles/**";
  await page.route(offline, route => route.fulfill({ status: 503, json: { error: "Library offline" } }));
  await button("Refresh from library").click();
  await panel.getByRole("alert").filter({ hasText: /offline/ }).waitFor();
  assert.match(await para(3).innerText(), /Measuring tree density/);
  assert.equal(await page.evaluate(() => window.office.state.dirty), false);
  await page.unroute(offline);
  await panel.getByLabel("Citation style").selectOption({ label: "APA 7" });
  await para(1).filter({ hasText: /Jones, 2024/ }).waitFor();
  await para(2).filter({ hasText: /Chen, 2024/ }).waitFor();
  await article("Revised canopy cover estimates", "Chen", first);
  await button("Refresh from library").click();
  await para(3).filter({ hasText: /Revised canopy/ }).waitFor();
  await article("Updated tree inventory", "Jones", second);
  await page.evaluate(async id => {
    const { notifyLibraryChange } = await import("/src/features/bibliography/index.ts");
    notifyLibraryChange(id, false);
  }, second.article.id);
  await para(3).filter({ hasText: /Updated tree inventory/ }).waitFor();
  await button("In text · 2").click();
  await panel.getByRole("button", { name: /Remove citation Updated/ }).click();
  await button("In text · 1").waitFor();
  assert.doesNotMatch(await text(), /Jones/);
  await button("Library").click();
  await caret(1);
  await cite("Revised");
  assert.equal((await text()).match(/Revised canopy/g)?.length, 1);

  await page.keyboard.press("Backspace");
  await button("In text · 1").waitFor();
  await button("In text · 1").click();
  await panel.getByRole("button", { name: /Remove citation Revised/ }).click();
  await button("In text · 0").waitFor();
  assert.doesNotMatch(await text(), /Chen|References/);
  await caret(1);
  await page.keyboard.press("Control+z");
  await button("In text · 1").waitFor();
  await para(3).filter({ hasText: /Revised canopy/ }).waitFor();
  await save();
  await button("Library").click();
  await caret(0);
  await search.fill("");
  await panel.getByRole("checkbox", { name: /Updated/ }).check();
  await panel.getByRole("checkbox", { name: /Revised/ }).check();
  await button("Insert citation · 2").click();
  await para(0).filter({ hasText: /Chen, 2024.*Jones, 2024/ }).waitFor();
  const combined = await save();
  const packet = await page.evaluate(async data => {
    const { readWord } = await import("/src/features/bibliography/writing/word-file.ts");
    return readWord(new Uint8Array(data));
  }, Array.from(combined));
  assert.equal(packet.clusters[0].refs.length, 2);
  assert.equal(packet.items.length, 2);
  await button("Manuscript").click();
  await page.locator(".ms-list").getByText("References", { exact: true }).waitFor();
  const counts = (await page.locator(".ms-stats strong").allTextContents()).map(Number);
  assert.ok(counts[1] > counts[0]);
  await button("Manuscript").click();

  await page.evaluate(bytes => window.office.open({ bytes, extension: "docx", writable: false }), Array.from(data));
  await editor.waitFor({ state: "detached" });
  await open(data);
  await caret(1);
  await button("Track changes").click();
  await button("Citations").click();
  await cite("Revised");
  await page.keyboard.insertText(" comment");
  const tracked = strFromU8(unzipSync(await save())[word]);
  assert.match(tracked, /<w:ins .*?comment/s);
  assert.equal(tracked.match(/<w:ins /g)?.length, 1);
  // Import fields produced by the existing writing tool. Their bibliography
  // is a single inline control with line breaks but no generated heading.
  const legacy = await page.evaluate(async packet => {
    const { wordFile } = await import("/src/features/bibliography/writing/word-file.ts");
    return Array.from(wordFile(packet));
  }, packet);
  await page.evaluate(bytes => window.office.open({ bytes, extension: "docx", writable: false }), legacy);
  await editor.waitFor({ state: "detached" });
  await open(legacy);
  await button("Citations").click();
  await button("In text · 2").waitFor();
  await panel.getByLabel("Citation style").selectOption({ label: "GB/T 7714 numeric" });
  await para(1).filter({ hasText: /\[1\]|\[2\]/ }).waitFor();
  const gb = unzipSync(await save());
  assert.equal(strFromU8(gb[word]).match(/Autonomics:bibliography/g)?.length, 1);
  assert.deepEqual(errors, []);
  console.log("Word citations passed");
} catch (error) {
  if (page) {
    console.error((await page.locator("body").innerText()).slice(0, 2000));
    await page.screenshot({ path: "/tmp/citations-failure.png" });
  }
  throw error;
} finally {
  await browser?.close();
  vite.kill();
  host.kill();
}
