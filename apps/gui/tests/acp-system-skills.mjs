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
  const globalPath = `/home/fixture/.agents/skills/${skillId}`;
  const globalClaudePath = `/home/fixture/.claude/skills/${skillId}`;
  const workspacePath = `${workspace.root_path}/.agents/skills/${skillId}`;
  const harnesses = [
    { id: "fixture-pi", preset: "pi", name: "Pi fixture", enabled: true },
    { id: "fixture-codex", preset: "codex", name: "Codex fixture", enabled: true },
    { id: "fixture-claude", preset: "claude-code", name: "Claude fixture", enabled: true },
  ];
  let global = { skill_id: skillId, version: "1.0.0", previous_version: null, revision: "r1", harness_ids: ["fixture-codex", "fixture-unavailable"] };
  let conflict = true;
  const previews = [];
  const writes = [];
  const managementWrites = [];
  const bulkWrites = [];
  const managedPath = "/home/fixture/.autonomics/skills/local-fixture-1";
  let adopted = null;
  const installedRecord = (state, scope, path) => ({
    name: skillId,
    source: { system: { id: skillId, version: state.version } },
    scope,
    canonical_path: path,
    placements: harnesses.filter(harness => state.harness_ids.includes(harness.id))
      .map(harness => ({
        provider: harness.preset,
        skill_path: scope === "global" && harness.preset === "claude-code" ? globalClaudePath : path,
      })),
  });
  await page.route(`${origin}/api/session`, (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/v1", "");
    if (path === "/events") return new Promise(() => {});
    if (path === "/state") return route.fulfill({ json: { last_seq: 0, agents: [], contexts: {} } });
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
        return { id: name, name, description: "A local skill", source_label: "User skills", source_kind: "home",
          canonical_directory_path: index === 0 && adopted ? managedPath : undefined,
          directory_path: `/skills/${name}`, scope: "global", visible_to: ["pi"] };
      }).concat(global.version ? [{
        id: "discovered-evidence", name: skillId, source_label: "Agent skills home",
        directory_path: globalPath, scope: "global", visible_to: ["codex", "openclaude"],
      }] : []).concat([{
        id: "legacy-workspace-only", name: "legacy-workspace-only", source_label: "Workspace skills",
        directory_path: "/workspace/.agents/skills/legacy-workspace-only", scope: "workspace", visible_to: ["claude-code"],
      }]),
      sources: [], scanned_at: 0,
    } });
    if (path === "/acp/skills/installed") {
      const entries = [installedRecord(global, { workspace: { cwd: workspace.root_path } }, workspacePath)];
      if (global.version) entries.push(installedRecord(global, "global", globalPath));
      if (adopted) entries.push(adopted);
      return route.fulfill({ json: entries });
    }
    if (path === "/acp/skills/managed/preview") {
      const input = request.postDataJSON();
      const source = input.target.kind === "discovered" ? "/skills/local-fixture-1" : null;
      const links = input.providers.map(provider => ({ path: `/harnesses/${provider}/local-fixture-1`, providers: [provider] }));
      if (source) links.unshift({ path: source, providers: [] });
      return route.fulfill({ json: {
        name: "local-fixture-1", source_path: source, canonical_path: managedPath, links,
        conflicts: [], revision: adopted ? "managed-1" : null, digest: "fixture-digest",
      } });
    }
    if (path === "/acp/skills/managed/apply") {
      const input = request.postDataJSON();
      assert.equal(input.preview.canonical_path, managedPath);
      managementWrites.push(input);
      adopted = {
        name: "local-fixture-1", scope: "global", canonical_path: managedPath, destination_identity: "fixture-home",
        source: { adopted: { former_path: "/skills/local-fixture-1" } },
        placements: [...(adopted?.placements ?? []), ...input.providers.map(provider => ({
          provider, mode: "symlink", skill_path: `/harnesses/${provider}/local-fixture-1`,
        }))],
      };
      return route.fulfill({ json: adopted });
    }
    if (path === "/acp/skills/managed/bulk/preview") {
      const group = (name, versions) => ({
        name, canonical_path: `/home/fixture/.autonomics/skills/${name}`,
        versions: versions.map((source_paths, index) => ({
          source_paths, digest: `fixture-digest-${index + 1}`, description: null,
        })),
      });
      return route.fulfill({ json: {
        ready: [
          group("local-fixture-2", [["/skills/local-fixture-2", "/other-skills/local-fixture-2"]]),
          group("local-fixture-123", [["/skills/local-fixture-123"]]),
        ],
        needs_choice: [
          group("different-versions", [["/skills/different-versions"], ["/other-skills/different-versions"]]),
          group("undecided", [["/skills/undecided"], ["/other-skills/undecided"]]),
        ],
        manifest_previews: {
          "fixture-digest-1": { text: "Old instructions", truncated: false },
          "fixture-digest-2": { text: "Updated instructions", truncated: false },
        },
        skipped: [{ id: "occupied", name: "Occupied", source_path: "/skills/occupied", reason: "Destination occupied." }],
      } });
    }
    if (path === "/acp/skills/managed/bulk/apply") {
      const input = request.postDataJSON();
      bulkWrites.push(input);
      return route.fulfill({ json: {
        adopted: [{ name: "local-fixture-2" }],
        skipped: [{ id: "local-fixture-123", name: "local-fixture-123", source_path: "/skills/local-fixture-123", reason: "Changed since preview." }],
      } });
    }
    if (["/acp/presets", "/acp/sessions", "/storage/agents"].includes(path)) {
      return route.fulfill({ json: [] });
    }
    if (path === "/acp/skills/system") {
      return route.fulfill({ json: [{ id: skillId, version: "2.0.0", required_tools: ["wiki_search"] }] });
    }
    if (path === "/acp/skills/system/preview") {
      const input = request.postDataJSON();
      assert.equal(input.skill_id, skillId);
      assert.equal(input.workspace_id, undefined);
      previews.push(input);
      const version = input.action === "rollback" ? global.previous_version : input.version ?? global.version;
      return route.fulfill({ json: {
        current: global,
        version,
        placements: [{
          provider: "claude-code", path: globalClaudePath,
          action: version === global.version ? "install" : "update",
          conflict: conflict ? "A user skill occupies this path." : null,
        }],
        conflicts: conflict ? [`${globalClaudePath}: A user skill occupies this path.`] : [],
      } });
    }
    if (path === "/acp/skills/system/global") {
      if (request.method() === "GET") return route.fulfill({ json: [global] });
      assert.equal(request.method(), "PUT");
      const input = request.postDataJSON();
      assert.equal(input.revision, global.revision);
      assert.equal(input.workspace_id, undefined);
      writes.push(input);
      const version = input.action === "rollback" ? global.previous_version : input.version ?? global.version;
      global = {
        ...global,
        version,
        previous_version: input.action === "rollback" ? null : version === global.version ? global.previous_version : global.version,
        revision: `r${writes.length + 1}`,
        harness_ids: input.harness_ids,
      };
      return route.fulfill({ json: global });
    }
    assert.ok(!path.endsWith("/system-skills"), "the settings must use global skill APIs");
    return route.fulfill({ status: 404, json: { error: `not mocked: ${path}` } });
  });

  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("nav").first().getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator("[data-settings-shell]").getByRole("tab", { name: "Skills", exact: true }).click();
  const search = page.getByPlaceholder("Search skills by name, description, or harness…");
  const table = page.getByRole("table", { name: "Global skills" });
  const pagination = page.getByRole("navigation", { name: "Skill pages" });
  const next = pagination.getByRole("button", { name: "Next", exact: true });
  const previous = pagination.getByRole("button", { name: "Previous", exact: true });
  await page.getByText("124 matching skills").waitFor();
  assert.equal(await table.locator("tbody tr").count(), 20);
  assert.equal(await previous.isDisabled(), true);
  await table.getByText("local-fixture-1", { exact: true }).waitFor();
  const localCells = table.getByRole("row", { name: /\blocal-fixture-1\b/ }).getByRole("cell");
  await localCells.nth(1).getByText("/skills/local-fixture-1", { exact: true }).waitFor();
  await localCells.nth(2).getByText("pi", { exact: true }).waitFor();
  assert.equal(await table.getByText("legacy-workspace-only", { exact: true }).count(), 0);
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
  const bundledRow = table.getByRole("row", { name: new RegExp(skillId) });
  const source = bundledRow.getByRole("cell").nth(1);
  const visibleTo = bundledRow.getByRole("cell").nth(2);
  assert.equal(await table.locator("thead th").count(), 3);
  await source.getByText(globalPath, { exact: true }).waitFor();
  assert.equal(await source.getByText(workspacePath, { exact: true }).count(), 0);
  await visibleTo.getByText("codex", { exact: true }).waitFor();
  assert.equal(await visibleTo.getByText("codex", { exact: true }).count(), 1);
  await visibleTo.getByText("openclaude", { exact: true }).waitFor();
  await search.fill("openclaude");
  await bundledRow.waitFor();
  await visibleTo.getByRole("button", { name: "Manage installation" }).click();
  const panel = page.getByTestId("acp-system-skills");
  await panel.getByText("Global installation targets").waitFor();
  assert.equal(await panel.getByRole("button", { name: "Install in a workspace" }).count(), 0);
  assert.equal(await panel.getByRole("combobox").count(), 0);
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
  await preview.getByText(globalClaudePath, { exact: true }).waitFor();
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
  assert.equal(await panel.getByText("Installed version 1.0.0").count(), 1);
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await search.fill("local-fixture-1");
  const external = table.getByRole("row", { name: /\blocal-fixture-1\b/ });
  await external.getByRole("button", { name: "Take over skill" }).click();
  const adoption = page.getByTestId("acp-managed-skill-dialog");
  await adoption.getByRole("checkbox", { name: "codex", exact: true }).click();
  await adoption.getByRole("button", { name: "Preview changes" }).click();
  await adoption.getByText(managedPath, { exact: true }).waitFor();
  await adoption.getByText("/skills/local-fixture-1", { exact: true }).waitFor();
  await adoption.getByText("/harnesses/codex/local-fixture-1", { exact: true }).waitFor();
  assert.equal(managementWrites.length, 0);
  await adoption.getByRole("button", { name: "Take over skill", exact: true }).click();
  await adoption.waitFor({ state: "hidden" });
  assert.deepEqual(managementWrites[0].target, { kind: "discovered", id: "local-fixture-1" });
  await external.getByText("Managed", { exact: true }).waitFor();
  assert.equal(await external.getByRole("button", { name: "Take over skill" }).count(), 0);
  await page.getByRole("button", { name: "Manage harness links" }).click();
  assert.equal(await adoption.getByRole("checkbox", { name: "codex", exact: true }).count(), 0);
  await adoption.getByRole("checkbox", { name: "claude-code", exact: true }).click();
  await adoption.getByRole("button", { name: "Preview changes" }).click();
  await adoption.getByText("/harnesses/claude-code/local-fixture-1", { exact: true }).waitFor();
  await adoption.getByRole("button", { name: "Create links", exact: true }).click();
  await adoption.waitFor({ state: "hidden" });
  assert.deepEqual(managementWrites[1].target, { kind: "managed", name: "local-fixture-1" });
  await search.fill("local-fixture-1");
  const bulkButton = page.getByRole("button", { name: "Take over all", exact: true });
  const bulk = page.getByTestId("acp-bulk-skill-adoption");
  await bulkButton.click();
  await bulk.getByText("Ready to take over (2)", { exact: true }).waitFor();
  await bulk.getByText("local-fixture-123", { exact: true }).waitFor();
  await bulk.getByText("Destination occupied.", { exact: true }).waitFor();
  await bulk.getByText("/other-skills/local-fixture-2", { exact: true }).waitFor();
  const versions = bulk.getByRole("group", { name: "different-versions" });
  assert(await versions.getByRole("radio", { name: "Leave this skill unchanged" }).isChecked());
  await versions.getByText("Preview SKILL.md", { exact: true }).last().click();
  await versions.getByText("Updated instructions", { exact: true }).waitFor();
  await versions.getByRole("button", { name: "Compare diff", exact: true }).click();
  await versions.getByText("SKILL.md diff: Version 1 → Version 2", { exact: true }).waitFor();
  await versions.getByRole("button", { name: "Hide diff", exact: true }).click();
  await bulk.getByRole("button", { name: "Select all: keep version 1 (2)", exact: true }).click();
  await bulk.getByRole("button", { name: "Take over 4 skills", exact: true }).waitFor();
  assert(await versions.getByRole("radio", { name: /Keep version 1/ }).isChecked());
  await bulk.getByRole("button", { name: "Prefer /other-skills (2)", exact: true }).click();
  await bulk.getByRole("button", { name: "Take over 4 skills", exact: true }).waitFor();
  assert(await versions.getByRole("radio", { name: /Keep version 2/ }).isChecked());
  await bulk.getByRole("button", { name: "Reset all", exact: true }).click();
  await bulk.getByRole("button", { name: "Take over 2 skills", exact: true }).waitFor();
  const choiceSearch = bulk.getByPlaceholder("Filter skills by name, path, or description…");
  await choiceSearch.fill("undecided");
  assert.equal(await versions.count(), 0);
  await choiceSearch.fill("");
  await versions.getByRole("radio", { name: /Keep version 2/ }).check();
  await bulk.getByRole("button", { name: "Take over 3 skills", exact: true }).waitFor();
  assert.deepEqual(bulkWrites, []);
  await bulk.getByRole("button", { name: "Cancel", exact: true }).click();
  await bulk.waitFor({ state: "hidden" });
  assert.deepEqual(bulkWrites, []);
  await bulkButton.click();
  await bulk.getByRole("button", { name: "Take over 2 skills", exact: true }).waitFor();
  await versions.getByRole("radio", { name: /Keep version 2/ }).check();
  await bulk.getByRole("button", { name: "Take over 3 skills", exact: true }).click();
  await bulk.getByText("Skills taken over: 1", { exact: true }).waitFor();
  await bulk.getByText("Skipped (2)", { exact: true }).waitFor();
  await bulk.getByText("Changed since preview.", { exact: true }).waitFor();
  assert.deepEqual(bulkWrites[0].items.map(item => [item.group.name, item.selected_digest]), [
    ["local-fixture-2", "fixture-digest-1"],
    ["local-fixture-123", "fixture-digest-1"],
    ["different-versions", "fixture-digest-2"],
  ]);
  await bulk.getByRole("button", { name: "Done", exact: true }).click();
  await bulk.waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  console.log("PASS: acp-system-skills.mjs");
} finally {
  await browser?.close();
  server.kill();
}
