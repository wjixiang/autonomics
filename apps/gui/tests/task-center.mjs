// Run with node tests/task-center.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chromium } from "playwright";

const port = "1486";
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
  page.on("pageerror", error => errors.push(error.message));
  let approval;
  let catalog = { revision: 0, projects: [] };
  const now = Date.now();
  const goals = [], tasks = [], inbox = [];
  const objective = "Benchmark retrieval quality on the reference corpus";
  const prompt = "Compare ranked search results against the baseline";
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "en"));
  await page.route("**/api/session", route => route.fulfill({ json: {} }));
  await page.route("**/api/v1/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace("/api/v1", "");
    const reply = json => route.fulfill({ json });
    if (path === "/projects") {
      if (req.method() === "PUT") catalog = { revision: catalog.revision + 1, projects: req.postDataJSON().projects };
      return reply(catalog);
    }
    if (path === "/events") return new Promise(() => {});
    if (path === "/state") return reply({ last_seq: 0 });
    if (path === "/gateway/status") return reply({ running: true });
    if (path === "/acp/harnesses") return reply([
      { id: "fixture", preset: "codex", name: "Codex", enabled: true, permission_mode: "ask", attach_mcp: false },
    ]);
    if (path === "/acp/workspaces") return reply([{ id: "ws", name: "Retrieval lab", root_path: "/lab" }, { id: "other", name: "Other lab", root_path: "/other" }]);
    if (["/acp/presets", "/acp/sessions"].includes(path)) return reply([]);
    if (path === "/goals") return reply(goals);
    if (path === "/tasks") return reply(tasks);
    if (path === "/inbox") return reply(inbox);
    const id = path.split("/")[2];
    const input = req.postData() && req.postDataJSON();
    if (req.method() === "DELETE" && path === "/tasks/" + id) {
      const index = tasks.findIndex(task => task.id === id);
      assert.deepEqual(input, { version: tasks[index].version });
      tasks.splice(index, 1);
      return route.fulfill({ status: 204 });
    }
    if (req.method() === "DELETE" && path === "/goals/" + id) {
      const index = goals.findIndex(goal => goal.id === id);
      const children = tasks.filter(task => task.input.goal_id === id);
      assert.deepEqual(input, { version: goals[index].version, tasks: Object.fromEntries(children.map(task => [task.id, task.version])) });
      for (const child of children) tasks.splice(tasks.indexOf(child), 1);
      goals.splice(index, 1);
      return route.fulfill({ status: 204 });
    }
    if (req.method() === "PUT" && path === "/goals/" + id) {
      goals.push({ id, original: input, version: 1, updated_at: now, status: "active", history: [],
        criteria: input.criteria.map(c => ({ ...c, revision: 1, accepted_at_version: null })) });
      return reply(goals[0]);
    }
    if (req.method() === "PUT" && path === "/tasks/" + id) {
      const status = input.await_claim ? "awaiting_claim" : "scheduled";
      tasks.push({ id, input, version: 1, updated_at: now, status, history: [],
        goal_constraints: goals[0].original.constraints, current: { id: "run", attempt: 1, status, created_at: now } });
      return reply(tasks[0]);
    }
    if (path === "/inbox/" + tasks[0]?.id + "/run/decision") {
      approval = input;
      inbox.pop();
      return route.fulfill({ status: 204 });
    }
    if (path === "/inbox/" + tasks[0]?.id + "/run/read") {
      inbox[0].read = input.read;
      return route.fulfill({ status: 204 });
    }
    if (path === "/tasks/" + tasks[0]?.id + "/runs/run/review") {
      tasks[0].current.review = { ...input, at: now };
      tasks[0].status = "accepted";
      inbox.pop();
      return reply(tasks[0]);
    }
    const goal = goals.find(g => path === "/goals/" + g.id + "/actions");
    if (goal) {
      if (input.action.kind === "pause") goal.status = "paused";
      if (input.action.kind === "resume") goal.status = "active";
      if (goal.version !== input.version) return route.fulfill({ status: 409, json: { error: "Stale goal" } });
      goal.history.push({ ...input, at: now, version: ++goal.version, criterion_revision: 1 });
      if (input.action.kind === "accept") goal.criteria[0].accepted_at_version = goal.version;
      if (input.action.kind === "close") goal.status = "closed";
      return reply(goal);
    }
    return route.fulfill({ status: 404, json: {} });
  });
  const button = (root, name) => root.getByRole("button", { name, exact: true });
  const center = page.getByTestId("task-center");
  const tab = name => button(center.locator("nav"), name).click();
  const detail = center.locator("article");
  const dialog = page.getByRole("dialog");
  const fill = (name, value) => dialog.locator('[name="' + name + '"]').fill(value);
  const submit = async () => {
    await dialog.locator('[type="submit"]').click();
    await dialog.waitFor({ state: "hidden" });
  };
  const screenshot = async name => {
    if (process.env.TASK_CENTER_SCREENSHOTS) await page.screenshot({ animations: "disabled", path: process.env.TASK_CENTER_SCREENSHOTS + "/" + name + ".png" });
  };
  await page.goto(origin);
  await button(page, "Task center").click();
  await center.getByText("Legacy work without a project").waitFor();
  assert.equal(await button(center, "New goal").count(), 0);
  const sidebar = page.locator("[data-project-sidebar]");
  const createProject = async name => {
    await button(sidebar, "New project").click();
    await dialog.getByRole("textbox").fill(name);
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: new RegExp(name + " lab") }).click();
    await button(dialog, "Save").click();
    await button(sidebar, "Project goals and tasks").click();
    await center.getByText(name + " · " + name + " lab").waitFor();
  };
  await createProject("Retrieval");
  await button(center.locator("header"), "New goal").click();
  await dialog.locator('[name="objective"]').waitFor();
  assert.ok(await dialog.locator('[type="submit"]').isDisabled());
  await screenshot("new-goal");
  await fill("objective", objective);
  await fill("criteria", "Publish a reproducible comparison of recall at 10");
  await dialog.locator("summary").click();
  await fill("constraints", "Use the frozen validation split");
  await submit();
  await button(detail, "New task").click();
  await fill("objective", prompt);
  const selects = dialog.locator("select");
  assert.equal(await selects.first().inputValue(), goals[0].id);
  assert.equal(goals[0].original.project_id, catalog.projects[0].id);
  assert.ok(await selects.first().isDisabled());
  assert.equal(await selects.nth(1).inputValue(), "ws");
  assert.ok(await selects.nth(1).isDisabled());
  await selects.nth(2).selectOption("fixture");
  await dialog.getByLabel("Run once later").check();
  await fill("time", "2035-02-01T09:00");
  await submit();
  await detail.getByText(prompt).waitFor();
  assert.equal(tasks[0].input.goal_id, goals[0].id);
  assert.equal(tasks[0].input.scheduled_at, await page.evaluate(() => new Date("2035-02-01T09:00").getTime()));

  const task = tasks[0];
  task.status = "executing";
  task.current.status = "running";
  task.current.goal_context = { ...goals[0].original, version: 1, criteria: structuredClone(goals[0].criteria) };
  inbox.push({ task_id: task.id, run_id: "run", version: 1, kind: "permission", read: false, updated_at: now,
    request: { request_id: "read-file", session_id: "s", title: "Read scores", locations: [], created_at: now,
      options: [{ option_id: "once", kind: "allow_once", name: "Read once" }] } });
  await button(center, "Refresh").click();
  await tab("Inbox");
  await detail.getByText("Goal sent to the agent · v1").click();
  await detail.getByText("Use the frozen validation split").waitFor();
  await screenshot("agent-context");
  await button(detail, "Read once").click();
  await center.getByText("You’re all caught up").waitFor();
  assert.deepEqual(approval, { version: 1, request_id: "read-file", decision: { outcome: "selected", option_id: "once" } });

  task.status = "needs_review";
  Object.assign(task.current, { status: "succeeded", binding: { session_id: "deleted", turn_id: "turn" }, finished_at: now, result: {
    assistant_text: [
      "# 检索质量评估报告", "", "**总体结论** · 新版本在 500 条查询上的召回率有所提高。",
      "", "## 核心指标", "", "| 评估维度 | 基线 | 当前版本 | 主要依据 |", "|---|---|---|---|",
      "| Recall@10 | 0.72 | **0.81** | 使用相同的验证集和查询条件 |",
      "| 查询数量 | 500 | 500 | 已排除重复样本 |",
      "| 分析范围 | 标题 | 全文 | 增加摘要和正文索引 |",
      "", "## 复核步骤", "", "1. 核对输入文件 `queries.csv`。", "2. 使用相同参数重新计算召回率。",
      "", "```sh", "python evaluate.py --top-k 10 --input queries.csv --output reports/recall.csv", "```",
      "", "    Recall@10 improved from 0.72 to 0.81 on 500 queries.", "", "<script>window.unsafeReport = true</script>", "",
    ].join("\r\n"), touched_paths: ["reports/recall.csv"],
  } });
  inbox.push({ task_id: task.id, run_id: "run", version: 1, kind: "review", read: false, updated_at: now });
  await button(center, "Refresh").click();
  await tab("Inbox");
  await button(detail, "Mark read").click();
  await button(detail, "Mark unread").waitFor();
  await detail.getByText("Session unavailable").waitFor();
  assert.equal(await button(detail, "Open session").count(), 0);
  const report = detail.locator(".work-report").first();
  await report.locator("h1").filter({ hasText: "检索质量评估报告" }).waitFor();
  assert.equal(await report.locator("table tbody tr").count(), 3);
  assert.equal(await report.locator("td strong").innerText(), "0.81");
  assert.equal(await report.locator("ol li").count(), 2);
  assert.equal(await report.locator("script").count(), 0);
  assert.ok(await report.evaluate(el => el.scrollHeight > innerHeight * 0.44 && el.scrollHeight <= el.clientHeight + 1));
  assert.equal(await button(detail, "Show full task description").count(), 0);
  task.input.objective = [prompt, ...Array(8).fill("核对基线和当前版本的召回率，列明验证集来源、样本数量及复核步骤。")].join("\n");
  await button(center, "Refresh").click();
  const description = detail.locator(".work-objective p");
  await button(detail, "Show full task description").waitFor();
  assert.ok(await description.evaluate(el => getComputedStyle(el).fontSize === "14px" && el.clientHeight <= 96 && el.scrollHeight > el.clientHeight));
  await screenshot("task-description");
  await button(detail, "Show full task description").click();
  assert.ok(await description.evaluate(el => el.scrollHeight <= el.clientHeight + 1));
  await button(detail, "Collapse task description").click();
  task.input.objective = prompt;
  await button(center, "Refresh").click();
  await button(detail, "Show full task description").waitFor({ state: "hidden" });
  await screenshot("inbox");
  await report.evaluate(el => el.scrollIntoView({ block: "start" }));
  await screenshot("task-report");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { writeText: async value => { window.copiedReport = value; } },
  }));
  await button(report, "Copy Markdown").click();
  assert.equal(await page.evaluate(() => window.copiedReport), task.current.result.assistant_text);
  await report.locator("[data-copy-code]").click();
  assert.match(await page.evaluate(() => window.copiedReport), /^python evaluate/);
  await button(report, "View source").click();
  assert.equal(await report.locator("pre").textContent(), task.current.result.assistant_text);
  await button(report, "Preview").click();
  await button(report, "Run result").click();
  assert.equal(await report.locator("table").count(), 0);
  await button(report, "Run result").click();
  await report.locator("table").waitFor();
  await button(detail, "Accept result").click();
  await fill("reviewer", "Alex");
  await fill("note", "Reproduced the benchmark");
  await fill("evidence", "   ");
  await dialog.locator('[type="submit"]').click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(task.status, "needs_review");
  await fill("evidence", task.current.result.assistant_text);
  await submit();
  assert.equal(task.current.review.evidence, task.current.result.assistant_text);
  await tab("Goals");
  await button(detail, "Confirm criterion").click();
  await dialog.locator("select").selectOption("run");
  await fill("reviewer", "Alex");
  await dialog.locator(".work-report table").waitFor();
  await fill("note", "Verified against the report");
  await submit();
  assert.equal(goals[0].history[0].action.task_id, task.id);
  await screenshot("goals");
  await button(detail, "Close goal").click();
  await fill("reviewer", "Alex");
  goals[0].version++;
  await dialog.locator('[type="submit"]').click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.locator('[type="submit"]').isDisabled(), true);
  await button(dialog, "Back").click();
  await dialog.waitFor({ state: "hidden" });
  await button(detail, "Close goal").click();
  await fill("reviewer", "Alex");
  await submit();
  await detail.getByText("Closed", { exact: true }).waitFor();
  await tab("Tasks");
  await page.setViewportSize({ width: 390, height: 820 });
  await center.locator("aside").getByText(prompt).click();
  await detail.getByText(prompt).waitFor();
  await report.locator("table").waitFor();
  assert.ok(await center.locator(".work-detail").evaluate(el => el.scrollWidth <= el.clientWidth));
  if (process.env.TASK_CENTER_SCREENSHOTS) await page.locator("[data-sonner-toast]").first().waitFor({ state: "hidden" });
  await screenshot("tasks-mobile");
  await report.evaluate(el => el.scrollIntoView({ block: "start" }));
  await screenshot("task-report-mobile");
  await button(detail, "Evidence snapshot").click();
  await detail.locator(".work-report").nth(1).locator("table").waitFor();
  assert.ok(await center.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button(center.locator(".work-detail"), "Tasks").click();
  await center.locator("aside").getByText(prompt).waitFor();

  await page.setViewportSize({ width: 1280, height: 760 });
  inbox.push({ task_id: task.id, run_id: "run", version: task.version, kind: "review", read: false, updated_at: now });
  await button(center, "Refresh").click();
  const goalPane = sidebar.locator('[data-split-section="goals"]');
  assert.equal(await sidebar.locator('[data-split-section="tasks"]').count(), 0);
  await tab("Goals");
  await detail.getByText(objective).waitFor();
  await tab("Tasks");
  await detail.getByText(prompt).waitFor();
  await tab("Inbox");
  await center.locator("aside").getByText(prompt).waitFor();
  await tab("Goals");
  await button(goalPane, "New goal").click();
  await fill("objective", "Project goal");
  await fill("criteria", "Check the report\n\nValidate the inputs");
  const criteria = dialog.locator('[name="criteria"]');
  assert.equal(await criteria.count(), 2);
  await criteria.last().press("Enter");
  await criteria.last().fill("Remove this");
  await button(dialog, "Remove criterion 3").click();
  await button(dialog, "Add criterion").click();
  await criteria.last().fill("Archive results");
  await screenshot("goal-criteria");
  await submit();
  await detail.getByText("Project goal").waitFor();
  assert.deepEqual(goals[1].original.criteria.map(c => c.description), ["Check the report", "Validate the inputs", "Archive results"]);
  assert.equal(new Set(goals[1].original.criteria.map(c => c.id)).size, 3);
  assert.deepEqual(goals[0].original.constraints, ["Use the frozen validation split"]);
  await tab("Tasks");
  await button(center.locator("header"), "New task").click();
  assert.equal(await selects.first().locator("option").count(), 1);
  assert.equal(await selects.first().inputValue(), goals[1].id);
  await button(dialog, "Back").click();
  const parent = goalPane.locator("[data-project-goal]").filter({ hasText: objective });
  assert.equal(await button(parent, "New task for " + objective).count(), 0);
  const toggle = parent.locator("[aria-expanded]");
  const child = parent.getByRole("group").getByText(prompt);
  assert.equal(await goalPane.locator("[data-project-goal] [aria-expanded]").count(), 1);
  assert.ok((await child.boundingBox()).x > (await parent.getByText(objective).boundingBox()).x);
  await child.click();
  await detail.getByText(prompt).waitFor();
  await tab("Goals");
  await center.locator("aside").getByText("Project goal").click();
  await screenshot("project-tasks");
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await child.count(), 0);
  const goalsHeader = goalPane.locator('[data-split-measure="header:goals"] [aria-expanded]');
  await goalsHeader.click();
  await page.reload();
  await center.locator("aside").getByText("Project goal").waitFor();
  assert.equal(await goalPane.getAttribute("data-collapsed"), "true");
  await goalsHeader.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await toggle.click();
  await child.waitFor();
  const projectGoal = goalPane.locator("[data-project-goal]").filter({ hasText: "Project goal" });
  const addTask = button(projectGoal, "New task for Project goal");
  await addTask.click();
  await dialog.waitFor();
  assert.equal(await selects.first().inputValue(), goals[1].id);
  await fill("objective", "Check references");
  const awaitClaim = dialog.getByLabel("Wait for an existing session to claim");
  await awaitClaim.check();
  assert.ok(!await dialog.getByLabel("Run once later").isChecked());
  await dialog.getByLabel("Run once later").check();
  assert.ok(!await awaitClaim.isChecked());
  await awaitClaim.check();
  assert.ok(!await dialog.getByLabel("Run once later").isChecked());
  assert.equal(await selects.nth(1).inputValue(), "ws");
  assert.ok(await selects.nth(1).isDisabled());
  await selects.nth(2).selectOption("fixture");
  await submit();
  assert.equal(tasks.at(-1).input.goal_id, goals[1].id);
  assert.equal(tasks.at(-1).input.await_claim, true);
  assert.equal(tasks.at(-1).input.scheduled_at, null);
  await detail.getByText(/Open an idle session/).waitFor();
  await projectGoal.getByRole("group").getByText("Check references").waitFor();
  await projectGoal.locator("[aria-expanded]").click();
  await addTask.click();
  await dialog.waitFor();
  assert.equal(await selects.first().inputValue(), goals[1].id);
  assert.equal(await projectGoal.locator("[aria-expanded]").getAttribute("aria-expanded"), "true");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const menu = name => page.getByRole("menuitem", { name, exact: true });
  const rightClick = row => row.click({ button: "right" });
  const goalTitle = projectGoal.getByText("Project goal", { exact: true });
  await rightClick(goalTitle);
  await menu("Pause").waitFor();
  assert.ok(await menu("Close goal").isDisabled());
  await screenshot("goal-menu");
  await menu("Revise criterion").hover();
  await menu("Validate the inputs").click();
  assert.equal(await dialog.locator('[name="description"]').inputValue(), "Validate the inputs");
  await button(dialog, "Back").click();
  await rightClick(goalTitle);
  await menu("Pause").click();
  await fill("reviewer", "Alex");
  await submit();
  await projectGoal.getByText("Paused").waitFor();
  await rightClick(goalTitle);
  await menu("Resume").waitFor();
  assert.equal(await menu("New task").count(), 0);
  await menu("Resume").click();
  await fill("reviewer", "Alex");
  await submit();
  await projectGoal.getByText("Active").waitFor();
  await rightClick(projectGoal.getByText("Check references"));
  await menu("Cancel run").waitFor();
  assert.equal(await menu("Unlink from project").count(), 0);
  await screenshot("task-menu");
  await menu("Cancel run").click();
  await dialog.getByText("Check references", { exact: true }).waitFor();
  await button(dialog, "Back").click();
  await rightClick(projectGoal.getByText("Check references"));
  await menu("Delete task").click();
  await dialog.getByText("Check references", { exact: true }).waitFor();
  await button(dialog, "Back").click();
  assert.equal(tasks.length, 2);
  await button(detail, "Delete task").click();
  await submit();
  await projectGoal.getByText("Check references").waitFor({ state: "hidden" });
  assert.equal(tasks.length, 1);
  await addTask.click();
  await fill("objective", "Review appendix");
  await selects.nth(2).selectOption("fixture");
  await awaitClaim.check();
  await submit();
  await projectGoal.getByText("Review appendix").waitFor();
  await rightClick(goalTitle);
  await menu("Delete goal").click();
  await dialog.getByText(/Review appendix/).waitFor();
  await screenshot("delete-goal");
  await submit();
  await goalTitle.waitFor({ state: "hidden" });
  assert.equal(goals.length, 1);
  assert.equal(tasks.length, 1);
  await createProject("Other");
  await center.locator(".work-empty").waitFor();
  await tab("Tasks");
  await center.locator(".work-empty").waitFor();
  await tab("Inbox");
  await center.locator(".work-empty").waitFor();
  assert.equal(await center.getByText(prompt).count(), 0);
  assert.equal(await goalPane.getByText(objective).count(), 0);
  await button(sidebar, "Global workbench").click();
  await tab("Tasks");
  await center.locator(".work-empty").waitFor();
  assert.deepEqual(errors, []);
  console.log("Task center workflow passed");
} finally {
  await browser?.close();
  vite.kill();
}
