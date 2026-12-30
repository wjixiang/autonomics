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
  let catalog = { revision: 0, projects: [] };
  const now = Date.now();
  const tasks = [], sessions = [], dispatches = [];
  const objective = "Benchmark retrieval quality on the reference corpus";
  const prompt = "Compare ranked search results against the baseline";
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "en"));
  await page.route("**/api/session", route => route.fulfill({ json: {} }));
  let defaultHarnessId = "second";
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
    if (path === "/config/runtime.acp") return reply({ values: { default_harness_id: defaultHarnessId } });
    if (path === "/acp/harnesses") return reply([
      { id: "fixture", preset: "codex", name: "Codex", command: "codex-acp", enabled: true, permission_mode: "ask", attach_mcp: false },
      { id: "second", preset: "claude-code", name: "Claude Code", command: "claude-agent-acp", enabled: true, permission_mode: "ask", attach_mcp: false },
      ...[["opencode", "OpenCode"], ["antigravity", "Google Antigravity"], ["copilot", "GitHub Copilot"],
        ["gemini", "Gemini CLI"], ["kimi", "Kimi CLI"], ["pi", "Pi ACP"], ["goose", "Goose"]]
        .map(([id, name]) => ({ id, name, preset: id, command: id, enabled: true, permission_mode: "ask", attach_mcp: false })),
      { id: "unavailable", name: "Disabled harness", enabled: false },
    ]);
    if (path === "/acp/workspaces") return reply([{ id: "ws", name: "Retrieval lab", root_path: "/lab" }, { id: "study", name: "ARE lab", root_path: "/study", default_harness_id: "fixture" }, { id: "other", name: "Other lab", root_path: "/other" }]);
    if (path === "/acp/workspaces/ws/files") {
      return reply(new URL(req.url()).searchParams.get("path") === "reports"
        ? [{ path: "reports/results.txt", is_dir: false, writable: false, len: 15, modified_at: now }] : []);
    }
    if (path === "/acp/workspaces/ws/file" && new URL(req.url()).searchParams.get("path") === "reports/results.txt") {
      return route.fulfill({ contentType: "text/plain", body: "first\nsecond\n" });
    }
    if (path === "/acp/sessions") return reply(sessions);
    if (path === "/acp/presets") return reply([]);
    assert.notEqual(path, "/goals");
    if (path === "/tasks") {
      for (const task of [...tasks].reverse()) {
        const children = tasks.filter(t => t.parent_id === task.id);
        const done = children.filter(t => t.status === "done").length;
        task.progress = { total: children.length, done };
        if (!task.current && !["done", "cancelled"].includes(task.status)) task.status = !children.length ? "todo" :
          done === children.length ? "in_review" : "in_progress";
        if (task.ordered) {
          const preceding = tasks.filter(other => other.project_id === task.project_id && other.parent_id === task.parent_id
            && other.sort_order < task.sort_order && !other.archived_by && other.status !== "done");
          task.order_blocked_by = preceding[0]?.id;
          if (task.order_blocked_by && !task.current) task.status = "blocked";
        } else delete task.order_blocked_by;
      }
      return reply(tasks);
    }
    const id = path.split("/")[2];
    const input = req.postData() && req.postDataJSON();
    const node = tasks.find(t => t.id === id);
    if (req.method() === "DELETE" && path === "/tasks/" + id) {
      const children = tasks.filter(t => t.parent_id === id);
      for (let i = 0; i < children.length; i++) children.push(...tasks.filter(t => t.parent_id === children[i].id));
      assert.deepEqual(input, { version: node.version, tasks: Object.fromEntries(children.map(t => [t.id, t.version])) });
      for (const task of [node, ...children]) tasks.splice(tasks.indexOf(task), 1);
      return route.fulfill({ status: 204 });
    }
    if (req.method() === "PUT" && path === "/tasks/" + id) {
      const task = { ...input, id, input: { ...input, workspace_id: catalog.projects.find(p => p.id === input.project_id).workspaceId }, version: 1, updated_at: now, status: "todo",
        history: [], decisions: [], progress: { total: 0, done: 0 }, sort_order: tasks.length, paused: false };
      assert.ok(!("criteria" in input));
      if (input.await_claim || input.harness_id) task.current = { id: "run", attempt: 1, harness_id: input.harness_id,
        status: input.await_claim ? "awaiting_claim" : input.scheduled_at ? "scheduled" : "preparing", created_at: now, scheduled_at: input.scheduled_at };
      let parent = tasks.find(t => t.id === task.parent_id);
      while (parent?.status === "done") {
        parent.status = "in_progress";
        parent.version++;
        parent = tasks.find(t => t.id === parent.parent_id);
      }
      tasks.push(task);
      return reply(task);
    }
    if (path === "/tasks/" + id + "/runs/run/review") {
      assert.ok(!("reviewer" in input));
      node.current.review = { ...input, reviewer: "user:local", at: now };
      node.status = "done";
      delete node.attention;
      return reply(node);
    }

    if (path === "/tasks/" + id + "/dispatch") {
      dispatches.push({ id, ...input });
      const queued = [], skipped = [];
      for (const [key, target] of Object.entries(input.tasks)) {
        const node = tasks.find(t => t.id === key);
        assert.equal(target.version, node.version);
        if (!target.harness_id) { skipped.push(key); continue; }
        queued.push(key);
        node.current = { id: "run-" + key, status: "queued", attempt: 1, created_at: now,
          harness_id: target.harness_id, claimed_session_id: target.session_id, dispatch_root_id: id };
        node.version++;
      }
      return reply({ queued, skipped });
    }
    if (path === "/tasks/" + id + "/start") {
      assert.deepEqual(input, { version: node.version, harness_id: "fixture", when_ready: true, await_claim: false, scheduled_at: null });
      node.current = { status: "queued", id: "queued-run", harness_id: input.harness_id, attempt: 1, created_at: now };
      node.version++;
      return reply(node);
    }
    if (path === "/tasks/" + id + "/actions") {
      assert.equal(node.version, input.version);
      const action = input.action;
      assert.ok(!("reviewer" in input));
      node.decisions.push({ ...input, reviewer: "user:local", at: now, version: ++node.version });
      if (action.kind === "edit") {
        const { kind, ...attributes } = action;
        Object.assign(node, attributes);
      }
      if (action.kind === "archive" || action.kind === "restore") {
        const branch = [node];
        for (const parent of branch) branch.push(...tasks.filter(t => t.parent_id === parent.id));
        for (const child of branch) {
          child.archived_by = action.kind === "archive" ? node.id : undefined;
          if (child !== node) child.version++;
        }
      }
      if (action.kind === "move") {
        node.parent_id = action.parent_id;
        const siblings = tasks.filter(t => t !== node && t.parent_id === node.parent_id).sort((a, b) => a.sort_order - b.sort_order);
        const anchor = siblings.find(t => t.id === (action.before_id ?? action.after_id));
        if (action.before_id || action.after_id) assert.ok(anchor);
        node.sort_order = action.sort_order ?? (anchor ? anchor.sort_order + (action.before_id ? -0.5 : 0.5)
          : (siblings.at(-1)?.sort_order ?? 0) + 1);
      }
      if (action.kind === "pause" || action.kind === "resume") node.paused = action.kind === "pause";
      if (action.kind === "complete") {
        node.status = "done";
        delete node.attention;
      }
      return reply(node);
    }
    return route.fulfill({ status: 404, json: {} });
  });
  const button = (root, name) => root.getByRole("button", { name, exact: true });
  const center = page.getByTestId("task-center");
  const tab = name => button(center.locator("nav"), name).click();
  const detail = center.locator("article");
  const dialog = page.getByRole("dialog");
  const picker = page.locator("[data-acp-harness-picker]:visible");
  const pick = async (trigger, id) => {
    await trigger.click();
    await picker.locator('[data-acp-pick-harness="' + id + '"]').click();
    await picker.waitFor({ state: "hidden" });
  };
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
  await center.locator("header").getByText("Project tasks").waitFor();
  assert.equal(await button(center, "New task").count(), 0);
  const sidebar = page.locator("[data-project-sidebar]");
  const createProject = async name => {
    await button(sidebar, "New project").click();
    await dialog.getByRole("textbox").fill(name);
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: new RegExp(name + " lab") }).click();
    await button(dialog, "Save").click();
    await button(sidebar, "Project tasks").click();
    await center.getByText(name + " · " + name + " lab").waitFor();
  };
  await createProject("Retrieval");
  const list = center.getByRole("tree");
  const entries = list.getByRole("treeitem");
  const pane = sidebar.locator('[data-split-section="tasks"]');
  const dashboard = pane.getByRole("tree");
  const dashboardTasks = dashboard.locator('[data-kind="task"]');
  const capturePane = async name => {
    if (!process.env.TASK_CENTER_SCREENSHOTS) return;
    await page.mouse.move(1, 1);
    await pane.screenshot({ animations: "disabled", path: process.env.TASK_CENTER_SCREENSHOTS + "/" + name + ".png" });
  };
  const menu = name => page.getByRole("menuitem", { name, exact: true });
  const taskRow = node => list.locator('[data-task-node="' + node.id + '"]').getByRole("treeitem");
  const taskAction = async (node, name) => {
    await taskRow(node).click({ button: "right" });
    await menu(name).click();
  };
  await button(center.locator("header"), "New task").click();
  await fill("title", objective);
  assert.equal(await dialog.locator("[name=parent_id]").count(), 0);
  await fill("description", "Check the reference dataset, compare the new model, and record a reproducible result.");
  await dialog.getByText("Constraints, priority and dependencies").click();
  await fill("constraints", "Use the frozen validation split");
  await submit();
  const root = tasks[0];
  assert.equal(root.project_id, catalog.projects[0].id);
  assert.equal(root.current, undefined);
  assert.equal(root.parent_id, null);
  assert.equal(await button(detail, "Add subtask").count(), 0);
  await button(list, "Add subtask to " + root.title).click();
  await dialog.locator("[name=title]").waitFor();
  assert.equal(await dialog.locator("[name=parent_id]").count(), 0);
  await dialog.getByRole("heading", { name: "New task" }).waitFor();
  await fill("title", "Measure recall at 10");
  await fill("description", prompt);
  await dialog.locator('[name="mode"]').selectOption("schedule");
  const harnessField = dialog.locator('[name="harness_id"]');
  assert.equal(await harnessField.getAttribute("value"), "second");
  await harnessField.click();
  await picker.getByText("Choose a harness for Retrieval lab").waitFor();
  assert.equal(await picker.locator("[data-acp-pick-harness]").count(), 9);
  assert.equal(await picker.getByText("Custom new session…").count(), 0);
  await picker.locator("input").fill("CODEX-ACP");
  assert.equal(await picker.locator("[data-acp-pick-harness]").count(), 1);
  await picker.getByText("lab", { exact: true }).waitFor();
  await picker.locator("input").press("ArrowDown");
  await picker.locator('[data-acp-pick-harness="fixture"]:focus').press("Enter");
  await picker.waitFor({ state: "hidden" });
  assert.equal(await harnessField.getAttribute("value"), "fixture");
  assert.equal(tasks.length, 1);
  await fill("time", "2035-02-01T09:00");
  await submit();
  const task = tasks[1];
  assert.equal(task.parent_id, root.id);
  assert.equal(task.input.scheduled_at, await page.evaluate(() => new Date("2035-02-01T09:00").getTime()));
  task.status = "in_progress";
  task.current.status = "running";
  task.current.task_context = { ancestors: [{ title: root.title }], constraints: root.constraints };
  task.current.task_context.task = { title: task.title, version: 1, description: prompt };
  task.attention = "permission";
  task.current.binding = { session_id: "s", turn_id: "turn" };
  await button(center, "Refresh").click();
  await button(pane, "Needs attention").getByText("1").waitFor();
  assert.equal(await taskRow(root).locator(".task-attention").innerText(), "1");
  await button(detail, "Collapse all").click();
  await button(pane, "Needs attention").click();
  const attentionFilter = center.locator("select");
  await taskRow(task).getByText("Awaiting approval").waitFor();
  assert.equal(await attentionFilter.inputValue(), "attention");
  await detail.getByText("Context sent to the agent · v1").click();
  await detail.getByText("Use the frozen validation split").first().waitFor();
  await screenshot("agent-context");
  task.attention = "question";
  await button(center, "Refresh").click();
  await taskRow(task).getByText("Awaiting answer").waitFor();

  task.status = "in_review";
  Object.assign(task.current, { status: "succeeded", binding: { session_id: "deleted", turn_id: "turn" }, finished_at: now, result: {
    assistant_text: [
      "# 检索质量评估报告", "", "**总体结论** · 新版本在 500 条查询上的召回率有所提高。",
      "", "## 核心指标", "", "| 评估维度 | 基线 | 当前版本 | 主要依据 |", "|---|---|---|---|",
      "| Recall@10 | 0.72 | **0.81** | 使用相同的验证集和查询条件 |",
      "| 查询数量 | 500 | 500 | 已排除重复样本 |",
      "| 分析范围 | 标题 | 全文 | 增加摘要和正文索引 |",
      "", "[Results](reports/results.txt#L2) · [Outside](/lab-other/results.txt)",
      "", "## 复核步骤", "", "1. 核对输入文件 `queries.csv`。", "2. 使用相同参数重新计算召回率。",
      "", "```sh", "python evaluate.py --top-k 10 --input queries.csv --output reports/recall.csv", "```",
      "", "    Recall@10 improved from 0.72 to 0.81 on 500 queries.", "", "<script>window.unsafeReport = true</script>", "",
    ].join("\r\n"), touched_paths: ["reports/recall.csv"],
  } });
  task.attention = "review";
  await button(center, "Refresh").click();
  await detail.locator('[title="Session unavailable"]').first().waitFor();
  await detail.locator('[data-part="runOutput"]').getByRole("treeitem").click();
  assert.equal(await button(detail, "Open session").count(), 0);
  const report = detail.locator(".work-report").first();
  await report.locator("h1").filter({ hasText: "检索质量评估报告" }).waitFor();
  assert.equal(await report.locator("table tbody tr").count(), 3);
  assert.equal(await report.locator("td strong").innerText(), "0.81");
  assert.equal(await report.locator("ol li").count(), 2);
  assert.equal(await report.locator("script").count(), 0);
  // The source session was deleted. Resolve against the task workspace and keep the report open.
  const fileCard = page.getByRole("dialog", { name: "File link" });
  await report.getByRole("link", { name: "Outside" }).click();
  await fileCard.getByText(/does not point to a file/).waitFor();
  assert.equal(await button(fileCard, "Open file").count(), 0);
  await page.keyboard.press("Escape");
  await fileCard.waitFor({ state: "hidden" });
  await report.getByRole("link", { name: "Results" }).click();
  await fileCard.getByText("/lab/reports/results.txt:2", { exact: true }).waitFor();
  await button(fileCard, "Open file").click();
  const fileTab = page.getByRole("tablist", { name: "Split editor tabs" }).getByRole("tab", { name: "results.txt", exact: true });
  await fileTab.waitFor();
  await page.getByTestId("monaco-text-editor").locator(".line-numbers.active-line-number").getByText("2", { exact: true }).waitFor();
  assert.ok(await report.isVisible());
  await fileTab.getByRole("button", { name: /Close/ }).click();
  await fileTab.waitFor({ state: "hidden" });
  await taskRow(task).dblclick();
  assert.equal(await button(detail, "Show full task description").count(), 0);
  task.description = [prompt, ...Array(8).fill("核对基线和当前版本的召回率，列明验证集来源、样本数量及复核步骤。")].join("\n");
  await button(center, "Refresh").click();
  const description = detail.locator(".work-objective p");
  await button(detail, "Show full task description").waitFor();
  assert.ok(await description.evaluate(el => getComputedStyle(el).fontSize === "13px" && el.clientHeight <= 96 && el.scrollHeight > el.clientHeight));
  await screenshot("task-description");
  await button(detail, "Show full task description").click();
  assert.ok(await description.evaluate(el => el.scrollHeight <= el.clientHeight + 1));
  await button(detail, "Collapse task description").click();
  task.description = prompt;
  await button(center, "Refresh").click();
  await button(detail, "Show full task description").waitFor({ state: "hidden" });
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
  await detail.locator('[data-part="runOutput"]').getByRole("treeitem").click();
  assert.equal(await report.locator("table").count(), 0);
  await detail.locator('[data-part="runOutput"]').getByRole("treeitem").click();
  await report.locator("table").waitFor();
  // The same renderer is used for review, including code copying and safe markup.
  const documentPane = dialog.locator(".review-document");
  const preview = documentPane.locator(".review-preview");
  const reviewTab = name => documentPane.getByRole("tab", { name, exact: true });
  const changes = documentPane.locator(".review-changes");
  const reviewFields = dialog.locator(".review-fields");
  const confirmReview = dialog.locator('[type="submit"]');
  const generateNote = button(dialog, "Generate note");
  const auditNote = dialog.locator("[name=note]");
  const auditRequests = [];
  let stopReason = "end_turn";
  await page.route("**/api/v1/acp/complete", route => {
    const body = route.request().postDataJSON();
    assert.deepEqual(Object.keys(body), ["prompt"]);
    const context = JSON.parse(body.prompt.split("\n").at(-1));
    auditRequests.push(context);
    return route.fulfill({ json: { harness_id: "second", stop_reason: stopReason,
      text: context.decision === "return" ? "Please check the sample size." : "The revised report is verified." } });
  });
  await taskAction(task, "Audit result");
  assert.equal(await confirmReview.isDisabled(), true);
  await dialog.getByRole("radio", { name: "Request changes" }).check();
  await dialog.getByText(/original session is unavailable/).waitFor();
  await preview.locator("table").waitFor();
  assert.equal(await dialog.locator("[name=evidence]").count(), 0);
  await button(dialog, "View source").click();
  assert.equal(await preview.locator("pre").textContent(), task.current.result.assistant_text);
  await reviewTab("File changes").click();
  await changes.getByText(/Original session unavailable/).waitFor();
  await changes.locator('[data-turn-diff-file="reports/recall.csv"]').waitFor();
  await reviewTab("Run result").click();
  assert.equal(await preview.locator("pre").textContent(), task.current.result.assistant_text);
  await generateNote.click();
  await page.waitForFunction(() => document.querySelector('[name=note]')?.value === "Please check the sample size.");
  assert.equal(auditRequests[0].decision, "return");
  assert.equal(auditRequests[0].description, prompt);
  assert.match(auditRequests[0].constraints, /frozen validation split/);
  assert.equal(auditRequests[0].evidence, task.current.result.assistant_text);
  assert.equal(task.status, "in_review");
  await page.route("**/tasks/*/runs/run/review", route => {
    const request = route.request().postDataJSON();
    assert.equal(request.decision, "return");
    assert.ok(!request.redispatch);
    assert.equal(request.note, "Please check the sample size.");
    assert.equal(request.evidence, null);
    return route.fulfill({ status: 409, json: { error: "Version conflict" } });
  }, { times: 1 });
  await confirmReview.click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.locator("[name=note]").inputValue(), "Please check the sample size.");
  await button(dialog, "Back").click();

  sessions.push({ id: "original", harness_id: "fixture", title: "Original", status: "stopped", workspace_id: "ws",
    work_context: { project_id: task.project_id, task_id: task.id, run_id: "run" }, created_at: now, updated_at: now });
  task.current.binding.session_id = "original";
  task.current.result.touched_paths.push("/lab/reports/results.txt", "/elsewhere/raw.csv", "reports/analysis.py");
  await page.evaluate(async () => (await import("/src/features/acp/acp-store.ts")).refreshAcpOverview());
  await button(center, "Refresh").click();
  await button(detail, "Open session").waitFor();
  // The same session may be reused. Page through the bound turn, merge
  // tool updates, and keep reads, failed edits and other turns out of the diff.
  const filePart = list.locator('[data-part="paths"]');
  const filePages = [];
  await page.route("**/acp/sessions/original/events?*", route => {
    const params = new URL(route.request().url()).searchParams;
    assert.equal(params.get("turn_id"), "turn");
    assert.equal(params.get("kinds"), "tool_call");
    const before = params.get("before_seq");
    filePages.push(before);
    const tool = (seq, toolCallId, status, newText, turn_id = "turn") => ({
      seq, turn_id, session_id: "original", created_at: now, kind: "tool_call",
      payload: { kind: "edit", status, toolCallId,
        content: [{ type: "diff", path: "reports/results.txt", oldText: "before", newText }] },
    });
    const replace = {
      seq: 5, turn_id: "turn", session_id: "original", created_at: now, kind: "tool_call",
      payload: { kind: "edit", status: "completed", toolCallId: "replace",
        rawInput: { TargetFile: "/lab/reports/analysis.py", ReplacementChunks: [
          { TargetContent: "limit = 5", ReplacementContent: "limit = 10" },
          { TargetContent: "rank()", ReplacementContent: "rank(limit)" },
        ] } },
    };
    return route.fulfill({ json: {
      workspace_id: "ws", session_id: "original", skipped_older_events: before ? 0 : 2,
      events: before ? [tool(1, "edit", "in_progress", "draft"), tool(2, "bad", "failed", "ignored")]
        : [tool(3, "edit", "completed", "after"), tool(4, "later", "completed", "unrelated", "next"), replace],
    } });
  });
  await filePart.getByRole("treeitem").click();
  const diff = filePart.locator('[data-turn-diff="t:turn"]');
  await diff.waitFor();
  assert.deepEqual(filePages, [null, "3"]);
  assert.equal(await diff.locator("[data-turn-diff-file]").count(), 2);
  assert.match(await diff.locator('[data-turn-diff-file="reports/analysis.py"]').innerText(), /\+2 -2/);
  const resultsRow = diff.locator('[data-turn-diff-file="reports/results.txt"]');
  assert.match(await resultsRow.innerText(), /\+1 -1/);
  await resultsRow.locator('[data-slot="turn-diff-toggle"]').click();
  const code = resultsRow.locator('[data-slot="turn-diff-code"]');
  await code.getByText("after", { exact: true }).waitFor();
  await code.getByText("before", { exact: true }).waitFor();
  await resultsRow.locator('[data-slot="turn-diff-edit"] button').click();
  assert.equal(await page.evaluate(() => window.copiedReport), "-before\n+after");
  await filePart.locator("summary").click();
  assert.equal(await filePart.locator("[data-turn-diff-file]").count(), 4);
  assert.equal(await filePart.locator('[data-turn-diff-file="/elsewhere/raw.csv"] button').count(), 0);
  await screenshot("run-files");
  await resultsRow.getByText("results.txt", { exact: true }).click();
  await fileTab.waitFor();
  await fileTab.getByRole("button", { name: /Close/ }).click();
  await fileTab.waitFor({ state: "hidden" });
  await filePart.getByRole("treeitem").click();
  task.current.result.touched_paths = ["reports/recall.csv"];
  await taskAction(task, "Audit result");
  await dialog.getByRole("radio", { name: "Request changes" }).check();
  const autoReturn = dialog.locator("[name=redispatch]");
  assert.ok(await autoReturn.isChecked());
  await autoReturn.uncheck();
  await button(dialog, "Submit audit").waitFor();
  await autoReturn.check();
  assert.equal(await auditNote.evaluate(el => el.required), false);
  await page.route("**/tasks/*/runs/run/review", route => {
    const request = route.request().postDataJSON();
    assert.equal(request.redispatch, true);
    assert.equal(request.note, "");
    return route.fulfill({ status: 409, json: { error: "Session busy" } });
  }, { times: 1 });
  await button(dialog, "Return and dispatch").click();
  await dialog.getByRole("alert").waitFor();
  await button(dialog, "Back").click();
  sessions.pop();
  task.current.binding.session_id = "deleted";
  await page.evaluate(async () => (await import("/src/features/acp/acp-store.ts")).refreshAcpOverview());
  const originalTitle = task.title;
  task.title = "核对参考语料库的检索质量，复现前十条结果的召回率并比较基线";
  task.current.result.assistant_text += [
    "", "## 结果解读", "",
    "相同的 500 条查询上，前十条结果的召回率从 0.72 提高到 0.81。关键词较短的查询更容易受同义词影响，仍需逐项复核未命中的样本。", "",
    "> 本次对比只适用于固定的验证集，尚未评估其他语种或不同规模的语料。", "",
    "## 后续核查", "",
    ...Array.from({ length: 12 }, (_, i) => (i + 1) + ". 核对第 " + (i + 1) + " 组验证样本的排序记录和检索结果。"),
  ].join("\r\n");
  await button(center, "Refresh").click();
  await taskRow(task).getByText(task.title).waitFor();
  let reviewDiffRequests = 0;
  await page.route("**/tasks/" + task.id + "/runs/run/turns/turn/diff", route => {
    reviewDiffRequests++;
    return route.fulfill({ json: { edits: [
      { kind: "edit", content: [{ type: "diff", path: "/lab/reports/recall.csv",
        oldText: "metric,score\nRecall@10,0.72\nqueries,500", newText: "metric,score\nRecall@10,0.81\nqueries,500" }] },
      { title: "edit_file", rawInput: { path: "reports/analysis.py", old_string: "limit = 5", new_string: "limit = 10" } },
    ] } });
  }, { times: 1 });
  await taskAction(task, "Audit result");
  await dialog.getByRole("radio", { name: "Approve" }).check();
  await preview.locator("h1").filter({ hasText: "检索质量评估报告" }).waitFor();
  assert.equal(await preview.locator("table tbody tr").count(), 3);
  assert.equal(await preview.locator("td strong").innerText(), "0.81");
  assert.equal(await preview.locator("script").count(), 0);
  assert.equal(await dialog.locator("[name=reviewer]").count(), 0);
  await fill("note", "复核了 500 条查询的原始结果。使用同一验证集重算，Recall@10 与报告一致。");
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
  await button(dialog, "编辑原文").waitFor();
  await dialog.getByRole("heading", { name: "审计结果" }).click();
  const reviewSize = async (width, height) => {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(h => parseInt(document.documentElement.style.getPropertyValue("--app-height")) === h, height);
    await preview.locator("table").waitFor();
    await page.mouse.move(0, 0);
    // Wait for the resized popup to settle even when screenshots are disabled.
    await dialog.evaluate(el => Promise.allSettled(el.getAnimations().map(a => a.finished)));
    await screenshot("review-" + width);
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1));
    const left = await documentPane.boundingBox();
    const right = await reviewFields.boundingBox();
    if (width >= 620) {
      assert.ok(left.width > right.width && left.x + left.width <= right.x + 1);
    } else {
      assert.ok(left.y + left.height <= right.y + 1);
    }
    const footer = await confirmReview.boundingBox();
    assert.ok(footer.y + footer.height <= height && footer.x + footer.width <= width, JSON.stringify({footer, width, height}));
  };
  await reviewSize(1280, 820);
  assert.equal(reviewDiffRequests, 0);
  await reviewTab("文件变更").click();
  const reviewFile = changes.locator('[data-turn-diff-file="reports/recall.csv"]');
  await reviewFile.getByText("Recall@10,0.81", { exact: true }).waitFor();
  assert.match(await reviewFile.innerText(), /\+1 -1/);
  const analysisFile = changes.locator('[data-turn-diff-file="reports/analysis.py"]');
  const analysisToggle = analysisFile.locator('[data-slot="turn-diff-toggle"]');
  assert.equal(await analysisToggle.getAttribute("aria-expanded"), "false");
  await analysisToggle.click();
  await analysisFile.getByText("limit = 10", { exact: true }).waitFor();
  assert.ok(await preview.isHidden());
  assert.match(await auditNote.inputValue(), /500/);
  await screenshot("review-diff");
  await reviewTab("证据快照").click();
  await reviewSize(720, 856);
  const footer = await confirmReview.boundingBox();
  await preview.evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.ok(await preview.evaluate(el => el.scrollTop > 0));
  assert.deepEqual(await confirmReview.boundingBox(), footer);
  await preview.evaluate(el => { el.scrollTop = 0; });
  await reviewSize(390, 820);
  await reviewTab("文件变更").click();
  await reviewFile.getByText("Recall@10,0.72", { exact: true }).waitFor();
  assert.equal(await analysisToggle.getAttribute("aria-expanded"), "true");
  assert.ok(await changes.evaluate(el => el.scrollWidth <= el.clientWidth));
  await screenshot("review-diff-mobile");
  await reviewTab("证据快照").click();
  await page.evaluate(() => { window.copiedReport = ""; });
  await preview.locator("[data-copy-code]").click();
  assert.match(await page.evaluate(() => window.copiedReport), /^python evaluate/);
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
  await button(dialog, "Edit Markdown").click();
  assert.ok(await dialog.locator("[name=evidence]").evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight > 450));
  await fill("evidence", "  # Revised report\n\n**Verified**\n");
  await reviewTab("File changes").click();
  await reviewFile.locator('[data-slot="turn-diff-edit"] button').click();
  assert.match(await page.evaluate(() => window.copiedReport), /-Recall@10,0.72\n\+Recall@10,0.81/);
  assert.equal(reviewDiffRequests, 1);
  await reviewTab("Evidence snapshot").click();
  assert.equal(await dialog.locator("[name=evidence]").inputValue(), "  # Revised report\n\n**Verified**\n");
  await button(dialog, "Preview").click();
  await preview.locator("strong").filter({ hasText: "Verified" }).waitFor();
  await button(dialog, "Edit Markdown").click();
  assert.equal(await dialog.locator("[name=evidence]").inputValue(), "  # Revised report\n\n**Verified**\n");
  await dialog.getByRole("radio", { name: "Request changes" }).check();
  assert.equal(await dialog.locator("[name=note]").inputValue(), "");
  await fill("note", "Please recheck the sample.");
  await preview.locator("table").waitFor();
  await dialog.getByRole("radio", { name: "Approve" }).check();
  assert.match(await dialog.locator("[name=note]").inputValue(), /500/);
  assert.equal(await dialog.locator("[name=evidence]").inputValue(), "  # Revised report\n\n**Verified**\n");
  await generateNote.click();
  await button(dialog, "Keep original").waitFor();
  assert.equal(auditRequests.at(-1).evidence, "  # Revised report\n\n**Verified**\n");
  assert.equal(auditRequests.at(-1).decision, "accept");
  assert.match(await auditNote.inputValue(), /500/);
  await button(dialog, "Keep original").click();
  stopReason = "max_tokens";
  await generateNote.click();
  await dialog.getByRole("alert").filter({ hasText: "truncated" }).waitFor();
  assert.match(await auditNote.inputValue(), /500/);
  stopReason = "end_turn";
  await generateNote.click();
  await button(dialog, "Use generated note").click();
  assert.equal(await auditNote.inputValue(), "The revised report is verified.");
  let releaseAudit;
  const held = new Promise(resolve => { releaseAudit = resolve; });
  await page.route("**/api/v1/acp/complete", async route => {
    await held;
    await route.fulfill({ json: { text: "Late reply", stop_reason: "end_turn" } });
  }, { times: 1 });
  await Promise.all([page.waitForRequest("**/api/v1/acp/complete"), generateNote.click()]);
  assert.ok(await confirmReview.isDisabled());
  await fill("note", "My final assessment");
  releaseAudit();
  await generateNote.waitFor();
  assert.equal(await auditNote.inputValue(), "My final assessment");
  assert.equal(await button(dialog, "Use generated note").count(), 0);
  await fill("evidence", "   ");
  await confirmReview.click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(task.status, "in_review");
  await button(dialog, "Restore run output").click();
  await button(dialog, "Preview").click();
  await preview.locator("table").waitFor();
  task.title = originalTitle;
  await auditNote.clear();
  await submit();
  assert.equal(task.current.review.decision, "accept");
  assert.equal(task.current.review.note, "");
  assert.equal(task.current.review.evidence, task.current.result.assistant_text);
  assert.equal(task.current.review.reviewer, "user:local");
  await button(pane, "Needs attention").waitFor({ state: "hidden" });
  await attentionFilter.selectOption("");
  await button(detail, "Expand all").click();
  const expand = async node => {
    if (await node.getAttribute("aria-expanded") === "false") await node.click();
  };
  const attempts = list.locator('[data-kind="runs"]').first().getByRole("treeitem");
  const attempt = list.locator('[data-kind="attempt"]').first().getByRole("treeitem");
  const runPart = (id, part) => list.locator(`[data-run-id="${id}"][data-part="${part}"]`);
  const reviewRecord = runPart("run", "reviewRecord");
  await expand(attempts);
  await expand(attempt);
  await reviewRecord.getByRole("treeitem").click();
  await reviewRecord.getByText(/Local user/).waitFor();
  await runPart("run", "paths").getByRole("treeitem").click();
  await filePart.getByText(/Original session unavailable/).waitFor();
  await filePart.locator('[data-turn-diff-file="reports/recall.csv"]').waitFor();
  assert.equal(await filePart.locator("[data-turn-diff]").count(), 0);
  // A persisted task diff must be sufficient on its own, even after deletion.
  await filePart.getByRole("treeitem").click();
  const sessionRequests = [];
  await page.route("**/acp/sessions/deleted/events?*", route => {
    sessionRequests.push(route.request().url());
    return route.fulfill({ status: 404, json: {} });
  });
  await page.route("**/tasks/" + task.id + "/runs/run/turns/turn/diff", route =>
    route.fulfill({ json: { edits: [
      { kind: "edit", content: [{ type: "diff", path: "/lab/reports/recall.csv", oldText: "score,0.72", newText: "score,0.81" }] },
      { title: "edit_file", rawInput: { path: "reports/recall.csv", old_string: "score,0.81", new_string: "score,0.83" } },
    ] } }), { times: 1 });
  await filePart.getByRole("treeitem").click();
  const savedFile = filePart.locator('[data-turn-diff-file="reports/recall.csv"]');
  await savedFile.locator('[data-slot="turn-diff-toggle"]').click();
  await savedFile.getByText("score,0.72", { exact: true }).waitFor();
  await savedFile.getByText("score,0.83", { exact: true }).waitFor();
  assert.deepEqual(sessionRequests, []);
  await runPart("run", "runInfo").getByRole("treeitem").click();
  await list.getByText("turn", { exact: true }).waitFor();
  await entries.getByText(root.title).click();
  await taskRow(root).click({ button: "right" });
  await menu("Complete task").waitFor();
  await page.keyboard.press("Escape");
  await button(pane, "Add subtask to " + root.title).click();
  await fill("title", "Check reproducibility");
  await submit();
  const group = tasks[2];
  assert.equal(group.parent_id, root.id);
  await button(list, "Add subtask to " + group.title).click();
  await fill("title", "Verify dataset version");
  await submit();
  const leaf = tasks[3];
  assert.equal(leaf.parent_id, group.id);
  await taskAction(leaf, "Complete task");
  await submit();
  await button(list, "Add subtask to " + group.title).click();
  await fill("title", "Repeat on the validation split");
  await dialog.locator('[name="mode"]').selectOption("claim");
  await pick(harnessField, "second");
  await harnessField.click();
  await picker.getByText("Any harness").click();
  assert.equal(await harnessField.getAttribute("value"), "");
  await submit();
  const waiting = tasks[4];
  assert.equal(waiting.input.await_claim, true);
  await entries.getByText(root.title).click();
  await list.locator("[data-task-node]").filter({ hasText: root.title }).getByText("1 / 2").waitFor();
  await taskRow(root).dblclick();
  await detail.locator(".work-objective").getByText(/Check the reference dataset/).waitFor();
  await taskRow(root).press(" ");
  await detail.getByRole("region", { name: "Task details" }).waitFor({ state: "hidden" });
  await button(detail, "Collapse all").click();
  assert.equal(await list.getByRole("treeitem").count(), 1);
  const completedFilter = pane.locator(".task-totals button").filter({ hasText: "Done" });
  await completedFilter.click();
  assert.equal(await dashboardTasks.count(), 4); // Two completed tasks plus their ancestors.
  assert.equal(await dashboard.getByText(waiting.title).count(), 0);
  await completedFilter.click();
  assert.equal(await dashboardTasks.count(), 5);
  await pane.getByText(leaf.title).click();
  await list.getByRole("treeitem", { selected: true }).getByText(leaf.title).waitFor();
  await entries.getByText(root.title).click();
  await button(detail, "Expand all").click();
  // Keep the source and drop target in view together, even with the run's files.
  await attempts.click();
  await entries.getByText(root.title).click();
  if (process.env.TASK_CENTER_SCREENSHOTS) await page.locator("[data-sonner-toast]").first().waitFor({ state: "hidden" });
  await screenshot("task-tree");
  if (process.env.TASK_CENTER_SCREENSHOTS) {
    const original = structuredClone(tasks);
    const titles = ["评估参考语料库的检索质量", "测量前十条结果的召回率", "核查结果的可复现性", "核对数据集版本", "在验证集上重复评估"];
    tasks.forEach((task, i) => { task.title = titles[i]; });
    root.description = "固定参考数据集，对比基线和新模型的检索结果，记录可复现的评估步骤。";
    await button(center, "Refresh").click();
    await entries.getByText(titles[0]).waitFor();
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
    await button(detail, "全部折叠").waitFor();
    await screenshot("task-tree-zh");
    await capturePane("dashboard-tasks");
    await taskRow(group).click({ button: "right" });
    await menu("新建子任务").waitFor();
    assert.equal(await menu("添加条件").count(), 0);
    await screenshot("task-menu-zh");
    await page.keyboard.press("Escape");
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
    tasks.forEach((task, i) => Object.assign(task, original[i]));
    await button(center, "Refresh").click();
    await entries.getByText(root.title).waitFor();
  }
  await button(list, "Toggle subtasks of " + group.title).click();
  await entries.getByText(leaf.title).waitFor({ state: "hidden" });
  await center.getByLabel("Search", { exact: true }).fill("dataset version");
  await list.getByRole("treeitem", { selected: true }).getByText(leaf.title).waitFor();
  assert.equal(await detail.locator("footer").count(), 0);
  await entries.getByText(root.title).waitFor();
  await center.getByLabel("Search", { exact: true }).fill("");
  await button(list, "Toggle subtasks of " + group.title).click();
  const dragEdge = async (scope, from, to, bottom) => {
    const row = task => scope.locator('[data-task-node="' + task.id + '"]');
    const box = await row(to).boundingBox();
    await row(from).getByRole("treeitem").dragTo(row(to), { targetPosition: { x: 50, y: bottom ? box.height - 3 : 3 } });
  };
  const before = (scope, a, b) => scope.locator('[data-task-node="' + a.id + '"] ~ [data-task-node="' + b.id + '"]');
  await taskAction(group, "Archive task");
  await submit();
  await taskRow(group).waitFor({ state: "hidden" });
  assert.equal(await dashboard.locator('[data-task-node="' + group.id + '"]').count(), 0);
  await button(pane, "Archived").click();
  await center.locator('nav button[aria-label="Archived"][aria-pressed=true]').waitFor();
  await taskRow(group).waitFor();
  await taskRow(group).click();
  await taskRow(leaf).waitFor();
  assert.equal(await taskRow(leaf).getAttribute("draggable"), "false");
  await taskRow(leaf).click({ button: "right" });
  assert.equal(await menu("Restore task").count(), 0);
  assert.equal(await menu("Add subtask").count(), 0);
  await page.keyboard.press("Escape");
  await screenshot("archived-tasks");
  await taskAction(group, "Restore task");
  await submit();
  await taskRow(group).and(list.locator('[aria-level="2"]')).waitFor();
  await taskRow(leaf).waitFor();
  assert.equal(leaf.status, "done");
  const originalVersion = group.version;
  await taskRow(group).dragTo(taskRow(leaf));
  assert.equal(group.version, originalVersion);
  assert.equal(group.parent_id, root.id);
  await dragEdge(list, waiting, leaf, false);
  await list.locator('[data-kind=task][data-task-id="' + waiting.id + '"] ~ [data-kind=task][data-task-id="' + leaf.id + '"]').waitFor();
  assert.equal(waiting.parent_id, group.id);
  assert.ok(waiting.sort_order < leaf.sort_order);
  const sidebarGroup = pane.locator('[data-task-node="' + group.id + '"]');
  if (!await sidebarGroup.isVisible()) await pane.locator('[data-task-node="' + root.id + '"] .task-tree-toggle').click();
  if (!await before(pane, waiting, leaf).isVisible()) await sidebarGroup.locator(".task-tree-toggle").click();
  await dragEdge(pane, waiting, leaf, true);
  await before(pane, leaf, waiting).waitFor();
  assert.ok(waiting.sort_order > leaf.sort_order);
  await entries.getByText(waiting.title).dragTo(entries.getByText(root.title));
  await taskRow(waiting).and(list.locator('[aria-level="2"]')).waitFor();
  assert.equal(waiting.parent_id, root.id);
  assert.equal(await dialog.count(), 0);
  await dragEdge(list, waiting, root, false);
  await taskRow(waiting).and(list.locator('[aria-level="1"]')).waitFor();
  assert.equal(waiting.parent_id, null);
  assert.ok(waiting.sort_order < root.sort_order);
  await taskAction(waiting, "Move task");
  await dialog.locator("[name=parent_id]").selectOption(group.id);
  await submit();
  assert.equal(waiting.parent_id, group.id);
  await tab("Tasks");
  await page.setViewportSize({ width: 390, height: 820 });
  await entries.getByText(task.title).click();
  await expand(attempts);
  await expand(attempt);
  await runPart("run", "runOutput").getByRole("treeitem").click();
  await entries.getByText(root.title).waitFor();
  await report.locator("table").waitFor();
  assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth));
  if (process.env.TASK_CENTER_SCREENSHOTS) await page.locator("[data-sonner-toast]").first().waitFor({ state: "hidden" });
  await screenshot("tasks-mobile");
  await report.evaluate(el => el.scrollIntoView({ block: "start" }));
  await screenshot("task-report-mobile");
  await reviewRecord.getByRole("treeitem").click();
  await button(reviewRecord, "Evidence snapshot").click();
  await reviewRecord.locator(".work-report table").waitFor();
  assert.ok(await center.evaluate(el => el.scrollWidth <= el.clientWidth));
  await attempts.click();
  await report.waitFor({ state: "hidden" });
  await entries.getByText(task.title).waitFor();

  await page.setViewportSize({ width: 1280, height: 760 });
  await pane.getByText(group.title).click({ button: "right" });
  await menu("Add subtask").click();
  await dialog.locator("[name=title]").waitFor();
  assert.equal(await dialog.locator("[name=parent_id]").count(), 0);
  await button(dialog, "Back").click();
  await entries.getByText(group.title).click({ button: "right" });
  await menu("Add sibling task").click();
  await dialog.locator("[name=title]").waitFor();
  assert.equal(await dialog.locator("[name=parent_id]").count(), 0);
  await button(dialog, "Back").click();
  await pane.getByText(group.title).click({ button: "right" });
  await menu("Dispatch task").click();
  assert.equal(await dialog.locator("[name=scope]").inputValue(), "subtree");
  await button(dialog, "Back").click();
  await pane.getByText(group.title).click({ button: "right" });
  await menu("Pause").click();
  await submit();
  await entries.getByText("Paused").waitFor();
  await pane.getByText(group.title).click({ button: "right" });
  assert.ok(await menu("Add subtask").isDisabled());
  assert.ok(await menu("Dispatch task").isDisabled());
  await menu("Resume").click();
  await submit();
  await taskAction(group, "Delete task");
  await dialog.getByText(new RegExp(leaf.title)).waitFor();
  await dialog.getByText(new RegExp(waiting.title)).waitFor();
  await screenshot("delete-subtree");
  leaf.version++;
  await dialog.getByRole("alert").waitFor();
  assert.ok(await dialog.locator('[type="submit"]').isDisabled());
  await button(dialog, "Back").click();
  await taskAction(group, "Delete task");
  await submit();
  await entries.getByText(group.title).waitFor({ state: "hidden" });
  assert.equal(tasks.length, 2);
  await taskRow(root).getByText("In review", { exact: true }).click();
  await dialog.getByRole("heading", { name: "Complete task" }).waitFor();
  await submit();
  assert.equal(root.status, "done");
  assert.equal(await button(detail, "Split task").count(), 0);
  assert.equal(await button(detail, "Add subtask").count(), 0);
  await taskAction(root, "Edit task");
  await dialog.getByText(/Saving reopens/).waitFor();
  await button(dialog, "Back").click();
  await button(pane, "Add subtask to " + task.title).click();
  await dialog.getByText(/Saving reopens/).waitFor();
  await fill("title", "Follow-up analysis");
  await submit();
  assert.equal(tasks.at(-1).parent_id, task.id);
  assert.equal(task.status, "in_progress");
  assert.equal(root.status, "in_progress");
  assert.equal(task.current.review.decision, "accept");
  await button(center.locator("header"), "New task").click();
  await fill("title", "Publish summary");
  await submit();
  await button(list, "Dispatch “Publish summary”").click();
  assert.equal(await dialog.locator("[name=scope]").inputValue(), "task");
  assert.equal(await dialog.locator("[name=default_harness_id]").getAttribute("value"), "second");
  await button(dialog, "Single-task options").click();
  assert.equal(await harnessField.getAttribute("value"), "second");
  await button(dialog, "Back").click();
  defaultHarnessId = "unavailable";
  await page.evaluate(async () => (await import("/src/features/acp/acp-store.ts")).refreshAcpOverview());
  await button(list, "Dispatch “Publish summary”").click();
  await button(dialog, "Single-task options").click();
  await dialog.locator("[name=mode]").selectOption("ready");
  assert.ok(await dialog.locator('[type="submit"]').isDisabled());
  await pick(harnessField, "fixture");
  await submit();
  await list.locator('[data-kind="task"] .explorer-status').getByText("Queued", { exact: true }).waitFor();

  // A narrow workbench pane can still be on a desktop. Use its width, independent of the outer window.
  assert.equal(await button(center, "Hide list").count(), 0);
  await list.getByRole("treeitem", { selected: true }).getByText("Publish summary").waitFor();
  defaultHarnessId = "second";
  await createProject("ARE");
  const plan = { ...root, project_id: catalog.projects.find(p => p.name === "ARE").id, input: { workspace_id: "study" },
    id: "review", status: "todo", version: 1, decisions: [], description: "", sort_order: 1,
    title: "ARE 单篇手稿执行计划 · P0–P6｜智能体与生物医学基础模型双向解释、经验迁移和血管移植物验证",
    constraints: Array.from({ length: 10 }, (_, i) => "约束 " + (i + 1)) };
  const plainText = "保留普通文本及换行\n" + "Long_unbroken_file_name".repeat(12);
  tasks.push({ ...plan, id: "plain", title: "汇总图件", sort_order: 2, decisions: [],
    description: plainText, constraints: [] }, plan);
  await button(center, "Refresh").click();
  await entries.getByText(plan.title).waitFor();
  await tab("Tasks");
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
  await page.setViewportSize({ width: 1280, height: 1013 });
  await center.evaluate(el => { el.style.maxWidth = "720px"; });
  await entries.getByText(plan.title).click();
  assert.equal((await center.boundingBox()).width, 720);
  assert.ok(await list.isVisible());
  assert.equal(await center.locator(".work-detail").count(), 0);
  const search = detail.getByRole("textbox", { name: "搜索" });
  const fits = el => el.scrollWidth <= el.clientWidth;
  const planRow = list.getByRole("treeitem").filter({ hasText: plan.title });
  await search.fill("Long_unbroken");
  await entries.getByText("汇总图件").waitFor();
  assert.equal(await list.locator('[data-kind="criterion"]').count(), 0);
  assert.ok(await list.evaluate(fits));
  await search.fill("no-matching-task");
  await button(detail, "重置筛选").click();
  await planRow.waitFor();
  assert.ok(await list.evaluate(fits));
  await center.evaluate(el => { el.style.maxWidth = ""; });
  // A branch is independent of which folders the user expanded or searched.
  const addNode = (id, parent_id, title, extra = {}) => {
    const node = { ...plan, title, id, parent_id, version: 1, decisions: [], constraints: [],
      sort_order: tasks.length, ...extra };
    tasks.push(node);
    return node;
  };
  // Planning is outside the execution ledger. Enter Goal only after approval.
  const modeTask = addNode("mode-test", null, "导出回归测试", { current: undefined });
  let planText = "";
  await page.route("**/api/v1/tasks/mode-test/plans", route => {
    const request = route.request().postDataJSON();
    assert.equal(request.version, modeTask.version);
    planText = request.markdown;
    modeTask.plan = { revision: 1, status: "draft", harness_id: request.harness_id };
    modeTask.version++;
    return route.fulfill({ json: modeTask });
  });
  await page.route("**/api/v1/tasks/mode-test/plans/1", route =>
    route.fulfill({ json: { markdown: planText, instruction: "", materials: "" } }));
  await page.route("**/api/v1/tasks/mode-test/plans/1/decide", route => {
    const input = route.request().postDataJSON();
    assert.equal(input.version, modeTask.version);
    assert.equal(input.action, "execute");
    assert.equal(input.execution_policy.mode, "goal");
    assert.equal(input.execution_policy.done_when, "导出测试均通过");
    modeTask.version++;
    modeTask.plan.status = "approved";
    modeTask.current = { id: "planned", attempt: 1, status: "driving", created_at: now,
      execution_policy: input.execution_policy, harness_id: modeTask.plan.harness_id,
      goal: { phase: "paused", reason: "user", extra_turns: 0, generation: "token", checks: [] } };
    return route.fulfill({ json: modeTask });
  });
  await page.route("**/api/v1/tasks/mode-test/runs/planned/control", route => {
    const input = route.request().postDataJSON();
    assert.equal(input.generation, "token");
    assert.equal(input.action, "resume");
    modeTask.current.goal.phase = "checking";
    return route.fulfill({ json: modeTask });
  });
  await button(center, "刷新").click();
  await search.fill(modeTask.title);
  await button(list, "派发「" + modeTask.title + "」").click();
  const modeChoices = dialog.locator("button[data-work-mode]");
  await modeChoices.first().waitFor();
  assert.deepEqual(await modeChoices.allTextContents(), ["单轮执行", "计划", "目标"]);
  assert.equal(new Set(await modeChoices.evaluateAll(items => items.map(item => getComputedStyle(item).color))).size, 3);
  await dialog.getByTestId("mode-plan").click();
  await button(dialog, "制定计划").click();
  await button(dialog, "手工编辑").click();
  await dialog.locator("textarea").first().fill("## 验证方案\n\n1. 复现问题\n2. 修复换行处理\n3. 核对列顺序");
  await button(dialog, "保存为新版本").click();
  await dialog.getByRole("heading", {name: "验证方案"}).waitFor();
  assert.equal(modeTask.current, undefined);
  await screenshot("task-plan-zh");
  await dialog.getByTestId("mode-goal").click();
  await dialog.locator("[name=done_when]").fill("导出测试均通过");
  await button(dialog, "批准并按目标推进").click();
  await dialog.waitFor({ state: "hidden" });
  await button(list, "执行模式与方案 · " + modeTask.title).click();
  await button(dialog, "恢复推进").click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(modeTask.current.goal.phase, "checking");
  tasks.splice(tasks.indexOf(modeTask), 1);
  await search.fill("");
  const groupRoot = addNode("goal-tree", null, "模型输入与回归验证", { status: "in_progress", progress: { done: 0, total: 2 } });
  const mapping = addNode("goal-map", groupRoot.id, "核对字段映射与列顺序");
  const verify = addNode("goal-verify", groupRoot.id, "复现导出用例并整理报告", { ordered: true, order_blocked_by: mapping.id });
  const groupNodes = [groupRoot, mapping, verify];
  await page.route("**/api/v1/tasks/goal-tree/dispatch", route => {
    const body = route.request().postDataJSON();
    assert.equal(body.scope, "subtree");
    assert.equal(body.execution_policy.mode, "goal");
    assert.equal(body.execution_policy.persistent, true);
    assert.deepEqual(body.subtree_goal, { parent_mode: "summarize", max_turns: 8, max_parallel: 2, window_minutes: 60 });
    const members = groupNodes.map((node, i) => {
      assert.ok(body.tasks[node.id].harness_id);
      const role = i ? "leaf" : "summary";
      node.current = { id: "attempt-" + node.id, status: i === 1 ? "succeeded" : "queued", created_at: now, attempt: 1,
        execution_policy: body.execution_policy, subtree: { id: "shared", role, children: i ? [] : [mapping.id, verify.id] }, dispatch_root_id: groupRoot.id };
      node.version++;
      return { task_id: node.id, role, version: 1, run_id: node.current.id, harness_id: "fixture" };
    });
    mapping.status = "in_review";
    mapping.attention = "review";
    groupRoot.subtree_wait = "children";
    verify.subtree_wait = "dependency";
    groupRoot.subtree_goal = { id: "shared", revision: 1, state: "waiting", members,
      deadline: Date.now() + 3_600_000, used_turns: 2, options: body.subtree_goal };
    return route.fulfill({ json: { queued: groupNodes.map(n => n.id), skipped: [], subtree_goal_id: "shared" } });
  });
  await page.route("**/api/v1/tasks/goal-tree/subtree-goal/control", route => {
    const action = route.request().postDataJSON();
    const group = groupRoot.subtree_goal;
    assert.equal(action.revision, group.revision++);
    assert.equal(action.id, "shared");
    group.state = action.action === "resume" ? "waiting" : "paused";
    if (action.action === "resume") {
      assert.equal(action.add_turns, 4);
      group.options.max_turns += action.add_turns;
    }
    return route.fulfill({ json: groupRoot });
  });
  await button(center, "刷新").click();
  await search.fill(groupRoot.title);
  await button(list, "派发「" + groupRoot.title + "」").click();
  await dialog.getByTestId("mode-goal").click();
  assert.equal(await dialog.locator("[name=target-goal-tree]").count(), 0);
  assert.equal(await dialog.getByTestId("goal-persistent").isChecked(), false);
  await dialog.getByTestId("goal-persistent").click();
  assert.equal(await dialog.locator("[name=parent_mode]").inputValue(), "rollup");
  await dialog.locator("[name=parent_mode]").selectOption("summarize");
  await dialog.locator("[name=target-goal-tree]").waitFor();
  await fill("done_when", "保留原有列顺序，附可复核的样例与验证结果。");
  await fill("shared_max_turns", "8");
  await screenshot("subtree-dispatch-zh");
  await page.setViewportSize({ width: 390, height: 820 });
  assert.ok(await dialog.evaluate(fits));
  await page.setViewportSize({ width: 1280, height: 1013 });
  await submit();
  await button(list, "子树编排 · " + groupRoot.title).click();
  await dialog.getByTestId("subtree-panel").waitFor();
  await dialog.getByText("等待「" + mapping.title + "」", { exact: true }).first().waitFor();
  if (process.env.TASK_CENTER_SCREENSHOTS) {
    await page.mouse.move(0, 0);
    await page.locator("[data-sonner-toast]").first().waitFor({ state: "hidden" });
  }
  await screenshot("subtree-budget-zh");
  await page.setViewportSize({ width: 390, height: 820 });
  assert.ok(await dialog.evaluate(fits));
  await page.setViewportSize({ width: 1280, height: 1013 });
  await button(dialog, "暂停整组").click();
  await button(dialog, "恢复整组").waitFor();
  await fill("add_turns", "4");
  await button(dialog, "恢复整组").click();
  await dialog.getByText("2 / 12", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  for (const n of groupNodes) tasks.splice(tasks.indexOf(n), 1);
  await search.fill("");
  const bundle = addNode("bundle", plan.id, "P1 模型接口与验证");
  const part = addNode("part", bundle.id, "整理模型输入与接口");
  const check = addNode("check", part.id, "运行最小验证样例", { depends_on: [part.id] });
  const bound = addNode("bound", bundle.id, "检查数据映射与输出");
  const pause = addNode("paused", bundle.id, "复核参考数据集", { paused: true });
  const awaiting = addNode("reserved", bundle.id, "等待已有会话认领", {
    current: { id: "wait", status: "awaiting_claim", attempt: 1, created_at: now },
  });
  const linked = { id: "linked", title: "接口复核", harness_id: "second", harness_name: "Claude Code",
    status: "idle", workspace_id: "study", cwd: "/study", additional_dirs: [], pending_permissions_count: 0,
    work_context: { project_id: plan.project_id, task_id: bound.id }, created_at: now, updated_at: now };
  sessions.push(linked);
  await page.setViewportSize({ width: 1280, height: 880 });
  await button(center, "刷新").click();
  const launch = button(list, "派发「" + bundle.title + "」");
  await launch.waitFor();
  await button(detail, "全部折叠").click();
  await search.fill(bundle.title);
  await launch.click();
  await button(dialog, "单任务派发选项").click();
  await harnessField.click();
  await picker.locator('[data-acp-pick-harness="fixture"][data-selected=true]').waitFor();
  await screenshot("harness-single-zh");
  await picker.locator('[data-acp-pick-harness="second"]').click();
  await button(dialog, "返回").click();
  assert.equal(dispatches.length, 0);
  await launch.click();
  const scope = dialog.locator('[name="scope"]');
  const target = id => dialog.locator('[name="target-' + id + '"]');
  assert.equal(await scope.inputValue(), "subtree");
  assert.equal(await dialog.locator(".dispatch-row").count(), 6);
  assert.equal(await target("bound").getAttribute("value"), "session:linked:second");
  assert.equal(await target("paused").count(), 0);
  assert.equal(await target("reserved").count(), 0);
  await scope.selectOption("task");
  assert.equal(await dialog.locator(".dispatch-row").count(), 1);
  await dialog.getByTestId("mode-goal").click();
  assert.equal(await dialog.locator("[name=max_turns]").inputValue(), "5");
  await dialog.locator("[name=done_when]").fill("全部 12 个用例通过，列顺序保持不变，并提供测试报告。");
  assert.equal(await button(dialog, "启动目标推进").isEnabled(), true);
  await screenshot("dispatch-goal-zh");
  await dialog.getByTestId("mode-plan").click();
  await dialog.locator('[type="submit"]').click();
  await button(dialog, "手工编辑").click();
  await dialog.locator("textarea").first().fill("## 修复方案");
  assert.equal(await button(dialog, "保存为新版本").isEnabled(), true);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(dispatches.length, 0);
  await launch.click();
  await scope.selectOption("subtree");
  await pick(target("part"), "second");
  const defaults = dialog.locator('[name="default_harness_id"]');
  await pick(defaults, "opencode");
  await target("bundle").getByText("默认 · OpenCode").waitFor();
  await target("part").getByText("Claude Code").waitFor();
  assert.equal(await target("bound").getAttribute("value"), "session:linked:second");
  await pick(defaults, "fixture");
  await target("part").click();
  await picker.locator('[data-acp-pick-harness="second"][data-selected=true]').waitFor();
  await picker.getByText("默认 · Codex").click();
  assert.equal(await target("part").getAttribute("value"), "default");
  await pick(target("part"), "second");
  await dialog.getByText("等待前置任务完成").waitFor();
  await screenshot("dispatch-tree-zh");
  await target("bound").click();
  await picker.getByText("已绑定会话").waitFor();
  await screenshot("harness-tree-zh");
  await picker.locator("input").fill("missing-harness");
  await picker.getByText("没有匹配的 Harness。").waitFor();
  await picker.locator("input").press("Escape");
  await picker.waitFor({ state: "hidden" });
  await dialog.waitFor();
  await page.setViewportSize({ width: 390, height: 820 });
  assert.ok(await dialog.evaluate(fits));
  await screenshot("dispatch-mobile-zh");
  await defaults.click();
  await picker.getByText("为 ARE lab 选择执行器").waitFor();
  assert.equal(await picker.locator("input").inputValue(), "");
  await screenshot("harness-mobile-zh");
  assert.ok(await picker.evaluate(fits));
  await picker.locator('[data-acp-pick-harness="fixture"]').click();
  await page.setViewportSize({ width: 1280, height: 880 });
  // A stale child must stop the entire submission, including the parent.
  check.version++;
  await dialog.getByRole("alert").waitFor();
  assert.ok(await dialog.locator('[type="submit"]').isDisabled());
  assert.equal(dispatches.length, 0);
  await button(dialog, "返回").click();
  // An ambiguous binding must not silently pick a conversation.
  sessions.push({ ...linked, id: "also-linked", title: "第二个会话" });
  await page.evaluate(async () => (await import("/src/features/acp/acp-store.ts")).refreshAcpOverview());
  await search.fill(bundle.title);
  await launch.click();
  assert.equal(await target("bound").getAttribute("value"), "");
  assert.ok(await dialog.locator('[type="submit"]').isDisabled());
  await target("bound").click();
  await picker.locator("input").fill("接口复核");
  assert.equal(await picker.locator("[data-pick-session]").count(), 1);
  await picker.locator('[data-pick-session="linked"]').click();
  await pick(target("part"), "second");
  await submit();
  assert.deepEqual(dispatches, [{
    id: bundle.id, project_id: plan.project_id, scope: "subtree", tasks: {
      [bundle.id]: { version: 1, harness_id: "fixture" },
      [part.id]: { version: 1, harness_id: "second" },
      [check.id]: { version: 2, harness_id: "fixture" },
      [bound.id]: { version: 1, harness_id: "second", session_id: "linked" },
      [pause.id]: { version: 1 },
      [awaiting.id]: { version: 1 },
    },
  }]);
  assert.equal(plan.current, undefined);
  assert.equal(await launch.count(), 0);
  // An assigned parent can dispatch just its newly planned descendants.
  addNode("later", bundle.id, "补充输入格式说明");
  await button(center, "刷新").click();
  await launch.click();
  assert.ok(await scope.isDisabled());
  assert.equal(await dialog.locator(".dispatch-row .task-harness").count(), 1);
  await submit();
  assert.equal(dispatches[1].tasks.later.harness_id, "fixture");
  assert.deepEqual(dispatches[1].tasks.bundle, { version: 2 });

  // ACP events reach a task without opening the transcript or refreshing tasks.
  // The first attempt used the same session, but only the current turn is live.
  const binding = { session_id: linked.id, turn_id: "turn-2" };
  const saved = { completed: ["固定输入"], pending: ["验证输出"], decisions: [], verification: [], artifacts: [] };
  const sent = { task: { title: bound.title, description: "", version: 2 }, constraints: [] };
  const previous = { ...bound.current, id: "previous", binding: { ...binding, turn_id: "turn-1" }, model: "sonnet",
    status: "succeeded", finished_at: now - 60000, created_at: now - 120000, checkpoint: saved,
    result: { assistant_text: "已核对输入字段。", touched_paths: ["schema.json"] },
    review: { reviewer: "user:local", at: now, decision: "return", note: "补充输出校验。" } };
  bound.history = [previous];
  bound.status = "in_progress";
  Object.assign(bound.current, { attempt: 2, status: "running", binding, model: "sonnet", task_context: sent, context: saved });
  Object.assign(linked, { status: "running", live: true, work_context: { ...linked.work_context, run_id: bound.current.id } });
  await button(center, "刷新").click();
  const event = payload => page.evaluate(async payload =>
    (await import("/src/features/acp/acp-store.ts")).applyAcpEvent(payload), payload);
  const update = extra => event({ kind: "session_updated", session: { ...linked, ...extra } });
  const live = list.locator(".run-live");
  const active = list.locator('[data-kind="attempt"][data-run-id="run-bound"]');
  const boundTask = list.locator('[data-task-node="bound"]');
  await boundTask.getByRole("treeitem").click();
  await active.getByText("第 2 次尝试").waitFor();
  await active.getByText("Claude Code · sonnet").waitFor();
  await button(active, "打开会话").waitFor();
  await update({});
  const command = "python verify_mapping.py --input schema.json --check-output";
  await event({ kind: "tool_call", session_id: linked.id, tool_call: { title: command, kind: "execute", status: "in_progress" } });
  await active.getByText(command).waitFor({ timeout: 1500 });
  const sideLive = dashboard.locator('[data-task-node="bound"] .run-live');
  await sideLive.getByText(command).waitFor({ timeout: 1500 });
  await sidebar.locator('[data-acp-session-row="linked"]').getByText(command).waitFor();
  assert.equal(await live.count(), 1);
  const runFolder = list.locator('[data-kind="runs"][data-task-id="bound"]').getByRole("treeitem");
  await active.getByRole("treeitem").press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await list.locator('[data-kind="runs"] .run-live').getByText(command).waitFor();
  await boundTask.locator(".explorer-caret").click();
  await boundTask.getByText(command).waitFor();
  await event({ kind: "plan_updated", session_id: linked.id, entries: [
    { status: "completed", content: "核对输入字段" }, { status: "in_progress", content: "检查字段映射并验证输出文件" },
  ] });
  const step = "1/2 · 检查字段映射并验证输出文件";
  await boundTask.getByText(step).waitFor({ timeout: 1500 });
  await boundTask.getByRole("treeitem").click();
  await runFolder.click();
  await active.getByText(step).waitFor();
  await active.getByRole("treeitem").click();
  assert.equal(await active.getByRole("treeitem").getAttribute("aria-level"), "5");
  assert.equal(await runPart("run-bound", "shared").getByRole("treeitem").getAttribute("aria-level"), "6");
  assert.equal(await live.count(), 1);
  if (process.env.TASK_CENTER_SCREENSHOTS) await page.locator("[data-sonner-toast]").first().waitFor({ state: "hidden" });
  await screenshot("run-tree-zh");
  await sideLive.getByText(step).waitFor();
  await sideLive.scrollIntoViewIfNeeded();
  await capturePane("dashboard-live");
  const sideBound = dashboard.locator('[data-task-node="bound"]').getByRole("treeitem");
  await sideBound.press("ArrowRight");
  assert.equal(await dashboard.locator('[data-kind="runs"]').count(), 0);
  assert.equal(await dashboard.locator('[data-task-node="reserved"]').getByRole("treeitem").getAttribute("aria-expanded"), null);
  const sideAttempts = dashboard.locator('[data-kind="attempt"][data-task-id="bound"]');
  assert.equal(await sideAttempts.count(), 2);
  assert.equal(await sideAttempts.getByText(linked.title, { exact: true }).count(), 2);
  assert.deepEqual(await sideAttempts.locator("small").allTextContents(), ["#2", "#1"]);
  const sideCurrent = sideAttempts.first().getByRole("treeitem");
  for (const [row, label] of [[sideBound, "运行中"], [sideAttempts.first(), "运行中"], [sideAttempts.last(), "执行成功"]]) {
    const dot = row.getByRole("img", { name: label, exact: true });
    await dot.hover();
    assert.equal(await dot.getAttribute("title"), label);
    assert.equal(await dot.textContent(), "");
    assert.ok(await dot.evaluate(el => getComputedStyle(el, "::before").width === getComputedStyle(el, "::before").height
      && parseFloat(getComputedStyle(el, "::before").width) > 0));
  }
  assert.equal(Number(await sideCurrent.getAttribute("aria-level")), Number(await sideBound.getAttribute("aria-level")) + 1);
  await sideBound.press("ArrowRight");
  assert.ok(await sideCurrent.evaluate(el => el === document.activeElement));
  await sideCurrent.press("ArrowLeft");
  assert.ok(await sideBound.evaluate(el => el === document.activeElement));
  await button(sideAttempts.first(), "打开会话").waitFor();
  assert.ok(await dashboard.evaluate(fits));
  await sideAttempts.last().getByRole("treeitem").click();
  await list.getByRole("treeitem", { selected: true }).getByText("第 1 次尝试").waitFor();
  await sideAttempts.first().getByRole("treeitem").click();
  await active.getByRole("treeitem", { selected: true }).waitFor();
  await capturePane("dashboard-attempts");
  await page.setViewportSize({ width: 390, height: 820 });
  await active.scrollIntoViewIfNeeded();
  await list.locator('[data-kind="attempt"][data-run-id="previous"]').getByText("已退回修改").waitFor();
  await screenshot("run-mobile-zh");
  assert.ok(await list.evaluate(fits));
  await runPart("run-bound", "shared").getByRole("treeitem").click();
  await list.getByText("验证输出", { exact: true }).waitFor();
  assert.equal(await list.locator('[data-kind="attempt"][data-run-id="previous"] .explorer-node').getAttribute("aria-expanded"), "true");
  await runPart("previous", "saved").getByRole("treeitem").click();
  await runPart("previous", "saved").getByText("固定输入").waitFor();
  await page.setViewportSize({ width: 1280, height: 880 });
  await event({ kind: "permission_requested", session_id: linked.id, permission: {
    request_id: "read", title: "读取输出文件", session_id: linked.id, created_at: now, options: [], locations: [],
  } });
  await active.getByText("读取输出文件").waitFor({ timeout: 1500 });
  await event({ kind: "permission_resolved", session_id: linked.id, request_id: "read" });
  await update({ archived: true });
  await sideLive.waitFor({ state: "hidden" });
  await live.waitFor({ state: "hidden" });
  await update({});
  await active.getByText(step).waitFor();
  await update({ work_context: { ...linked.work_context, run_id: "another-run" } });
  await live.waitFor({ state: "hidden" });
  await update({});
  await active.getByText(step).waitFor();
  await event({ kind: "message_chunk", session_id: linked.id, turn_id: "turn-3", text: "other turn" });
  await live.waitFor({ state: "hidden" });
  await update({ status: "idle", live: false });
  assert.equal(await live.count(), 0);
  await update({});
  await active.getByText(step).waitFor();
  await taskAction(bundle, "编辑任务");
  await dialog.getByText(/已发送给智能体/).waitFor();
  await button(dialog, "返回").click();
  await taskAction(bound, "编辑任务");
  await fill("description", "追加输出校验");
  await submit();
  assert.equal(bound.description, "追加输出校验");
  assert.equal(bound.current.status, "running");
  assert.equal(bound.current.task_context.task.description, "");
  // An interrupted run can resume only from the session still bound to that attempt.
  bound.current.status = "unknown";
  bound.status = "blocked";
  Object.assign(linked, { status: "stopped", live: false });
  await update({});
  await button(center, "刷新").press("Enter");
  await active.getByText("结果未知").waitFor();
  await taskRow(bound).dblclick();
  const recover = button(detail, "回原会话恢复任务");
  await recover.waitFor();
  await update({ work_context: { ...linked.work_context, run_id: "another-run" } });
  await recover.waitFor({ state: "hidden" });
  await update({});
  await recover.waitFor();
  await taskRow(bound).dblclick();
  bound.current.status = "succeeded";
  bound.status = "in_review";
  // Continuation is limited to the original harness and approved alternatives.
  bound.current.review = previous.review;
  bound.current.checkpoint = saved;
  bound.input = { ...bound.input, harness_id: "second", allowed_harness_ids: ["fixture"] };
  await button(center, "刷新").press("Enter");
  await live.waitFor({ state: "hidden" });
  await active.getByText("执行成功").waitFor();
  await taskAction(bound, "接续任务");
  await harnessField.click();
  await picker.locator('[data-acp-pick-harness="second"]').waitFor();
  assert.equal(await picker.locator("[data-acp-pick-harness]").count(), 2);
  await picker.locator('[data-acp-pick-harness="fixture"]').click();
  await dialog.getByText(/同意与 Codex/).waitFor();
  await button(dialog, "返回").click();
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
  await page.setViewportSize({ width: 1280, height: 760 });
  // Unreviewed follow-ups share one attempt. The latest message may be a failed
  // edit, and must never replace a successful candidate or become evidence.
  const replies = ["# First draft", "**Explanation**", "# Revised deliverable", ""].map(assistant_text =>
    ({ assistant_text, touched_paths: [] }));
  const turns = ["Prepare draft", "Explain the mapping", "Revise fields", "Cancelled edit"].map((prompt_preview, i) => ({
    turn_id: "step-" + i, prompt_preview, status: i < 3 ? "succeeded" : "cancelled",
    model: "sonnet", started_at: now, finished_at: now, files: 0,
  }));
  Object.assign(bound.current, { turns, review: null, candidate_turn_id: "step-0",
    result: replies[0], binding: { session_id: linked.id, turn_id: "step-3" } });
  bound.attention = "review";
  const runUrl = "**/tasks/bound/runs/run-bound";
  // An embedded patch may not have ACP locations. Resolve this turn alone,
  // even though the candidate and the latest session turn are both different.
  replies[2].diff_turn_id = "step-2";
  replies[1].touched_paths = ["notes.md"];
  turns[1].files = 1;
  await page.route(runUrl + "/turns/step-1/diff", route => route.fulfill({ json: { edits: [
    { kind: "edit", content: [{ type: "diff", path: "notes.md", oldText: "Draft", newText: "Explanation" }] },
  ] } }));
  await page.route(runUrl + "/turns/step-2/diff", route => route.fulfill({ json: { edits: [
    { title: "apply_patch", rawInput: { patch: "*** Begin Patch\n*** Add File: fields.csv\n+revised,42\n*** End Patch" } },
  ] } }));
  await page.route(runUrl + "/turns/*", route => {
    const i = Number(route.request().url().at(-1));
    return route.fulfill({ json: { prompt: turns[i].prompt_preview, result: replies[i], task_context: sent } });
  });
  await page.route(runUrl + "/candidate", route => {
    assert.deepEqual(route.request().postDataJSON(), { turn_id: "step-2", version: bound.version });
    bound.version++;
    Object.assign(bound.current, { candidate_turn_id: "step-2", result: replies[2] });
    return route.fulfill({ json: bound });
  });
  await button(center, "Refresh").click();
  await active.getByText(/4 turns/).waitFor();
  await taskRow(bound).getByText("In review", { exact: true }).waitFor();
  if (await active.getByRole("treeitem").getAttribute("aria-expanded") === "false") await active.getByRole("treeitem").click();
  const revised = list.locator('[data-turn-id="step-2"]');
  await revised.getByRole("treeitem").click();
  await revised.locator("h1").getByText("Revised deliverable").waitFor();
  await revised.locator('[data-turn-diff="t:step-2"] [data-turn-diff-file="fields.csv"]').waitFor();
  await button(revised, "Use as result").click();
  await revised.getByText("Candidate").waitFor();
  await taskRow(bound).getByText("In review", { exact: true }).click();
  await dialog.getByRole("heading", { name: "Audit result" }).waitFor();
  const choices = dialog.locator(".review-turns input");
  assert.equal(await choices.nth(3).isDisabled(), true);
  assert.equal(await choices.nth(2).isChecked(), true);
  await dialog.getByRole("radio", { name: "Approve" }).check();
  await auditNote.fill("For the revision only");
  await reviewTab("File changes").click();
  await changes.locator('[data-turn-diff="t:step-2"] [data-turn-diff-file="fields.csv"]').waitFor();
  assert.equal(await changes.locator("[data-turn-diff]").count(), 1);
  await choices.nth(1).check();
  await changes.locator('[data-turn-diff="t:step-1"] [data-turn-diff-file="notes.md"]').waitFor();
  assert.deepEqual(await changes.locator("[data-turn-diff]").evaluateAll(nodes => nodes.map(el => el.dataset.turnDiff)),
    ["t:step-1", "t:step-2"]);
  await choices.nth(1).uncheck();
  assert.equal(await changes.locator('[data-turn-diff="t:step-1"]').count(), 0);
  assert.equal(await auditNote.inputValue(), "For the revision only");
  await choices.nth(2).uncheck();
  assert.ok(await confirmReview.isDisabled());
  assert.equal(await changes.locator("[data-turn-diff]").count(), 0);
  await choices.nth(0).check();
  await changes.getByText(/No file changes were recorded/).waitFor();
  await choices.nth(0).uncheck();
  await choices.nth(2).check();
  await choices.nth(1).check();
  await reviewTab("Evidence snapshot").click();
  await preview.locator("strong").getByText("Explanation").waitFor();
  assert.equal(await auditNote.inputValue(), "");
  await choices.nth(1).uncheck();
  assert.equal(await auditNote.inputValue(), "For the revision only");
  await choices.nth(1).check();
  await generateNote.click();
  await page.waitForFunction(() => document.querySelector('[name="note"]')?.value);
  assert.match(auditRequests.at(-1).evidence, /Explanation[\s\S]+Revised deliverable/);
  assert.doesNotMatch(auditRequests.at(-1).evidence, /First draft/);
  if (process.env.TURN_AUDIT_SHOT) {
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
    await preview.getByText("第 2 轮", { exact: true }).waitFor();
    await dialog.screenshot({ path: process.env.TURN_AUDIT_SHOT });
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
    await preview.getByText("Turn 2", { exact: true }).waitFor();
  }
  await page.route(runUrl + "/review", route => {
    const body = route.request().postDataJSON();
    assert.deepEqual(body.source_turn_ids, ["step-1", "step-2"]);
    assert.equal(body.through_turn_id, "step-3");
    assert.equal(body.evidence, auditRequests.at(-1).evidence);
    bound.current.review = { ...body, at: now, reviewer: "user:local" };
    bound.attention = null;
    bound.status = "done";
    return route.fulfill({ json: bound });
  });
  await submit();
  await revised.getByText("Accepted").waitFor();
  // A pointer over the success toast holds it open above the Refresh button.
  await page.mouse.move(0, 0);
  await page.locator("[data-sonner-toast]").first().waitFor({ state: "hidden" });
  // Discussion stays outside the audit sources, even when later attempts use the same session.
  const question = { session_id: linked.id, run_id: bound.current.id, turn_id: "question", model: "sonnet",
    started_at: now, finished_at: now, status: "succeeded", prompt_preview: "如何解释字段映射？", reply_preview: "字段映射摘要" };
  bound.discussions = [{ ...question, run_id: previous.id, turn_id: "lost", prompt_preview: "上一版的字段如何校验？" }, question];
  await page.route("**/acp/sessions/linked/events?*", route => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("turn_id") !== "question") return route.fulfill({ status: 404, json: {} });
    assert.equal(query.get("kinds"), "user_prompt,assistant_message");
    const source = { turn_id: "question", session_id: linked.id };
    return route.fulfill({ json: { session_id: linked.id, workspace_id: linked.workspace_id, events: [
      { ...source, kind: "user_prompt", payload: { text: "如何解释字段映射？" } },
      { ...source, kind: "assistant_message", payload: { text: "用 **字段对照表** 核对输入和输出。" } },
      { ...source, turn_id: "other", kind: "assistant_message", payload: { text: "Unrelated message" } },
    ], skipped_older_events: 0 } });
  });
  await button(center, "Refresh").click();
  const discussions = list.locator('[data-task-id="bound"][data-kind="discussions"]');
  await discussions.getByRole("treeitem").click();
  const historical = list.locator('[data-turn-id="lost"]');
  await historical.getByRole("treeitem").click();
  await historical.getByText(/Original conversation unavailable/).waitFor();
  await historical.getByText("字段映射摘要").waitFor();
  assert.equal(await historical.getByRole("button", { name: "Continue editing" }).count(), 0);
  const discussion = list.locator('[data-turn-id="question"]');
  await discussion.getByRole("treeitem").click();
  await discussion.locator("strong").getByText("字段对照表").waitFor();
  assert.equal(await discussion.getByText("Unrelated message").count(), 0);
  assert.equal(await discussion.getByRole("button", { name: "Use as result" }).count(), 0);
  await button(discussion, "Open session").waitFor();
  await button(discussion, "Continue editing").waitFor();
  if (process.env.TASK_DISCUSSION_SHOT) {
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
    await discussion.getByRole("button", { name: "继续修改" }).waitFor();
    await discussion.scrollIntoViewIfNeeded();
    await center.screenshot({ path: process.env.TASK_DISCUSSION_SHOT });
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
  }
  await createProject("Other");
  await center.locator(".work-empty").waitFor();
  assert.equal(await pane.getByText(root.title).count(), 0);

  // Each node can be a parent, even deep in the tree.
  await button(center.locator("header"), "New task").click();
  await fill("title", "项目交付准备");
  await submit();
  const delivery = tasks.at(-1);
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
  await button(center.locator("header"), "新建任务").click();
  await fill("title", "发布交付报告");
  const orderMode = name => dialog.getByRole("radio", { name, exact: true });
  assert.ok(await orderMode("无序").isChecked());
  await dialog.locator("[name=mode]").selectOption("now");
  await orderMode("有序").check();
  const previousHint = "等待「" + delivery.title + "」完成";
  await dialog.getByText(previousHint, { exact: true }).waitFor();
  assert.equal(await dialog.locator("[name=mode]").inputValue(), "ready");
  assert.ok(await dialog.locator('[name=mode] option[value=now]').isDisabled());
  await dialog.locator("[name=mode]").selectOption("create_only");
  if (process.env.TASK_ORDER_FORM) await dialog.screenshot({ path: process.env.TASK_ORDER_FORM });
  await submit();
  const release = tasks.at(-1);
  assert.equal(release.ordered, true);
  assert.deepEqual(release.depends_on, []);
  await taskRow(release).getByText("等待前序").waitFor();
  await taskRow(release).getByTitle(previousHint).waitFor();
  await dashboard.locator('[data-task-node="' + release.id + '"]').getByTitle(previousHint).waitFor();
  await button(list, "派发「" + release.title + "」").click();
  await dialog.getByText(previousHint, { exact: true }).waitFor();
  await button(dialog, "返回").click();
  await taskRow(release).dblclick();
  await center.getByText("前序同级任务 · 0/1").waitFor();
  await center.locator(".work-overview .work-meta").getByText("等待前序").waitFor();
  await center.locator(".work-overview").getByRole("button", { name: previousHint, exact: true }).waitFor();
  if (process.env.TASK_ORDER_TREE) await center.screenshot({ path: process.env.TASK_ORDER_TREE });
  await taskAction(release, "编辑任务");
  assert.ok(await orderMode("有序").isChecked());
  await orderMode("无序").check();
  await submit();
  assert.equal(release.ordered, false);
  await taskRow(release).getByText("待处理").waitFor();
  assert.equal(await taskRow(release).locator(".work-order-tag").count(), 0);
  let deepest = delivery;
  for (let i = 1; i <= 15; i++) {
    await button(list, "为「" + deepest.title + "」添加子任务").click();
    await fill("title", "核查步骤 " + i);
    await submit();
    assert.equal(tasks.at(-1).parent_id, deepest.id);
    deepest = tasks.at(-1);
  }
  const lastItem = list.locator('[data-kind="task"][data-task-id="' + deepest.id + '"]').getByRole("treeitem");
  await lastItem.click();
  assert.equal(await lastItem.getAttribute("aria-level"), "16");
  const deepRow = dashboard.locator('[data-task-node="' + deepest.id + '"]');
  assert.equal(await deepRow.getByRole("treeitem").getAttribute("aria-level"), "16");
  assert.ok(await dashboard.evaluate(fits));
  assert.ok(await list.evaluate(fits));
  await button(list, "派发「" + deepest.title + "」").click();
  assert.equal(await dialog.locator("[name=scope]").inputValue(), "task");
  await button(dialog, "返回").click();
  await button(list, "为「" + deepest.title + "」添加子任务").click();
  await dialog.locator("[name=title]").waitFor();
  assert.equal(await dialog.locator("[name=parent_id]").count(), 0);
  await fill("title", "逐项记录复核依据");
  assert.equal(await button(dialog, "添加条件").count(), 0);
  await submit();
  assert.equal(tasks.at(-1).parent_id, deepest.id);
  assert.equal(tasks.at(-1).input.workspace_id, "other");
  await entries.getByText("逐项记录复核依据").waitFor();
  const source = tasks.at(-1);
  await entries.getByText(delivery.title).click();
  await button(list, "派发「" + delivery.title + "」").click();
  assert.equal(await dialog.locator("[name=scope]").inputValue(), "subtree");
  assert.equal(await dialog.locator(".dispatch-row").count(), 17);
  await dialog.locator('[name="target-' + source.id + '"]').waitFor();
  await button(dialog, "返回").click();
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
  // Both trees link directly to the bound session, even under a collapsed ancestor.
  await page.evaluate(async () => {
    const { registerAcpOpeners } = await import("/src/features/acp/acp-store.ts");
    window.openedSessions = [];
    registerAcpOpeners({ openSession: id => window.openedSessions.push(id) });
  });
  source.attention = "question";
  source.status = "in_progress";
  source.current = { id: "deep-run", attempt: 1, status: "running", created_at: now,
    binding: { session_id: "deep-session", turn_id: "deep-turn" } };
  await button(detail, "Collapse all").click();
  await button(center, "Refresh").click();
  await button(pane, "Needs attention").click();
  await taskRow(source).getByText("Awaiting answer").click();
  assert.deepEqual(await page.evaluate(() => window.openedSessions), ["deep-session"]);
  await taskRow(source).press("Enter");
  assert.deepEqual(await page.evaluate(() => window.openedSessions), ["deep-session", "deep-session"]);
  assert.equal(await taskRow(delivery).locator(".task-attention").innerText(), "1");
  await dashboard.locator('[data-task-node="' + source.id + '"] .work-status').click();
  assert.deepEqual(await page.evaluate(() => window.openedSessions), Array(3).fill("deep-session"));

  // A completed branch and a new agent result share one filter but offer different actions.
  source.status = "done";
  delete source.attention;
  delete source.current;
  deepest.attention = "review";
  Object.assign(release, { status: "in_review", attention: "review",
    current: { id: "run", attempt: 1, status: "succeeded", created_at: now, finished_at: now,
      result: { assistant_text: "交付报告已生成", touched_paths: [] } } });
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
  await button(center, "刷新").click();
  const pendingReview = pane.locator('.task-totals button[title="待验收"]');
  await pendingReview.getByText("2", { exact: true }).waitFor();
  await pendingReview.click();
  await deepRow.getByText("待验收", { exact: true }).waitFor();
  const auditDot = button(dashboard, "审计结果 · " + release.title);
  await auditDot.waitFor();
  assert.equal(await auditDot.textContent(), "");
  assert.equal(await dashboard.locator('[data-task-node="' + source.id + '"]').count(), 0);
  await attentionFilter.selectOption({ label: "待验收" });
  assert.equal(await attentionFilter.inputValue(), "in_review");
  assert.equal(await list.locator('[data-kind="task"] .work-status[data-status="in_review"]').count(), 2);
  // Activating the status must not toggle the row, switch tasks or reset filtering.
  const releaseRow = taskRow(release);
  const expandedBefore = await releaseRow.getAttribute("aria-expanded");
  await button(releaseRow, "审计结果 · " + release.title).press("Enter");
  await dialog.getByRole("heading", { name: "审计结果" }).waitFor();
  await button(dialog, "返回").click();
  assert.equal(await releaseRow.getAttribute("aria-expanded"), expandedBefore);
  assert.equal(await taskRow(deepest).getAttribute("aria-selected"), "true");
  await taskRow(deepest).getByText(deepest.title, { exact: true }).dblclick();
  const overviewStatus = detail.locator(".work-overview .work-meta").getByText("待验收", { exact: true });
  await overviewStatus.click();
  await dialog.getByRole("heading", { name: "确认完成" }).waitFor();
  await button(dialog, "返回").click();
  await overviewStatus.waitFor();
  assert.equal(await attentionFilter.inputValue(), "in_review");
  await taskRow(deepest).click({ button: "right" });
  await menu("确认完成").waitFor();
  assert.equal(await menu("审计结果").count(), 0);
  await page.keyboard.press("Escape");
  await taskRow(release).click({ button: "right" });
  await menu("审计结果").waitFor();
  assert.equal(await menu("确认完成").count(), 0);
  await page.keyboard.press("Escape");

  // Sidebar acceptance opens in place, preserves the filter and pins the reviewed version.
  await auditDot.click();
  await dialog.getByRole("heading", { name: "审计结果" }).waitFor();
  await dialog.getByText("交付报告已生成", { exact: true }).waitFor();
  assert.equal(release.current.review, undefined);
  release.version++;
  await page.evaluate(async id => (await import("/src/features/control-plane/work-snapshot.ts")).notifyTaskTurn(id), release.project_id);
  await dialog.getByRole("alert").filter({ hasText: "记录已更新" }).waitFor();
  assert.ok(await button(dialog, "提交审计").isDisabled());
  await button(dialog, "返回").click();
  await auditDot.press("Enter");
  await submit();
  assert.equal(release.current.review.decision, "accept");
  assert.equal(release.current.review.version, release.version);
  await pendingReview.getByText("1", { exact: true }).waitFor();
  assert.equal(await pendingReview.getAttribute("aria-pressed"), "true");
  await button(deepRow, "确认完成 · " + deepest.title).click();
  await dialog.getByRole("heading", { name: "确认完成" }).waitFor();
  assert.equal(deepest.status, "in_review");
  await submit();
  assert.equal(deepest.status, "done");
  assert.equal(await attentionFilter.inputValue(), "in_review");
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
  await button(sidebar, "Global workbench").click();
  await tab("Tasks");
  await center.locator(".work-empty").waitFor();
  assert.deepEqual(errors, []);
  console.log("Task tree workflow passed");
} finally {
  await browser?.close();
  vite.kill();
}
