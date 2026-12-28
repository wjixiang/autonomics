// cargo test --locked -p gateway --test acp_lsp enable_texlab_in_monaco -- --ignored
import assert from "node:assert/strict";
import { chromium } from "playwright";

const { LSP_TEST_GATEWAY: origin, LSP_TEST_TOKEN: token, LSP_TEST_WORKSPACE: workspaceId } = process.env;
assert(origin && token && workspaceId, "Run from the Gateway integration suite");
const browser = await chromium.launch({ executablePath: process.env.PDF_TEST_CHROMIUM, args: ["--no-sandbox"] });
try {
  const page = await browser.newPage({ viewport: { width: 1320, height: 880 } });
  page.setDefaultTimeout(12000);
  page.on("pageerror", error => console.error(error.message));
  const login = await page.request.post(origin + "/api/session", { data: { token } });
  assert(login.ok(), await login.text());
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "en"));
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  const nav = page.locator("nav").first();
  await nav.getByRole("button", { name: "External ACP", exact: true }).click();
  await page.locator(`[data-acp-workspace-open="${workspaceId}"]`).click();
  await page.getByTestId("acp-workspace-files").locator('[data-file-row="main.tex"]').click();
  const file = page.getByTestId("acp-workspace-file");
  const settings = page.locator("[data-settings-shell]");
  const access = settings.getByRole("combobox", { name: "Global access" });
  await file.getByRole("button", { name: "Manage texlab" }).waitFor();
  const line = file.locator(".view-line").filter({ hasText: "See" });
  await line.click();
  await page.keyboard.press("End");
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft");
  await line.getByText("sec:intro", { exact: true }).hover();
  await page.locator(".monaco-hover").getByText(/Introduction/).first().waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("F12");
  await file.locator(".active-line-number").filter({ hasText: /^3$/ }).waitFor();
  await file.locator(".view-line").filter({ hasText: /^.sect$/ }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+Home");
  await page.keyboard.type("\\frac", { delay: 80 });
  await file.locator(".suggest-widget.visible").getByText(/^frac$/).first().waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Space");
  await file.locator(".suggest-widget.visible").getByText(/^frac$/).first().waitFor();
  await page.keyboard.press("Escape");
  await nav.getByRole("button", { name: "Settings", exact: true }).click();
  await settings.getByRole("tab", { name: "Language servers (LSP)" }).click();
  assert.equal(await access.innerText(), "Editor");
  await access.click();
  await page.getByRole("option", { name: "Off", exact: true }).click();
  await settings.getByText("Off", { exact: true }).waitFor();
  await page.getByRole("tab", { name: /main.tex/ }).first().click();
  await file.getByRole("button", { name: "LSP off" }).click();
  assert.equal(await access.innerText(), "Off");
} finally {
  await browser.close();
}
