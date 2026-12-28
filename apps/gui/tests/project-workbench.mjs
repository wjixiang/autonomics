// Run with node tests/project-workbench.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chromium } from "playwright";

const port = "1518";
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
  const errors = [];
  page.on("pageerror", error => { errors.push(error.message); console.error(error); });
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "en"));
  const workspace = {
    id: "ws", name: "Shared repo", root_path: "/repo", kind: "local", mounts: [], tags: [],
    archived: false, session_count: 2, permission_mode: "ask",
  };
  const session = (id, title) => ({
    id, title, workspace_id: workspace.id, cwd: "/repo", harness_id: "fixture", harness_name: "External fixture",
    additional_dirs: [], status: "stopped", pending_permissions_count: 0, created_at: Date.now(), updated_at: Date.now(),
    permission_mode: "ask", config_options: [], available_commands: [], plan: [], pending_permissions: [], stderr: [], events: [],
  });
  const sessions = [
    session("one", "First run"), session("two", "Other run"),
    { ...session("loose", "Unbound run"), workspace_id: null },
  ];
  const launches = [];
  const workspaces = [workspace];
  const deletions = [];
  await page.route("**/api/session", route => route.fulfill({ json: {} }));
  let catalog = { revision: 0, projects: [] };
  let conflict = false;
  let offline = false;
  const handleApi = route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/v1", "");
    if (path === "/projects") {
      if (offline) return route.fulfill({ status: 503, json: {} });
      if (request.method() === "GET") return route.fulfill({ json: catalog });
      const { revision, projects } = request.postDataJSON();
      if (conflict) {
        conflict = false;
        catalog.revision++;
        catalog.projects.find(p => p.name === "Alpha").goalIds = ["concurrent"];
      }
      if (revision !== catalog.revision) return route.fulfill({ status: 409, json: {} });
      catalog = { revision: revision + 1, projects };
      return route.fulfill({ json: catalog });
    }
    if (path === "/events") return new Promise(() => {});
    if (path === "/state") return route.fulfill({ json: { last_seq: 0 } });
    if (path === "/gateway/status") return route.fulfill({ json: { running: true } });
    if (path === "/acp/harnesses") return route.fulfill({ json: [
      { id: "fixture", preset: "codex", name: "External fixture", command: "fixture", enabled: true, permission_mode: "ask", attach_mcp: false },
      ...Array.from({ length: 8 }, (_, i) => ({
        id: "extra-" + i, name: "Other " + i, command: "other", enabled: true,
      })),
    ] });
    if (path === "/model-config" || path === "/agents") return route.fulfill({ status: 404, json: {} });
    if (path === "/acp/presets") return route.fulfill({ json: [] });
    if (path === "/acp/workspaces" && request.method() === "POST") {
      const created = { ...workspace, ...request.postDataJSON(), id: "ws-new", session_count: 0 };
      workspaces.push(created);
      return route.fulfill({ status: 201, json: created });
    }
    if (path === "/acp/workspaces") return route.fulfill({ json: workspaces });
    if (path.startsWith("/acp/workspaces/") && request.method() === "DELETE") deletions.push(path);
    if (path === "/acp/sessions" && request.method() === "POST") {
      launches.push(request.postDataJSON());
      const created = session("new", "Project run");
      sessions.push(created);
      return route.fulfill({ status: 201, json: created });
    }
    if (path === "/acp/sessions") return route.fulfill({ json: sessions });
    const detail = sessions.find(s => path === "/acp/sessions/" + s.id);
    if (detail) return route.fulfill({ json: detail });
    return route.fulfill({ status: 404, json: { error: "Unmocked test endpoint" } });
  };
  await page.route("**/api/v1/**", handleApi);
  await page.goto(origin);
  const sidebar = page.locator("[data-project-sidebar]");
  const button = name => sidebar.getByRole("button", { name, exact: true });
  const create = async name => {
    await button("New project").click();
    await sidebar.getByRole("textbox").fill(name);
    await button("Save").click();
  };
  const settings = page.getByRole("navigation", { name: "Workbench activity bar" })
    .getByRole("button", { name: "Settings", exact: true });
  const panes = page.locator("[data-editor-group]");
  const tabs = page.locator("[data-context-tab-id]");
  await settings.click();
  await tabs.first().waitFor();
  const sidebarTabs = sidebar.getByRole("tablist", { name: "Workspace navigation" });
  const editorTabs = page.locator('[role="tablist"]:has(> [data-editor-tabs-scroll])').first();
  for (const height of [null, 44]) {
    if (height) await page.evaluate(h => document.documentElement.style.setProperty("--workbench-tab-height", h + "px"), height);
    const left = await sidebarTabs.boundingBox();
    const right = await editorTabs.boundingBox();
    assert.equal(left.height, right.height);
    assert.equal(left.y + left.height, right.y + right.height);
    if (height) assert.equal(left.height, height);
  }
  await page.evaluate(() => document.documentElement.style.removeProperty("--workbench-tab-height"));
  const globalId = await tabs.first().getAttribute("data-context-tab-id");
  // Plain HTTP over a LAN IP is not a secure context, so crypto.randomUUID is absent.
  await page.evaluate(() => {
    window.__origRandomUUID = Object.getOwnPropertyDescriptor(Crypto.prototype, "randomUUID");
    Object.defineProperty(Crypto.prototype, "randomUUID", { value: undefined, configurable: true });
  });
  await create("Alpha");
  await page.evaluate(() => {
    if (window.__origRandomUUID) Object.defineProperty(Crypto.prototype, "randomUUID", window.__origRandomUUID);
  });
  assert.equal(await tabs.count(), 0);
  await settings.click();
  const alphaId = await tabs.first().getAttribute("data-context-tab-id");
  assert.notEqual(alphaId, globalId);
  await page.evaluate(async () => {
    const store = await import("/src/app/workbench/workbench-store.ts");
    store.openEditor({ kind: "acp" });
    store.splitEditor();
    store.setEditorLayoutRatio("", 61);
  });
  await panes.nth(1).waitFor();
  await create("Beta");
  assert.equal(await panes.count(), 1);
  assert.equal(await tabs.count(), 0);
  // Exercise an uncontrolled draft in a keep-alive editor.
  await page.evaluate(async () => {
    const { registerEditorKind } = await import("/src/app/workbench/editor-registry.ts");
    const { openEditor } = await import("/src/app/workbench/workbench-store.ts");
    const { createElement } = (await import("/node_modules/.vite/deps/react.js")).default;
    registerEditorKind({
      kind: "test-draft", title: () => "Draft", mount: "keep-alive",
      body: () => createElement("textarea", { "aria-label": "Test draft" }),
    });
    openEditor({ kind: "test-draft" });
  });
  const draft = page.getByLabel("Test draft");
  await draft.fill("still editing");
  await button("Alpha").click();
  assert.equal(await panes.count(), 2);
  assert.equal(await draft.count(), 0);
  await page.keyboard.press("Alt+Shift+ArrowDown");
  assert.equal(await draft.inputValue(), "still editing");
  await button("Rename project").click();
  await sidebar.getByRole("textbox").fill("Beta 2");
  await button("Save").click();
  await button("Archive project").click();
  assert.equal(await tabs.first().getAttribute("data-context-tab-id"), globalId);
  await sidebar.locator("summary").click();
  await button("Beta 2").click();
  await button("Beta 2").click();
  assert.equal(await draft.inputValue(), "still editing");
  await button("Alpha").click();

  const edge = sidebar.locator(':scope > [role="separator"][aria-orientation="vertical"]');
  const sidebarWidth = () => sidebar.evaluate(el => el.getBoundingClientRect().width);
  const initialWidth = await sidebarWidth();
  const box = await edge.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + box.width / 2, box.y + 180);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 100, box.y + 180, { steps: 5 });
  await page.mouse.up();
  const draggedWidth = await sidebarWidth();
  assert.ok(Math.abs(draggedWidth - initialWidth - 100) <= 2);
  await page.reload();
  await panes.nth(1).waitFor();
  assert.equal(await sidebarWidth(), draggedWidth);
  await edge.press("ArrowLeft");
  assert.equal(await sidebarWidth(), draggedWidth - 12);
  await edge.dblclick();
  assert.equal(await sidebarWidth(), initialWidth);
  assert.equal(await tabs.first().getAttribute("data-context-tab-id"), alphaId);
  const layout = await page.evaluate(async () => (await import("/src/app/workbench/workbench-store.ts")).getWorkbenchState());
  assert.equal(layout.groups.active, "secondary");
  assert.ok(Math.abs(layout.editorLayout.ratio - 61) < 1);
  await page.getByRole("button", { name: "Toggle projects" }).click();
  assert.equal(await sidebar.count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-mobile-nav="more"]').click();
  await button("Global workbench").click();
  await sidebar.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1280, height: 760 });
  assert.equal(await tabs.first().getAttribute("data-context-tab-id"), globalId);
  await page.getByRole("button", { name: "Toggle projects" }).click();
  await button("Alpha").click();
  const links = sidebar.locator("[data-project-acp]");
  const linked = name => links.getByRole("button", { name, exact: true });
  const linkedSession = id => links.locator(`[data-acp-session-row="${id}"]`);
  const editLinks = async names => {
    await linked("Manage ACP workspaces").click();
    const dialog = page.getByRole("dialog");
    assert.equal(await dialog.getByRole("checkbox").count(), 1);
    assert.equal(await dialog.getByText("First run", { exact: true }).count(), 0);
    for (const name of names) await dialog.getByRole("checkbox", { name, exact: true }).click();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  };
  await editLinks(["Shared repo"]);
  await linkedSession("one").waitFor();
  await linkedSession("two").waitFor();
  assert.equal(await linkedSession("loose").count(), 0);
  const dashboard = page.getByTestId("acp-dashboard");
  await dashboard.getByText("First run", { exact: true }).waitFor();
  await dashboard.getByText("Other run", { exact: true }).waitFor();
  assert.equal(await dashboard.getByText("Unbound run", { exact: true }).count(), 0);
  await dashboard.getByRole("button", { name: "All ACP" }).click();
  await dashboard.getByText("Unbound run", { exact: true }).waitFor();
  await dashboard.getByRole("button", { name: "This project" }).click();
  await button("Beta 2").click();
  await editLinks(["Shared repo"]);
  await linkedSession("one").waitFor();
  const newInWorkspace = linked("New session in Shared repo");
  const picker = page.locator('[data-acp-harness-picker="ws"]');
  await newInWorkspace.click();
  await picker.waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  await picker.getByText("Custom new session…").click();
  await page.locator('[data-acp-launch-workspace="ws"]').waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(launches.length, 0);
  await newInWorkspace.click();
  await picker.locator("input").fill("fixture");
  assert.equal(await picker.locator("[data-acp-pick-harness]").count(), 1);
  await picker.locator('[data-acp-pick-harness="fixture"]').click();
  await picker.waitFor({ state: "hidden" });
  await linkedSession("new").waitFor();
  assert.equal(launches.length, 1);
  assert.equal(launches[0].harness_id, "fixture");
  assert.equal(launches[0].workspace_id, "ws");
  await page.evaluate(async () => {
    const store = await import("/src/app/workbench/workbench-store.ts");
    store.closeEditor(store.getWorkbenchState().groups.main.activeId);
  });
  // Simulate an older project that explicitly linked one unrelated session.
  await page.evaluate(() => {
    const key = "autonomics.projects.v1";
    const saved = JSON.parse(localStorage.getItem(key));
    saved.projects.find(project => project.id === saved.active).sessionIds = ["loose"];
    localStorage.setItem(key, JSON.stringify(saved));
  });
  await page.reload();
  await linkedSession("new").waitFor();
  await linkedSession("two").waitFor();
  assert.equal(await linkedSession("loose").count(), 0);
  assert.equal(await tabs.count(), 0);
  await linkedSession("new").click();
  await page.locator('[data-acp-session="new"]').waitFor();
  await editLinks(["Shared repo"]);
  assert.equal(await linkedSession("new").count(), 0);
  assert.equal(await tabs.count(), 1, "unlinking must not close a tab");
  await button("Alpha").click();
  await linkedSession("one").waitFor();
  await linkedSession("new").waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("autonomics.projects.v1"))
    .projects.some(project => "sessionIds" in project)), false);
  await button("Global workbench").click();
  await page.evaluate(async () => {
    const { openAcpSessionTab } = await import("/src/features/acp/acp-store.ts");
    openAcpSessionTab("one", "First run", { fromActivity: true });
  });
  await page.locator('[data-acp-session="one"]').waitFor();
  assert.equal(await button("Alpha").getAttribute("aria-current"), "true");

  // Workspace -> session collapsible indented hierarchy in ProjectAcp.
  const wsGroup = links.locator('[data-acp-workspace-row="ws"]');
  const wsToggle = wsGroup.locator("button[aria-expanded]").first();
  const wsButton = wsGroup.locator('[data-acp-workspace-open="ws"]');
  const nestedSession = wsGroup.locator('[data-acp-session-row="one"]');
  await nestedSession.waitFor({ state: "visible" });
  assert.equal(await wsToggle.getAttribute("aria-expanded"), "true");
  const wsBox = await wsButton.boundingBox();
  const sessionBox = await nestedSession.locator("svg").first().boundingBox();
  assert.ok(wsBox && sessionBox && sessionBox.x > wsBox.x, "session status must be nested under workspace");
  const wsIconBox = await wsButton.locator("svg").first().boundingBox();
  const sessionIconBox = await nestedSession.locator('svg[width="13"]').first().boundingBox();
  assert.ok(wsIconBox && sessionIconBox && sessionIconBox.x > wsIconBox.x, "session icon must be indented past workspace icon");
  await wsToggle.click();
  assert.equal(await wsToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await nestedSession.count(), 0);
  await wsToggle.click();
  assert.equal(await wsToggle.getAttribute("aria-expanded"), "true");
  await nestedSession.waitFor({ state: "visible" });

  await nestedSession.getByText("External fixture", { exact: true }).waitFor();
  await nestedSession.getByText("repo", { exact: true }).waitFor();
  await wsGroup.locator('[data-acp-session-archive="one"]').waitFor();
  // Session icon and status in ProjectAcp match the open ACP tab.
  const tabIcon = page.locator('[role="tab"] [data-acp-tab-icon="one"]');
  const acpSessionIcon = nestedSession.locator('svg[width="13"]').first();
  await tabIcon.waitFor({ state: "visible" });
  await acpSessionIcon.waitFor({ state: "visible" });
  assert.equal(
    await acpSessionIcon.locator("path").first().getAttribute("d"),
    await tabIcon.locator("svg path").first().getAttribute("d"),
    "ProjectAcp session must show the same harness brand icon as the tab",
  );
  await page.evaluate(async () => {
    const { applyAcpEvent } = await import("/src/features/acp/acp-store.ts");
    applyAcpEvent({
      kind: "session_updated",
      session: {
        id: "one", title: "First run", workspace_id: "ws", cwd: "/repo",
        harness_id: "fixture", harness_name: "External fixture", additional_dirs: [],
        status: "running", live: true, pending_permissions_count: 0,
        activity: { current_step: "Review sources", plan_total: 4, plan_completed: 2 },
        permission_mode: "ask", attach_mcp: false, mcp_access: "read_only", mcp_attached: false,
        created_at: Date.now(), updated_at: Date.now(),
      },
    });
  });
  await nestedSession.getByText("2/4 · Review sources").waitFor();
  assert.match(await nestedSession.getAttribute("aria-label"), /Running/);
  assert.equal(await tabIcon.getAttribute("data-acp-working"), "true");
  await nestedSession.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Stop process" }).waitFor();
  await page.getByRole("menuitem", { name: "Archive session" }).waitFor();
  await page.getByRole("menuitem", { name: "Delete session" }).waitFor();
  await page.keyboard.press("Escape");
  await page.evaluate(async () => {
    const { applyAcpEvent } = await import("/src/features/acp/acp-store.ts");
    applyAcpEvent({
      kind: "session_updated",
      session: {
        id: "one", title: "First run", workspace_id: "ws", cwd: "/repo",
        harness_id: "fixture", harness_name: "External fixture", additional_dirs: [],
        status: "waiting_permission", live: true, pending_permissions_count: 1,
        permission_mode: "ask", attach_mcp: false, mcp_access: "read_only", mcp_attached: false,
        created_at: Date.now(), updated_at: Date.now(),
      },
    });
  });
  await nestedSession.getByText("1", { exact: true }).waitFor();
  assert.match(await nestedSession.getAttribute("aria-label"), /Needs approval/);
  assert.equal(await nestedSession.getByText("2/4 · Review sources").count(), 0);
  assert.equal(await tabIcon.getAttribute("data-acp-tab-attention"), "approval");
  await page.evaluate(async () => {
    const { applyAcpEvent } = await import("/src/features/acp/acp-store.ts");
    applyAcpEvent({
      kind: "session_updated",
      session: {
        id: "one", title: "First run", workspace_id: "ws", cwd: "/repo",
        harness_id: "fixture", harness_name: "External fixture", additional_dirs: [],
        status: "stopped", live: false, pending_permissions_count: 0,
        permission_mode: "ask", attach_mcp: false, mcp_access: "read_only", mcp_attached: false,
        created_at: Date.now(), updated_at: Date.now(),
      },
    });
  });
  await tabIcon.locator("[data-acp-tab-alert]").waitFor({ state: "detached" });
  const setArchived = archived => page.evaluate(async session => {
    const { applyAcpEvent } = await import("/src/features/acp/acp-store.ts");
    applyAcpEvent({ kind: "session_updated", session });
  }, { ...sessions[0], archived });
  await setArchived(true);
  const archivedToggle = wsGroup.locator('[data-acp-workspace-archived-toggle="ws"]');
  await archivedToggle.waitFor();
  assert.equal(await nestedSession.count(), 0);
  await archivedToggle.click();
  await nestedSession.waitFor();
  assert.equal(await nestedSession.getAttribute("data-archived"), "true");
  await setArchived(false);
  await archivedToggle.waitFor({ state: "detached" });

  // VS Code-style collapsible & resizable split sections in ProjectSidebar.
  for (const id of ["projects", "acp", "goals", "tasks", "open-tabs"]) {
    const section = sidebar.locator(`[data-split-section="${id}"]`);
    const toggle = section.locator(`[data-split-measure="header:${id}"] button[aria-expanded]`);
    const headerHeight = await section.locator(`[data-split-measure="header:${id}"]`).evaluate(el => el.getBoundingClientRect().height);
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    const expandedHeight = await section.evaluate(el => el.getBoundingClientRect().height);
    assert.ok(expandedHeight > headerHeight + 5, `section ${id} should be taller than its header when expanded`);
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await section.getAttribute("data-collapsed"), "true");
    const collapsedHeight = await section.evaluate(el => el.getBoundingClientRect().height);
    assert.ok(Math.abs(collapsedHeight - headerHeight) < 2, `collapsed section ${id} should shrink to header height`);
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    const restoredHeight = await section.evaluate(el => el.getBoundingClientRect().height);
    assert.ok(restoredHeight > headerHeight + 5, `re-expanded section ${id} should restore body height`);
  }
  const acpSash = sidebar.locator('[data-split-sash="acp"]');
  const projectsSection = sidebar.locator('[data-split-section="projects"]');
  const beforeDrag = await projectsSection.evaluate(el => el.getBoundingClientRect().height);
  const sashBox = await acpSash.boundingBox();
  assert.ok(sashBox);
  await page.mouse.move(sashBox.x + sashBox.width / 2, sashBox.y);
  await page.mouse.down();
  await page.mouse.move(sashBox.x + sashBox.width / 2, sashBox.y + 40);
  await page.mouse.up();
  const afterDrag = await projectsSection.evaluate(el => el.getBoundingClientRect().height);
  assert.ok(afterDrag > beforeDrag + 15, `dragging sash should resize section (${beforeDrag} -> ${afterDrag})`);
  const afterSashBox = await acpSash.locator("> div").boundingBox();
  assert.ok(afterSashBox);
  await page.mouse.dblclick(afterSashBox.x + afterSashBox.width / 2, afterSashBox.y + afterSashBox.height / 2);
  const afterReset = await projectsSection.evaluate(el => el.getBoundingClientRect().height);
  assert.ok(Math.abs(afterReset - beforeDrag) < 3, `double-clicking sash should reset section size (${afterReset} vs ${beforeDrag})`);

  // The project tree offers the same workspace actions as the Agent tree.
  await page.evaluate(() => {
    window.autonomicsDesktop = {
      openAcpWorkspaceFile: async (workspaceId, path, action) => {
        window.lastWorkspaceAction = { workspaceId, path, action };
      },
    };
  });
  const menuItem = name => page.getByRole("menuitem", { name, exact: true });
  await wsButton.click({ button: "right" });
  await menuItem("Open workspace").waitFor();
  await menuItem("Open externally").hover();
  await menuItem("Open in RStudio").click();
  assert.deepEqual(await page.evaluate(() => window.lastWorkspaceAction),
    { workspaceId: "ws", path: "", action: "rstudio" });
  for (const [action, dialog] of [
    ["New worktree", page.getByTestId("acp-new-worktree-dialog")],
    ["Delete workspace", page.getByRole("dialog", { name: "Delete this workspace?" })],
  ]) {
    await wsButton.click({ button: "right" });
    await menuItem(action).click();
    await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  }
  assert.deepEqual(deletions, []);
  await wsButton.click({ button: "right" });
  await menuItem("Open workspace").click();
  await page.locator('[data-testid="acp-workspace-panel"][data-workspace-kind="local"]:visible').first().waitFor();
  assert.equal(await linked("New research workspace").count(), 0);
  await linked("Open workspace").click();
  const workspaceDialog = page.getByTestId("acp-new-workspace-dialog");
  await workspaceDialog.waitFor();
  assert.equal(await workspaceDialog.getAttribute("data-kind"), "local");
  assert.equal(await workspaceDialog.getByRole("button", { name: "New research workspace" }).count(), 0);
  const nameInput = workspaceDialog.getByRole("textbox", { name: "Name" });
  await nameInput.fill("Local study");
  await nameInput.press("Enter");
  assert.equal(workspaces.length, 1, "local mode requires a folder");
  await workspaceDialog.getByRole("combobox", { name: "Folder path" }).fill("/new");
  await page.keyboard.press("Enter");
  await nameInput.click();
  await workspaceDialog.getByRole("button", { name: "OK", exact: true }).click();
  await links.locator('[data-acp-workspace-open="ws-new"]').waitFor();
  assert.equal(workspaces[1].kind, "local");
  assert.equal(workspaces[1].root_path, "/new");
  await linked("Open workspace").click();
  await workspaceDialog.waitFor();
  assert.equal(await workspaceDialog.getAttribute("data-kind"), "local");
  assert.equal(await nameInput.inputValue(), "");
  await page.keyboard.press("Escape");
  // A second browser profile has independent storage and a legacy project
  // with the same name. Preserve its ID and links without replacing Alpha.
  await page.waitForFunction(() => !JSON.parse(localStorage.getItem("autonomics.projects.v1")).pendingBase);
  const second = await browser.newPage();
  await second.route("**/api/session", route => route.fulfill({ json: {} }));
  await second.route("**/api/v1/**", handleApi);
  await second.addInitScript(() => {
    localStorage.setItem("autonomics.lang", "en");
    if (!localStorage.getItem("autonomics.projects.v1")) {
      localStorage.setItem("autonomics.projects.v1", JSON.stringify({
        projects: [{ id: "legacy", name: "Alpha", taskIds: ["old"], sessionIds: ["obsolete"] }],
      }));
    }
  });
  conflict = true;
  await second.goto(origin);
  const otherSidebar = second.locator("[data-project-sidebar]");
  await otherSidebar.getByRole("button", { name: "Alpha (2)", exact: true }).waitFor();
  assert.deepEqual(catalog.projects.find(p => p.name === "Alpha").goalIds, ["concurrent"]);
  const migrated = catalog.projects.find(p => p.id === "legacy");
  assert.deepEqual(migrated.taskIds, ["old"]);
  assert.equal("sessionIds" in migrated, false);
  await second.reload();
  await otherSidebar.getByRole("button", { name: "Alpha", exact: true }).waitFor();
  offline = true;
  await second.evaluate(async () => {
    const store = await import("/src/app/workbench/workbench-store.ts");
    store.setProjectWorkLink("legacy", "taskIds", "pending", true);
  });
  await otherSidebar.getByText(/Project sync failed/).waitFor();
  await second.reload();
  await otherSidebar.getByText(/Project sync failed/).waitFor();
  // The other client changed the same project while this one was offline.
  catalog.revision++;
  const changed = catalog.projects.find(p => p.id === "legacy");
  changed.taskIds = ["remote"];
  changed.name = "Renamed remotely";
  offline = false;
  await second.evaluate(() => window.dispatchEvent(new Event("online")));
  await otherSidebar.getByText(/Project sync failed/).waitFor({ state: "hidden" });
  assert.deepEqual(catalog.projects.find(p => p.id === "legacy").taskIds, ["remote", "pending"]);
  await second.close();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await button("Renamed remotely").waitFor();
  assert.equal(catalog.projects.filter(p => p.id === "legacy").length, 1);
  assert.deepEqual(errors, []);
  console.log("PASS: project-workbench.mjs");
} finally {
  await browser?.close();
  if (vite.exitCode === null) vite.kill();
}
