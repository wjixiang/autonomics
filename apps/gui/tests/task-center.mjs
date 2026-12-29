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
  const tasks = [], inbox = [], sessions = [], dispatches = [];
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
      { id: "fixture", preset: "codex", name: "Codex", command: "codex-acp", enabled: true, permission_mode: "ask", attach_mcp: false },
      { id: "second", preset: "claude-code", name: "Claude Code", command: "claude-agent-acp", enabled: true, permission_mode: "ask", attach_mcp: false },
      ...[["opencode", "OpenCode"], ["antigravity", "Google Antigravity"], ["copilot", "GitHub Copilot"],
        ["gemini", "Gemini CLI"], ["kimi", "Kimi CLI"], ["pi", "Pi ACP"], ["goose", "Goose"]]
        .map(([id, name]) => ({ id, name, preset: id, command: id, enabled: true, permission_mode: "ask", attach_mcp: false })),
      { id: "unavailable", name: "Disabled harness", enabled: false },
    ]);
    if (path === "/acp/workspaces") return reply([{ id: "ws", name: "Retrieval lab", root_path: "/lab" }, { id: "study", name: "ARE lab", root_path: "/study", default_harness_id: "fixture" }, { id: "other", name: "Other lab", root_path: "/other" }]);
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
      }
      return reply(tasks);
    }
    if (path === "/inbox") return reply(inbox);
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
        history: [], decisions: [], progress: { total: 0, done: 0 }, sort_order: tasks.length, paused: false,
        criteria: input.criteria.map(c => ({ ...c, revision: 1, accepted_at_version: null })) };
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
    if (path === "/inbox/" + id + "/run/decision") {
      approval = input;
      inbox.pop();
      return route.fulfill({ status: 204 });
    }
    if (path === "/inbox/" + id + "/run/read") {
      inbox[0].read = input.read;
      return route.fulfill({ status: 204 });
    }
    if (path === "/tasks/" + id + "/runs/run/review") {
      assert.ok(!("reviewer" in input));
      node.current.review = { ...input, reviewer: "user:local", at: now };
      node.status = "done";
      inbox.pop();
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
      if (action.kind === "accept" || action.kind === "verify") node.criteria.find(c => c.id === action.criterion_id).accepted_at_version = node.version;
      if (action.kind === "complete") node.status = "done";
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
  await fill("description", "Check the reference dataset, compare the new model, and record a reproducible result.");
  await button(dialog, "Add criterion").click();
  await fill("criteria", "The benchmark can be reproduced");
  await dialog.getByText("Constraints, priority and dependencies").click();
  await fill("constraints", "Use the frozen validation split");
  await submit();
  const root = tasks[0];
  assert.equal(root.project_id, catalog.projects[0].id);
  assert.equal(root.current, undefined);
  assert.equal(root.parent_id, null);
  assert.equal(await button(detail, "Add subtask").count(), 0);
  await button(list, "Add subtask to " + root.title).click();
  assert.equal(await dialog.locator("[name=parent_id]").inputValue(), root.id);
  await dialog.getByRole("heading", { name: "New task" }).waitFor();
  await fill("title", "Measure recall at 10");
  await fill("description", prompt);
  await dialog.locator('[name="mode"]').selectOption("schedule");
  const harnessField = dialog.locator('[name="harness_id"]');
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
  task.current.task_context.task = { title: task.title, version: 1, description: prompt, criteria: [] };
  inbox.push({ task_id: task.id, run_id: "run", version: 1, kind: "permission", read: false, updated_at: now,
    request: { request_id: "read-file", session_id: "s", title: "Read scores", locations: [], created_at: now,
      options: [{ option_id: "once", kind: "allow_once", name: "Read once" }] } });
  await button(center, "Refresh").click();
  await button(pane, "Inbox").getByText("1").waitFor();
  await button(pane, "Inbox").click();
  await detail.getByText("Context sent to the agent · v1").click();
  await detail.locator(".work-run").getByText("Use the frozen validation split").waitFor();
  await screenshot("agent-context");
  await button(detail, "Read once").click();
  await center.getByText("You’re all caught up").waitFor();
  assert.deepEqual(approval, { version: 1, request_id: "read-file", decision: { outcome: "selected", option_id: "once" } });

  task.status = "in_review";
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
  task.description = [prompt, ...Array(8).fill("核对基线和当前版本的召回率，列明验证集来源、样本数量及复核步骤。")].join("\n");
  await button(center, "Refresh").click();
  const description = detail.locator(".work-objective p");
  await button(detail, "Show full task description").waitFor();
  assert.ok(await description.evaluate(el => getComputedStyle(el).fontSize === "14px" && el.clientHeight <= 96 && el.scrollHeight > el.clientHeight));
  await screenshot("task-description");
  await button(detail, "Show full task description").click();
  assert.ok(await description.evaluate(el => el.scrollHeight <= el.clientHeight + 1));
  await button(detail, "Collapse task description").click();
  task.description = prompt;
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
  // The same renderer is used for review, including code copying and safe markup.
  const documentPane = dialog.locator(".review-document");
  const preview = documentPane.locator(".review-preview");
  const reviewFields = dialog.locator(".review-fields");
  const confirmReview = dialog.locator('[type="submit"]');
  await button(detail, "Audit result").click();
  assert.equal(await confirmReview.isDisabled(), true);
  await dialog.getByRole("radio", { name: "Request changes" }).check();
  await dialog.getByText(/original session is unavailable/).waitFor();
  await preview.locator("table").waitFor();
  assert.equal(await dialog.locator("[name=evidence]").count(), 0);
  await button(dialog, "View source").click();
  assert.equal(await preview.locator("pre").textContent(), task.current.result.assistant_text);
  await fill("note", "Please check the sample size.");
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
  await page.evaluate(async () => (await import("/src/features/acp/acp-store.ts")).refreshAcpOverview());
  await button(center, "Refresh").click();
  await button(detail, "Open session").waitFor();
  await button(detail, "Audit result").click();
  await dialog.getByRole("radio", { name: "Request changes" }).check();
  const autoReturn = dialog.locator("[name=redispatch]");
  assert.ok(await autoReturn.isChecked());
  await autoReturn.uncheck();
  await button(dialog, "Submit audit").waitFor();
  await autoReturn.check();
  await fill("note", "Revise the report.");
  await page.route("**/tasks/*/runs/run/review", route => {
    const request = route.request().postDataJSON();
    assert.equal(request.redispatch, true);
    assert.equal(request.note, "Revise the report.");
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
  await detail.getByRole("heading", { name: task.title }).waitFor();
  await button(detail, "Audit result").click();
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
  await reviewSize(720, 856);
  const footer = await confirmReview.boundingBox();
  await preview.evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.ok(await preview.evaluate(el => el.scrollTop > 0));
  assert.deepEqual(await confirmReview.boundingBox(), footer);
  await preview.evaluate(el => { el.scrollTop = 0; });
  await reviewSize(390, 820);
  await page.evaluate(() => { window.copiedReport = ""; });
  await preview.locator("[data-copy-code]").click();
  assert.match(await page.evaluate(() => window.copiedReport), /^python evaluate/);
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
  await button(dialog, "Edit Markdown").click();
  assert.ok(await dialog.locator("[name=evidence]").evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight > 450));
  await fill("evidence", "  # Revised report\n\n**Verified**\n");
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
  await fill("evidence", "   ");
  await confirmReview.click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(task.status, "in_review");
  await button(dialog, "Restore run output").click();
  await button(dialog, "Preview").click();
  await preview.locator("table").waitFor();
  task.title = originalTitle;
  await submit();
  assert.equal(task.current.review.decision, "accept");
  assert.equal(task.current.review.evidence, task.current.result.assistant_text);
  assert.equal(task.current.review.reviewer, "user:local");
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
  await list.getByText("reports/recall.csv", { exact: true }).waitFor();
  await runPart("run", "runInfo").getByRole("treeitem").click();
  await list.getByText("turn", { exact: true }).waitFor();
  await entries.getByText(root.title).click();
  await entries.getByText("The benchmark can be reproduced").click();
  await button(detail, "Confirm criterion").click();
  assert.equal(await dialog.locator("[name=reviewer]").count(), 0);
  await fill("evidence", "Manual draft");
  await dialog.locator("select").selectOption("run");
  await preview.locator("table").waitFor();
  assert.equal(await button(dialog, "Edit Markdown").count(), 0);
  await dialog.locator("select").selectOption("");
  assert.equal(await dialog.locator("[name=evidence]").inputValue(), "Manual draft");
  await dialog.locator("select").selectOption("run");
  await fill("note", "Verified against the reference corpus");
  await submit();
  assert.equal(root.decisions[0].action.task_id, task.id);
  await taskRow(root).click({ button: "right" });
  await menu("Complete task").waitFor();
  await page.keyboard.press("Escape");
  await button(pane, "Add subtask to " + root.title).click();
  await fill("title", "Check reproducibility");
  await button(dialog, "Add criterion").click();
  await fill("criteria", "Validate the inputs\nRepeat the evaluation");
  await submit();
  const group = tasks[2];
  assert.equal(group.parent_id, root.id);
  assert.equal(group.criteria.length, 2);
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
    root.criteria[0].description = "能在相同数据集上复现报告中的指标";
    root.decisions[0].action.note = "已核对参考语料库和查询条件";
    await button(center, "Refresh").click();
    await entries.getByText(titles[0]).waitFor();
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
    await button(detail, "全部折叠").waitFor();
    await screenshot("task-tree-zh");
    await capturePane("dashboard-tasks");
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
  assert.equal(await dialog.locator("[name=parent_id]").inputValue(), group.id);
  await button(dialog, "Back").click();
  await entries.getByText(group.title).click({ button: "right" });
  await menu("Add sibling task").click();
  assert.equal(await dialog.locator("[name=parent_id]").inputValue(), root.id);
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
  await taskAction(root, "Complete task");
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
  await button(dialog, "Single-task options").click();
  await dialog.locator("[name=mode]").selectOption("ready");
  assert.ok(await dialog.locator('[type="submit"]').isDisabled());
  await pick(harnessField, "fixture");
  await submit();
  await list.locator('[data-kind="task"] .explorer-status').getByText("Queued", { exact: true }).waitFor();

  // A narrow workbench pane can still be on a desktop. Use its width, independent of the outer window.
  assert.equal(await button(center, "Hide list").count(), 0);
  await list.getByRole("treeitem", { selected: true }).getByText("Publish summary").waitFor();
  await createProject("ARE");
  const checks = [
    ["编辑", "核对工作树、编译入口、现有图件、模型脚本及工程病表。", "baseline.json 已生成。43 份材料和两个仓库版本可追踪，未重做历史分析。已归档于 docs/are-five-figures/baseline.json。"],
    ["作者", "确定一篇论文，写下架构、经验迁移、设计增量三项主张及各自的反证。", "claims.md 每项各列一个判定依据、一种否定结果和最低可保留结论。"],
    ["编辑", "逐项核查公开数据和供者映射，标注保留、移入扩展数据和转入方法的内容。", "migration.csv 列出编号、源文件、引用、补充表和图注。"],
    ["作者", "梳理两类基础模型的评价边界和适用场景。", "所有核心术语均有定义和对应的原始出处。"],
    ["复核", "检查主图、补充图与原始数据的对应关系。", "每幅图都有可复现的数据来源和版本。"],
    ["编辑", "统一图例、配色、坐标轴和缩写。", "图表和正文中的标签一致。"],
    ["作者", "整理验证集、对照组及其纳入和排除标准。", "数据清单与方法部分一致。"],
    ["复核", "核查独立重复的数量、统计方法与异常值记录。", "所有结果均标明样本量及相应的统计方法。"],
    ["编辑", "归档本阶段的评审意见和修改明细。", "所有未解决的问题均有追踪记录。"],
    ["复核", "确认阶段材料清单并冻结版本。", "保存索引和可复现的版本标识。"],
  ];
  const labels = ["P0 证据范围", "P1 模型接口", "P2 数据核验", "P3 经验迁移", "P4 结果解释", "P5 图件复核", "P6 手稿交付"];
  const criteria = Array.from({ length: 60 }, (_, i) => {
    const [owner, summary, proof] = checks[i % checks.length];
    const code = "S" + String(i + 1).padStart(2, "0");
    const depends = i === 0 ? "无前置" : "前置 S" + String(i).padStart(2, "0");
    return { id: "check-" + i, revision: 1, accepted_at_version: null,
      description: "【" + labels[Math.floor((i + 4) / 10)] + " · " + code + "】" + owner + " · " + depends + "｜" + summary + "【验收】" + proof + (i === 58 ? " 参见 review-index.csv" : "") };
  });
  const plan = { ...root, project_id: catalog.projects.find(p => p.name === "ARE").id, input: { workspace_id: "study" },
    id: "review", status: "todo", version: 1, decisions: [], description: "", sort_order: 1,
    title: "ARE 单篇手稿执行计划 · P0–P6｜智能体与生物医学基础模型双向解释、经验迁移和血管移植物验证",
    criteria, constraints: Array.from({ length: 10 }, (_, i) => "约束 " + (i + 1)) };
  const plainText = "保留普通文本及换行\n" + "Long_unbroken_file_name".repeat(12);
  tasks.push({ ...plan, id: "plain", title: "汇总图件", sort_order: 2, decisions: [],
    criteria: [{ ...criteria[0], description: plainText }], constraints: [] }, plan);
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
  const summaries = list.locator('[data-kind="criterion"] .explorer-node');
  const headings = list.locator('[data-kind="group"] .explorer-node');
  const search = detail.getByRole("textbox", { name: "搜索" });
  const filter = detail.getByLabel("按状态筛选");
  const fits = el => el.scrollWidth <= el.clientWidth;
  const planRow = list.getByRole("treeitem").filter({ hasText: plan.title });
  await search.waitFor();
  assert.equal(await headings.count(), 7);
  assert.equal(await summaries.count(), 6);
  assert.equal(await button(detail, "确认验收").count(), 0);
  assert.ok(await list.evaluate(fits));
  const groupRows = dashboard.locator('[data-kind="group"][data-task-id="review"]');
  const sideChecks = dashboard.locator('[data-kind="criterion"][data-task-id="review"]');
  const sidePlan = dashboard.locator('[data-task-node="review"]');
  assert.equal(await groupRows.count(), 7);
  assert.equal(await sideChecks.count(), 0);
  await sidePlan.getByText("0/60").waitFor();
  await groupRows.first().getByText("0/6").waitFor();
  assert.ok(await dashboard.evaluate(fits));
  await capturePane("dashboard-checks");
  await sidePlan.getByRole("treeitem").click({ button: "right" });
  await menu("新建同级任务").waitFor();
  await screenshot("task-menu-zh");
  await menu("新建同级任务").click();
  assert.equal(await dialog.locator("[name=parent_id]").inputValue(), "");
  await button(dialog, "返回").click();
  await planRow.click({ button: "right" });
  await menu("派发任务").click();
  assert.equal(await dialog.locator("[name=scope]").inputValue(), "task");
  await button(dialog, "返回").click();
  await planRow.press("ArrowRight");
  assert.equal(await headings.first().getAttribute("aria-selected"), "true");
  await headings.first().press("ArrowRight");
  const s01 = summaries.filter({ hasText: "S01" }).first();
  assert.equal(await s01.getAttribute("aria-selected"), "true");
  await s01.press("Enter");
  await detail.getByText(/baseline.json/).waitFor();
  assert.equal(await button(detail, "确认验收").count(), 1);
  if (process.env.TASK_CENTER_SCREENSHOTS) {
    await page.locator("[data-sonner-toast]").first().waitFor({ state: "hidden" });
    await page.mouse.move(1, 1);
    await search.focus();
    await search.blur();
    await center.screenshot({ animations: "disabled", path: process.env.TASK_CENTER_SCREENSHOTS + "/criteria-zh.png" });
  }
  assert.equal(await button(detail, "拆为任务").count(), 0);
  assert.equal(plan.criteria.length, 60);
  await s01.press("ArrowLeft");
  await s01.press("ArrowLeft");
  assert.equal(await headings.first().getAttribute("aria-selected"), "true");
  await headings.first().click();
  assert.equal(await summaries.count(), 0);
  const refreshed = page.waitForResponse(r => new URL(r.url()).pathname === "/api/v1/tasks");
  await button(center, "刷新").click();
  await refreshed;
  assert.equal(await headings.first().getAttribute("aria-expanded"), "false");
  const firstGroup = groupRows.first().getByRole("treeitem");
  await firstGroup.press("ArrowRight");
  assert.equal(await sideChecks.count(), 6);
  await firstGroup.press("ArrowRight");
  assert.equal(await sideChecks.first().getByRole("treeitem").getAttribute("aria-level"), "3");
  assert.equal(await headings.first().getAttribute("aria-expanded"), "false");
  await sideChecks.first().getByRole("treeitem").press("Enter");
  await list.getByRole("treeitem", { selected: true }).getByText("S01").waitFor();
  await detail.getByText(/baseline.json/).waitFor();
  await capturePane("dashboard-open");
  await button(pane, "全部折叠").click();
  assert.equal(await groupRows.count(), 0);
  assert.equal(await summaries.count(), 6);
  await button(pane, "展开全部").click();
  assert.equal(await sideChecks.count(), 60);
  await button(pane, "全部折叠").click();
  await sidePlan.getByRole("treeitem").press("ArrowRight");
  await button(detail, "全部折叠").click();
  assert.equal(await summaries.count(), 0);
  assert.equal(await list.getByRole("treeitem").count(), 2);
  await button(detail, "展开全部").click();
  assert.equal(await summaries.count(), 61);
  await summaries.last().scrollIntoViewIfNeeded();
  await search.fill("review-index.csv");
  await list.getByRole("treeitem", { selected: true }).getByText("S59", { exact: true }).waitFor();
  await detail.locator(".criterion-requirement").filter({ hasText: "review-index.csv" }).waitFor();
  assert.equal(await summaries.count(), 1);
  await button(detail, "修改条件").click();
  assert.equal(await dialog.locator("[name=description]").inputValue(), criteria[58].description);
  await button(dialog, "返回").click();
  await button(detail, "确认验收").click();
  await fill("evidence", "review-index.csv");
  await fill("note", "已核对归档记录");
  await submit();
  assert.equal(criteria[58].accepted_at_version, 2);
  await sidePlan.getByText("1/60").waitFor();
  await groupRows.last().getByText("1/4").waitFor();
  assert.equal(criteria[0].accepted_at_version, null);
  assert.equal(await search.inputValue(), "review-index.csv");
  await button(detail, "清除搜索").click();
  await filter.selectOption("verified");
  assert.equal(await summaries.count(), 1);
  await detail.getByText("已核对归档记录").waitFor();
  await detail.getByText(/本地用户/).waitFor();
  await filter.selectOption("");
  await list.locator('[data-kind="constraints"] .explorer-node').click();
  assert.equal(await detail.locator(".work-constraints li").count(), 10);
  await list.locator('[data-kind="history"] .explorer-node').click();
  await list.locator(".work-event").getByText(/已核对归档记录/).waitFor();
  await filter.selectOption("unverified");
  assert.equal(await summaries.count(), 60);
  await search.fill("S01");
  await list.getByRole("treeitem", { selected: true }).getByText("S01", { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 820 });
  assert.equal(await summaries.count(), 1);
  await detail.getByText(/baseline.json/).waitFor();
  assert.ok(await list.evaluate(fits));
  await screenshot("criteria-mobile");
  await search.fill("Long_unbroken");
  assert.equal(await detail.locator(".criterion-text").textContent(), plainText);
  assert.ok(await list.evaluate(fits));
  await search.fill("no-matching-condition");
  await button(detail, "重置筛选").click();
  await planRow.waitFor();
  assert.ok(await list.evaluate(fits));
  await center.evaluate(el => { el.style.maxWidth = ""; });
  // A branch is independent of which folders the user expanded or searched.
  const addNode = (id, parent_id, title, extra = {}) => {
    const node = { ...plan, title, id, parent_id, version: 1, decisions: [], criteria: [], constraints: [],
      sort_order: tasks.length, ...extra };
    tasks.push(node);
    return node;
  };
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
  const sent = { task: { title: bound.title, description: "", criteria: [], version: 2 }, constraints: [] };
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
  await dashboard.locator('[data-kind="runs"][data-task-id="bound"]').getByRole("treeitem").click();
  const sideAttempts = dashboard.locator('[data-kind="attempt"][data-task-id="bound"]');
  assert.equal(await sideAttempts.count(), 2);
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
  await createProject("Other");
  await center.locator(".work-empty").waitFor();
  assert.equal(await pane.getByText(root.title).count(), 0);

  // Each node can be a parent, even deep in the tree.
  await button(center.locator("header"), "New task").click();
  await fill("title", "项目交付准备");
  await submit();
  const delivery = tasks.at(-1);
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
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
  assert.equal(await dialog.locator("[name=parent_id]").inputValue(), deepest.id);
  await button(dialog, "返回").click();
  await button(center.locator("header"), "新建任务").click();
  await dialog.locator("[name=parent_id]").selectOption(deepest.id);
  await fill("title", "逐项记录复核依据");
  const originalCriterion = "【复核 · R1】校对｜检查引文出处【验收】原始记录可查。";
  await button(dialog, "添加条件").click();
  await fill("criteria", originalCriterion);
  await submit();
  assert.equal(tasks.at(-1).parent_id, deepest.id);
  assert.equal(tasks.at(-1).input.workspace_id, "other");
  await entries.getByText("逐项记录复核依据").waitFor();
  const source = tasks.at(-1);
  assert.equal(source.criteria[0].description, originalCriterion);
  assert.equal(source.criteria[0].accepted_at_version, null);
  await entries.getByText(delivery.title).click();
  await button(list, "派发「" + delivery.title + "」").click();
  assert.equal(await dialog.locator("[name=scope]").inputValue(), "subtree");
  assert.equal(await dialog.locator(".dispatch-row").count(), 17);
  await dialog.locator('[name="target-' + source.id + '"]').waitFor();
  await button(dialog, "返回").click();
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
