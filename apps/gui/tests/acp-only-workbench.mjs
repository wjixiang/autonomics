// Run with node tests/acp-only-workbench.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chromium } from "playwright";

const port = "1498";
const origin = `http://127.0.0.1:${port}`;
const vite = spawn(process.execPath, [
  "node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", port, "--strictPort", "--bypass-lock",
], { stdio: ["ignore", "pipe", "pipe"] });
let output = "";
vite.stdout.on("data", chunk => { output += chunk; });
vite.stderr.on("data", chunk => { output += chunk; });
let browser;
try {
  for (let attempt = 0; !output.includes(origin); attempt++) {
    if (vite.exitCode !== null || attempt >= 300) throw new Error(output);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  browser = await chromium.launch({
    executablePath: process.env.PDF_TEST_CHROMIUM || (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.setDefaultTimeout(15000);
  const calls = [];
  const errors = [];
  page.on("pageerror", error => { errors.push(error.message); console.error(error); });
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "en"));
  await page.route("**/api/session", route => route.fulfill({ json: {} }));
  await page.route("**/api/v1/**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/v1", "");
    calls.push([request.method(), path]);
    if (path === "/events") return new Promise(() => {});
    if (path === "/state") return route.fulfill({ json: { last_seq: 0 } });
    if (path === "/gateway/status") return route.fulfill({ json: { running: true } });
    if (path === "/storage/agents") return route.fulfill({ json: [
      { id: "archive-id", name: "/root/archived", config_json: { preferred_model: "retired:model" } },
    ] });
    if (path === "/agents/%2Froot%2Farchived/context") return route.fulfill({
      json: { agent_id: "archive-id", context: { id: "session-id" } },
    });
    if (path === "/agents/archive-id/sessions/session-id/history") return route.fulfill({ json: [
      { role: "assistant", content: [{ type: "text", text: "Archived response" }] },
    ] });
    if (path === "/acp/harnesses") return route.fulfill({ json: [
      { id: "fixture", preset: "codex", name: "External fixture", enabled: true, permission_mode: "ask", attach_mcp: false },
    ] });
    if (path === "/model-config" || path === "/agents") return route.fulfill({ status: 404, json: {} });
    if (["/acp/presets", "/acp/sessions", "/acp/workspaces"].includes(path)) return route.fulfill({ json: [] });
    return route.fulfill({ status: 404, json: { error: "Unmocked test endpoint" } });
  });
  await page.goto(origin);
  const navigation = page.getByRole("navigation", { name: "Workbench activity bar" });
  await navigation.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.locator("[data-settings-shell]");
  await settings.getByRole("tab", { name: "General", exact: true }).waitFor();
  assert.equal(await settings.getByRole("tab", { name: "Models", exact: true }).count(), 0);
  assert.equal(await settings.getByRole("tab", { name: "Agent runtime", exact: true }).count(), 0);
  await navigation.getByRole("button", { name: "Conversation archive", exact: true }).click();
  await page.getByRole("button", { name: "/root/archived", exact: true }).click();
  await page.getByText("Archived response", { exact: true }).waitFor();
  await page.getByText("Read only", { exact: true }).waitFor();
  assert.equal(await page.getByRole("textbox", { name: "Send message" }).count(), 0);
  const tab = page.getByRole("tab", { name: "archived", exact: true });
  await tab.getByRole("button", { name: "Close archived" }).click();
  await tab.waitFor({ state: "detached" });

  await page.keyboard.press("Control+Shift+p");
  const palette = page.getByRole("dialog");
  await palette.locator("input").fill("New ACP session");
  await palette.getByText("New ACP session", { exact: true }).click();
  const launcher = page.getByRole("dialog", { name: "New ACP session" });
  await launcher.getByText("External fixture", { exact: true }).first().waitFor();
  assert.equal(calls.some(([, path]) => path.startsWith("/model-config")), false);
  assert.equal(calls.some(([method, path]) => method === "POST" && path.startsWith("/agents")), false);
  assert.deepEqual(errors, []);
  console.log("PASS: acp-only-workbench.mjs");
} finally {
  await browser?.close();
  if (vite.exitCode === null) vite.kill();
}
