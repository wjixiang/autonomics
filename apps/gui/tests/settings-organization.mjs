// Verifies the Obsidian-style settings organization:
// 1. Grouped left sidebar navigation (Options / AI & Agents / Execution & Extensions)
//    with WAI-ARIA tablist/tab roles and clean page switching.
// 2. Live search opens matching settings in the correct section.
// 3. Appearance toggles persist via PUT /settings and theme switching updates `html.dark`.
// 4. General language selector switches locale live; narrow viewport has no horizontal overflow.
// Run with: node tests/settings-organization.mjs
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const origin = "http://127.0.0.1:1469";
const server = spawn(
  process.execPath,
  ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", "1469", "--strictPort", "--bypass-lock"],
  { stdio: ["ignore", "pipe", "pipe"] },
);

let output = "";
let browser;
const errors = [];
server.stdout.on("data", (chunk) => { output += chunk; });
server.stderr.on("data", (chunk) => { output += chunk; });

try {
  for (let i = 0; !output.includes(origin); i++) {
    if (server.exitCode !== null || i > 400) throw new Error(output);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  browser = await chromium.launch({
    executablePath:
      process.env.PDF_TEST_CHROMIUM ||
      (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));

  await page.addInitScript(() => {
    localStorage.setItem("autonomics.lang", "en");
    localStorage.setItem("autonomics.theme", "dark");
  });

  const settingWrites = [];
  await page.route(`${origin}/api/session`, (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/**", (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace("/api/v1", "");
    if (path === "/events") return new Promise(() => {});
    if (path === "/state") return route.fulfill({ json: { last_seq: 1 } });
    if (path === "/embedding-config") {
      return route.fulfill({
        json: {
          enabled: true,
          base_url: "http://127.0.0.1:11434",
          model: "qwen3-embedding:0.6b",
          batch_size: 32,
          timeout_secs: 30,
        },
      });
    }
    if (path === "/settings" && req.method() === "PUT") {
      settingWrites.push(req.postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    if (path === "/storage/agents") return route.fulfill({ json: [] });
    if (path === "/gateway/status") return route.fulfill({ json: { running: true } });
    if (path === "/acp/overview") return route.fulfill({ json: { harnesses: [], presets: [], sessions: [] } });
    if (path === "/acp/presets" || path === "/acp/harnesses" || path === "/acp/sessions") {
      return route.fulfill({ json: [] });
    }
    if (path === "/acp/mcp/servers") {
      return route.fulfill({ json: { servers: [], agent_files: {}, agent_problems: {} } });
    }
    if (path === "/acp/mcp/servers/discovered") return route.fulfill({ json: [] });
    if (path === "/acp/skills") {
      return route.fulfill({ json: { skills: [], sources: [], scanned_at: 0 } });
    }
    if (["/acp/skills/providers", "/acp/skills/inventory", "/acp/skills/system"].includes(path)) {
      return route.fulfill({ json: [] });
    }
    return route.fulfill({ status: 404, json: { error: `not mocked: ${path}` } });
  });

  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("main[data-workbench]").waitFor();
  await page.locator("nav").first().getByRole("button", { name: "Settings", exact: true }).click();

  const shell = page.locator("[data-settings-shell]");
  await shell.waitFor();

  // 1. Sidebar groups and default General page.
  for (const group of ["Options", "AI & Agents", "Execution & Extensions"]) {
    await shell.getByText(group, { exact: true }).waitFor();
  }
  assert.equal(await shell.getByRole("tab", { name: "General" }).getAttribute("aria-selected"), "true");

  // 2. Appearance page: theme switching + display switches.
  await shell.getByRole("tab", { name: "Appearance" }).click();
  assert.equal(await shell.getByRole("tab", { name: "Appearance" }).getAttribute("aria-selected"), "true");
  await shell.getByLabel("Collapse thinking").click();
  assert.deepEqual(settingWrites, [{ key: "collapse_thinking", value: "1" }]);

  await shell.getByLabel("Color scheme").click();
  await page.getByRole("option", { name: "Light", exact: true }).click();
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains("dark")), false);
  await shell.getByLabel("Color scheme").click();
  await page.getByRole("option", { name: "Dark", exact: true }).click();
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains("dark")), true);

  // 3. Search for an editor setting and open its page.
  const search = shell.locator("[data-settings-search]");
  await search.fill("Monaco");
  await shell.locator("[data-settings-search-results]").getByRole("button", { name: /Editor settings/ }).click();
  const monacoTab = shell.getByRole("tab", { name: "Monaco Editor", exact: true });
  assert.equal(await monacoTab.getAttribute("aria-selected"), "true");
  const monacoSettings = shell.locator('[data-setting-id="monaco-editor"]');
  const fontSize = monacoSettings.getByRole("spinbutton", { name: "Font size" });
  const applyMonaco = monacoSettings.getByRole("button", { name: "Apply", exact: true });
  await fontSize.fill("0");
  await applyMonaco.click();
  assert.equal(await fontSize.evaluate((input) => input.validity.rangeUnderflow), true);
  assert.equal(await page.evaluate(() => localStorage.getItem("autonomics.monaco.options")), null);
  await fontSize.fill("18");
  await monacoSettings.getByRole("button", { name: "Apply", exact: true }).click();
  await monacoSettings.getByRole("status").getByText("Settings applied").waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("autonomics.monaco.options")).fontSize), 18);
  await shell.getByRole("tab", { name: "Appearance" }).click();
  await monacoTab.click();
  assert.equal(await monacoSettings.getByRole("spinbutton", { name: "Font size" }).inputValue(), "18");

  // 4. General page: language switcher updates live.
  await shell.getByRole("tab", { name: "General" }).click();
  await shell.getByLabel("Language").click();
  await page.getByRole("option", { name: "中文", exact: true }).click();
  await shell.getByText("选项", { exact: true }).waitFor();

  // 5. ACP Harnesses, MCP Servers, and Skills mount as independent sidebar tabs inside Settings.
  await shell.getByRole("tab", { name: "ACP Harness" }).click();
  const acpBlock = shell.locator('[data-settings-block="acp"]');
  await acpBlock.waitFor();
  assert.equal(await acpBlock.getByRole("button", { name: "MCP 服务", exact: true }).count(), 0);
  assert.equal(await acpBlock.getByRole("button", { name: "Skills 技能", exact: true }).count(), 0);

  await shell.getByRole("tab", { name: "MCP 服务" }).click();
  await shell.locator('[data-settings-block="acp-mcp"]').waitFor();
  await shell.getByTestId("acp-mcp-panel").waitFor();

  await shell.getByRole("tab", { name: "Skills 技能" }).click();
  await shell.locator('[data-settings-block="acp-skills"]').waitFor();
  await shell.getByTestId("acp-skills-panel").waitFor();

  // 6. Narrow viewport has no horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    "narrow viewport must not overflow horizontally",
  );

  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);
  console.log("PASS: settings-organization.mjs");
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
