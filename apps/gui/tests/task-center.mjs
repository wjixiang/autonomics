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
    if (path === "/events") return new Promise(() => {});
    if (path === "/state") return reply({ last_seq: 0 });
    if (path === "/gateway/status") return reply({ running: true });
    if (path === "/acp/harnesses") return reply([
      { id: "fixture", preset: "codex", name: "Codex", enabled: true, permission_mode: "ask", attach_mcp: false },
    ]);
    if (path === "/acp/workspaces") return reply([{ id: "ws", name: "Retrieval lab", root_path: "/lab" }]);
    if (["/acp/presets", "/acp/sessions"].includes(path)) return reply([]);
    if (path === "/goals") return reply(goals);
    if (path === "/tasks") return reply(tasks);
    if (path === "/inbox") return reply(inbox);
    const id = path.split("/")[2];
    const input = req.postData() && req.postDataJSON();
    if (req.method() === "PUT" && path === "/goals/" + id) {
      goals.push({ id, original: input, version: 1, updated_at: now, status: "active", history: [],
        criteria: input.criteria.map(c => ({ ...c, revision: 1, accepted_at_version: null })) });
      return reply(goals[0]);
    }
    if (req.method() === "PUT" && path === "/tasks/" + id) {
      tasks.push({ id, input, version: 1, updated_at: now, status: "scheduled", history: [],
        goal_constraints: goals[0].original.constraints, current: { id: "run", attempt: 1, status: "scheduled", created_at: now } });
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
    if (path === "/goals/" + goals[0]?.id + "/actions") {
      const goal = goals[0];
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
    if (process.env.TASK_CENTER_SCREENSHOTS) await page.screenshot({ path: process.env.TASK_CENTER_SCREENSHOTS + "/" + name + ".png" });
  };
  await page.goto(origin);
  await button(page, "Task center").click();
  await button(center.locator("header"), "New goal").click();
  await fill("objective", objective);
  await fill("criteria", "Publish a reproducible comparison of recall at 10");
  await fill("constraints", "Use the frozen validation split");
  await submit();
  await button(detail, "New task").click();
  await fill("objective", prompt);
  const selects = dialog.locator("select");
  assert.equal(await selects.first().inputValue(), goals[0].id);
  await selects.nth(1).selectOption("ws");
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
  inbox.push({ task_id: task.id, run_id: "run", version: 1, kind: "permission", read: false, updated_at: now,
    request: { request_id: "read-file", session_id: "s", title: "Read scores", locations: [], created_at: now,
      options: [{ option_id: "once", kind: "allow_once", name: "Read once" }] } });
  await button(center, "Refresh").click();
  await tab("Inbox");
  await button(detail, "Read once").click();
  await center.getByText("You’re all caught up").waitFor();
  assert.deepEqual(approval, { version: 1, request_id: "read-file", decision: { outcome: "selected", option_id: "once" } });

  task.status = "needs_review";
  Object.assign(task.current, { status: "succeeded", binding: { session_id: "deleted", turn_id: "turn" }, finished_at: now, result: {
    assistant_text: "    Recall@10 improved from 0.72 to 0.81 on 500 queries.\r\n", touched_paths: ["reports/recall.csv"],
  } });
  inbox.push({ task_id: task.id, run_id: "run", version: 1, kind: "review", read: false, updated_at: now });
  await button(center, "Refresh").click();
  await tab("Inbox");
  await button(detail, "Mark read").click();
  await button(detail, "Mark unread").waitFor();
  await detail.getByText("Session unavailable").waitFor();
  assert.equal(await button(detail, "Open session").count(), 0);
  await screenshot("inbox");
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
  await screenshot("tasks-mobile");
  assert.ok(await center.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button(center.locator(".work-detail"), "Tasks").click();
  await center.locator("aside").getByText(prompt).waitFor();
  assert.deepEqual(errors, []);
  console.log("Task center workflow passed");
} finally {
  await browser?.close();
  vite.kill();
}
