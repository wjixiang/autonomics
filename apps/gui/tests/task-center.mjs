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
  const tasks = [], inbox = [];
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
    if (path === "/acp/workspaces") return reply([{ id: "ws", name: "Retrieval lab", root_path: "/lab" }, { id: "study", name: "ARE lab", root_path: "/study" }, { id: "other", name: "Other lab", root_path: "/other" }]);
    if (["/acp/presets", "/acp/sessions"].includes(path)) return reply([]);
    assert.notEqual(path, "/goals");
    if (path === "/tasks") {
      for (const task of [...tasks].reverse()) {
        const children = tasks.filter(t => t.parent_id === task.id);
        const done = children.filter(t => t.status === "done").length;
        task.progress = { total: children.length, done };
        if (!task.current && task.status !== "done") task.status = !children.length ? "todo" :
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
      const task = { ...input, id, input: { ...input, workspace_id: "ws" }, version: 1, updated_at: now, status: "todo",
        history: [], decisions: [], progress: { total: 0, done: 0 }, sort_order: tasks.length, paused: false,
        criteria: input.criteria.map(c => ({ ...c, revision: 1, accepted_at_version: null })) };
      if (input.await_claim || input.harness_id) task.current = { id: "run", attempt: 1, harness_id: input.harness_id,
        status: input.await_claim ? "awaiting_claim" : input.scheduled_at ? "scheduled" : "preparing", created_at: now, scheduled_at: input.scheduled_at };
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
      node.current.review = { ...input, at: now };
      node.status = "done";
      inbox.pop();
      return reply(node);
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
      node.decisions.push({ ...input, at: now, version: ++node.version });
      if (action.kind === "move") Object.assign(node, { parent_id: action.parent_id, sort_order: action.sort_order });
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
  const list = center.locator("aside");
  const pane = sidebar.locator('[data-split-section="tasks"]');
  const menu = name => page.getByRole("menuitem", { name, exact: true });
  const more = async name => {
    await button(detail, "More").click();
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
  await button(detail, "Add subtask").click();
  await fill("title", "Measure recall at 10");
  await fill("description", prompt);
  await dialog.locator('[name="mode"]').selectOption("schedule");
  await dialog.locator('[name="harness_id"]').selectOption("fixture");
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
  await tab("Inbox");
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
  await button(detail, "Accept result").click();
  await fill("reviewer", "Alex");
  await fill("note", "Reproduced the benchmark");
  await fill("evidence", "   ");
  await dialog.locator('[type="submit"]').click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(task.status, "in_review");
  await fill("evidence", task.current.result.assistant_text);
  await submit();
  assert.equal(task.current.review.evidence, task.current.result.assistant_text);
  await list.getByText(root.title).click();
  await button(detail, "Confirm criterion").click();
  await dialog.locator("select").selectOption("run");
  await fill("reviewer", "Alex");
  await fill("note", "Verified against the reference corpus");
  await submit();
  assert.equal(root.decisions[0].action.task_id, task.id);
  await button(detail, "Complete task").waitFor();
  await button(pane, "Add subtask to " + root.title).click();
  await fill("title", "Check reproducibility");
  await button(dialog, "Add criterion").click();
  await fill("criteria", "Validate the inputs\nRepeat the evaluation");
  await submit();
  const group = tasks[2];
  assert.equal(group.parent_id, root.id);
  assert.equal(group.criteria.length, 2);
  await button(detail, "Add subtask").click();
  await fill("title", "Verify dataset version");
  await submit();
  const leaf = tasks[3];
  assert.equal(leaf.parent_id, group.id);
  await button(detail, "Complete task").click();
  await fill("reviewer", "Alex");
  await submit();
  await button(list, "Add subtask to " + group.title).click();
  await fill("title", "Repeat on the validation split");
  await dialog.locator('[name="mode"]').selectOption("claim");
  await submit();
  const waiting = tasks[4];
  assert.equal(waiting.input.await_claim, true);
  await list.getByText(root.title).click();
  await detail.getByText("1 / 2").waitFor();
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
    await list.getByText(titles[0]).waitFor();
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
    await button(detail, "新建子任务").waitFor();
    await screenshot("task-tree-zh");
    await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
    tasks.forEach((task, i) => Object.assign(task, original[i]));
    await button(center, "Refresh").click();
    await list.getByText(root.title).waitFor();
  }
  await button(list, "Toggle subtasks of " + group.title).click();
  await list.getByText(leaf.title).waitFor({ state: "hidden" });
  await center.getByLabel("Search", { exact: true }).fill("dataset version");
  await list.getByText(leaf.title).waitFor();
  await list.getByText(root.title).waitFor();
  await center.getByLabel("Search", { exact: true }).fill("");
  await button(list, "Toggle subtasks of " + group.title).click();
  await list.getByText(waiting.title).dragTo(list.getByText(root.title));
  await dialog.locator("[name=parent_id]").waitFor();
  assert.equal(await dialog.locator("[name=parent_id]").inputValue(), root.id);
  await submit();
  assert.equal(waiting.parent_id, root.id);
  await more("Move task");
  await dialog.locator("[name=parent_id]").selectOption(group.id);
  await submit();
  assert.equal(waiting.parent_id, group.id);
  await tab("Tasks");
  await page.setViewportSize({ width: 390, height: 820 });
  await center.locator("aside").getByText(task.title).click();
  await detail.getByRole("heading", { name: task.title }).waitFor();
  await report.locator("table").waitFor();
  assert.ok(await center.locator(".work-detail").evaluate(el => el.scrollWidth <= el.clientWidth));
  if (process.env.TASK_CENTER_SCREENSHOTS) await page.locator("[data-sonner-toast]").first().waitFor({ state: "hidden" });
  await screenshot("tasks-mobile");
  await report.evaluate(el => el.scrollIntoView({ block: "start" }));
  await screenshot("task-report-mobile");
  await button(detail, "Evidence snapshot").click();
  await detail.locator(".work-report").nth(1).locator("table").waitFor();
  assert.ok(await center.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button(center.locator(".work-detail"), "Task list").click();
  await center.locator("aside").getByText(task.title).waitFor();

  await page.setViewportSize({ width: 1280, height: 760 });
  await pane.getByText(group.title).click({ button: "right" });
  await menu("Pause").click();
  await fill("reviewer", "Alex");
  await submit();
  await detail.getByText("Paused").waitFor();
  await more("Resume");
  await fill("reviewer", "Alex");
  await submit();
  await more("Delete task");
  await dialog.getByText(new RegExp(leaf.title)).waitFor();
  await dialog.getByText(new RegExp(waiting.title)).waitFor();
  await screenshot("delete-subtree");
  leaf.version++;
  await dialog.getByRole("alert").waitFor();
  assert.ok(await dialog.locator('[type="submit"]').isDisabled());
  await button(dialog, "Back").click();
  await more("Delete task");
  await submit();
  await list.getByText(group.title).waitFor({ state: "hidden" });
  assert.equal(tasks.length, 2);
  await button(detail, "Complete task").click();
  await fill("reviewer", "Alex");
  await submit();
  assert.equal(root.status, "done");
  await button(center.locator("header"), "New task").click();
  await fill("title", "Publish summary");
  await submit();
  await button(detail, "Dispatch task").click();
  await dialog.locator("[name=mode]").selectOption("ready");
  await dialog.locator("[name=harness_id]").selectOption("fixture");
  await submit();
  await detail.getByText("Queued", { exact: true }).waitFor();

  // A narrow workbench pane can still be on a desktop. Use its width, independent of the outer window.
  await button(center, "Hide list").click();
  await list.waitFor({ state: "hidden" });
  await button(center, "Show list").click();
  await list.waitFor();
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
  const labels = ["P0 证据范围", "P1 方法设计", "P2 数据核验", "P3 经验迁移", "P4 结果解释", "P5 图件复核"];
  const criteria = Array.from({ length: 60 }, (_, i) => {
    const [owner, summary, proof] = checks[i % checks.length];
    const code = "S" + String(i + 1).padStart(2, "0");
    const depends = i === 0 ? "无前置" : "前置 S" + String(i).padStart(2, "0");
    return { id: "check-" + i, revision: 1, accepted_at_version: null,
      description: "【" + labels[Math.floor(i / 10)] + " · " + code + "】" + owner + " · " + depends + "｜" + summary + "【验收】" + proof + (i === 58 ? " 参见 review-index.csv" : "") };
  });
  const plan = { ...root, project_id: catalog.projects.find(p => p.name === "ARE").id, input: { workspace_id: "study" },
    id: "review", status: "todo", version: 1, decisions: [], description: "", sort_order: 1,
    title: "ARE 单篇手稿执行计划 · P0–P6｜智能体与生物医学基础模型双向解释、经验迁移和血管移植物验证",
    criteria, constraints: Array.from({ length: 10 }, (_, i) => "约束 " + (i + 1)) };
  const plainText = "保留普通文本及换行\n" + "Long_unbroken_file_name".repeat(12);
  tasks.push({ ...plan, id: "plain", title: "汇总图件", sort_order: 0,
    criteria: [{ ...criteria[0], description: plainText }], constraints: [] }, plan);
  await button(center, "Refresh").click();
  await list.getByText(plan.title).waitFor();
  await tab("Tasks");
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("zh"));
  await page.setViewportSize({ width: 1280, height: 1013 });
  await center.evaluate(el => { el.style.maxWidth = "720px"; });
  await list.getByText(plan.title).click();
  assert.equal((await center.boundingBox()).width, 720);
  assert.ok(await list.isHidden());
  const summaries = detail.locator(".criterion-summary");
  const headings = detail.locator(".criteria-heading");
  const search = detail.getByRole("textbox", { name: "搜索验收条件" });
  const filters = detail.getByRole("group", { name: "验收状态" });
  await search.waitFor();
  assert.equal(await summaries.count(), 60);
  assert.equal(await headings.count(), 6);
  assert.ok((await summaries.first().boundingBox()).width > 640);
  assert.equal(await button(detail, "确认验收").count(), 0);
  await summaries.first().click();
  await detail.getByText(/baseline.json/).waitFor();
  assert.equal(await button(detail, "确认验收").count(), 1);
  if (process.env.TASK_CENTER_SCREENSHOTS) {
    await page.locator("[data-sonner-toast]").first().waitFor({ state: "hidden" });
    await page.mouse.move(1, 1);
    await center.screenshot({ animations: "disabled", path: process.env.TASK_CENTER_SCREENSHOTS + "/criteria-zh.png" });
  }
  await headings.first().click();
  assert.equal(await summaries.count(), 50);
  await button(detail, "收起所有分组").click();
  assert.equal(await summaries.count(), 0);
  await button(detail, "展开所有分组").click();
  assert.equal(await summaries.count(), 60);
  await summaries.last().scrollIntoViewIfNeeded();
  await search.fill("review-index.csv");
  await summaries.getByText("S59", { exact: true }).waitFor();
  await detail.locator(".criterion-requirement").filter({ hasText: "review-index.csv" }).waitFor();
  assert.equal(await summaries.count(), 1);
  await button(detail, "修改条件").click();
  assert.equal(await dialog.locator("[name=description]").inputValue(), criteria[58].description);
  await button(dialog, "返回").click();
  await button(detail, "确认验收").click();
  await fill("evidence", "review-index.csv");
  await fill("reviewer", "Alex");
  await fill("note", "已核对归档记录");
  await submit();
  assert.equal(criteria[58].accepted_at_version, 2);
  assert.equal(criteria[0].accepted_at_version, null);
  await button(detail, "清除搜索").click();
  await filters.getByText("已验收", { exact: false }).click();
  assert.equal(await summaries.count(), 1);
  await detail.getByText("已核对归档记录").waitFor();
  await detail.getByRole("tab", { name: /约束/ }).click();
  assert.equal(await detail.locator(".work-constraints li").count(), 10);
  await detail.getByRole("tab", { name: /验收条件/ }).click();
  assert.equal(await summaries.count(), 1);
  await filters.getByText("待验收", { exact: false }).click();
  assert.equal(await summaries.count(), 59);
  await search.fill("S01");
  await page.setViewportSize({ width: 390, height: 820 });
  assert.equal(await summaries.count(), 1);
  await detail.getByText(/baseline.json/).waitFor();
  const fits = el => el.scrollWidth <= el.clientWidth;
  assert.ok(await center.locator(".work-detail").evaluate(fits));
  await screenshot("criteria-mobile");
  await button(detail, "上一项").click();
  assert.equal(await detail.locator(".criterion-text").textContent(), plainText);
  assert.ok(await center.locator(".work-detail").evaluate(fits));
  await button(detail, "下一项").click();
  await detail.getByRole("heading", { name: plan.title }).waitFor();
  await center.evaluate(el => { el.style.maxWidth = ""; });
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).setLanguage("en"));
  await page.setViewportSize({ width: 1280, height: 760 });
  await createProject("Other");
  await center.locator(".work-empty").waitFor();
  assert.equal(await pane.getByText(root.title).count(), 0);
  await button(sidebar, "Global workbench").click();
  await tab("Tasks");
  await center.locator(".work-empty").waitFor();
  assert.deepEqual(errors, []);
  console.log("Task tree workflow passed");
} finally {
  await browser?.close();
  vite.kill();
}
