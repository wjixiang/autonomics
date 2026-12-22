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
try {
  const page = await browser.newPage({ viewport: { width: 1320, height: 880 }, permissions: ["clipboard-read"] });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const login = await page.request.post(origin + "/api/session", { data: { token } });
  assert(login.ok(), await login.text());
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "en"));
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("nav").first().getByRole("button", { name: "External ACP", exact: true }).click();
  await page.locator(`[data-acp-workspace-open="${workspaceId}"]`).click();
  const tree = page.getByTestId("acp-workspace-files").getByRole("tree");
  await tree.locator('[data-file-row="src"]').click();
  await tree.press("ArrowRight");
  await tree.locator('[data-file-row="src/main.rs"]').click();
  const source = page.getByTestId("acp-workspace-file").and(page.getByRole("region", { name: "src/main.rs" }));
  const line = source.locator(".view-line").filter({ hasText: "double" });
  await line.click();
  await page.keyboard.press("End");
  for (let step = 0; step < 11; step++) await page.keyboard.press("ArrowLeft");
  const response = page.waitForResponse((r) => r.url().endsWith("/lsp/definition"));
  await page.keyboard.press("F12");
  const lookup = await response;
  assert(lookup.ok(), await lookup.text());
  assert.deepEqual((await lookup.json()).items[0], target);
  const definition = page.getByTestId("acp-workspace-file").and(page.getByRole("region", { name: target.path }));
  await definition.locator(".view-line").filter({ hasText: "pub fn double" }).waitFor();
  await page.keyboard.press("Shift+End");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+c" : "Control+c");
  const selection = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(selection, "double(n: i32) -> i32 { n * 2 }");
  await page.keyboard.press("End");
  await page.keyboard.insertText(" // unsaved");
  await page.keyboard.press("F12");
  await page.getByText("Save this file before going to its definition.").waitFor();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
