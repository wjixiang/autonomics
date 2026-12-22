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
  const library = new Map();
  const resolves = [];
  const inspections = [];
  const libraryPreviews = [];
  const applications = [];
  const collection = {
    id: "papers", revision: "first", title: "Review",
    skills: ["openalex", "missing"].map(name => ({ name, version: "0.9", digest: "a".repeat(64), executable: [] })),
  };
  const checks = [];
  const trials = [];
  let draft;
  let failOnce = true;
  const candidate = (name, version = "1.0") => ({
    name, version, selected: name === "scanpy", description: "A scientific skill",
    commit: version === "1.0" ? "a".repeat(40) : "b".repeat(40), tree: name + "-tree",
    source: { git_hub: { repo: "org/science", path: "skills/" + name, reference: null } },
    error: name === "invalid" ? "Invalid manifest" : null,
  });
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
    if (path === "/acp/skills/providers") return route.fulfill({ json: ["codex", "claude-code", "pi"].map(id => ({
      id, display_name: id, workspace_segments: [".agents", "skills"],
    })) });
    if (path === "/acp/skills/collections") return route.fulfill({ json: [collection] });
    if (path === "/acp/skills/locks/project") {
      assert.equal(request.method(), "GET");
      return route.fulfill({ json: { lock: null, revision: null } });
    }
    if (path === "/acp/skills/locks/check") {
      const check = request.postDataJSON();
      checks.push(check);
      return route.fulfill({ json: check.lock.skills.map(skill => ({
        name: skill.name, status: "modified", warning: "Keep edits in " + skill.name, paths: ["/workspace/" + skill.name],
      })) });
    }
    if (path === "/acp/skills/studio") {
      if (request.method() === "GET") return route.fulfill({ json: [] });
      const { name, description, action } = request.postDataJSON();
      assert.equal(action, "create");
      draft = { name, description, revision: "v1", files: ["SKILL.md"], file: "SKILL.md", executable: [], content: "# Notes",
        trials: [{ revision: "v1", session_id: "test-1", harness_id: "fixture-pi", task: "Prior run", result: "Notes written", created_at: "2026-01-01" }],
        warnings: [], errors: [] };
      return route.fulfill({ json: draft });
    }
    if (path === "/acp/skills/studio/trial") {
      trials.push(request.postDataJSON());
      return route.fulfill({ status: 409, json: { error: "Agent unavailable" } });
    }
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
    if (path === "/acp/skills/inventory") {
      const inspect = new URL(request.url()).searchParams.get("name");
      if (inspect) {
        inspections.push(inspect);
        return route.fulfill({ json: [{
          ...library.get(inspect),
          ...(inspections.length === 1
            ? { operation_id: "other-revision", manifest: "Wrong version" }
            : { manifest: "# <b>Plain text</b>", files: ["SKILL.md", "scripts/inspect.py"], local_diff: ["+ locally edited"] }),
        }] });
      }
      const entries = [installedRecord(global, { workspace: { cwd: workspace.root_path } }, workspacePath)];
      if (global.version) entries.push(installedRecord(global, "global", globalPath));
      if (adopted) entries.push(adopted);
      return route.fulfill({ json: entries.concat([...library.values()]).map(entry => ({
        operation_id: entry.name + "-1", providers: entry.placements.map(place => place.provider),
        managed_layout: !!entry.source.adopted, recommended: true, issues: [],
        version: entry.source.system?.version ?? null, digest: "b".repeat(64), pinned: false, copies: false, ...entry,
      })) });
    }
    if (path === "/acp/skills/resolve") {
      const input = request.postDataJSON();
      resolves.push(input);
      if (input.names) return route.fulfill({ json: input.names.map(name => ({
        name, candidate: name === "scanpy" ? candidate(name, "2.0") : null, error: null,
      })) });
      if (!input.source.git_hub) return route.fulfill({ json: [{
        ...candidate("local-import"), source: input.source, commit: null,
      }] });
      return route.fulfill({ json: ["scanpy", "openalex", "invalid", "occupied", skillId].map(name => candidate(name)) });
    }
    if (path === "/acp/skills/preview") {
      const { items } = request.postDataJSON();
      libraryPreviews.push(items);
      return route.fulfill({ json: {
        plan_id: "plan-" + libraryPreviews.length,
        items: items.map(({ name, action, revision, candidate, providers, harness_ids, backup }) => {
          const current = library.get(name) ?? (name === adopted?.name ? { operation_id: name + "-1", ...adopted } : null);
          assert.equal(revision, current?.operation_id);
          return {
            name, action, version: candidate?.version ?? null, commit: candidate?.commit ?? null,
            paths: [{ action: backup ? "backup" : action, path: "/store/" + name, providers: providers ?? [], harness_ids }],
            diff: ["+ SKILL.md", "+ scripts/run.py"], manifest: "# " + name + " instructions",
            visible_to: harness_ids?.includes("fixture-codex") ? ["codex", "gemini"] : providers ?? [],
            conflicts: name === "occupied" ? ["Unmanaged destination occupied"] : [],
          };
        }),
      } });
    }
    if (path === "/acp/skills/apply") {
      const input = request.postDataJSON();
      assert.equal(input.plan_id, "plan-" + libraryPreviews.length);
      applications.push(input);
      const items = input.names.map(name => {
        const change = libraryPreviews.at(-1).find(item => item.name === name);
        assert(change);
        assert.notEqual(name, "occupied");
        if (name === "openalex" && failOnce) {
          failOnce = false;
          return { name, status: "failed", error: "File locked" };
        }
        const previous = library.get(name);
        if (change.action === "return") adopted = null;
        else if (name === adopted?.name) {
          adopted = { ...adopted, operation_id: "adopted-2",
            copies: change.copies, issues: change.copies ? ["Locally modified copy"] : [],
            provider_targets: change.providers, harness_ids: change.harness_ids };
        } else if (change.action === "uninstall") library.delete(name);
        else library.set(name, {
          name, scope: "global", destination_identity: "fixture-home", canonical_path: "/store/" + name,
          managed_layout: true, issues: [], ...previous,
          operation_id: name + "-" + applications.length,
          ...(change.candidate ? { source: change.candidate.source, commit: change.candidate.commit, version: change.candidate.version } : {}),
          ...(change.action === "update" ? { previous: previous.version } : {}),
          ...(change.action === "rollback" ? { version: previous.previous, previous: null } : {}),
          ...(change.pinned != null ? { pinned: change.pinned } : {}),
          ...(change.providers ? {
            provider_targets: change.providers, harness_ids: change.harness_ids,
            visible_to: change.harness_ids.includes("fixture-codex") ? ["codex", "gemini"] : change.providers,
            placements: [...change.providers, ...change.harness_ids].map(provider => ({
              provider, mode: "symlink", skill_path: "/targets/" + provider + "/" + name,
            })),
          } : {}),
        });
        return { name, status: "applied", error: null };
      });
      return route.fulfill({ json: { items } });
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
      return route.fulfill({ json: [{
        id: skillId,
        version: "2.0.0",
        integration: "daemon_api",
        access: "read_only",
        api_modules: ["wiki", "bib"],
        file_paths: ["SKILL.md", "references/api-contract.md"],
        required_tools: [],
      }] });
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
  await page.locator("[data-settings-shell]").getByRole("tab", { name: "Skill Browser", exact: true }).click();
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
  await page.getByTestId("acp-skill-editor").getByRole("tab", { name: "Installation", exact: true }).click();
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
  await panel.getByText("Daemon HTTP API (no MCP)", { exact: true }).waitFor();
  await preview.getByText("/api/v1/wiki, /api/v1/bib", { exact: true }).waitFor();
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
  await page.locator('[role="tab"][data-context-tab-id^="config:"]').click();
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
  const librarySheet = page.getByTestId("acp-skill-library");
  const libraryButton = name => librarySheet.getByRole("button", { name, exact: true });
  const libraryCheckbox = name => librarySheet.getByRole("checkbox", { name, exact: true });
  const add = page.getByRole("button", { name: "Add skill", exact: true });
  const finish = async name => {
    await libraryButton(name).click();
    await libraryButton("Done").click();
    await librarySheet.waitFor({ state: "hidden" });
  };
  await external.getByRole("button", { name: "Manage installation" }).click();
  assert.equal(await libraryButton("Uninstall").count(), 0);
  assert(await libraryCheckbox("codex").isChecked());
  await libraryCheckbox("Claude fixture").click();
  await libraryCheckbox("Use copies instead of symlinks").click();
  await libraryButton("Apply targets").click();
  await finish("Apply targets (1)");
  assert.deepEqual(libraryPreviews.at(-1)[0].providers, ["codex"]);
  assert.deepEqual(libraryPreviews.at(-1)[0].harness_ids, ["fixture-claude"]);
  await external.getByRole("button", { name: "Manage installation" }).click();
  assert(await libraryCheckbox("Claude fixture").isChecked());
  await libraryButton("Back up changes and repair").click();
  await librarySheet.getByText("Back up", { exact: true }).waitFor();
  assert.equal(libraryPreviews.at(-1)[0].backup, true);
  await libraryButton("Back").click();
  await libraryButton("Return original files").click();
  await finish("Return original files (1)");
  await external.getByRole("button", { name: "Take over skill" }).waitFor();

  await search.clear();
  await add.click();
  const cli = "npx skills add org/science --skill scanpy";
  await librarySheet.getByRole("textbox", { name: "Skill source" }).fill(cli);
  await libraryButton("Browse skills").click();
  await librarySheet.getByText("Invalid manifest", { exact: true }).waitFor();
  assert.deepEqual(resolves.at(-1), { source: { git_hub: { repo: cli, path: null, reference: null } } });
  assert(await libraryCheckbox("scanpy").isChecked());
  assert(await libraryCheckbox("invalid").isDisabled());
  assert(await libraryCheckbox(skillId).isDisabled());
  await libraryButton("Save repository").click();
  await libraryCheckbox("Select matching skills (3)").click();
  await libraryButton("Choose targets").click();
  await libraryCheckbox("Codex fixture").click();
  await libraryButton("Preview changes (3)").click();
  await librarySheet.getByText("Unmanaged destination occupied").waitFor();
  assert(await libraryCheckbox("occupied").isDisabled());
  assert.deepEqual(libraryPreviews.at(-1).map(item => item.providers), [[], [], []]);
  assert.deepEqual(libraryPreviews.at(-1).map(item => item.harness_ids), [["fixture-codex"], ["fixture-codex"], ["fixture-codex"]]);
  await librarySheet.getByText("Visible to codex, gemini").first().waitFor();
  await librarySheet.getByText("Codex fixture").first().waitFor();
  assert.deepEqual(libraryPreviews.at(-1)[0].candidate, candidate("scanpy"));
  assert.equal(applications.length, 2, "preview makes no writes");
  await librarySheet.getByText("Preview SKILL.md", { exact: true }).first().click();
  await librarySheet.getByText("# scanpy instructions", { exact: true }).waitFor();
  await libraryButton("Install (2)").click();
  await librarySheet.getByText("File locked").waitFor();
  assert.deepEqual(applications.at(-1).names, ["scanpy", "openalex"]);
  await libraryButton("Review failed items").click();
  await finish("Install (1)");
  assert.deepEqual(applications.at(-1).names, ["openalex"]);
  const scanpy = table.getByRole("row", { name: /scanpy/ });
  await scanpy.getByText("1.0", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Check for updates", exact: true }).click();
  await scanpy.getByRole("button", { name: "Review update" }).waitFor();
  await scanpy.getByText("gemini", { exact: true }).waitFor();
  await page.getByRole("combobox", { name: "Filter skills" }).selectOption("harness:fixture-codex");
  assert.equal(await table.locator("tbody tr").count(), 2);
  await page.getByRole("combobox", { name: "Filter skills" }).selectOption("all");
  assert.deepEqual(resolves.at(-1), { names: ["scanpy", "openalex"] });
  await table.getByRole("checkbox", { name: "Select matching skills (2)" }).click();
  await page.getByRole("button", { name: "Update (1)" }).click();
  await librarySheet.getByText("+ scripts/run.py", { exact: true }).waitFor();
  await finish("Update (1)");
  await scanpy.getByText("2.0", { exact: true }).waitFor();
  const manageScanpy = scanpy.getByRole("button", { name: "Manage installation" });
  await manageScanpy.click();
  assert.deepEqual(inspections, []);
  const inspect = librarySheet.getByText("Inspect files and local changes", { exact: true });
  await inspect.click();
  await librarySheet.getByRole("alert").filter({ hasText: "The skill installation changed" }).waitFor();
  assert.equal(await librarySheet.getByText("Wrong version").count(), 0);
  await inspect.click();
  await librarySheet.getByRole("alert").waitFor({ state: "detached" });
  await inspect.click();
  await librarySheet.getByText("+ locally edited", { exact: true }).waitFor();
  await librarySheet.getByText("SKILL.md", { exact: true }).click();
  await librarySheet.getByText("# <b>Plain text</b>", { exact: true }).waitFor();
  await librarySheet.getByText("Files (2)", { exact: true }).click();
  await librarySheet.getByText("scripts/inspect.py").waitFor();
  assert.deepEqual(inspections, ["scanpy", "scanpy"]);
  await libraryButton("Preview rollback to 1.0").click();
  await finish("Roll back (1)");
  await scanpy.getByText("1.0", { exact: true }).waitFor();
  await manageScanpy.click();
  await libraryButton("Repair").click();
  await finish("Repair (1)");
  await table.getByRole("checkbox", { name: "Select matching skills (2)" }).click();
  await page.getByRole("button", { name: "Disable all targets" }).click();
  await finish("Apply targets (2)");
  assert.deepEqual(libraryPreviews.at(-1).map(item => item.providers), [[], []]);
  assert.deepEqual(libraryPreviews.at(-1).map(item => item.harness_ids), [[], []]);
  await scanpy.getByText("Library only", { exact: true }).waitFor();
  await manageScanpy.click();
  await librarySheet.getByText("Provider-wide targets").click();
  await libraryCheckbox("pi").click();
  await libraryButton("Apply targets").click();
  await finish("Apply targets (1)");
  await scanpy.getByText("/targets/pi/scanpy", { exact: true }).waitFor();
  await manageScanpy.click();
  await libraryCheckbox("Pin this version").click();
  await libraryButton("Save preferences").click();
  await finish("Save preferences (1)");
  assert.equal(libraryPreviews.at(-1)[0].pinned, true);
  await page.getByRole("button", { name: "Check for updates", exact: true }).click();
  await page.getByText("Update check · 0 available · 0 failed", { exact: true }).waitFor();
  assert.deepEqual(resolves.at(-1), { names: ["openalex"] });
  await manageScanpy.click();
  await libraryButton("Uninstall").click();
  await finish("Uninstall (1)");
  await scanpy.waitFor({ state: "hidden" });
  await add.click();
  await libraryButton("org/science").click();
  assert.equal(await librarySheet.getByRole("textbox", { name: "Skill source" }).inputValue(), "org/science");
  await librarySheet.getByRole("tab", { name: "Archive", exact: false }).click();
  await librarySheet.getByRole("textbox", { name: "Skill source" }).fill("/incoming/skill.zip");
  await libraryButton("Browse skills").click();
  await libraryCheckbox("Codex fixture").waitFor();
  assert.deepEqual(resolves.at(-1), { source: { archive: { path: "/incoming/skill.zip" } } });
  assert(await libraryCheckbox("Codex fixture").isChecked(), "restore the last explicitly chosen installation target");
  await libraryButton("Library only").click();
  await libraryButton("Preview changes (1)").click();
  await finish("Install (1)");
  assert.deepEqual(libraryPreviews.at(-1)[0].providers, []);
  assert.deepEqual(libraryPreviews.at(-1)[0].harness_ids, []);
  const tools = page.getByTestId("acp-skill-collections");
  const click = (root, name) => root.getByRole("button", { name, exact: true }).click();
  await click(page, "Collections & projects");
  await tools.getByText("Missing locally", { exact: true }).waitFor();
  await tools.getByText("Version differs", { exact: true }).waitFor();
  await click(tools, "Assign to agents");
  await tools.getByRole("checkbox", { name: "Claude fixture" }).click();
  await click(tools, "Preview changes (1)");
  await libraryButton("Apply targets (1)").waitFor();
  assert.deepEqual(libraryPreviews.at(-1).map(item => [item.name, item.harness_ids]), [["openalex", ["fixture-claude"]]]);
  await libraryButton("Back").click();
  await click(page, "Collections & projects");
  await click(tools, "Project lock");
  await tools.getByRole("combobox", { name: "Choose a local workspace" }).selectOption("fixture");
  await tools.getByText("Keep edits in openalex").waitFor();
  assert.deepEqual(checks.at(-1).providers, ["codex"]);
  await tools.getByText("Project targets (1)").click();
  await tools.getByRole("checkbox", { name: "pi" }).click();
  await tools.getByText("Project targets (2)").waitFor();
  const picker = tools.locator("input[type=file]");
  await picker.setInputFiles({ name: "broken.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await tools.getByRole("alert").filter({ hasText: "Autonomics lockfile" }).waitFor();
  const lock = { format: "autonomics.skills/v1", skills: [{ ...collection.skills[0], name: "snapshot" }] };
  await picker.setInputFiles({ name: "project.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(lock)) });
  await tools.getByText("Keep edits in snapshot").waitFor();
  assert.deepEqual(checks.at(-1), { workspace_id: "fixture", lock, providers: ["codex", "pi"] });
  await page.keyboard.press("Escape");
  await tools.waitFor({ state: "hidden" });

  const studio = page.getByTestId("acp-skill-studio");
  await click(page, "Skill studio");
  await studio.getByRole("textbox", { name: "Skill name" }).fill("new-notes");
  await click(studio, "Create draft");
  await studio.getByText("Validation passed").waitFor();
  await studio.getByText("Try skill and view runs (1)").click();
  await studio.getByText("Notes written").waitFor();
  await studio.getByRole("combobox", { name: "Trial agent" }).selectOption("fixture-pi");
  await studio.getByRole("textbox", { name: "Example task" }).fill("Write one note");
  await click(studio, "Start trial");
  await studio.getByRole("alert").filter({ hasText: "Agent unavailable" }).waitFor();
  assert.deepEqual(trials, [{ name: "new-notes", revision: "v1", harness_id: "fixture-pi", task: "Write one note" }]);
  const content = studio.getByRole("textbox", { name: "File contents" });
  await content.fill("unsaved notes");
  assert(await studio.getByRole("button", { name: "Start trial" }).isDisabled());
  await page.keyboard.press("Escape");
  await click(page, "Cancel");
  assert.equal(await content.inputValue(), "unsaved notes");
  await page.keyboard.press("Escape");
  await click(page, "Discard changes");
  await studio.waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  console.log("PASS: acp-system-skills.mjs");
} finally {
  await browser?.close();
  server.kill();
}
