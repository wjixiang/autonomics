import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const script = await readFile(new URL("../../../crates/wiki/assets/canvas-preview.js", import.meta.url), "utf8");
const css = await readFile(new URL("../src/features/wiki/canvas/wiki-canvas.css", import.meta.url), "utf8");
const browser = await chromium.launch({ executablePath: process.env.AUTONOMICS_CHROMIUM });
try {
  const cells = [
    { id: "left", kind: "md", html: "<p>Left</p>", layout: { x: -250, y: -50, width: 200, height: 100 } },
    { id: "right", kind: "note", html: "<p>Right</p>", layout: { x: 50, y: -50, width: 200, height: 100 } },
    { id: "hidden", kind: "md", stored: true, layout: { x: 10000, y: 0 } },
  ];
  const edges = [{
    from_cell_id: "left", to_cell_id: "right", label: "relation",
    from_side: "auto", to_side: "auto", from_end: "none", to_end: "arrow", style: "bezier",
  }];
  // The initial browser window may differ from the requested PNG size.
  const page = await browser.newPage({ viewport: { width: 800, height: 313 } });
  async function preview(region) {
    const data = JSON.stringify({ cells, edges, width: 800, height: 400, region });
    await page.goto("about:blank");
    await page.setContent(`<style>${css}body{margin:0}*{box-sizing:border-box}</style>
      <body><script type="application/json" id="data">${data}</script><script>${script}</script>`);
    return JSON.parse(await page.title());
  }

  const overview = await preview();
  assert.equal(overview.cells, 2);
  assert.equal(overview.bounds.x, -274);
  assert.equal(overview.bounds.width, 548);
  assert.equal(await page.locator(".wiki-canvas-edge-arrow").count(), 1);
  assert.equal(await page.locator(".wiki-canvas-edge-label").textContent(), "relation");
  const region = { x: -250, y: -50, width: 200, height: 200 };
  const crop = await preview(region);
  assert.deepEqual(crop.bounds, region);
  assert.equal(crop.scale, 2);
  assert.deepEqual(await page.locator(".wiki-canvas-wrapper").boundingBox(),
    { x: 200, y: 0, width: 400, height: 400 });
  assert.deepEqual(await page.locator(".wiki-canvas-node").first().boundingBox(),
    { x: 200, y: 0, width: 400, height: 200 });
  // The second card would overlap the right letterbox if clipping were missing.
  assert.equal(await page.evaluate(() => document.elementFromPoint(760, 50)?.closest(".wiki-canvas-node") == null), true);
} finally {
  await browser.close();
}
