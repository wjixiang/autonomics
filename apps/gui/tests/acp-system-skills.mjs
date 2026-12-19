// Run with: node tests/acp-system-skills.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chromium } from "playwright";

const port = "1482";
const origin = `http://127.0.0.1:${port}`;
const server = spawn(
  process.execPath,
  ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", port, "--strictPort", "--bypass-lock"],
  { stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
let browser;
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
  page.setDefaultNavigationTimeout(60000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "en"));

  const skillId = "autonomics-evidence";
  const workspace = { id: "fixture", kind: "managed", name: "Evidence workspace", root_path: "/workspace", archived: false };
  const harnesses = [
    { id: "fixture-pi", preset: "pi", name: "Pi fixture", enabled: true },
    { id: "fixture-codex", preset: "codex", name: "Codex fixture", enabled: true },
    { id: "fixture-claude", preset: "claude-code", name: "Claude fixture", enabled: true },
  ];
  let current = { skill_id: skillId, version: "1.0.0", previous_version: null, revision: "r1", harness_ids: ["fixture-codex", "fixture-unavailable"] };
  let global = { skill_id: skillId, version: null, previous_version: null, revision: null, harness_ids: [] };
  let conflict = true;
  const previews = [];
  const writes = [];
  await page.route(`${origin}/api/session`, (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/v1", "");
    if (path === "/events") return new Promise(() => {});
    if (path === "/state") return route.fulfill({ json: { last_seq: 0, agents: [], contexts: {} } });
    if (path === "/model-config") return route.fulfill({ json: { active_model: null, models: [], providers: [], groups: [] } });
    if (path === "/embedding-config") {
      return route.fulfill({ json: { enabled: false, base_url: "", model: "", batch_size: 32, timeout_secs: 30 } });
    }
    if (path === "/gateway/status") return route.fulfill({ json: { running: true } });
    if (path === "/acp/skills/providers") return route.fulfill({ json: ["codex", "claude-code", "pi"].map(id => ({ id, display_name: id })) });
    if (path === "/acp/harnesses") return route.fulfill({ json: harnesses });
    if (path === "/acp/workspaces") return route.fulfill({ json: [workspace] });
    if (path === "/acp/skills") return route.fulfill({ json: {
      skills: Array.from({ length: 123 }, (_, index) => {
        const name = `local-fixture-${index + 1}`;
        return { id: name, name, description: "A local skill", source_label: "User skills",
          directory_path: `/skills/${name}`, scope: "global", visible_to: ["pi"] };
      }),
      sources: [], scanned_at: 0,
    } });
    if (["/acp/presets", "/acp/sessions", "/storage/agents", "/acp/skills/providers", "/acp/skills/installed"].includes(path)) {
      return route.fulfill({ json: [] });
    }
    if (path === "/acp/skills/system") {
      return route.fulfill({ json: [{ id: skillId, version: "2.0.0", required_tools: ["wiki_search"] }] });
    }
    if (path === "/acp/skills/system/preview") {
      const input = request.postDataJSON();
      assert.equal(input.skill_id, skillId);
      if (input.workspace_id === undefined) {
        return route.fulfill({ json: {
          current: global,
          version: "2.0.0",
          placements: [{ provider: "shared", path: "/home/fixture/.agents/skills/autonomics-evidence", action: "install" }],
          conflicts: [],
        } });
      }
      assert.equal(input.workspace_id, workspace.id);
      previews.push(input);
      const version = input.action === "rollback" ? current.previous_version : input.version ?? current.version;
      return route.fulfill({ json: {
        current,
        version,
        placements: [{
          provider: "claude-code",
          path: "/workspace/.claude/skills/autonomics-evidence",
          action: version === current.version ? "install" : "update",
          conflict: conflict ? "A user skill occupies this path." : null,
        }],
        conflicts: conflict ? ["/workspace/.claude/skills/autonomics-evidence: A user skill occupies this path."] : [],
      } });
    }
    if (path === "/acp/skills/system/global") {
      if (request.method() === "GET") return route.fulfill({ json: [global] });
      assert.equal(request.method(), "PUT");
      const input = request.postDataJSON();
      assert.equal(input.revision, global.revision);
      assert.equal(input.workspace_id, undefined);
      assert.deepEqual(input.harness_ids, ["fixture-pi", "fixture-codex", "fixture-claude"]);
      global = { ...global, version: "2.0.0", revision: "global-1", harness_ids: input.harness_ids };
      return route.fulfill({ json: global });
    }
    if (path === `/acp/workspaces/${workspace.id}/system-skills`) {
      if (request.method() === "GET") return route.fulfill({ json: [current] });
      assert.equal(request.method(), "PUT");
      const input = request.postDataJSON();
      assert.equal(input.revision, current.revision);
      writes.push(input);
      const version = input.action === "rollback" ? current.previous_version : input.version ?? current.version;
      current = {
        ...current,
        version,
        previous_version: input.action === "rollback" ? null : version === current.version ? current.previous_version : current.version,
        revision: `r${writes.length + 1}`,
        harness_ids: input.harness_ids,
      };
      return route.fulfill({ json: current });
    }
    return route.fulfill({ status: 404, json: { error: `not mocked: ${path}` } });
  });

  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("nav").first().getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator("[data-settings-shell]").getByRole("tab", { name: "Skills", exact: true }).click();
  const search = page.getByPlaceholder("Search skills by name, description, or harness…");
  const table = page.getByRole("table", { name: "Skills" });
  const pagination = page.getByRole("navigation", { name: "Skill pages" });
  const next = pagination.getByRole("button", { name: "Next", exact: true });
  const previous = pagination.getByRole("button", { name: "Previous", exact: true });
  await page.getByText("124 matching skills").waitFor();
  assert.equal(await table.locator("tbody tr").count(), 20);
  assert.equal(await previous.isDisabled(), true);
  await table.getByText("local-fixture-1", { exact: true }).waitFor();
  for (let pageNumber = 2; pageNumber <= 7; pageNumber++) {
    await next.click();
    await pagination.getByText(`Page ${pageNumber} of 7`).waitFor();
  }
  await table.getByText("local-fixture-123", { exact: true }).waitFor();
  assert.equal(await table.locator("tbody tr").count(), 4);
  assert.equal(await next.isDisabled(), true);
  await previous.click();
  await pagination.getByText("Page 6 of 7").waitFor();
  await search.fill("local-fixture");
  await pagination.getByText("Page 1 of 7").waitFor();
  await search.clear();
  await page.getByText(skillId, { exact: true }).waitFor();
  assert.equal(await page.getByTestId("acp-system-skills").count(), 0);
  await search.fill("does-not-match");
  assert.equal(await page.getByRole("button", { name: "Manage installation" }).count(), 0);
  await search.fill(skillId);
  assert.equal(await page.getByText("local-fixture-1", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Manage installation" }).click();
  const panel = page.getByTestId("acp-system-skills");
  const globalScope = panel.getByRole("button", { name: "Install globally", exact: true });
  const workspaceScope = panel.getByRole("button", { name: "Install in a workspace", exact: true });
  await panel.getByText("Global installation targets").waitFor();
  assert.equal(await globalScope.getAttribute("aria-pressed"), "true");
  assert.equal(await panel.getByRole("combobox").count(), 0);
  await panel.getByRole("checkbox", { name: "Select all available targets" }).click();
  await panel.getByRole("button", { name: "Preview changes" }).click();
  await panel.getByText("/home/fixture/.agents/skills/autonomics-evidence", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "Apply changes" }).click();
  await panel.getByText("Installed version 2.0.0").waitFor();
  await workspaceScope.click();
  await panel.getByRole("combobox", { name: "Workspace" }).waitFor();
  await panel.getByText("Installation targets for this workspace").waitFor();
  const preview = panel.getByTestId("acp-system-skill-preview");
  const apply = preview.getByRole("button", { name: "Apply changes" });

  const selectAll = panel.getByRole("checkbox", { name: "Select all available targets" });
  const codex = panel.getByRole("checkbox", { name: "Codex fixture" });
  const claude = panel.getByRole("checkbox", { name: "Claude fixture" });
  const pi = panel.getByRole("checkbox", { name: "Pi fixture" });
  const unavailable = panel.getByRole("checkbox", { name: "fixture-unavailable (unavailable)" });
  await panel.getByText("Installed version 1.0.0").waitFor();
  assert.equal(await codex.isChecked(), true);
  assert.equal(await selectAll.getAttribute("aria-checked"), "mixed");
  await selectAll.press("Space");
  assert.equal(await selectAll.isChecked(), true);
  assert.equal(await codex.isChecked(), true);
  assert.equal(await claude.isChecked(), true);
  assert.equal(await pi.isChecked(), true);
  await panel.getByText("Select all available targets", { exact: true }).click();
  assert.equal(await selectAll.getAttribute("aria-checked"), "false");
  assert.equal(await codex.isChecked(), false);
  assert.equal(await claude.isChecked(), false);
  assert.equal(await pi.isChecked(), false);
  assert.equal(await unavailable.isChecked(), true);
  assert.equal(previews.length, 0);
  assert.equal(writes.length, 0);
  await unavailable.uncheck();
  await codex.check();
  await claude.check();
  await panel.getByRole("button", { name: "Preview changes" }).click();
  await preview.getByText("A user skill occupies this path.").waitFor();
  await preview.getByText("wiki_search", { exact: true }).waitFor();
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await preview.getByText("A user skill occupies this path.").count(), 1);
  assert.equal(writes.length, 0);

  conflict = false;
  await selectAll.click();
  await preview.waitFor({ state: "hidden" });
  assert.equal(await selectAll.isChecked(), true);
  await panel.getByRole("button", { name: "Preview changes" }).click();
  await preview.getByText("/workspace/.claude/skills/autonomics-evidence", { exact: true }).waitFor();
  assert.deepEqual(previews.at(-1).harness_ids, ["fixture-codex", "fixture-claude", "fixture-pi"]);
  await apply.click();
  await preview.waitFor({ state: "hidden" });
  assert.deepEqual(writes[0].harness_ids, ["fixture-codex", "fixture-claude", "fixture-pi"]);

  await panel.getByRole("button", { name: "Preview update to 2.0.0" }).click();
  await preview.getByText("Target version 2.0.0").waitFor();
  await apply.click();
  await panel.getByText("Installed version 2.0.0").waitFor();

  await panel.getByRole("button", { name: "Preview rollback to 1.0.0" }).click();
  await preview.getByText("Target version 1.0.0").waitFor();
  await apply.click();
  await panel.getByText("Installed version 1.0.0").waitFor();
  assert.equal(writes[2].action, "rollback");

  await claude.uncheck();
  assert.equal(await selectAll.getAttribute("aria-checked"), "mixed");
  await panel.getByRole("button", { name: "Preview changes" }).click();
  await apply.click();
  await preview.waitFor({ state: "hidden" });
  assert.deepEqual(writes[3].harness_ids, ["fixture-codex", "fixture-pi"]);
  await globalScope.click();
  await panel.getByText("Global installation targets").waitFor();
  assert.equal(await panel.getByRole("checkbox", { name: "Select all available targets" }).isChecked(), true);
  await panel.getByText("Installed version 2.0.0").waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS: acp-system-skills.mjs");
} finally {
  await browser?.close();
  server.kill();
}
