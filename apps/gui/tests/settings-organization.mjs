// Verifies the Obsidian-style settings organization:
// 1. Grouped left sidebar navigation (Options / AI & Agents / Execution & Extensions)
//    with WAI-ARIA tablist/tab roles and clean page switching.
// 2. Live search opens matching settings in the correct section.
// 3. Appearance toggles persist via PUT /settings and theme switching updates `html.dark`.
// 4. General language selector switches locale live; narrow viewport has no horizontal overflow.
// Run with: node tests/settings-organization.mjs
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const origin = "http://127.0.0.1:1469";
const server = spawn(
  process.execPath,
  ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", "1469", "--strictPort", "--bypass-lock"],
  { stdio: ["ignore", "pipe", "pipe"] },
);

let output = "";
let browser;
const errors = [];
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
  page.on("pageerror", (error) => errors.push(error.message));

  await page.addInitScript(() => {
    localStorage.setItem("autonomics.lang", "en");
    localStorage.setItem("autonomics.theme", "dark");
  });

  const settingWrites = [];
  const profile = { id: "managed.harrier-oss-v1-0.6b", version: "v1" };
  const slot = { selection: { profile } };
  const indexWrites = [];
  const externalRequests = [];
  let wikiIndex = { revision: 0, authorized: false, enabled: false, phase: "unbound", total_entries: 0, pending_entries: 0, indexed_chunks: 0 };
  let bibIndex = null;
  await page.route(`${origin}/api/session`, (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/**", (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace("/api/v1", "");
    if (path === "/events") return new Promise(() => {});
    if (path === "/state") return route.fulfill({ json: { last_seq: 1 } });
    if (path === "/embedding/catalog") return route.fulfill({ json: { builtin_default: profile } });
    if (path === "/embedding/runtime") return route.fulfill({ json: { installed: true, worker_available: true, device_preference: "auto", gpu_worker_available: true, active_device: "gpu", pid: 42 } });
    if (path === "/embedding/profiles") return route.fulfill({ json: { default_profile: profile } });
    if (path === "/bib/search/semantic/v2/plan") {
      assert.deepEqual(req.postDataJSON(), { profile, include_annotations: false, include_fulltext: false, keep_legacy: false });
      return route.fulfill({ json: { plan_id: "bib-preview", revision: 0, target: slot,
        documents: 500, estimated_chunks: 763, vector_bytes: 3125248, available_bytes: 10485760 } });
    }
    if (path === "/wiki/search/semantic/v2/plan") {
      assert.deepEqual(req.postDataJSON(), { profile, include_md: true, include_notes: true });
      return route.fulfill({ json: { plan_id: "preview", target: slot, revision: 0, entries: 216, estimated_chunks: 982, vector_bytes: 4022272 } });
    }
    if (path === "/wiki/search/semantic/v2" && req.method() === "PUT") {
      assert.equal(req.headers()["if-match"], '"0"');
      assert.deepEqual(req.postDataJSON(), { plan_id: "preview" });
      wikiIndex = { phase: "ready", revision: 1, authorized: true, enabled: true, active: slot,
        total_entries: 216, pending_entries: 0, indexed_chunks: 982 };
      return route.fulfill({ json: wikiIndex });
    }
    if (path === "/wiki/search/semantic/v2/maintenance" || path === "/bib/search/semantic/v2/maintenance") {
      const library = path.split("/")[1];
      const index = library === "wiki" ? wikiIndex : bibIndex;
      assert.equal(req.method(), "POST");
      assert.equal(req.headers()["if-match"], JSON.stringify(String(index.revision)));
      const { action } = req.postDataJSON();
      indexWrites.push([library, action]);
      index.enabled = action === "resume";
      index.phase = index.enabled ? "ready" : "disabled";
      index.revision++;
      return route.fulfill({ json: index });
    }
    if (path === "/wiki/search/semantic/v2") {
      assert.equal(req.method(), "GET");
      return route.fulfill({ json: wikiIndex });
    }
    if (path === "/bib/search/semantic/v2") {
      assert.equal(req.method(), "GET");
      return bibIndex ? route.fulfill({ json: bibIndex }) : route.fulfill({ status: 503, json: { error: "Offline" } });
    }
    if (path === "/embedding-config") {
      externalRequests.push(req.method());
      if (req.method() === "PUT") {
        const { config } = req.postDataJSON();
        assert.equal(config.model, "my-embedding");
        assert.equal(config.enabled, false);
        return route.fulfill({ json: config });
      }
      return route.fulfill({
        json: {
          enabled: true,
          base_url: "http://127.0.0.1:11434",
          model: "qwen3-embedding:0.6b",
          batch_size: 32,
          timeout_secs: 30,
        },
      });
    }
    if (path === "/settings" && req.method() === "PUT") {
      settingWrites.push(req.postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    if (path === "/storage/agents") return route.fulfill({ json: [] });
    if (path === "/gateway/status") return route.fulfill({ json: { running: true } });
    if (path === "/acp/overview") return route.fulfill({ json: { harnesses: [], presets: [], sessions: [] } });
    if (path === "/acp/presets" || path === "/acp/harnesses" || path === "/acp/sessions") {
      return route.fulfill({ json: [] });
    }
    if (path === "/acp/mcp/servers") {
      return route.fulfill({ json: { servers: [], agent_files: {}, agent_problems: {} } });
    }
    if (path === "/acp/mcp/servers/discovered") return route.fulfill({ json: [] });
    if (path === "/acp/skills") {
      return route.fulfill({ json: { skills: [], sources: [], scanned_at: 0 } });
    }
    if (["/acp/skills/providers", "/acp/skills/inventory", "/acp/skills/system"].includes(path)) {
      return route.fulfill({ json: [] });
    }
    return route.fulfill({ status: 404, json: { error: `not mocked: ${path}` } });
  });

  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("main[data-workbench]").waitFor();
  await page.locator("nav").first().getByRole("button", { name: "Settings", exact: true }).click();

  const shell = page.locator("[data-settings-shell]");
  await shell.waitFor();

  // 1. Sidebar groups and default General page.
  for (const group of ["Options", "AI & Agents", "Execution & Extensions"]) {
    await shell.getByText(group, { exact: true }).waitFor();
  }
  assert.equal(await shell.getByRole("tab", { name: "General" }).getAttribute("aria-selected"), "true");

  const sound = shell.getByLabel("Agent completion sound");
  const preview = shell.locator('[data-setting-id="completion-sound"]').getByRole("button", { name: "Preview" });
  assert.match(await sound.innerText(), /Medium/);
  await sound.click();
  await page.getByRole("option", { name: "Off", exact: true }).click();
  await page.getByRole("listbox").waitFor({ state: "hidden" });
  assert.equal(await preview.isDisabled(), true);
  assert.equal(await page.evaluate(() => localStorage.getItem("autonomics.completionSound")), "off");
  await sound.click();
  await page.getByRole("option", { name: "Low", exact: true }).click();
  await page.getByRole("listbox").waitFor({ state: "hidden" });
  await page.evaluate(() => {
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (...args) {
      this.addEventListener("ended", () => { window.previewEnded = true; });
      return start.apply(this, args);
    };
  });
  const completion = shell.locator('[data-setting-id="completion-sound"]');
  const failure = shell.locator('[data-setting-id="failure-sound"]');
  const attention = shell.locator('[data-setting-id="attention-sound"]');
  const tone = completion.getByLabel("Sound tone");
  assert.match(await failure.getByLabel("Sound tone").innerText(), /Drop/);
  assert.match(await attention.getByLabel("Sound tone").innerText(), /Rise/);
  await failure.getByLabel("Agent failure sound").click();
  await page.getByRole("option", { name: "Off", exact: true }).click();
  await page.getByRole("listbox").waitFor({ state: "hidden" });
  await attention.getByLabel("Sound tone").click();
  await page.getByRole("option", { name: "Knock", exact: true }).click();
  await page.getByRole("listbox").waitFor({ state: "hidden" });
  await tone.click();
  for (const name of ["Ping", "Drop", "Knock", "Rise"]) {
    await page.getByRole("option", { name, exact: true }).waitFor();
  }
  await page.getByRole("option", { name: "Drop", exact: true }).click();
  await page.getByRole("listbox").waitFor({ state: "hidden" });
  await preview.click();
  await page.waitForFunction(() => window.previewEnded);
  assert.equal(await page.evaluate(() => localStorage.getItem("autonomics.completionTone")), "drop");

  // A 100 ms mono PCM WAV for testing decoding and local persistence.
  const wav = Buffer.alloc(844, 128);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(800, 40);
  const fileInput = completion.locator('input[type="file"][accept="audio/*"]');
  await fileInput.setInputFiles({ name: "local.wav", mimeType: "audio/wav", buffer: wav });
  await shell.getByText("local.wav", { exact: true }).waitFor();
  assert.match(await tone.innerText(), /Custom/);
  await fileInput.setInputFiles({ name: "broken.wav", mimeType: "audio/wav", buffer: Buffer.from("invalid") });
  await page.getByText(/Choose a playable audio file/).first().waitFor();
  await failure.locator('input[type="file"]').setInputFiles({ name: "failure.wav", mimeType: "audio/wav", buffer: wav });
  await failure.getByText("failure.wav").waitFor();
  const notifications = shell.getByRole("switch", { name: "Enable notification sounds" });
  assert.equal(await notifications.isChecked(), true);
  await notifications.click();
  assert.equal(await preview.isDisabled(), true);
  assert.equal(await attention.getByRole("button", { name: "Preview" }).isDisabled(), true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("main[data-workbench]").waitFor();
  if (!(await shell.isVisible())) {
    await page.locator("nav").first().getByRole("button", { name: "Settings", exact: true }).click();
  }
  assert.equal(await notifications.isChecked(), false);
  assert.equal(await preview.isDisabled(), true);
  await notifications.click();
  assert.match(await sound.innerText(), /Low/);

  await shell.getByText("local.wav", { exact: true }).waitFor();
  assert.match(await tone.innerText(), /Custom/);
  await page.evaluate(() => {
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      this.addEventListener("ended", () => { window.customEnded = true; });
      return start.apply(this, args);
    };
  });
  await preview.click();
  await page.waitForFunction(() => window.customEnded);
  await completion.getByRole("button", { name: "Remove", exact: true }).click();
  await completion.getByRole("button", { name: "Choose audio" }).waitFor();
  assert.match(await failure.getByLabel("Agent failure sound").innerText(), /Off/);
  assert.equal(await failure.getByRole("button", { name: "Preview" }).isDisabled(), true);
  await failure.getByText("failure.wav").waitFor();
  assert.match(await failure.getByLabel("Sound tone").innerText(), /Custom/);
  assert.match(await attention.getByLabel("Sound tone").innerText(), /Knock/);
  assert.match(await tone.innerText(), /Ping/);

  // 2. Appearance page: theme switching + display switches.
  await shell.getByRole("tab", { name: "Appearance" }).click();
  assert.equal(await shell.getByRole("tab", { name: "Appearance" }).getAttribute("aria-selected"), "true");
  await shell.getByLabel("Collapse thinking").click();
  assert.deepEqual(settingWrites, [{ key: "collapse_thinking", value: "1" }]);

  await shell.getByLabel("Color scheme").click();
  await page.getByRole("option", { name: "Light", exact: true }).click();
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains("dark")), false);
  await shell.getByLabel("Color scheme").click();
  await page.getByRole("option", { name: "Dark", exact: true }).click();
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains("dark")), true);

  // 3. Search for an editor setting and open its page.
  const search = shell.locator("[data-settings-search]");
  await search.fill("Monaco");
  await shell.locator("[data-settings-search-results]").getByRole("button", { name: /Editor settings/ }).click();
  const monacoTab = shell.getByRole("tab", { name: "Monaco Editor", exact: true });
  assert.equal(await monacoTab.getAttribute("aria-selected"), "true");
  const monacoSettings = shell.locator('[data-setting-id="monaco-editor"]');
  const fontSize = monacoSettings.getByRole("spinbutton", { name: "Font size" });
  const applyMonaco = monacoSettings.getByRole("button", { name: "Apply", exact: true });
  await fontSize.fill("0");
  await applyMonaco.click();
  assert.equal(await fontSize.evaluate((input) => input.validity.rangeUnderflow), true);
  assert.equal(await page.evaluate(() => localStorage.getItem("autonomics.monaco.options")), null);
  await fontSize.fill("18");
  await monacoSettings.getByRole("button", { name: "Apply", exact: true }).click();
  await monacoSettings.getByRole("status").getByText("Settings applied").waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("autonomics.monaco.options")).fontSize), 18);
  await shell.getByRole("tab", { name: "Appearance" }).click();
  await monacoTab.click();
  assert.equal(await monacoSettings.getByRole("spinbutton", { name: "Font size" }).inputValue(), "18");

  // 4. General page: language switcher updates live.
  await shell.getByRole("tab", { name: "General" }).click();
  await shell.getByLabel("Language").click();
  await page.getByRole("option", { name: "中文", exact: true }).click();
  await shell.getByText("选项", { exact: true }).waitFor();

  // Loading the overview is read-only. Initial indexing requires explicit confirmation.
  await search.fill("索引情况");
  await shell.locator("[data-settings-search-results]").getByRole("button", { name: /本地索引管理/ }).click();
  const overview = shell.locator('[data-setting-id="embedding-index"]');
  const builtinTab = shell.getByRole("tab", { name: "内置模型", exact: true });
  const externalTab = shell.getByRole("tab", { name: "外部服务", exact: true });
  const externalModel = shell.getByRole("textbox", { name: "模型", exact: true });
  const harrier = shell.getByText("Harrier OSS v1 0.6B", { exact: true });
  await harrier.waitFor();
  assert.equal(await builtinTab.getAttribute("aria-selected"), "true");
  assert.equal(await externalModel.count(), 0);
  assert.deepEqual(externalRequests, []);
  await overview.getByText("未配置", { exact: true }).waitFor();
  await overview.getByText("读取失败", { exact: true }).waitFor();
  assert.equal(await overview.getByText("词条总数").count(), 0);
  await overview.getByRole("switch", { name: "启用 Wiki 索引" }).click();
  await page.getByRole("button", { name: "预览建库", exact: true }).click();
  const confirmIndex = page.getByRole("button", { name: "确认建库", exact: true });
  await confirmIndex.waitFor();
  assert.equal(wikiIndex.enabled, false);
  await confirmIndex.click();
  await overview.getByText("982").waitFor();
  const readyWiki = wikiIndex;
  wikiIndex = { ...readyWiki, phase: "indexing", target: slot, active: null,
    total_entries: 21027, pending_entries: 20182, indexed_chunks: 20534 };
  bibIndex = { enabled: true, authorized: true, revision: 4, phase: "indexing", target: slot,
    progress: { stage: "embedding", processed_articles: 1792, target_articles: 8808,
      processed_chunks: 14242, embedded_chunks: 11810, cached_chunks: 2432 } };
  const refreshIndex = overview.getByRole("button", { name: "刷新索引状态" });
  await refreshIndex.click();
  const wikiProgress = overview.getByRole("progressbar", { name: "已处理词条" });
  const bibProgress = overview.getByRole("progressbar", { name: "已处理文献" });
  const timing = overview.locator("[data-index-timing]");
  await timing.filter({ hasText: "测速中…" }).nth(1).waitFor();
  // The next automatic poll sees wiki entries advance and a partial batch of a long article.
  Object.assign(wikiIndex, { pending_entries: 20173, indexed_chunks: 20594 });
  Object.assign(bibIndex.progress, { processed_chunks: 14290, embedded_chunks: 11858 });
  await timing.filter({ hasText: /分块\/秒/ }).nth(1).waitFor();
  for (const row of await timing.allTextContents()) {
    assert.match(row, /[1-9]\d*(\.\d+)? 分块\/秒/);
    assert.match(row, /预计剩余\s*\d+(小时|分钟|秒)/);
  }
  await overview.getByText("4.1%", { exact: true }).waitFor();
  await overview.getByText("20.3%", { exact: true }).waitFor();
  assert.equal(await wikiProgress.getAttribute("aria-valuenow"), "854");
  assert.equal(await wikiProgress.getAttribute("aria-valuemax"), "21027");
  assert.equal(await bibProgress.getAttribute("aria-valuenow"), "1792");
  assert.equal(await bibProgress.getAttribute("aria-valuemax"), "8808");
  for (const count of ["20,594", "11,858", "2,432"]) await overview.getByText(count).waitFor();
  assert.equal(await overview.getByText("可检索分块").count(), 0);
  const tabs = shell.getByRole("tablist", { name: "语义嵌入" });
  for (const width of [1280, 820, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await tabs.waitFor();
    const list = await tabs.boundingBox();
    assert(Math.abs(list.width - (await overview.boundingBox()).width) < 2);
    for (const tab of [builtinTab, externalTab]) {
      assert(Math.abs((await tab.boundingBox()).width - list.width / 2) < 2);
    }
    assert(await overview.evaluate(element => element.scrollWidth <= element.clientWidth));
    if (width === 1280) {
      assert.equal((await wikiProgress.boundingBox()).y, (await bibProgress.boundingBox()).y);
    }
    if (width === 820 && process.env.INDEX_NARROW_SCREENSHOT) {
      const panel = await overview.boundingBox();
      await page.screenshot({
        path: process.env.INDEX_NARROW_SCREENSHOT,
        clip: { x: list.x - 16, y: list.y - 12, width: list.width + 32, height: panel.y + panel.height - list.y + 28 },
      });
    }
  }
  await page.setViewportSize({ width: 1280, height: 760 });
  if (process.env.INDEX_SCREENSHOT) await shell.screenshot({ path: process.env.INDEX_SCREENSHOT });
  wikiIndex = { ...wikiIndex, phase: "catching_up", pending_entries: 1 };
  bibIndex.progress = { stage: "planning", processed_articles: 0, target_articles: null };
  await refreshIndex.click();
  await overview.getByText(">99.9%", { exact: true }).waitFor();
  await overview.getByText("正在准备索引…").waitFor();
  assert.equal(await timing.count(), 1);
  assert.match(await timing.textContent(), /测速中…/);
  assert.equal(await bibProgress.getAttribute("aria-valuenow"), null);
  wikiIndex = readyWiki;
  bibIndex.progress = { stage: "publishing", processed_articles: 500, target_articles: 500 };
  await refreshIndex.click();
  await overview.getByText("正在发布索引…").waitFor();
  await wikiProgress.waitFor({ state: "detached" });
  assert.equal(await timing.count(), 0);
  // A transient poll failure keeps the previous progress and retries.
  bibIndex = null;
  await overview.getByText("读取失败", { exact: true }).waitFor();
  assert.equal(await bibProgress.getAttribute("aria-valuenow"), "500");
  bibIndex = { enabled: true, authorized: true, revision: 4, phase: "ready", active: slot, generation: "live", indexed_chunks: 763 };
  await overview.getByText("763").waitFor();
  assert.equal(await overview.getByRole("progressbar").count(), 0);

  // Switching configuration panels never changes a library or submits the service form.
  await builtinTab.press("ArrowRight");
  assert(await externalTab.evaluate(element => document.activeElement === element));
  await page.keyboard.press("Enter");
  await externalModel.waitFor();
  await overview.waitFor({ state: "detached" });
  assert.equal(await harrier.count(), 0);
  assert.equal(await externalModel.inputValue(), "qwen3-embedding:0.6b");
  if (process.env.EXTERNAL_SCREENSHOT) await shell.screenshot({ path: process.env.EXTERNAL_SCREENSHOT });
  await externalModel.fill("my-embedding");
  await shell.getByRole("switch", { name: "启用外部嵌入服务" }).click();
  await builtinTab.click();
  await harrier.waitFor();
  assert.equal(await externalModel.count(), 0);
  await search.fill("Ollama");
  await shell.locator("[data-settings-search-results]").getByRole("button", { name: /外部嵌入服务/ }).click();
  await externalModel.waitFor();
  assert.equal(await externalTab.getAttribute("aria-selected"), "true");
  assert.equal(await externalModel.inputValue(), "my-embedding");
  assert.deepEqual(externalRequests, ["GET"]);
  assert.deepEqual(indexWrites, []);
  await shell.getByRole("button", { name: "保存", exact: true }).click();
  await shell.getByRole("button", { name: "保存", exact: true }).waitFor();
  assert.deepEqual(externalRequests, ["GET", "PUT"]);
  await search.fill("索引情况");
  await shell.locator("[data-settings-search-results]").getByRole("button", { name: /本地索引管理/ }).click();
  await overview.waitFor();
  assert.equal(await builtinTab.getAttribute("aria-selected"), "true");

  await page.setViewportSize({ width: 390, height: 844 });
  await overview.getByText("763").waitFor();
  assert(await overview.evaluate(element => element.scrollWidth <= element.clientWidth));
  await externalTab.click();
  await externalModel.waitFor();
  assert(await externalTab.evaluate(element => element.closest('[role="tablist"]').scrollWidth <= element.closest('[role="tabpanel"]').clientWidth));
  await builtinTab.click();
  await overview.waitFor();
  await page.setViewportSize({ width: 1280, height: 760 });

  for (const [library, name] of [["wiki", "启用 Wiki 索引"], ["bib", "启用文献库索引"]]) {
    const card = overview.locator(`[data-index-library="${library}"]`);
    const toggle = card.getByRole("switch", { name });
    await toggle.waitFor();
    assert(await toggle.isChecked());
    await toggle.click();
    await card.getByText("已停用", { exact: true }).waitFor();
    assert.equal(await toggle.isChecked(), false);
    await toggle.click();
    await card.getByText(library === "wiki" ? "就绪" : "已就绪", { exact: true }).waitFor();
    assert(await toggle.isChecked());
    await card.getByRole("button", { name: "配置索引" }).click();
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.getByRole("dialog").getByRole("switch").count(), 0);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  }
  assert.deepEqual(indexWrites, [["wiki", "disable"], ["wiki", "resume"], ["bib", "disable"], ["bib", "resume"]]);

  bibIndex = { phase: "unbound", authorized: false, enabled: false, revision: 0, indexed_chunks: 0 };
  const bibCard = overview.locator('[data-index-library="bib"]');
  await overview.getByRole("button", { name: "刷新索引状态" }).click();
  await bibCard.getByText("未配置", { exact: true }).waitFor();
  const bibSwitch = bibCard.getByRole("switch", { name: "启用文献库索引" });
  await bibSwitch.click();
  await page.getByRole("button", { name: "预览建库计划" }).click();
  await page.getByRole("button", { name: "确认并建库" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await bibSwitch.isChecked(), false);

  assert.equal(await shell.getByRole("tab", { name: "文献库", exact: true }).count(), 0);
  await shell.getByRole("tab", { name: "Wiki 知识库", exact: true }).click();
  assert.equal(await shell.getByRole("switch", { name: "启用 Wiki 索引" }).count(), 0);

  // 5. ACP Harnesses, MCP Servers, and Skills mount as independent sidebar tabs inside Settings.
  await shell.getByRole("tab", { name: "ACP Harness" }).click();
  const acpBlock = shell.locator('[data-settings-block="acp"]');
  await acpBlock.waitFor();
  assert.equal(await acpBlock.getByRole("button", { name: "MCP 服务", exact: true }).count(), 0);
  assert.equal(await acpBlock.getByRole("button", { name: "技能浏览器", exact: true }).count(), 0);

  await shell.getByRole("tab", { name: "MCP 服务" }).click();
  await shell.locator('[data-settings-block="acp-mcp"]').waitFor();
  await shell.getByTestId("acp-mcp-panel").waitFor();

  await shell.getByRole("tab", { name: "技能浏览器" }).click();
  await shell.locator('[data-settings-block="acp-skills"]').waitFor();
  await shell.getByTestId("acp-skills-panel").waitFor();

  // 6. Narrow viewport has no horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    "narrow viewport must not overflow horizontally",
  );

  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);
  console.log("PASS: settings-organization.mjs");
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
