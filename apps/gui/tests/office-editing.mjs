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
    [word]: strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>Word</w:t></w:r></w:p></w:body></w:document>'),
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
  console.log("Office editing passed");
} finally {
  await browser?.close();
  vite.kill();
}
