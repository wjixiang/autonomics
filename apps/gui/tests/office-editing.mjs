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
  assert.equal(await page.locator(".ms-bar").count(), 0);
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
  const panel = page.getByRole("complementary", { name: "Review changes" });
  async function closeReview() {
    assert.equal(await panel.getByRole("button", { name: /^Apply/ }).count(), 0);
    await panel.getByRole("button", { name: "Close" }).click();
    await panel.waitFor({ state: "hidden" });
    await editor.waitFor();
  }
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
    if (action === "Reject") {
      await editor.click();
      await page.keyboard.press("Control+End");
      await track.click();
      await page.waitForFunction(() => document.querySelector(".office-revisions button")?.ariaPressed === "true");
    }
    await review.click();
    await panel.getByText("Text replaced", { exact: false }).waitFor();
    assert.equal(await panel.locator("del").innerText(), "d");
    assert.equal(await panel.locator("ins").innerText(), "新");
    const mounted = await editor.elementHandle();
    await panel.getByText(action + " remaining", { exact: true }).click();
    await panel.getByText("No pending changes").waitFor();
    assert.ok(await mounted.evaluate(el => el.isConnected));
    await closeReview();
    const parts = unzipSync(await saveWord());
    const xml = strFromU8(parts[word]);
    assert.doesNotMatch(xml, /<w:(ins|del)\b/);
    assert.equal(xml.replace(/<[^>]+>/g, "").trim(), action === "Reject" ? "Hello Word" : "Hello Wor新");
    assert.deepEqual(parts[media], unzipSync(revised)[media]);
    if (action === "Reject") {
      await page.waitForFunction(() => document.querySelector(".office-revisions button")?.ariaPressed === "true");
      await editor.click();
      await page.keyboard.press("Control+End");
      await page.keyboard.insertText("继续校对");
      const continued = strFromU8(unzipSync(await saveWord())[word]);
      assert.match(continued, /<w:ins .*?<w:t[^>]*>继续校对<\/w:t>/s);
    }
  }
  async function reopen(data) {
    fixtures.docx = data;
    await open("docx", false);
    await editor.waitFor({ state: "detached" });
    await open("docx", true);
    await editor.waitFor();
  }
  async function reviewMore(data, action, label) {
    await reopen(data);
    await review.click();
    await panel.getByRole("article").waitFor();
    if (!await panel.getByText(label).count()) await panel.getByRole("button", { name: "Next change" }).click();
    await panel.getByText(label).waitFor();
    if (label.test("Image inserted")) await panel.locator("img").waitFor();
    await panel.getByText(action, { exact: true }).click();
    await closeReview();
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
  const restored = await reviewMore(formatted, "Reject remaining", /Paragraph split/);
  assert.doesNotMatch(documentXml(restored), /<w:(b|rPrChange|ins)\b/);
  assert.equal(documentXml(restored).match(/<w:p\b/g)?.length, 1);
  const accepted = await reviewMore(formatted, "Accept remaining", /Text formatting/);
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
  const withoutImage = await reviewMore(pictured, "Reject remaining", /Image inserted/);
  assert.doesNotMatch(documentXml(withoutImage), /<w:drawing/);
  const withImage = await reviewMore(pictured, "Accept remaining", /Image inserted/);
  assert.match(documentXml(withImage), /r:embed=/);
  await page.setViewportSize({ width: 1100, height: 760 });
  await reopen(withImage);
  await editor.click();
  await page.keyboard.press("Control+End");
  await track.click();
  await page.keyboard.press("Backspace");
  const deleted = await saveWord();
  assert.match(documentXml(deleted), /<w:del .*?<w:drawing/s);
  const recovered = await reviewMore(deleted, "Reject remaining", /Image deleted/);
  assert.match(documentXml(recovered), /r:embed=/);
  await reopen(accepted);
  await editor.click();
  await page.keyboard.press("Control+End");
  await track.click();
  await page.keyboard.press("Backspace");
  const joined = await saveWord();
  assert.match(documentXml(joined), /<w:pPr>.*?<w:rPr>.*?<w:del /s);
  const separated = await reviewMore(joined, "Reject remaining", /Paragraphs joined/);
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
    await state.update(start, true, false);
    await state.update(edit, false, false);
    const result = await state.update(ordinary);
    return Array.from(result);
  }, [withImage, resized, later].map(data => Array.from(data)));
  const combined = new Uint8Array(mixed);
  assert.match(documentXml(combined), /<w:pPrChange /);
  assert.match(documentXml(combined), /<w:del .*?<w:drawing.*?<w:ins .*?<w:drawing/s);
  await reopen(combined);
  await review.click();
  await panel.getByRole("button", { name: "Next change" }).click();
  const imageChange = panel.getByRole("article").filter({ hasText: "Image changed" });
  await imageChange.getByText("Reject", { exact: true }).click();
  await panel.getByRole("status", { name: "1 pending" }).waitFor();
  await panel.getByRole("button", { name: "Undo" }).click();
  await panel.getByRole("status", { name: "2 pending" }).waitFor();
  await panel.getByRole("button", { name: "Redo" }).click();
  await panel.getByRole("status", { name: "1 pending" }).waitFor();
  await panel.getByText("Accept remaining").click();
  await panel.getByText("No pending changes").waitFor();
  await panel.getByRole("button", { name: "Undo" }).click();
  await panel.getByRole("status", { name: "1 pending" }).waitFor();
  await closeReview();
  const partial = await saveWord();
  assert.match(documentXml(partial), /cx="10160"/);
  assert.doesNotMatch(documentXml(partial), /cx="20320"/);
  assert.match(documentXml(partial), /<w:pPrChange /);
  const reverted = await reviewMore(partial, "Reject remaining", /Paragraph formatting/);
  assert.doesNotMatch(documentXml(reverted), /w:jc|w:pPrChange/);
  assert.match(documentXml(reverted), /Hello Word!/);
  // Keep the in-document review controls without the replacement input.
  const inlineDocument = zipSync({ [word]: strToU8(documentXml(original).replace("<w:body>",
    "<w:body><w:p><w:r><w:t>Introduction</w:t></w:r></w:p>")) });
  await reopen(inlineDocument);
  const beforeInline = await editor.elementHandle();
  await editor.locator('[data-pa="1"]').click();
  await page.keyboard.press("End");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowLeft");
  assert.equal(await page.getByRole("button", { name: "Inline revision", exact: true }).count(), 0);
  await page.keyboard.press("Alt+i");
  assert.equal(await page.getByRole("textbox", { name: "Revision text" }).count(), 0);
  assert.equal(await panel.count(), 0);
  await track.click();
  await page.keyboard.insertText("世界");
  await page.waitForFunction(() => window.office.state.dirty);
  await review.click();
  await panel.locator("ins").waitFor();
  assert.equal(await panel.locator("del").innerText(), "Word");
  assert.equal(await panel.locator("ins").innerText(), "世界");
  for (const width of [1100, 620]) {
    await page.setViewportSize({ width, height: 760 });
    await page.waitForFunction(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const controls = rect(".word-review article");
      return controls.top >= rect('.de-page [data-pa="0"]').bottom - 1 &&
        controls.bottom <= rect('.de-page [data-pa="1"]').top + 1 &&
        controls.right <= innerWidth && controls.width > innerWidth / 2;
    });
  }
  await panel.getByRole("button", { name: "Accept", exact: true }).click();
  await panel.getByText("No pending changes").waitFor();
  await panel.press("Control+z");
  await panel.locator("ins").waitFor();
  await panel.getByRole("button", { name: "Reject", exact: true }).click();
  await panel.getByText("No pending changes").waitFor();
  await closeReview();
  assert.ok(await beforeInline.evaluate(el => el.isConnected));
  assert.equal(await editor.locator('[data-pa="1"]').innerText(), "Hello Word");
  const inlineXml = documentXml(await saveWord());
  assert.doesNotMatch(inlineXml, /世界|<w:(ins|del)\b|wr-break|Revision text/);
  // Word stores some characters as elements inside a tracked run.
  const replacements = zipSync({ [word]: strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    <w:p><w:r><w:t>Study </w:t></w:r>
      <w:del w:id="0" w:author="Reviewer"><w:r><w:delText>old</w:delText></w:r></w:del>
      <w:ins w:id="1" w:author="Reviewer"><w:r><w:t>sleep</w:t><w:noBreakHyphen/><w:t>AF</w:t></w:r></w:ins>
      <w:r><w:t> and </w:t></w:r>
      <w:ins w:id="2" w:author="Reviewer"><w:r><w:t>pheno</w:t><w:softHyphen/><w:t>type</w:t></w:r></w:ins>
      <w:ins w:id="3" w:author="Reviewer"><w:r><w:noBreakHyphen/></w:r></w:ins>
    </w:p></w:body></w:document>`) });
  await reopen(replacements);
  await review.click();
  await panel.getByRole("status", { name: "3 pending" }).waitFor();
  assert.equal(await panel.locator("ins").textContent(), "sleep\u2011AF");
  await panel.getByText("Accept remaining").click();
  await panel.getByText("No pending changes").waitFor();
  assert.equal(await editor.locator("[data-tc]").count(), 0);
  assert.equal(await editor.locator('[data-pa="0"]').textContent(), "Study sleep\u2011AF and pheno\u00adtype\u2011");
  await panel.getByRole("button", { name: "Undo" }).click();
  await panel.getByRole("status", { name: "3 pending" }).waitFor();
  await panel.getByText("Reject remaining").click();
  await panel.getByText("No pending changes").waitFor();
  await closeReview();
  const rejectedXml = documentXml(await saveWord());
  assert.match(rejectedXml, /old/);
  assert.doesNotMatch(rejectedXml, /sleep|pheno|noBreakHyphen|<w:(ins|del)\b/);
  // Reference fields have invisible instruction runs, including an end marker
  // after the last visible character. Keep these in the selected revision.
  const reference = n => `<w:r><w:fldChar w:fldCharType="begin"/></w:r>
    <w:r><w:instrText xml:space="preserve"> REF Bookmark${n} \\h </w:instrText></w:r>
    <w:r><w:fldChar w:fldCharType="separate"/></w:r>
    <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>${n}</w:t></w:r>
    <w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const removedReference = reference(4).replaceAll("w:instrText", "w:delInstrText").replaceAll("w:t>", "w:delText>");
  const longText = "The study examined the evidence. ".repeat(90);
  const withFields = zipSync({ [word]: strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    <w:p><w:pPr><w:spacing w:line="540" w:lineRule="exact"/></w:pPr><w:r><w:t>Introduction</w:t></w:r>${reference(1)}
      <w:del w:id="81" w:author="Reviewer"><w:r><w:delText>Old findings</w:delText></w:r>${removedReference}</w:del>
      <w:ins w:id="82" w:author="Reviewer"><w:r><w:t>${longText}</w:t></w:r>${reference(2)}
        <w:r><w:t>Results</w:t></w:r>${reference(3)}</w:ins>
      <w:ins w:id="83" w:author="Reviewer"><w:r><w:t>Adjacent</w:t></w:r></w:ins>
    </w:p></w:body></w:document>`) });
  for (const action of ["Accept", "Reject"]) {
    await reopen(withFields);
    const prefix = action === "Reject" ? "Draft " : "";
    if (prefix) {
      // Editing nearby makes the engine serialize field runs separately.
      await editor.click();
      await page.keyboard.press("Control+Home");
      await page.keyboard.insertText(prefix);
      const pending = documentXml(await saveWord());
      assert.equal(pending.match(/<w:ins\b/g)?.length, 2);
      assert.equal(pending.match(/<w:del\b/g)?.length, 1);
      assert.match(pending, /<w:delInstrText\b/);
    }
    await review.click();
    await panel.getByRole("status", { name: "2 pending" }).waitFor();
    assert.equal(await panel.locator("del").textContent(), "Old findings4");
    assert.equal(await panel.locator("ins").textContent(), longText + "2Results3");
    await page.waitForFunction(expected => {
      const ranges = CSS.highlights.get("word-selection");
      return document.querySelector(".de-pages .de-p[data-from]") && ranges && [...ranges].join("") === expected;
    }, "Old findings4" + longText + "2Results3");
    await panel.getByRole("button", { name: action, exact: true }).click();
    await panel.getByRole("status", { name: "1 pending" }).waitFor();
    assert.equal(await panel.locator("ins").textContent(), "Adjacent");
    assert.deepEqual(await editor.locator("[data-tc]").allTextContents(), ["Adjacent"]);
    await page.waitForFunction(() => {
      const box = document.querySelector(".word-review article").getBoundingClientRect();
      return box.top >= 0 && box.bottom <= innerHeight;
    });
    await panel.getByRole("button", { name: "Undo" }).click();
    await panel.getByRole("status", { name: "2 pending" }).waitFor();
    await panel.getByText(action + " remaining").click();
    await panel.getByText("No pending changes").waitFor();
    await closeReview();
    const xml = documentXml(await saveWord());
    assert.doesNotMatch(xml, /<w:(ins|del|delInstrText)\b/);
    const ids = action === "Accept" ? ["1", "2", "3"] : ["1", "4"];
    assert.deepEqual([...xml.matchAll(/ REF Bookmark(\d+) \\h /g)].map(m => m[1]), ids);
    assert.equal(xml.match(/<w:fldChar\b/g)?.length, ids.length * 3);
    assert.equal(xml.match(/w:val="superscript"/g)?.length, ids.length);
    const visible = [...xml.matchAll(/<w:t\b[^>]*>(.*?)<\/w:t>/gs)].map(m => m[1]).join("");
    assert.equal(visible, prefix + "Introduction1" + (action === "Accept" ? longText + "2Results3Adjacent" : "Old findings4"));
  }
  // Large review queues must not remount the editor or displace earlier
  // typing when the batch is undone. Inspect the document before saving.
  const paragraphs = Array.from({ length: 981 }, (_, i) =>
    `<w:p><w:r><w:t>Line ${i} </w:t></w:r><w:ins w:author="Reviewer" w:id="${i + 1}"><w:r><w:t>new ${i}</w:t></w:r></w:ins></w:p>`);
  await reopen(zipSync({ [word]: strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p><w:r><w:t>Intro</w:t></w:r></w:p>' + paragraphs.join("") + "</w:body></w:document>") }));
  const sameEditor = await editor.elementHandle();
  await page.getByText("Intro", { exact: true }).click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" draft");
  await page.waitForFunction(() => window.office.state.dirty);
  await review.click();
  const remaining = n => panel.getByRole("status", { name: n + " pending", exact: true }).waitFor();
  await remaining(981);
  assert.equal(await panel.getByRole("article").count(), 1);
  await editor.locator('[data-pa="2"] [data-tc]').click();
  await panel.locator("ins").filter({ hasText: /^new 1$/ }).waitFor();
  await panel.getByRole("button", { name: "Previous change" }).click();
  const firstChange = panel.getByRole("article").first();
  await firstChange.getByText("Accept", { exact: true }).click();
  await remaining(980);
  assert.equal(await editor.locator('[data-pa="1"] [data-tc]').count(), 0);
  await firstChange.getByText("Reject", { exact: true }).click();
  await remaining(979);
  assert.doesNotMatch(await editor.locator('[data-pa="2"]').innerText(), /new 1/);
  await panel.getByText("Accept remaining").click();
  await panel.getByText("No pending changes").waitFor();
  await panel.getByRole("button", { name: "Undo" }).click();
  await remaining(979);
  await panel.press("Control+z");
  await remaining(980);
  await panel.press("Control+z");
  await remaining(981);
  await closeReview();
  assert.ok(await sameEditor.evaluate(el => el.isConnected));
  assert.match(await editor.locator('[data-pa="0"]').innerText(), /draft/);
  await editor.click();
  await page.keyboard.press("Control+z");
  await page.waitForFunction(() => document.querySelector('[data-pa="0"]')?.textContent === "Intro");
  const draft = ["Abstract", "中文 test", "Results", "Figure 1. Samples", "TODO", "References", "Smith 2025"];
  await page.setViewportSize({ width: 1180, height: 760 });
  await reopen(zipSync({ [word]: strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    draft.map(line => "<w:p><w:r><w:t>" + line + "</w:t></w:r></w:p>").join("") + "</w:body></w:document>") }));
  const writing = page.getByRole("complementary", { name: "Manuscript navigation" });
  const tool = name => page.getByRole("button", { name, exact: true });
  await tool("Manuscript").click();
  await writing.getByText("Abstract").waitFor();
  const counts = writing.locator(".ms-stats strong");
  assert.deepEqual(await counts.allTextContents(), ["9", "12"]);
  await writing.getByText("Captions 1").click();
  await writing.getByText("Figure 1. Samples").waitFor();
  await writing.getByText("Checks 1").click();
  await writing.getByText("TODO").waitFor();
  await editor.locator('[data-pa="1"]').click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" group");
  await counts.first().filter({ hasText: /^10$/ }).waitFor();
  await editor.locator('[data-pa="3"]').click();
  await page.keyboard.press("End");
  await tool("Symbols").click();
  await page.locator(".ms-palette").getByText("β", { exact: true }).click();
  await editor.getByText("Figure 1. Samplesβ").waitFor();
  await page.keyboard.press("Control+z");
  await editor.getByText("Figure 1. Samples", { exact: true }).waitFor();
  await page.keyboard.press("Control+y");
  await editor.getByText("Figure 1. Samplesβ").waitFor();
  await tool("Focus").click();
  await page.locator(".de-ebar-host").waitFor({ state: "hidden" });
  await tool("Exit focus").waitFor();
  await page.keyboard.press("Escape");
  await tool("Focus").waitFor();
  assert.match(documentXml(await saveWord()), /Samplesβ/);
  await page.setViewportSize({ width: 570, height: 700 });
  await tool("Manuscript").click();
  await writing.getByText("Results").click();
  await writing.waitFor({ state: "hidden" });
  await page.waitForFunction(() => getSelection()?.anchorNode?.parentElement?.closest("[data-pa]")?.dataset.pa === "2");
  console.log("Office editing passed");
} finally {
  await browser?.close();
  vite.kill();
}
