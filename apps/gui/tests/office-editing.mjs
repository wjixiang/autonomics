// Run with node tests/office-editing.mjs from apps/gui.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { strToU8, strFromU8, zipSync, unzipSync } from "fflate";
import { chromium } from "playwright";
import * as XLSX from "xlsx";

const word = "word/document.xml";
const slide = "ppt/slides/slide1.xml";
const media = "word/media/image.png";
const fixtures = {
  docx: zipSync({
    [word]: strToU8('<w:document xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>Word</w:t></w:r></w:p></w:body></w:document>'),
    [media]: new Uint8Array([0, 1, 255]),
  }),
  pptx: zipSync({
    "ppt/presentation.xml": strToU8('<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="r2"/></p:sldIdLst></p:presentation>'),
    "ppt/_rels/presentation.xml.rels": strToU8('<Relationships><Relationship Id="r2" Target="slides/slide1.xml"/></Relationships>'),
    [slide]: strToU8('<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="10000" y="10000"/><a:ext cx="4000000" cy="1200000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>Hello Slides</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'),
  }),
};
const book = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Excel", "Excel", 5, { t: "n", f: "C1*2", v: 10 }]]), "Data");
fixtures.xlsx = XLSX.write(book, { type: "buffer", bookType: "xlsx", bookSST: true });

const port = "1499";
const origin = "http://127.0.0.1:" + port;
const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", port, "--strictPort", "--bypass-lock"]);
let output = "";
vite.stdout.on("data", chunk => { output += chunk; });
vite.stderr.on("data", chunk => { output += chunk; });
let browser;
try {
  for (let i = 0; !output.includes(origin); i++) {
    if (vite.exitCode !== null || i > 200) throw new Error(output);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  browser = await chromium.launch({
    executablePath: process.env.PDF_TEST_CHROMIUM || (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage();
  page.on("pageerror", console.error);
  page.setDefaultTimeout(12000);
  await page.route(origin + "/", route => route.fulfill({ contentType: "text/html", body: '<body style="height:100vh;display:flex;margin:0"></body>' }));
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
  const open = (extension, writable) => page.evaluate(input => window.office.open(input),
    { extension, bytes: Array.from(fixtures[extension]), writable });
  await open("docx", false);
  await page.getByText("Hello Word").waitFor();
  assert.equal(await page.getByRole("button", { name: /^(Save|Edit)$/ }).count(), 0);
  const change = "修改 & <ok>";
  for (const extension of ["docx", "pptx", "xlsx"]) {
    await open(extension, true);
    if (extension === "docx") {
      for (const name of ["Comments", "View", "Save"]) {
        const button = page.getByRole("button", { name, exact: true });
        await button.waitFor();
        assert.ok(await button.getAttribute("title"));
        assert.ok(await button.evaluate(el => {
          const style = getComputedStyle(el);
          return style.borderWidth === "0px" && style.backgroundColor === "rgba(0, 0, 0, 0)" &&
            style.borderRadius === "50%" && el.offsetWidth === el.offsetHeight &&
            style.fontSize === "0px" && el.querySelector("svg").getBoundingClientRect().width > 0;
        }), name);
        await button.hover();
        assert.notEqual(await button.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)", name);
        await page.mouse.move(0, 0);
      }
    }
    const view = page.getByRole("button", { name: "View", exact: true });
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    const save = page.getByRole("button", { name: "Save", exact: true });
    await save.locator("svg.lucide-save").waitFor();
    await view.locator("svg.lucide-eye").waitFor();
    const position = await view.boundingBox();
    await view.click();
    await edit.locator("svg.lucide-eye").waitFor();
    await page.locator(".office-disabled-save").waitFor();
    assert.equal(await save.isDisabled(), true);
    await save.locator("svg.lucide-save").waitFor();
    assert.deepEqual(await edit.boundingBox(), position);
    await edit.click();
    await view.waitFor();
    assert.equal(await save.isEnabled(), true);
    if (extension === "xlsx") {
      const cell = page.getByLabel("Cell content", { exact: true });
      await cell.fill(change);
      await cell.press("Enter");
    } else {
      if (extension === "docx") {
        await page.locator("[contenteditable=true]").click();
        await page.keyboard.press("Control+End");
      } else {
        await page.getByText("Hello Slides", { exact: true }).last().dblclick();
        await page.keyboard.press("End");
      }
      await page.keyboard.insertText(change);
    }
    await page.waitForFunction(() => window.office.state.dirty);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForFunction(() => window.office.state.saved && !window.office.state.dirty);
    const saved = new Uint8Array(await page.evaluate(() => window.office.state.saved));
    const parts = unzipSync(saved);
    if (extension === "xlsx") {
      const data = XLSX.read(saved).Sheets.Data;
      assert.equal(data.A1.v, change);
      assert.equal(data.B1.v, "Excel");
      assert.equal(data.D1.f, "C1*2");
    } else {
      assert.match(strFromU8(parts[extension === "docx" ? word : slide]), /修改 &amp; &lt;ok(?:&gt;|>)/);
      if (extension === "docx") assert.deepEqual(parts[media], unzipSync(fixtures.docx)[media]);
    }
  }
  // The engine normally puts review tools in overflow at this width.
  await page.setViewportSize({ width: 620, height: 760 });
  await open("docx", true);
  const track = page.getByRole("button", { name: "Track changes", exact: true });
  const review = page.getByRole("button", { name: "Review", exact: true });
  const editor = page.locator("[contenteditable=true]");
  await editor.click();
  await page.keyboard.press("Control+End");
  await track.click();
  await page.waitForFunction(() => document.querySelector(".office-revisions button")?.ariaPressed === "true");
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText("新");
  await page.keyboard.press("Control+Shift+e");
  await page.waitForFunction(() => document.querySelector(".office-revisions button")?.ariaPressed === "false");
  async function saveWord() {
    await page.waitForFunction(() => window.office.state.dirty);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForFunction(() => window.office.state.saved && !window.office.state.dirty);
    return new Uint8Array(await page.evaluate(() => window.office.state.saved));
  }
  const original = fixtures.docx;
  const revised = await saveWord();
  const markup = strFromU8(unzipSync(revised)[word]);
  assert.match(markup, /<w:del .*?<w:delText[^>]*>d<\/w:delText>/s);
  assert.match(markup, /<w:ins .*?<w:t[^>]*>新<\/w:t>/s);
  fixtures.docx = revised;
  for (const action of ["Reject", "Accept"]) {
    if (action === "Accept") await page.setViewportSize({ width: 1920, height: 900 });
    await open("docx", false);
    await editor.waitFor({ state: "detached" });
    assert.equal(await track.count(), 0);
    await open("docx", true);
    await editor.waitFor();
    await review.click();
    await page.getByText(action + " all changes", { exact: true }).click();
    const parts = unzipSync(await saveWord());
    const xml = strFromU8(parts[word]);
    assert.doesNotMatch(xml, /<w:(ins|del)\b/);
    assert.equal(xml.replace(/<[^>]+>/g, "").trim(), action === "Reject" ? "Hello Word" : "Hello Wor新");
    assert.deepEqual(parts[media], unzipSync(revised)[media]);
  }
  const details = page.getByRole("button", { name: "Formatting, images and paragraphs" });
  const dialog = page.getByRole("dialog");
  async function reopen(data) {
    fixtures.docx = data;
    await open("docx", false);
    await editor.waitFor({ state: "detached" });
    await open("docx", true);
    await editor.waitFor();
  }
  async function reviewMore(data, action, label) {
    await reopen(data);
    await details.click();
    await dialog.getByText(label).waitFor();
    await dialog.getByText(action, { exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await editor.waitFor();
    return saveWord();
  }
  const documentXml = data => strFromU8(unzipSync(data)[word]);
  await page.setViewportSize({ width: 1100, height: 760 });
  await reopen(original);
  await editor.click();
  await page.keyboard.press("Control+End");
  await track.click();
  await page.keyboard.press("Shift+ArrowLeft");
  await page.getByRole("button", { name: /^Bold/ }).first().click();
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  const formatted = await saveWord();
  assert.match(documentXml(formatted), /<w:rPrChange /);
  assert.match(documentXml(formatted), /<w:pPr>.*?<w:rPr>.*?<w:ins /s);
  const restored = await reviewMore(formatted, "Reject all", /Paragraph split/);
  assert.doesNotMatch(documentXml(restored), /<w:(b|rPrChange|ins)\b/);
  assert.equal(documentXml(restored).match(/<w:p\b/g)?.length, 1);
  const accepted = await reviewMore(formatted, "Accept all", /Text formatting/);
  assert.match(documentXml(accepted), /<w:b\b/);
  assert.equal(documentXml(accepted).match(/<w:p\b/g)?.length, 2);
  await reopen(original);
  await editor.click();
  await page.keyboard.press("Control+End");
  await track.click();
  await page.setViewportSize({ width: 1920, height: 760 });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Insert image", exact: true }).click();
  await (await chooser).setFiles({
    name: "test.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
  });
  const pictured = await saveWord();
  assert.match(documentXml(pictured), /<w:ins .*?<w:drawing/s);
  assert.match(documentXml(pictured), /r:embed=/);
  assert.doesNotMatch(documentXml(pictured), /parsererror/);
  const withoutImage = await reviewMore(pictured, "Reject all", /Image inserted/);
  assert.doesNotMatch(documentXml(withoutImage), /<w:drawing/);
  const withImage = await reviewMore(pictured, "Accept all", /Image inserted/);
  assert.match(documentXml(withImage), /r:embed=/);
  await page.setViewportSize({ width: 1100, height: 760 });
  await reopen(withImage);
  await editor.click();
  await page.keyboard.press("Control+End");
  await track.click();
  await page.keyboard.press("Backspace");
  const deleted = await saveWord();
  assert.match(documentXml(deleted), /<w:del .*?<w:drawing/s);
  const recovered = await reviewMore(deleted, "Reject all", /Image deleted/);
  assert.match(documentXml(recovered), /r:embed=/);
  await reopen(accepted);
  await editor.click();
  await page.keyboard.press("Control+End");
  await track.click();
  await page.keyboard.press("Backspace");
  const joined = await saveWord();
  assert.match(documentXml(joined), /<w:pPr>.*?<w:rPr>.*?<w:del /s);
  const separated = await reviewMore(joined, "Reject all", /Paragraphs joined/);
  assert.equal(documentXml(separated).match(/<w:p\b/g)?.length, 2);
  // Exercise the DOCX comparison directly for mixed revisions and a change
  // made after tracking was turned off.
  const resized = zipSync({ ...unzipSync(withImage), [word]: strToU8(documentXml(withImage)
    .replace(/cx="10160"/g, 'cx="20320"')
    .replace("<w:p>", '<w:p><w:pPr><w:jc w:val="center"/></w:pPr>')) });
  const later = zipSync({ ...unzipSync(resized), [word]: strToU8(documentXml(resized).replace("Hello Word", "Hello Word!")) });
  const mixed = await page.evaluate(async inputs => {
    const { WordRevisions } = await import("/src/features/reader/word-revisions.ts");
    const [start, edit, ordinary] = inputs.map(data => new Uint8Array(data));
    const state = new WordRevisions(start);
    state.update(start, true);
    state.update(edit, false);
    const result = state.update(ordinary);
    return Array.from(result);
  }, [withImage, resized, later].map(data => Array.from(data)));
  const combined = new Uint8Array(mixed);
  assert.match(documentXml(combined), /<w:pPrChange /);
  assert.match(documentXml(combined), /<w:del .*?<w:drawing.*?<w:ins .*?<w:drawing/s);
  await reopen(combined);
  await details.click();
  await dialog.getByText(/Image changed/).locator("../..").getByText("Reject", { exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await editor.waitFor();
  const partial = await saveWord();
  assert.match(documentXml(partial), /cx="10160"/);
  assert.doesNotMatch(documentXml(partial), /cx="20320"/);
  assert.match(documentXml(partial), /<w:pPrChange /);
  const reverted = await reviewMore(partial, "Reject all", /Paragraph formatting/);
  assert.doesNotMatch(documentXml(reverted), /w:jc|w:pPrChange/);
  assert.match(documentXml(reverted), /Hello Word!/);
  console.log("Office editing passed");
} finally {
  await browser?.close();
  vite.kill();
}
