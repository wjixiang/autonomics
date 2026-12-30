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
  let rootTask;
  let branch;
  let waiting;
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
        catalog.projects.push({ id: "remote", name: "Concurrent", pendingWorkspaceIds: [] });
      }
      if (revision !== catalog.revision) return route.fulfill({ status: 409, json: {} });
      if (projects.some(p => p.workspaceId === "gone")) return route.fulfill({ status: 400, json: {} });
      catalog = { revision: revision + 1, projects };
      return route.fulfill({ json: catalog });
    }
    if (waiting && path === "/tasks") return route.fulfill({ json: [rootTask, ...branch, waiting] });
    if (path === "/acp/sessions/one/work") {
      const { task_id } = request.postDataJSON();
      sessions[0].work_context = task_id ? { task_id, project_id: rootTask.project_id } : null;
      return route.fulfill({ status: 204 });
    }
    if (path === "/acp/sessions/one/claim") {
      assert.deepEqual(request.postDataJSON(), { task_id: "waiting", run_id: "attempt", version: 2 });
      assert.equal(sessions[0].work_context.task_id, rootTask.id);
      Object.assign(sessions[0].work_context, { task_id: "waiting", run_id: "attempt" });
      waiting.status = "in_review";
      Object.assign(sessions[0], { status: "idle", live: true });
      const turns = ["draft", "followup"].map((turn_id, i) => ({
        turn_id, prompt_preview: "Task message " + i, started_at: Date.now(), finished_at: Date.now(), status: "succeeded", files: 0,
      }));
      Object.assign(waiting.current, { status: "succeeded", created_at: Date.now(), finished_at: Date.now(), turns, binding: { session_id: "one", turn_id: "followup" },
        candidate_turn_id: "draft", result: { assistant_text: "Original result", touched_paths: [] } });
      // Leave enough history below the draft for a real jump back to its prompt.
      const replies = ["Result 0", "Follow-up details. ".repeat(160)];
      sessions[0].events = turns.flatMap(({ turn_id, prompt_preview }, i) =>
        ["user_prompt", "assistant_message", "turn_end"].map((kind, j) => ({
          turn_id, kind, seq: 3 * i + j + 1, created_at: Date.now(),
          payload: j === 2 ? { stop_reason: "end_turn" } : { text: j ? replies[i] : prompt_preview },
        })));
      return route.fulfill({ json: waiting });
    }
    if (path === "/tasks") return route.fulfill({ json: [] });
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
  const projectDialog = page.locator("[data-project-dialog]");
  const create = async name => {
    await button("New project").click();
    await projectDialog.getByRole("textbox", { name: "Project name" }).fill(name);
    const save = projectDialog.getByRole("button", { name: "Save", exact: true });
    assert.ok(await save.isDisabled());
    if (name === "Alpha") {
      await projectDialog.getByRole("combobox").click();
      await page.getByRole("option", { name: /Shared repo/ }).click();
    } else {
      await projectDialog.getByRole("button", { name: "Create workspace" }).click();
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
      await workspaceDialog.waitFor({ state: "hidden" });
    }
    await save.click();
    await projectDialog.waitFor({ state: "hidden" });
  };
  const settings = page.getByRole("navigation", { name: "Workbench activity bar" })
    .getByRole("button", { name: "Settings", exact: true });
  const panes = page.locator("[data-editor-group]");
  const tabs = page.locator("[data-context-tab-id]");
  await settings.click();
  await tabs.first().waitFor();
  const sidebarTabs = sidebar.getByRole("tablist", { name: "Workspace navigation" });
  const editorTabs = page.locator('[role="tablist"]:has(> [data-editor-tabs-scroll])');
  async function assertTabsAligned(count) {
    const left = await sidebarTabs.boundingBox();
    assert.equal(await editorTabs.count(), count);
    for (const tablist of await editorTabs.all()) {
      const right = await tablist.boundingBox();
      assert.equal(right.height, left.height);
      assert.equal(right.y, left.y);
    }
    return left.height;
  }
  for (const height of [null, 44]) {
    if (height) await page.evaluate(h => document.documentElement.style.setProperty("--workbench-tab-height", h + "px"), height);
    const actual = await assertTabsAligned(1);
    if (height) assert.equal(actual, height);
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
  const split = page.locator('[data-slot="resizable-panel-group"]');
  assert.equal(await split.evaluate(el => el.scrollHeight - el.clientHeight), 0);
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
  await button("Project settings").click();
  assert.equal(await projectDialog.getByRole("combobox").count(), 0);
  await projectDialog.getByRole("textbox").fill("Beta 2");
  await projectDialog.getByRole("button", { name: "Save" }).click();
  await button("Archive project").click();
  assert.equal(await tabs.first().getAttribute("data-context-tab-id"), globalId);
  // Search live switch targets in both palette modes and restore each layout.
  const paletteInput = page.locator("[cmdk-input]");
  const projectRows = page.locator('[cmdk-item][data-value^="cmd:project.switch."]');
  await page.keyboard.press("Control+k");
  await paletteInput.fill("project");
  await projectRows.filter({ hasText: "Alpha" }).waitFor();
  assert.equal(await projectRows.count(), 1);
  await paletteInput.fill("alp");
  await paletteInput.press("Enter");
  await paletteInput.waitFor({ state: "hidden" });
  await panes.nth(1).waitFor();
  await page.keyboard.press("Control+Shift+p");
  await paletteInput.fill("global");
  await projectRows.filter({ hasText: "Global workbench" }).click();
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

  await linkedSession("one").waitFor();
  await linkedSession("two").waitFor();
  assert.equal(await linkedSession("loose").count(), 0);
  const dashboard = page.getByTestId("acp-dashboard");
  await dashboard.getByText("First run", { exact: true }).waitFor();
  await dashboard.getByText("Other run", { exact: true }).waitFor();
  assert.equal(await dashboard.getByText("Unbound run", { exact: true }).count(), 0);
  assert.equal(await dashboard.getByRole("button", { name: "All ACP" }).count(), 0);
  await button("Beta 2").click();
  assert.equal(await linkedSession("one").count(), 0);
  await button("Alpha").click();
  await linkedSession("one").waitFor();
  const newInWorkspace = linked("New session in Shared repo");
  const picker = page.locator('[data-acp-harness-picker="ws"]');
  await newInWorkspace.click();
  await picker.waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  await picker.getByText("Custom new session…").click();
  await page.locator('[data-acp-launch-workspace="ws"]').waitFor();
  assert.equal(await page.locator("[data-acp-launch-workspace-pick]").count(), 0);
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(launches.length, 0);
  await newInWorkspace.click();
  await picker.locator("input").click();
  await picker.locator("input").fill("fixture");
  await picker.locator("[data-acp-pick-harness]").nth(1).waitFor({ state: "detached" });
  assert.equal(await picker.locator("[data-acp-pick-harness]").count(), 1);
  await picker.locator('[data-acp-pick-harness="fixture"]').click();
  await picker.waitFor({ state: "hidden" });
  await linkedSession("new").waitFor();
  assert.equal(launches.length, 1);
  assert.equal(launches[0].harness_id, "fixture");
  assert.equal(launches[0].workspace_id, "ws");
  await page.evaluate(async () => {
    const store = await import("/src/app/workbench/workbench-store.ts");
    const { main, secondary } = store.getWorkbenchState().groups;
    const session = [...main.editors, ...secondary.editors].find(e => e.kind === "acp-session");
    store.closeEditor(session.id);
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

  await linkedSession("new").click();
  await page.locator('[data-acp-session="new"]').waitFor();
  await button("Beta 2").click();
  assert.equal(await linkedSession("new").count(), 0);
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

  rootTask = { id: "root", parent_id: null, updated_at: Date.now(), version: 1, sort_order: 1, status: "in_progress", title: "Assess sources", decisions: [], history: [], constraints: [],
    depends_on: [], progress: { total: 1, done: 0 }, project_id: catalog.projects.find(p => p.workspaceId === "ws").id,
    input: { workspace_id: "ws" } };
  // Binding the root must allow a claim several levels down its branch.
  branch = Array.from({ length: 7 }, (_, i) => ({
    ...rootTask, id: "part-" + i, parent_id: i ? "part-" + (i - 1) : rootTask.id, title: "Part " + (i + 1),
  }));
  waiting = { ...rootTask, id: "waiting", title: "Read abstract", version: 2, updated_at: Date.now(), parent_id: branch.at(-1).id, status: "todo",
    progress: { total: 0, done: 0 }, current: { id: "attempt", attempt: 1, status: "awaiting_claim", harness_id: "fixture" } };
  const predecessor = { ...waiting, id: "source", title: "Get source", current: undefined };
  branch.push(predecessor);
  Object.assign(waiting, { sort_order: 2, ordered: true, order_blocked_by: predecessor.id, status: "blocked" });
  const composerTask = page.locator('[data-acp-session="one"]').getByTestId("composer-task");
  const execution = page.locator('[data-acp-session="one"]').getByTestId("composer-execution");
  const modeList = page.getByTestId("composer-modes");
  const modePanel = page.locator('[data-acp-session="one"]').getByTestId("composer-execution-panel");
  const modeColor = locator => locator.evaluate(el => getComputedStyle(el).color);
  async function checkModeColors() {
    const colors = await modeList.getByRole("option").evaluateAll(items => items.map(item => {
      const color = getComputedStyle(item).color;
      return [...item.querySelectorAll("div, span, svg")].every(el => getComputedStyle(el).color === color) ? color : null;
    }));
    assert.ok(colors.every(Boolean));
    assert.equal(new Set(colors).size, 3);
    assert.equal(await modeColor(execution), colors[0]);
    return colors;
  }
  async function checkModes() {
    await execution.click();
    await modeList.getByRole("option").first().waitFor();
    for (const id of ["direct", "plan", "goal"]) assert.ok(await modeList.getByTestId("mode-" + id).isEnabled());
    assert.equal(await page.getByRole("dialog", { name: "Execution and plans" }).count(), 0);
    assert.equal(await modeList.getByRole("option").count(), 3);
    await page.keyboard.press("Escape");
    await modeList.waitFor({ state: "hidden" });
  }
  const taskPicker = page.getByTestId("composer-task-picker");
  const taskSearch = taskPicker.getByRole("searchbox");
  async function openBoundTask(status) {
    await composerTask.click();
    const badge = taskPicker.locator(`.work-status[data-status="${status}"]`).first();
    const color = await badge.evaluate(el => getComputedStyle(el).color);
    assert.equal(await composerTask.getAttribute("data-status"), status);
    assert.ok(await composerTask.evaluate((el, expected) =>
      [el, ...el.children].every(child => getComputedStyle(child).color === expected), color));
  }
  const taskChoices = taskPicker.getByRole("group", { name: "Task list" });
  const abstractChoice = taskChoices.getByRole("button", { name: "Read abstract", exact: true });
  const taskDraft = page.locator('[data-acp-session="one"] [data-composer-input]');
  await taskDraft.click();
  await checkModes();
  await taskDraft.pressSequentially("Keep my draft");
  await composerTask.click();
  await taskPicker.getByRole("button", { name: "Collapse all" }).click();
  assert.equal(await abstractChoice.count(), 0);
  const searchPosition = await taskSearch.boundingBox();
  await taskSearch.fill("abstract");
  await abstractChoice.getByText(/Assess sources .* Part 7/).waitFor();
  assert.ok(Math.abs((await taskSearch.boundingBox()).y - searchPosition.y) < 1);
  await taskSearch.press("ArrowDown");
  assert.ok(await abstractChoice.evaluate(el => document.activeElement === el));
  await page.keyboard.press("Enter");
  await composerTask.getByText("Read abstract").waitFor();
  assert.equal(sessions[0].work_context.task_id, "waiting");
  assert.equal(sessions[0].work_context.run_id, undefined);
  await composerTask.click();
  await taskPicker.getByText("Waiting for “Get source” to finish").waitFor();
  await page.waitForFunction(() => {
    const current = document.querySelector('[data-task-choice="waiting"][aria-pressed="true"]');
    if (!current) return false;
    const list = current.closest('[role="group"]').getBoundingClientRect();
    const row = current.getBoundingClientRect();
    return row.top >= list.top && row.bottom <= list.bottom;
  });
  await taskSearch.fill("nonexistent");
  await taskChoices.getByRole("status").waitFor();
  await taskSearch.press("Escape");
  await abstractChoice.waitFor();
  assert.equal(await taskSearch.inputValue(), "");
  assert.equal(await taskPicker.getByRole("button", { name: "Claim and run" }).count(), 0);
  predecessor.status = "done";
  waiting.status = "todo";
  delete waiting.order_blocked_by;
  await taskPicker.getByRole("button", { name: "Claim and run" }).waitFor();
  await taskPicker.getByRole("button", { name: "Assess sources", exact: true }).click();
  await composerTask.getByText("Assess sources").waitFor();
  await composerTask.getByText("0/1").waitFor();
  assert.equal(await taskDraft.getAttribute("data-composer-value"), "Keep my draft");
  await taskPicker.waitFor({ state: "hidden" });
  await execution.click();
  await modeList.getByTestId("mode-goal").click();
  assert.equal(await modePanel.count(), 0);
  assert.equal(await page.getByRole("dialog", { name: "Execution and plans" }).count(), 0);
  await execution.filter({ hasText: "Goal" }).waitFor();
  assert.equal(await taskDraft.getAttribute("data-composer-value"), "Keep my draft");
  await execution.click();
  await modeList.getByTestId("mode-direct").click();
  await execution.filter({ hasText: "Direct" }).waitFor();
  await modeList.waitFor({ state: "hidden" });
  assert.equal(await modePanel.count(), 0);
  if (process.env.TASK_COMPOSER_SHOT) {
    await page.locator('[data-acp-session="one"] .agent-composer-card').screenshot({ path: process.env.TASK_COMPOSER_SHOT });
  }
  // The bound plan remains a draft until an explicit execution message.
  rootTask.plan = { revision: 2, session_id: "one", harness_id: "fixture", status: "draft" };
  rootTask.version++;
  await page.evaluate(async project => {
    (await import("/src/features/control-plane/work-snapshot.ts")).notifyTaskTurn(project);
  }, rootTask.project_id);
  await execution.filter({ hasText: "Plan" }).waitFor();
  await page.route("**/tasks/root/plans/2/decide", route => {
    assert.deepEqual(route.request().postDataJSON(), { version: rootTask.version, action: "save" });
    rootTask.plan.status = "approved";
    rootTask.version++;
    return route.fulfill({ json: rootTask });
  });
  await page.route("**/acp/sessions/one/prompt", route => route.fulfill({
    status: 202, json: { turn_id: "approved-plan" },
  }), { times: 1 });
  await execution.click();
  await modeList.getByTestId("mode-goal").click();
  await page.getByText("Sending adopts plan v2 and starts work").waitFor();
  assert.equal(rootTask.plan.status, "draft");
  assert.equal(await taskDraft.getAttribute("data-composer-value"), "Keep my draft");
  const [approvedMessage] = await Promise.all([
    page.waitForRequest("**/acp/sessions/one/prompt"),
    page.locator('[data-acp-session="one"]').getByRole("button", { name: "Send", exact: true }).click(),
  ]);
  const promptBody = approvedMessage.postDataJSON();
  assert.equal(rootTask.plan.status, "approved");
  assert.deepEqual(promptBody.task_target, sessions[0].work_context);
  assert.deepEqual(promptBody.execution_policy, { mode: "goal", task_version: rootTask.version, plan_revision: 2 });
  assert.equal(promptBody.text, "Keep my draft");
  await openBoundTask("in_progress");
  await taskPicker.getByRole("button", { name: "Unbind task" }).click();
  await page.getByRole("button", { name: "Bind task", exact: true }).waitFor();
  await taskDraft.click();
  await taskDraft.press("ControlOrMeta+a");
  await taskDraft.press("Backspace");
  assert.equal(sessions[0].work_context, null);
  const inspector = page.locator("[data-acp-settings-sidebar]");
  const toggleSettings = page.getByRole("button", { name: "Toggle session settings" });
  if (!await inspector.isVisible()) await toggleSettings.click();
  await inspector.locator('[data-acp-settings-tab="settings"]').click();
  const taskSelect = inspector.getByRole("combobox", { name: "Session task", exact: true });
  await taskSelect.selectOption("root");
  await composerTask.getByText("Assess sources").waitFor();
  assert.match(await taskSelect.locator('option[value="waiting"]').textContent(), /9 · Read abstract/);
  const claimTask = inspector.getByLabel("Select a task to claim");
  await claimTask.selectOption("waiting");
  assert.match(await claimTask.locator("option:checked").textContent(), /Assess sources \/ Part 1 .* Part 7 \/ Read abstract/);
  await inspector.getByRole("button", { name: "Claim and run" }).click();
  await composerTask.getByText(/Continue task/).waitFor();
  await toggleSettings.press("Enter");
  await inspector.waitFor({ state: "hidden" });
  const firstReply = page.locator('[data-task-turn="draft"]');
  await firstReply.getByText("Candidate").waitFor();
  await page.locator('[data-task-turn="followup"]').getByRole("button", { name: "Use as result" }).waitFor();
  // Review the candidate without opening the task center or sending the composer draft.
  const acceptTask = page.locator('[data-acp-session="one"]').getByTestId("composer-accept");
  const audit = page.getByRole("dialog", { name: "Audit result" });
  await taskDraft.click();
  await taskDraft.pressSequentially("Unsent note");
  await acceptTask.click();
  assert.ok(await audit.getByRole("radio", { name: "Approve" }).isChecked());
  await audit.locator(".review-preview").getByText("Original result", { exact: true }).waitFor();
  assert.ok(await audit.getByRole("checkbox", { name: /Task message 0/ }).isChecked());
  await audit.getByRole("button", { name: "Back" }).click();
  await audit.waitFor({ state: "hidden" });
  assert.equal(await taskDraft.getAttribute("data-composer-value"), "Unsent note");
  await taskDraft.click();
  await taskDraft.press("ControlOrMeta+a");
  await taskDraft.press("Backspace");
  await page.route("**/tasks/waiting/runs/attempt/turns/draft", route => route.fulfill({ json: {
    prompt: "Task message 0", result: waiting.current.result,
  } }));
  await firstReply.getByRole("button", { name: /Read abstract/ }).click();
  const draftEntry = page.locator('.explorer-entry[data-turn-id="draft"]');
  await draftEntry.locator(".explorer-body").getByText("Original result", { exact: true }).waitFor();
  assert.equal(await draftEntry.getByRole("treeitem").getAttribute("aria-selected"), "true");
  await draftEntry.getByRole("button", { name: "Open session" }).click();
  await page.getByText("Task message 0", { exact: true }).first().waitFor();
  await composerTask.waitFor();
  // Focusing a task turn must not scroll either pane's tab strip out of view.
  await page.waitForFunction(() => {
    const prompt = document.querySelector('[data-acp-session="one"] [data-transcript-message]');
    const viewport = prompt?.closest('[data-slot="scroll-area-viewport"]');
    return viewport && Math.abs(prompt.getBoundingClientRect().top - viewport.getBoundingClientRect().top) <= 1;
  });
  await assertTabsAligned(2);
  if (await inspector.isVisible()) await toggleSettings.press("Enter");
  const sentPrompts = [];
  await page.route("**/api/v1/acp/sessions/one/prompt", route => {
    sentPrompts.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: { turn_id: "prompt-" + sentPrompts.length } });
  });
  await checkModes();
  await openBoundTask("in_review");
  await taskPicker.getByRole("checkbox", { name: "Skip task for this message" }).click();
  await composerTask.getByText("Outside task").waitFor();
  await checkModes();
  async function sendTaskMessage(text) {
    await taskDraft.click();
    await taskDraft.pressSequentially(text);
    const sent = page.waitForResponse(response => response.url().endsWith("/one/prompt"));
    await page.locator('[data-acp-session="one"]').getByRole("button", { name: "Send", exact: true }).click();
    await sent;
  }
  for (const text of ["Unrelated question", "Continue the original work"]) {
    await sendTaskMessage(text);
    await composerTask.getByText(/Continue task/).waitFor();
  }
  assert.equal(sentPrompts[0].skip_task, true);
  assert.equal(sentPrompts[0].task_target, undefined);
  assert.deepEqual(sentPrompts[1].task_target, sessions[0].work_context);
  assert.equal(sentPrompts[1].skip_task, undefined);
  const taskProjectId = waiting.project_id;
  const refreshWork = () => page.evaluate(async project => {
    (await import("/src/features/control-plane/work-snapshot.ts")).notifyTaskTurn(project);
  }, taskProjectId);
  const goalPanel = page.locator('[data-acp-session="one"]').getByTestId("composer-goal");
  const emitAcp = (...events) => page.evaluate(async events => {
    const { applyAcpEvent } = await import("/src/features/acp/acp-store.ts");
    for (const event of events) applyAcpEvent(event);
  }, events);
  const goalChanged = () => emitAcp({ kind: "task_tree_changed", project_id: taskProjectId });
  const deadline = Date.now() + 30 * 60_000;
  // The first turn of this attempt predates the goal. Only the second counts.
  waiting.current.status = "driving";
  waiting.current.goal = { phase: "checking", generation: "g", start_turn: 1, extra_turns: 2, deadline, checks: [] };
  waiting.current.execution_policy = { mode: "goal", objective: "Verify the abstract", done_when: "Check both sources", limits: { max_turns: 5 } };
  await goalChanged();
  await goalPanel.getByText("Verify the abstract").waitFor({ timeout: 3000 });
  await goalPanel.getByText("1/7 turns").waitFor();
  await goalPanel.locator('[data-status="goal_checking"]').waitFor();
  await goalPanel.getByRole("button").click();
  await goalPanel.getByText(/Check both sources/).waitFor();
  waiting.current.goal.phase = "waiting_user";
  waiting.current.goal.reason = "Select a source";
  waiting.current.goal.checks = [{ turn_id: "followup", verdict: "needs_input", reason: "Select a source", unmet: ["Second source"], next_step: "" }];
  await goalChanged();
  await goalPanel.locator('[data-status="goal_waiting_user"]').waitFor({ timeout: 3000 });
  await goalPanel.getByText(/Second source/).waitFor();
  // A goal started in chat keeps its original request through handoff for review.
  waiting.current.execution_policy.objective = waiting.title;
  waiting.current.execution_policy.done_when = "Task message 1";
  waiting.current.status = "succeeded";
  waiting.current.goal.phase = "stopped";
  waiting.current.goal.reason = null;
  waiting.current.goal.checks.push({ turn_id: "followup", verdict: "met", reason: "Both sources checked", unmet: [], next_step: "" });
  await goalChanged();
  await goalPanel.locator('[data-status="in_review"]').waitFor({ timeout: 3000 });
  await goalPanel.getByText("Task message 1", { exact: true }).waitFor();
  delete waiting.current.goal;
  delete waiting.current.execution_policy;
  waiting.status = "blocked";
  waiting.current.status = "unknown";
  waiting.current.turns[1].status = "unknown";
  await refreshWork();
  await composerTask.getByText(/Resume task/).waitFor();
  await goalPanel.waitFor({ state: "detached" });
  assert.equal(await acceptTask.count(), 0);
  assert.equal(await firstReply.getByRole("button", { name: "Accept this turn" }).count(), 0);
  await composerTask.click();
  await taskPicker.getByRole("checkbox", { name: "Skip task for this message" }).click();
  await composerTask.getByText("Outside task").waitFor();
  await sendTaskMessage("Skip while interrupted");
  assert.equal(sentPrompts.pop().skip_task, true);
  await composerTask.getByText(/Resume task/).waitFor();
  await sendTaskMessage("Verify progress and resume");
  assert.deepEqual(sentPrompts.pop().task_target, sessions[0].work_context);

  // The previous client could record a successful ACP reply without attaching it to this run.
  sessions[0].events.push(...["user_prompt", "assistant_message", "turn_end"].map((kind, i) => ({
    kind, session_id: "one", turn_id: "missed", seq: 7 + i, created_at: Date.now(),
    payload: i === 2 ? { stop_reason: "end_turn" } : { text: i ? "Verified." : "Verify progress" },
  })));
  await page.evaluate(async () => (await import("/src/features/acp/acp-store.ts")).loadAcpSessionDetail("one"));
  await page.route("**/tasks/waiting/runs/attempt/recover-turn", route => {
    assert.equal(route.request().method(), "POST");
    assert.deepEqual(route.request().postDataJSON(), { version: 2, session_id: "one", turn_id: "missed" });
    waiting.current.status = "succeeded";
    waiting.status = "in_review";
    waiting.current.binding.turn_id = "missed";
    waiting.current.turns.push({ turn_id: "missed", origin: "imported", status: "succeeded",
      started_at: Date.now(), finished_at: Date.now(), prompt_preview: "Verify progress", files: 0 });
    return route.fulfill({ json: waiting });
  });
  await composerTask.click();
  await taskPicker.getByText("Verify progress", { exact: true }).waitFor();
  if (process.env.TASK_RECOVERY_SHOT) {
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
    await taskPicker.getByText("补记最近一轮").waitFor();
    await taskPicker.screenshot({ path: process.env.TASK_RECOVERY_SHOT });
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
  }
  await taskPicker.getByRole("button", { name: "Add latest turn to run" }).click();
  await composerTask.getByText(/Continue task/).waitFor();
  assert.equal(sentPrompts.length, 2);
  // A specific turn must use its own evidence without changing the selected candidate.
  const imported = page.locator('[data-task-turn="missed"]');
  await page.route("**/tasks/waiting/runs/attempt/turns/missed", route => route.fulfill({ json: {
    prompt: "Verify progress", result: { assistant_text: "**Verified.**", touched_paths: [] },
  } }));
  const reviews = [];
  await page.route("**/tasks/waiting/runs/attempt/review", route => {
    assert.equal(route.request().method(), "POST");
    const body = route.request().postDataJSON();
    reviews.push(body);
    waiting.version++;
    waiting.status = "done";
    waiting.current.review = { ...body, at: Date.now(), reviewer: "user:local" };
    return route.fulfill({ json: waiting });
  });
  await imported.getByRole("button", { name: "Accept this turn" }).click();
  await audit.locator(".review-preview strong").filter({ hasText: "Verified." }).waitFor();
  assert.ok(!await audit.getByRole("checkbox", { name: /Task message 0/ }).isChecked());
  assert.ok(await audit.getByRole("checkbox", { name: /Verify progress/ }).isChecked());
  await audit.locator('[name="note"]').fill("OK");
  await audit.getByRole("button", { name: "Submit audit" }).click();
  await audit.waitFor({ state: "hidden" });
  assert.deepEqual(reviews, [{ version: 2, decision: "accept", evidence: "**Verified.**", note: "OK",
    source_turn_ids: ["missed"], through_turn_id: "missed" }]);
  assert.equal(waiting.current.candidate_turn_id, "draft");
  await imported.getByText("Accepted", { exact: true }).waitFor();
  assert.equal(await acceptTask.count(), 0);
  const revise = page.locator('[data-acp-session="one"]').getByTestId("composer-revise");
  await composerTask.getByText(/Follow-up discussion/).waitFor();
  await checkModes();
  await openBoundTask("done");
  await taskSearch.press("Escape");
  await taskPicker.waitFor({ state: "hidden" });
  await revise.click();
  await composerTask.getByText(/Run 2 · Continue editing/).waitFor();
  assert.equal(sentPrompts.length, 2);
  await revise.click();
  await sendTaskMessage("What did we agree on?");
  assert.equal(sentPrompts[2].task_intent, "discussion");
  assert.deepEqual(sentPrompts[2].task_target, sessions[0].work_context);
  const discussion = { run_id: "attempt", session_id: "one", turn_id: "discussion", status: "succeeded",
    prompt_preview: "What did we agree on?", reply_preview: "We agreed.", started_at: Date.now(), finished_at: Date.now() };
  waiting.discussions = [discussion];
  sessions[0].events.push(...["user_prompt", "assistant_message", "turn_end"].map((kind, i) => ({
    kind, session_id: "one", turn_id: "discussion", seq: 10 + i, created_at: Date.now(),
    payload: i === 2 ? { stop_reason: "end_turn" } : { text: i ? discussion.reply_preview : discussion.prompt_preview },
  })));
  await page.route("**/acp/sessions/one/events?*", route => route.fulfill({ json: {
    session_id: "one", workspace_id: "ws", events: sessions[0].events.slice(-3), skipped_older_events: 0,
  } }));
  await refreshWork();
  await page.evaluate(async () => (await import("/src/features/acp/acp-store.ts")).loadAcpSessionDetail("one"));
  await page.locator('[data-task-discussion="discussion"]').getByRole("button", { name: /Follow-up discussion/ }).click();
  const discussionEntry = page.locator('.explorer-entry[data-turn-id="discussion"]');
  await discussionEntry.locator(".work-report").getByText("We agreed.").waitFor();
  assert.equal(await discussionEntry.getByRole("treeitem").getAttribute("aria-selected"), "true");
  await discussionEntry.getByRole("button", { name: "Continue editing" }).click();
  await composerTask.getByText(/Run 2 · Continue editing/).waitFor();
  if (process.env.TASK_REVISION_SHOT) {
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
    await composerTask.getByText(/继续修改/).waitFor();
    if (process.env.TASK_MODES_SHOT) {
      await execution.click();
      await modeList.getByTestId("mode-direct").waitFor();
      const card = await page.locator('[data-acp-session="one"] .agent-composer-card').boundingBox();
      const menu = await modeList.boundingBox();
      const y = Math.min(menu.y, card.y) - 8;
      await page.screenshot({ path: process.env.TASK_MODES_SHOT, animations: "disabled",
        clip: { x: card.x - 4, y, width: card.width + 8, height: card.y + card.height - y + 4 } });
      await page.keyboard.press("Escape");
      await modeList.waitFor({ state: "hidden" });
    }
    await page.locator('[data-acp-session="one"] .agent-composer-card').screenshot({ path: process.env.TASK_REVISION_SHOT });
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
    await composerTask.getByText(/Run 2 · Continue editing/).waitFor();
  }
  await execution.press("Enter");
  await modeList.getByRole("option").first().waitFor();
  await page.evaluate(async () => (await import("/src/lib/theme.ts")).setThemeMode("light"));
  await checkModeColors();
  await page.evaluate(async () => (await import("/src/lib/theme.ts")).setThemeMode("dark"));
  const modeColors = await checkModeColors();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await execution.filter({ hasText: "Goal" }).waitFor();
  assert.equal(await modeColor(execution), modeColors[2]);
  assert.equal(await modePanel.count(), 0);
  await assertTabsAligned(2);
  assert.equal(await taskDraft.getAttribute("data-composer-value"), "");
  await sendTaskMessage("Revise it once");
  assert.deepEqual(sentPrompts[3].execution_policy, { mode: "goal", task_version: waiting.version });
  assert.equal(sentPrompts[3].task_intent, "revise");
  assert.deepEqual(sentPrompts[3].task_target, sessions[0].work_context);
  waiting.status = "blocked";
  waiting.current.review.decision = "return";
  await refreshWork();
  await revise.getByText("Address feedback").waitFor();
  await revise.click();
  await composerTask.getByText(/Address feedback/).waitFor();
  await revise.click();
  await composerTask.getByText(/Follow-up discussion/).waitFor();
  waiting.current.review.note = "";
  await refreshWork();
  await revise.getByText("Continue editing").waitFor();
  if (await inspector.isVisible()) await toggleSettings.press("Enter");
  await toggleSettings.press("Enter");
  await inspector.locator('[data-acp-settings-tab="settings"]').click();
  await inspector.getByRole("button", { name: "Keep task context only" }).click();
  await inspector.getByRole("button", { name: "Keep task context only" }).waitFor({ state: "hidden" });
  assert.equal(await taskSelect.inputValue(), "waiting");
  await composerTask.getByText("Read abstract").waitFor();
  await taskSelect.selectOption("");
  await page.waitForFunction(() => document.querySelector('[aria-label="Session task"] option:checked')?.value === "");
  assert.equal(sessions[0].work_context, null);
  await toggleSettings.press("Enter");
  await execution.click();
  await modeList.getByTestId("mode-plan").click();
  await execution.filter({ hasText: "Plan" }).waitFor();
  assert.equal(await modeColor(execution), modeColors[1]);
  assert.equal(await modePanel.count(), 0);
  assert.equal(sentPrompts.length, 4);
  await sendTaskMessage("Propose a method");
  assert.equal(sentPrompts[4].text, "Propose a method");
  assert.equal(sentPrompts[4].plan_only, true);
  assert.equal(sentPrompts[4].skip_task, true);
  assert.equal(sentPrompts[4].execution_policy, undefined);
  // An unbound planning turn can still edit the current project's tree.
  rootTask.title = "Assess sources and verify totals";
  rootTask.version++;
  await emitAcp({ kind: "task_tree_changed", project_id: taskProjectId });
  await sidebar.locator('[data-task-node="root"]').getByText(rootTask.title).waitFor({ timeout: 3000 });
  await execution.filter({ hasText: "Plan" }).waitFor();
  await sendTaskMessage("Add a verification step");
  assert.equal(sentPrompts[5].text, "Add a verification step");
  assert.equal(sentPrompts[5].plan_only, true);
  assert.equal(sentPrompts[5].execution_policy, undefined);
  await execution.filter({ hasText: "Plan" }).waitFor();
  await taskDraft.click();
  await taskDraft.pressSequentially("Implement the plan");
  await execution.click();
  await modeList.getByTestId("mode-goal").click();
  await execution.filter({ hasText: "Goal" }).waitFor();
  assert.equal(await modePanel.count(), 0);
  assert.equal(await taskDraft.getAttribute("data-composer-value"), "Implement the plan");
  assert.equal(sentPrompts.length, 6, "switching execution modes must not submit the draft");
  await sendTaskMessage(" now");
  assert.equal(sentPrompts[6].text, "Implement the plan now");
  assert.equal(sentPrompts[6].skip_task, true);
  assert.equal(sentPrompts[6].task_target, undefined);
  assert.equal(sentPrompts[6].plan_only, undefined);
  assert.deepEqual(sentPrompts[6].execution_policy, { mode: "goal" });
  const goal = { id: "goal-1", turns: 1, max_turns: 5, deadline, reason: null };
  const goalUpdate = (status, session_goal = goal, extras = {}) => {
    const session = { ...sessions[0], status, session_goal, ...extras };
    delete session.events;
    delete session.plan;
    return { kind: "session_updated", session };
  };
  let goalSeq = 500;
  const goalEvent = (turn_id, kind, payload) => ({
    kind: "session_event", session_id: "one",
    event: { session_id: "one", turn_id, kind, payload, seq: ++goalSeq, created_at: Date.now() },
  });
  const planEvents = (turn, entries) => [
    goalEvent(turn, "plan", { entries }),
    { kind: "plan_updated", session_id: "one", turn_id: turn, entries },
  ];
  const request = "为项目补齐导出功能，并验证生成的报告";
  await emitAcp(...planEvents("old", [{ content: "Previous unrelated work", status: "completed" }]),
    goalUpdate("running"), goalEvent(goal.id, "user_prompt", { text: request }),
    { kind: "tool_call", session_id: "one", turn_id: goal.id, tool_call: { title: "Read export.ts", status: "in_progress" } });
  await goalPanel.getByText(request).waitFor();
  await goalPanel.getByText("Read export.ts").waitFor();
  assert.equal(await goalPanel.getByRole("progressbar").count(), 0);
  await emitAcp(goalUpdate("waiting_permission", goal, { pending_permissions_count: 1 }));
  await goalPanel.locator('[data-status="permission"]').waitFor();
  await emitAcp(goalUpdate("idle"));
  await goalPanel.locator('[data-status="goal_checking"]').waitFor();
  goal.turns++;
  goal.last_check = { verdict: "continue", reason: "导出功能已实现，报告格式还需要验证。", unmet: ["验证导出的报告"], next_step: "运行导出测试" };
  const steps = [
    { content: "检查现有导出逻辑", status: "completed" },
    { content: "实现报告导出", status: "in_progress" },
    { content: "验证报告格式", status: "pending" },
    { content: "运行回归测试", status: "pending" },
  ];
  await emitAcp(goalUpdate("running"), goalEvent("goal-2", "user_prompt", { text: "Continue the same goal" }),
    ...planEvents("goal-2", steps));
  await goalPanel.getByText("2/5 turns").waitFor();
  await goalPanel.getByText("1/4 steps").waitFor();
  await goalPanel.getByText(request).waitFor();
  steps[1].status = "completed";
  steps[2].status = "in_progress";
  // A live update must work even if the corresponding history event is delayed.
  await emitAcp({ kind: "plan_updated", session_id: "one", turn_id: "goal-2", entries: steps });
  await goalPanel.getByText("验证报告格式").waitFor();
  assert.equal(await goalPanel.getByRole("progressbar").getAttribute("aria-valuenow"), "2");
  if (process.env.TASK_GOAL_SHOT) {
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
    await goalPanel.getByText("2/4 步").waitFor();
    await page.locator('[data-acp-session="one"] .agent-composer-card').screenshot({ path: process.env.TASK_GOAL_SHOT, animations: "disabled" });
    if (process.env.TASK_GOAL_DETAIL_SHOT) {
      await goalPanel.getByRole("button").click();
      await page.locator('[data-acp-session="one"] .agent-composer-card').screenshot({ path: process.env.TASK_GOAL_DETAIL_SHOT, animations: "disabled" });
      await goalPanel.getByRole("button").click();
    }
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
  }
  await taskDraft.click();
  await taskDraft.pressSequentially("Unsent follow-up");
  await goalPanel.getByRole("button").click();
  await goalPanel.getByText(/Next step · 运行导出测试/).waitFor();
  assert.equal(await goalPanel.getByRole("listitem").count(), 4);
  assert.ok(await goalPanel.evaluate(el => el.scrollWidth <= el.clientWidth));
  await assertTabsAligned(2);
  await emitAcp(goalUpdate("idle", { ...goal, reason: "Verified", last_check: {
    verdict: "met", reason: "Verified", unmet: [], next_step: "",
  } }));
  await goalPanel.locator('[data-status="succeeded"]').waitFor();
  assert.equal(await taskDraft.getAttribute("data-composer-value"), "Unsent follow-up");
  const replacement = { ...goal, id: "new-goal", objective: "Start a new goal", turns: 1, last_check: null };
  await emitAcp(goalUpdate("running", replacement), goalEvent(replacement.id, "user_prompt", { text: "Start" }));
  await goalPanel.getByText(replacement.objective).waitFor();
  assert.equal(await goalPanel.getByRole("button").getAttribute("aria-expanded"), "false");
  assert.equal(await goalPanel.getByRole("progressbar").count(), 0);
  await emitAcp(goalUpdate("running", { ...replacement, reason: "user" }));
  await goalPanel.waitFor({ state: "detached" });
  await emitAcp(goalUpdate("idle", null));
  await goalPanel.waitFor({ state: "detached" });
  await taskDraft.click();
  await taskDraft.press("ControlOrMeta+a");
  await taskDraft.press("Backspace");
  rootTask = branch = waiting = undefined;
  // Clear the fixture tree before measuring the sidebar so polling can't resize it mid-drag.
  await refreshWork();
  await sidebar.locator('[data-task-node="root"]').waitFor({ state: "detached" });
  const projectSession = linkedSession("one");
  assert.equal(await links.locator("[data-acp-workspace-row]").count(), 0);
  await projectSession.getByText("External fixture", { exact: true }).waitFor();
  await projectSession.getByText("repo", { exact: true }).waitFor();
  await links.locator('[data-acp-session-archive="one"]').waitFor();
  // Session icon and status in ProjectAcp match the open ACP tab.
  const tabIcon = page.locator('[role="tab"] [data-acp-tab-icon="one"]');
  const acpSessionIcon = projectSession.locator('svg[width="13"]').first();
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
  await projectSession.getByText("2/4 · Review sources").waitFor();
  assert.match(await projectSession.getAttribute("aria-label"), /Running/);
  assert.equal(await tabIcon.getAttribute("data-acp-working"), "true");
  await projectSession.click({ button: "right" });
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
  await projectSession.getByText("1", { exact: true }).waitFor();
  assert.match(await projectSession.getAttribute("aria-label"), /Needs approval/);
  assert.equal(await projectSession.getByText("2/4 · Review sources").count(), 0);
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
  const archivedToggle = links.locator('[data-acp-workspace-archived-toggle="ws"]');
  await archivedToggle.waitFor();
  assert.equal(await projectSession.count(), 0);
  await archivedToggle.click();
  await projectSession.waitFor();
  assert.equal(await projectSession.getAttribute("data-archived"), "true");
  await setArchived(false);
  await archivedToggle.waitFor({ state: "detached" });

  // VS Code-style collapsible & resizable split sections in ProjectSidebar.
  for (const id of ["projects", "acp", "tasks", "open-tabs"]) {
    const section = sidebar.locator(`[data-split-section="${id}"]`);
    const toggle = section.locator(`[data-split-measure="header:${id}"] button[aria-expanded]:not([aria-haspopup])`);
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

  await button("Project settings").click();
  await projectDialog.getByRole("button", { name: "Shared repo" }).click();
  await page.locator("[data-editor-group]").getByTestId("acp-workspace-panel").first().waitFor();
  assert.ok(await page.getByTestId("acp-workspace-delete").first().isDisabled());
  await sidebarTabs.getByRole("tab").nth(1).click();
  await sidebar.getByTestId("acp-workspace-panel").waitFor();
  assert.equal(await sidebar.locator("[data-sidebar-workspace]").count(), 0);
  await sidebarTabs.getByRole("tab").nth(2).click();
  await sidebar.getByTestId("acp-workspace-git").waitFor();
  assert.equal(await sidebar.locator("[data-sidebar-workspace]").count(), 0);
  await sidebarTabs.getByRole("tab").first().click();
  workspaces.push({ ...workspace, id: "other", name: "Other repo", root_path: "/other" });
  // Reconcile offline creations with a conflicting remote catalog.
  await page.waitForFunction(() => !JSON.parse(localStorage.getItem("autonomics.projects.v1")).pendingBase);
  const second = await browser.newPage();
  await second.route("**/api/session", route => route.fulfill({ json: {} }));
  await second.route("**/api/v1/**", handleApi);
  await second.addInitScript(() => {
    localStorage.setItem("autonomics.lang", "en");
    if (!localStorage.getItem("autonomics.projects.v1")) {
      localStorage.setItem("autonomics.projects.v1", JSON.stringify({
        pendingBase: [],
        projects: [{ id: "local", name: "Alpha", workspaceId: "ws" },
          { id: "multi", name: "Multi", workspaceId: "ws" },
          { id: "missing", name: "Missing", workspaceId: "gone" }],
      }));
    }
  });
  conflict = true;
  await second.goto(origin);
  const otherSidebar = second.locator("[data-project-sidebar]");
  await otherSidebar.getByRole("button", { name: "Alpha (2)", exact: true }).waitFor();
  assert.equal(catalog.projects.find(p => p.id === "remote").name, "Concurrent");
  assert.equal(catalog.projects.find(p => p.id === "local").name, "Alpha (2)");
  assert.deepEqual(catalog.projects.find(p => p.id === "missing").pendingWorkspaceIds, ["gone"]);
  await otherSidebar.getByRole("button", { name: "Alpha (2)", exact: true }).click();
  await second.locator("[data-project-dialog]").getByRole("button", { name: "Cancel" }).click();
  assert.equal(await otherSidebar.getByRole("button", { name: "Global workbench" }).getAttribute("aria-current"), "true");
  await otherSidebar.getByRole("button", { name: "Multi", exact: true }).click();
  const binding = second.locator("[data-project-dialog]");
  await binding.getByRole("combobox").click();
  assert.equal(await second.getByRole("option", { name: /Shared repo/ }).count(), 0);
  await second.getByRole("option", { name: /Other repo/ }).click();
  await binding.getByRole("button", { name: "Save" }).click();
  await binding.waitFor({ state: "hidden" });
  await second.waitForFunction(() => !JSON.parse(localStorage.getItem("autonomics.projects.v1")).pendingBase);
  assert.equal(catalog.projects.find(p => p.id === "multi").workspaceId, "other");
  await second.reload();
  await otherSidebar.getByRole("button", { name: "Alpha", exact: true }).waitFor();
  offline = true;
  await second.evaluate(async () => {
    const store = await import("/src/app/workbench/workbench-store.ts");
    store.saveProject("Renamed offline", "other", "multi");
  });
  await otherSidebar.getByText(/Project sync failed/).waitFor();
  await second.reload();
  await otherSidebar.getByText(/Project sync failed/).waitFor();
  // The other client changed another project while this one was offline.
  catalog.revision++;
  catalog.projects.find(p => p.id === "local").name = "Renamed remotely";

  offline = false;
  await second.evaluate(() => window.dispatchEvent(new Event("online")));
  await otherSidebar.getByText(/Project sync failed/).waitFor({ state: "hidden" });
  assert.equal(catalog.projects.find(p => p.id === "local").name, "Renamed remotely");
  assert.equal(catalog.projects.find(p => p.id === "multi").name, "Renamed offline");
  await otherSidebar.getByRole("button", { name: "Archive project" }).click();
  await otherSidebar.locator("summary").click();
  second.once("dialog", prompt => prompt.accept());
  await otherSidebar.getByRole("button", { name: "Delete project" }).click();
  await second.waitForFunction(() => {
    const saved = JSON.parse(localStorage.getItem("autonomics.projects.v1"));
    return !saved.pendingBase && !saved.projects.some(p => p.id === "multi");
  });
  assert.equal(catalog.projects.some(p => p.id === "multi"), false);
  assert.deepEqual(deletions, []);
  await second.close();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await button("Renamed remotely").waitFor();
  assert.equal(catalog.projects.filter(p => p.id === "local").length, 1);
  assert.deepEqual(errors, []);
  console.log("PASS: project-workbench.mjs");
} finally {
  await browser?.close();
  if (vite.exitCode === null) vite.kill();
}
