// Launched by the ignored task_center_live Rust test against a fresh gateway.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const origin = new URL(process.env.AUTONOMICS_TASK_LIVE_GATEWAY);
assert.equal(origin.hostname, "127.0.0.1");
const preset = process.env.AUTONOMICS_LIVE_ACP_PRESET || "codex";
const handoff = process.env.AUTONOMICS_TASK_LIVE_HANDOFF === "1";
const scheduled = process.env.AUTONOMICS_TASK_LIVE_SCHEDULE === "1";
const expected = handoff ? "ARE-CHECK-88" : "ARE-CHECK-83";
const commands = { codex: "codex-acp", "claude-code": "claude-agent-acp" };
assert.ok(Object.hasOwn(commands, preset));
const browser = await chromium.launch({
  executablePath: process.env.PDF_TEST_CHROMIUM || (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined),
  args: ["--no-sandbox"],
});
const context = await browser.newContext({ baseURL: origin.origin, viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const center = page.getByTestId("task-center");
const sidebarTasks = page.locator('[data-project-sidebar] [data-split-section="tasks"]');
const detail = center.locator("article");
const dialog = page.getByRole("dialog");
const click = (root, name) => root.getByRole("button", { name, exact: true }).click();
const taskAction = async (id, name) => {
  await detail.locator('[data-task-node="' + id + '"]').getByRole("treeitem").click({ button: "right" });
  await page.getByRole("menuitem", { name, exact: true }).click();
};
const fill = (name, text) => dialog.locator('[name="' + name + '"]').fill(text);
const errors = [];
page.on("pageerror", e => errors.push(e.message));
page.setDefaultTimeout(15000);

async function api(path, data) {
  const response = await context.request.fetch("/api/v1" + path, { method: data ? "POST" : "GET", data });
  assert.ok(response.ok(), path + " HTTP " + response.status());
  return response.json();
}
async function childTask() {
  const tasks = await api("/tasks");
  assert.equal(tasks.length, 2);
  const parent = tasks.find(t => t.parent_id === null);
  const child = tasks.find(t => t.parent_id === parent.id);
  assert.equal(parent.current, undefined);
  return child;
}
async function submit() {
  await dialog.locator('[type="submit"]').click();
  await dialog.waitFor({ state: "hidden" });
}
async function openProject() {
  await page.reload();
  const sidebar = page.locator("[data-project-sidebar]");
  await click(sidebar, "Research");
  await click(sidebar, "Project tasks");
}
async function pickHarness(id) {
  await click(dialog, "Harness");
  await page.locator('[data-acp-harness-picker]:visible [data-acp-pick-harness="' + id + '"]').click();
}
async function execute() {
  const harness = await api("/acp/harnesses", {
    name: "Task center " + preset, preset, command: process.env.AUTONOMICS_LIVE_ACP_COMMAND || commands[preset],
    args: JSON.parse(process.env.AUTONOMICS_LIVE_ACP_ARGS || "[]"), attach_mcp: false,
  });
  const other = preset === "codex" ? "claude-code" : "codex";
  const alternate = handoff && await api("/acp/harnesses", {
    name: "Review harness", preset: other, command: commands[other], args: [], attach_mcp: false,
  });
  const workspace = await api("/acp/workspaces", { name: "Live test", default_harness_id: harness.id });
  const saved = await context.request.put("/api/v1/projects", { data: {
    revision: 0, projects: [{ id: "live", name: "Research", workspaceId: workspace.id }],
  } });
  assert.ok(saved.ok());
  await openProject();
  await click(center.locator("header"), "New task");
  await fill("title", "Verify the arithmetic control");
  await click(dialog, "Add criterion");
  await fill("criteria", "The final answer is " + expected);
  await dialog.getByText("Constraints, priority and dependencies").click();
  await fill("constraints", "Use the prefix ARE-CHECK- immediately before the numeric answer.");
  await submit();
  await click(detail, "Add subtask to Verify the arithmetic control");
  await fill("title", "Compute the sum");
  await fill("description", "Calculate 46 + 37. If a numeric adjustment is present in the task checkpoint, add that adjustment too. Reply only with the required prefix and the sum. Do not use any tools.");
  await dialog.locator("[name=mode]").selectOption(scheduled ? "schedule" : "now");
  await pickHarness(harness.id);
  if (handoff) {
    await dialog.getByText("Allow other harnesses for continuation").click();
    await dialog.getByLabel("Review harness", { exact: true }).check();
  }
  if (scheduled) {
    const local = await page.evaluate(() => {
      const d = new Date(Date.now() + 65000);
      return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    });
    await fill("time", local);
  }
  await submit();
  if (scheduled) {
    const plan = await childTask();
    assert.equal(plan.current.status, "scheduled");
    assert.equal(plan.current.binding, null);
    assert.ok(plan.input.scheduled_at > Date.now());
    console.log("Scheduled; waiting for dispatch");
  }
  if (process.env.AUTONOMICS_TASK_LIVE_STEPS) {
    for (const action of JSON.parse(process.env.AUTONOMICS_TASK_LIVE_STEPS)) {
      await Promise.all([
        detail.locator('[data-kind="attempt"] .run-live').getByText(action, { exact: true }).waitFor(),
        page.locator("[data-acp-session-row]").getByText(action, { exact: true }).waitFor(),
        sidebarTasks.locator(".run-live").getByText(action, { exact: true }).waitFor(),
      ]);
      console.log("Activity matched the ACP and task sidebars", action);
    }
  }
  const first = await verifyAttempt(harness.id, "ARE-CHECK-83");
  if (!handoff) return;
  await taskAction(first.id, "Audit result");
  await dialog.getByRole("radio", { name: "Request changes" }).check();
  await dialog.locator("[name=redispatch]").uncheck();
  await fill("note", "Include the adjustment");
  await submit();
  await taskAction(first.id, "Save checkpoint");
  await fill("decisions", "Numeric adjustment: 5");
  await submit();
  await taskAction(first.id, "Continue task");
  await pickHarness(alternate.id);
  await dialog.getByText("Numeric adjustment: 5", { exact: true }).waitFor();
  await dialog.getByLabel(/Share this context/).check();
  await submit();
  const second = await verifyAttempt(alternate.id, expected);
  assert.equal(second.id, first.id);
  assert.notEqual(second.current.binding.session_id, first.current.binding.session_id);
  assert.equal(second.history[0].id, first.current.id);
  assert.equal(second.history[0].review.decision, "return");
  assert.deepEqual(second.history[0].checkpoint, second.current.context);
  assert.equal(second.history[0].result.assistant_text, first.current.result.assistant_text);
}

async function verifyAttempt(harnessId, answer) {
  const deadline = Date.now() + 160_000;
  let task;
  do {
    task = await childTask();
    if (!["preparing", "dispatching", "running", "scheduled"].includes(task.current.status)) break;
    await delay(1000);
  } while (Date.now() < deadline);
  assert.equal(task.status, "in_review", task.current.result?.error || task.current.status);
  assert.equal(task.current.result.assistant_text.trim(), answer);
  assert.equal(task.current.harness_id, harnessId);
  assert.equal(task.current.task_context.ancestors[0].task_id, task.parent_id);
  const { session_id, turn_id } = task.current.binding;
  const session = await api("/acp/sessions/" + session_id);
  assert.ok(session.events.some(e => e.turn_id === turn_id && e.kind === "turn_end" && e.payload.stop_reason === "end_turn"));
  const row = detail.locator(`[data-kind="attempt"][data-run-id="${task.current.id}"]`);
  const attempt = row.getByRole("treeitem");
  if (await attempt.getAttribute("aria-expanded") === "false") await attempt.click();
  const output = detail.locator(`[data-part="runOutput"][data-run-id="${task.current.id}"]`);
  await output.getByRole("treeitem").click();
  await output.getByText(answer, { exact: true }).first().waitFor();
  await row.getByRole("button", { name: "Open session" }).waitFor();
  console.log(task.current.model, "completed", task.current.id);
  return task;
}

async function review() {
  const task = await childTask();
  assert.equal(task.status, "in_review");
  await click(center.locator("nav"), "Inbox");
  await click(detail, "Mark read");
  await detail.getByRole("button", { name: "Mark unread" }).waitFor();
  await detail.getByText("Session unavailable").first().waitFor();
  assert.equal(await detail.getByRole("button", { name: "Open session" }).count(), 0);
  await click(detail, "Audit result");
  await dialog.getByRole("radio", { name: "Approve" }).check();
  await dialog.locator(".review-preview .md").getByText(expected).first().waitFor();
  await click(dialog, "Edit Markdown");
  assert.equal((await dialog.locator('[name=evidence]').inputValue()).trim(), expected);
  const snapshot = "    " + expected + "\n";
  await fill("evidence", snapshot);
  await click(dialog, "Preview");
  await dialog.locator(".review-preview pre code").waitFor();
  await fill("note", "Checked arithmetic");
  await submit();
  const [review] = await api("/inbox");
  assert.equal(review.task_id, task.parent_id);
  await click(center.locator("nav"), "Inbox");
  await click(detail, "Confirm criterion");
  await dialog.locator("select").selectOption(task.current.id);
  await fill("note", "Prefix and sum match");
  await submit();
  await taskAction(task.parent_id, "Complete task");
  await submit();
  await detail.locator(".explorer-status").getByText("Done", { exact: true }).first().waitFor();
  assert.deepEqual(await api("/inbox"), []);
  const accepted = await childTask();
  const parent = await api("/tasks/" + task.parent_id);
  assert.equal(parent.status, "done");
  assert.deepEqual(parent.progress, { total: 1, done: 1 });
  assert.equal(accepted.status, "done");
  assert.equal(accepted.current.id, task.current.id);
  assert.equal(accepted.history.length, handoff ? 1 : 0);
  assert.equal(parent.decisions[0].action.run_id, task.current.id);
  assert.equal(accepted.current.review.reviewer, "user:local");
  assert.ok(parent.decisions.every(record => record.reviewer === "user:local"));
  assert.ok(parent.decisions[0].evidence_sha256);
  assert.equal(parent.decisions[0].evidence_sha256, accepted.current.review.evidence_sha256);
  assert.equal(accepted.current.review.evidence, snapshot);

  console.log("Verified inbox, review, evidence and closure after restart");

  // Use the embedded GUI and the task creation route, then reload from storage.
  await click(center.locator("header"), "New task");
  await fill("title", "Archive the verification");
  await submit();
  const rowByTitle = title => detail.getByRole("treeitem").filter({ hasText: title });
  let parentTitle = "Archive the verification";
  for (const title of ["Prepare record", "Confirm references", "Collect links", "Check source URLs"]) {
    await click(detail, "Add subtask to " + parentTitle);
    await fill("title", title);
    await submit();
    parentTitle = title;
  }
  await openProject();
  const last = rowByTitle("Check source URLs");
  assert.equal(await last.getAttribute("aria-level"), "5");
  const sideLeaf = sidebarTasks.getByRole("treeitem").filter({ hasText: "Check source URLs" });
  assert.equal(await sideLeaf.getAttribute("aria-level"), "5");
  await click(detail, "Collapse all");
  await sideLeaf.click();
  await detail.getByRole("treeitem", { selected: true }).getByText("Check source URLs").waitFor();
  const saved = await api("/tasks");
  const links = saved.find(t => t.title === "Collect links");
  const urls = saved.find(t => t.title === "Check source URLs");
  assert.equal(urls.parent_id, links.id);
  assert.equal(urls.input.workspace_id, parent.input.workspace_id);
  assert.equal(urls.current, undefined);
  assert.equal((await api("/tasks/" + parent.id)).status, "done");
  console.log("Verified nested task creation, persisted hierarchy and sidebar navigation after reload");
}
try {
  const login = await context.request.post("/api/session", { data: { token: process.env.AUTONOMICS_TASK_LIVE_TOKEN } });
  assert.equal(login.status(), 200);
  await context.addInitScript(() => localStorage.setItem("autonomics.lang", "en"));
  await page.goto("/", { waitUntil: "domcontentloaded" });

  if (process.argv[2] === "execute") await execute();
  else { await openProject(); await review(); }
  assert.deepEqual(errors, []);
} catch (error) {
  console.error(await page.getByRole("alert").allTextContents(), errors);
  throw error;
} finally {
  await browser.close();
}
