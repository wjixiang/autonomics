import assert from "node:assert/strict";
import { createServer } from "vite";
import { chromium } from "playwright";

export async function publish(base, dir, request) {
  const target = new URL(base);
  process.env.AUTONOMICS_STATE_DIR = dir;
  process.env.AUTONOMICS_HTTP_API_ADDR = target.host;
  process.env.AUTONOMICS_HTTP_API_TOKEN = "synthetic";
  const server = await createServer({
    server: { host: "127.0.0.1", port: 14599, strictPort: true },
    logLevel: "error",
  });
  await server.listen();
  const browser = await chromium.launch({
    executablePath: process.env.PDF_TEST_CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  try {
    const create = async (title) => {
      const response = await fetch(
        target.origin + "/api/v1/bib/articles/manual",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "",
            title,
            source: "manual",
            abstract: "private content",
            authors: [],
            keywords: [],
            identifiers: [],
            pub_types: [],
          }),
        },
      );
      return (await response.json()).article;
    };
    await create("Private");
    const selected = await create("Published");
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    const origin = "http://127.0.0.1:14599/";
    await page.route(origin, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<html lang='en'><body></body></html>",
      }),
    );
    await page.goto(origin);
    await page.evaluate(async (id) => {
      await import("/src/app.css");
      const { default: runtime } = await import("/@react-refresh");
      runtime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => (t) => t;
      window.__vite_plugin_react_preamble_installed__ = true;
      const { mountBibliography } =
        await import("/tests/bibliography-menu-mount.tsx");
      mountBibliography(document.body, { focusArticleId: id, focusNonce: 1 });
    }, selected.id);
    await page.getByText("Published", { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "Open library menu" }).click();
    await page.getByRole("menuitem", { name: "Devices and teams" }).click();
    await page
      .getByPlaceholder("新库名称或已恢复的库 ID")
      .fill("Selected only");
    await page.getByRole("button", { name: "创建个人副本" }).click();
    await page.getByText(/请立即保管密钥/).waitFor();
    const key = await page.getByPlaceholder("库成员密钥").inputValue();
    await page.getByRole("button", { name: /复制选中条目/ }).click();
    await page.getByText(/已复制 1 条/).waitFor();
    const snapshot = await request(key, { op: "pull", device: "verify" });
    assert.deepEqual(Object.keys(snapshot.records), [selected.id]);
    assert.equal(snapshot.records[selected.id].values.title, "Published");
    assert.ok(!JSON.stringify(snapshot).includes("private content"));
    console.log("PASS GUI creation, selective sharing, no private abstract");
  } finally {
    await browser.close();
    await server.close();
  }
}
