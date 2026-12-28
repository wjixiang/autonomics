// cargo test --locked -p gateway --test acp_lsp monaco_f12_and_acp_agent_share_one_process -- --ignored
import assert from "node:assert/strict";
import { chromium } from "playwright";

const {
  LSP_TEST_GATEWAY: origin,
  LSP_TEST_TOKEN: token,
  LSP_TEST_WORKSPACE: workspaceId,
  LSP_TEST_DEFINITION: expected,
} = process.env;
assert(origin && token && workspaceId && expected, "Run this test from the Gateway integration suite");
const target = JSON.parse(expected);
const browser = await chromium.launch({
  executablePath: process.env.PDF_TEST_CHROMIUM,
  args: ["--no-sandbox"],
});
async function openFile(page, path) {
  const login = await page.request.post(origin + "/api/session", { data: { token } });
  assert(login.ok(), await login.text());
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "en"));
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("nav").first().getByRole("button", { name: "External ACP", exact: true }).click();
  await page.locator(`[data-acp-workspace-open="${workspaceId}"]`).click();
  if (path === "src/main.rs") {
    const nav = page.locator("nav").first();
    await nav.getByRole("button", { name: "Settings", exact: true }).click();
    await page.locator("[data-settings-shell]").getByRole("tab", { name: "Language servers (LSP)" }).click();
    const registry = page.locator("details").filter({ hasText: "Manage language servers" });
    await registry.locator("summary").click();
    await registry.getByRole("button", { name: "Check connection" }).click();
    await registry.getByText("Handshake successful").waitFor();
    await registry.locator("summary").click();
    await nav.getByRole("button", { name: "External ACP", exact: true }).click();
    await page.locator(`[data-acp-workspace-open="${workspaceId}"]`).click();
  }
  const tree = page.getByTestId("acp-workspace-files").getByRole("tree");
  await tree.locator('[data-file-row="src"]').click();
  await tree.press("ArrowRight");
  await tree.locator(`[data-file-row="${path}"]`).click();
  return page.getByTestId("acp-workspace-file").and(page.getByRole("region", { name: path }));
}

try {
  const page = await browser.newPage({ viewport: { width: 1320, height: 880 }, permissions: ["clipboard-read"] });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let installation;
  await page.route(/\/lsp\/server(\?.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "POST") {
      installation = route.request().postDataJSON();
    } else if (url.searchParams.get("path") !== "src/main.rs") {
      await route.continue();
      return;
    }
    await route.fulfill({ json: {
      analysis: {
        server: "rust-analyzer", installed: Boolean(installation),
        source: installation ? "managed" : null, version: installation?.version ?? null,
      },
      revision: installation ? 1 : 0, selected: installation?.version ?? null,
      previous: null, releases: ["2026-12-21"],
    } });
  });
  const source = await openFile(page, "src/main.rs");
  await source.getByRole("button", { name: "Install rust-analyzer", exact: true }).click();
  await source.getByRole("button", { name: "Manage rust-analyzer", exact: true }).click();
  await page.getByText("Autonomics managed · 2026-12-21").waitFor();
  assert.deepEqual(installation, { path: "src/main.rs", revision: 0, version: "2026-12-21" });
  await page.keyboard.press("Escape");
  const line = source.locator(".view-line").filter({ hasText: "double" });
  const selectSymbol = async () => {
    await line.click();
    await page.keyboard.press("End");
    for (let step = 0; step < 11; step++) await page.keyboard.press("ArrowLeft");
  };
  await source.getByTestId("workspace-diagnostics-status").getByText("2 diagnostics").waitFor();
  await source.locator(".squiggly-error").first().waitFor();
  const command = process.platform === "darwin" ? "Meta" : "Control";
  await selectSymbol();
  await page.keyboard.press(`${command}+k`);
  await page.keyboard.press(`${command}+i`);
  await page.locator(".monaco-hover").getByText("fn double(n: i32) -> i32", { exact: false }).waitFor();
  await page.keyboard.press("Escape");
  await selectSymbol();
  await page.keyboard.press("Shift+F12");
  await source.locator(".peekview-widget").getByText("math.rs", { exact: false }).first().waitFor();
  await page.keyboard.press("Escape");
  await source.locator(".peekview-widget").waitFor({ state: "hidden" });
  await selectSymbol();
  const response = page.waitForResponse((r) => r.url().endsWith("/lsp/query") && r.request().postDataJSON().action === "definition");
  await page.keyboard.press("F12");
  const lookup = await response;
  assert(lookup.ok(), await lookup.text());
  assert.deepEqual((await lookup.json()).items[0], target);
  const definition = page.getByTestId("acp-workspace-file").and(page.getByRole("region", { name: target.path }));
  await definition.locator(".view-line").filter({ hasText: "pub fn double" }).waitFor();
  await page.keyboard.press("Shift+End");
  await page.keyboard.press(`${command}+c`);
  const selection = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(selection, "double(n: i32) -> i32 { n * 2 }");
  await definition.getByTestId("workspace-diagnostics-status").getByText("2 diagnostics").waitFor();
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Home");
  await page.keyboard.insertText("dou");
  await page.keyboard.press("Control+Space");
  await definition.locator(".suggest-widget.visible").getByText("double_test", { exact: true }).waitFor();
  await page.keyboard.press("Enter");
  await definition.locator(".view-line").getByText("double_test()", { exact: true }).waitFor();
  await definition.getByTestId("workspace-diagnostics-status").getByText("2 diagnostics · Draft").waitFor();
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Home");
  for (let step = 0; step < 10; step++) await page.keyboard.press("ArrowRight");
  const draftHover = page.waitForResponse((r) => r.url().endsWith("/lsp/query") &&
    r.request().postDataJSON().action === "hover" && r.request().postDataJSON().draft);
  await page.keyboard.press(`${command}+k`);
  await page.keyboard.press(`${command}+i`);
  assert.equal((await (await draftHover).json()).source, "draft");
  await definition.locator(".monaco-hover").getByText("fn double(n: i32) -> i32", { exact: false }).waitFor();
  await page.keyboard.press("Escape");
  await selectSymbol();
  const crossFile = page.waitForResponse((r) => r.url().endsWith("/lsp/query") &&
    r.request().postDataJSON().action === "hover" &&
    r.request().postDataJSON().path === "src/main.rs");
  await page.keyboard.press(`${command}+k`);
  await page.keyboard.press(`${command}+i`);
  const crossFileResponse = await crossFile;
  const snapshot = crossFileResponse.request().postDataJSON().draft;
  assert(snapshot.documents.some((doc) => doc.path === target.path && doc.text.includes("double_test()")));
  assert.equal((await crossFileResponse.json()).source, "draft");

  await page.keyboard.press("Escape");
  const draftDefinition = page.waitForResponse((r) => r.url().endsWith("/lsp/query") &&
    r.request().postDataJSON().action === "definition" && r.request().postDataJSON().draft);
  await page.keyboard.press("F12");
  const draftTarget = await (await draftDefinition).json();
  assert.equal(draftTarget.source, "draft");
  assert.equal(draftTarget.items[0].path, target.path);
  assert.notEqual(draftTarget.items[0].revision, target.revision);
  await definition.locator(".view-line").getByText("double_test()", { exact: true }).waitFor();

  const secondWindow = await browser.newPage({ viewport: { width: 1320, height: 880 } });
  secondWindow.setDefaultTimeout(15000);
  secondWindow.on("pageerror", (error) => errors.push(error.message));
  const savedFile = await openFile(secondWindow, target.path);
  await savedFile.getByTestId("workspace-diagnostics-status").getByText("2 diagnostics", { exact: true }).waitFor();
  await savedFile.locator(".view-line").filter({ hasText: "pub fn double" }).waitFor();
  assert.equal(await savedFile.locator(".view-line").filter({ hasText: "double_test()" }).count(), 0);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
