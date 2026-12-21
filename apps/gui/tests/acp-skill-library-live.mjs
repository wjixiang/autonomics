// cargo test --locked -p gateway --test acp_skill_library manage_local_skill_in_browser -- --ignored
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const {
  SKILL_TEST_GATEWAY: origin,
  SKILL_TEST_TOKEN: token,
  SKILL_TEST_SOURCE: source,
  SKILL_TEST_HOME: home,
  SKILL_TEST_SCREENSHOTS: screenshots,
} = process.env;
assert(origin && token && source && home, "Run this test from the Gateway integration suite");
const browser = await chromium.launch({
  executablePath: process.env.PDF_TEST_CHROMIUM || (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined),
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1320, height: 880 } });
const errors = [];
page.on("pageerror", error => errors.push(error.message));
page.setDefaultTimeout(10000);
const capture = async name => {
  if (screenshots) await page.screenshot({ path: join(screenshots, name + ".png"), animations: "disabled" });
};
try {
  const login = await page.request.post(origin + "/api/session", { data: { token } });
  assert.equal(login.status(), 200);
  const create = await page.request.post(origin + "/api/v1/acp/workspaces", { data: { name: "文献复核" } });
  assert(create.ok(), await create.text());
  const workspace = await create.json();
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "zh"));
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("nav").first().getByRole("button", { name: "设置", exact: true }).click();
  await page.locator("[data-settings-shell]").getByRole("tab", { name: /技能|Skills/i }).click();
  const sheet = page.getByTestId("acp-skill-library");
  const skillEditor = page.getByTestId("acp-skill-editor");
  const skillTab = page.locator('[role="tab"][data-context-tab-id^="acp-skill:"]').filter({ hasText: "research-notes" });
  const settingsTab = page.locator('[role="tab"][data-context-tab-id^="config:"]').first();
  const button = (name, panel = sheet) => panel.getByRole("button", { name, exact: true });
  const apply = async (name, panel = sheet) => {
    await button(name + " (1)", panel).click();
    await button("完成", panel).click();
    await panel.waitFor({ state: "hidden" });
  };
  const row = page.getByRole("table", { name: "全局技能" }).getByRole("row")
    .filter({ has: page.getByRole("button", { name: "research-notes", exact: true }) });
  const manage = row.getByRole("button", { name: "research-notes", exact: true });
  const installed = join(home, ".agents/skills/research-notes/SKILL.md");
  const manifest = join(source, "SKILL.md");
  const original = readFileSync(manifest, "utf8");
  await page.getByRole("button", { name: "添加技能" }).click();
  await sheet.getByRole("tab", { name: "本地目录" }).click();
  await sheet.getByRole("textbox", { name: "技能来源" }).fill(source);
  await button("浏览技能").click();
  await sheet.getByRole("checkbox", { name: "Codex", exact: true }).click();
  await button("预览变更 (1)").click();
  await button("安装 (1)").waitFor();
  assert(!existsSync(installed));
  await capture("skill-install");
  await apply("安装");
  assert.equal(readFileSync(installed, "utf8"), original);
  await row.getByText("1.0", { exact: true }).waitFor();
  writeFileSync(manifest, original.replace("1.0", "1.1").replace("记录主要发现。", "记录主要发现，并附上文献出处。"));
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await row.getByRole("button", { name: "查看更新" }).waitFor();
  await capture("skill-list");
  await row.getByRole("button", { name: "查看更新" }).click();
  await sheet.getByText(/并附上文献出处/).first().waitFor();
  await capture("skill-update");
  await apply("更新");
  assert.equal(readFileSync(installed, "utf8"), readFileSync(manifest, "utf8"));
  await row.getByText("1.1", { exact: true }).waitFor();
  await manage.click();
  await skillEditor.getByRole("heading", { name: "research-notes", exact: true }).waitFor();
  assert.equal(await skillTab.getAttribute("aria-selected"), "true");
  assert.equal(await sheet.count(), 0);
  await settingsTab.click();
  await manage.click();
  assert.equal(await skillTab.count(), 1, "opening the same installation focuses its existing tab");
  const management = skillEditor.getByRole("complementary", { name: "技能管理" });
  const installedEditor = skillEditor.getByTestId("monaco-text-editor");
  await installedEditor.locator(".view-lines").getByText(/并附上文献出处/).first().waitFor();
  await skillEditor.getByText("已安装 · 只读", { exact: true }).waitFor();
  const toggleSidebar = skillEditor.getByRole("button", { name: "切换技能侧栏", exact: true });
  await toggleSidebar.click();
  await management.waitFor({ state: "hidden" });
  await installedEditor.waitFor();
  await page.keyboard.press("Control+b");
  await management.waitFor();
  assert.equal(await management.getAttribute("data-sidebar-mode"), "push");
  const sidebarBox = await management.boundingBox();
  const editorBox = await skillEditor.boundingBox();
  assert(sidebarBox && editorBox && sidebarBox.height >= editorBox.height - 1, "sidebar fills the editor");
  assert.equal(sidebarBox.width, 360);
  const divider = management.getByRole("separator");
  await divider.focus();
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(() => localStorage.getItem("autonomics.acp.skillSidebar.width") === "372");
  const fileRow = (panel, path) => panel.locator(`[data-file-row="${path}"]`);
  const files = management.getByTestId("file-manager");
  await files.locator('[data-file-row="SKILL.md"][aria-selected="true"]').waitFor();
  assert.equal(await files.getAttribute("data-compact"), "true");
  assert.equal(await files.getByTestId("file-manager-upload-input").count(), 0);
  await fileRow(files, "references").getByRole("button", { name: "展开文件夹" }).click();
  await fileRow(files, "references/template.md").click();
  await installedEditor.locator(".view-lines").getByText(/主要发现/).first().waitFor();
  await skillEditor.getByText("references/template.md", { exact: true }).waitFor();
  await capture("skill-files");
  await button("打开文件管理器", management).click();
  const modal = page.getByRole("dialog").filter({ has: page.getByTestId("file-manager-toolbar") });
  await fileRow(modal, "references/template.md").waitFor();
  await modal.getByTestId("file-manager-search-toggle").click();
  await modal.getByRole("textbox").fill("skill.md");
  await fileRow(modal, "SKILL.md").click();
  await modal.waitFor({ state: "hidden" });
  await installedEditor.locator(".view-lines").getByText(/并附上文献出处/).first().waitFor();
  await button("打开文件管理器", management).click();
  await modal.getByTestId("file-manager-search-toggle").click();
  await modal.getByRole("textbox").fill("template.md");
  await fileRow(modal, "references/template.md").click();
  await modal.waitFor({ state: "hidden" });
  await installedEditor.locator(".view-lines").getByText(/研究问题/).first().waitFor();
  await files.getByRole("tree").focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await installedEditor.locator(".view-lines").getByText(/并附上文献出处/).first().waitFor();
  const versions = management.getByRole("tab", { name: "版本", exact: true });
  await versions.click();
  await management.getByRole("button", { name: "检查更新", exact: true }).waitFor();
  assert.equal(await versions.getAttribute("aria-selected"), "true");
  await capture("skill-inspect");
  await button("预览回退到 1.0", skillEditor).click();
  await apply("回退", skillEditor);
  assert.equal(readFileSync(installed, "utf8"), original);
  await row.getByText("1.0", { exact: true }).waitFor();
  const collections = page.getByTestId("acp-skill-collections");
  const studio = page.getByTestId("acp-skill-studio");
  const click = (panel, name) => panel.getByRole("button", { name, exact: true }).click();
  const download = async (panel, name) => {
    const [item] = await Promise.all([page.waitForEvent("download"), click(panel, name)]);
    return { name: item.suggestedFilename(), buffer: readFileSync(await item.path()) };
  };

  // Each export snapshots the selected contents, independently of the collection.
  await row.getByRole("checkbox", { name: "选择 research-notes" }).click();
  await click(page, "保存或导出");
  const lock = await download(collections, "导出锁定清单");
  assert.equal(lock.name, "autonomics-skills.lock.json");
  const exported = JSON.parse(lock.buffer);
  assert.equal(exported.skills[0].name, "research-notes");
  assert(!lock.buffer.toString().includes(home));
  const bundle = await download(collections, "导出离线包");
  assert.equal(bundle.buffer.subarray(0, 2).toString(), "PK");
  await collections.getByRole("textbox", { name: "集合名称" }).fill("复核工具");
  await click(collections, "保存集合");
  await collections.getByText("复核工具", { exact: true }).waitFor();
  await capture("skill-collection");
  await click(collections, "项目锁定");
  await collections.getByRole("combobox", { name: "选择本地工作区" }).selectOption(workspace.id);
  await collections.getByText("· 缺失", { exact: true }).waitFor();
  const projectLock = join(workspace.root_path, lock.name);
  const projectSkill = join(workspace.root_path, ".agents/skills/research-notes/SKILL.md");
  assert(!existsSync(projectLock) && !existsSync(projectSkill));
  await click(collections, "写入项目清单");
  await page.getByText(/已在项目根目录保存/).first().waitFor();
  assert.deepEqual(JSON.parse(readFileSync(projectLock, "utf8")), exported);
  await collections.locator("input[type=file]").setInputFiles({ ...bundle, mimeType: "application/zip" });
  await collections.getByRole("combobox", { name: "锁定来源" }).locator("option:checked").filter({ hasText: bundle.name })
    .waitFor({ state: "attached" });
  await click(collections, "预览恢复");
  await collections.getByRole("button", { name: "安装 (1)" }).waitFor();
  assert(!existsSync(projectSkill));
  await capture("skill-project");
  await click(collections, "安装 (1)");
  await click(collections, "完成");
  await collections.getByText("· 已匹配", { exact: true }).waitFor();
  assert.equal(readFileSync(projectSkill, "utf8"), original);
  await page.keyboard.press("Escape");
  await collections.waitFor({ state: "hidden" });

  // A fork keeps attribution and its own files. Broken links block distribution.
  await manage.click();
  await skillEditor.getByRole("tab", { name: "文件", exact: true }).click();
  await button("派生草稿", skillEditor).click();
  await click(studio, "创建草稿");
  await studio.getByText("校验通过").waitFor();
  const text = studio.getByTestId("monaco-text-editor");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const replaceText = async value => {
    await text.locator(".view-lines").click();
    await page.evaluate(next => navigator.clipboard.writeText(next), value);
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Control+v");
  };
  const draft = await page.request.post(origin + "/api/v1/acp/skills/studio", {
    data: { action: "open", name: "research-notes-local" },
  });
  assert(draft.ok(), await draft.text());
  const fork = (await draft.json()).content;
  assert(fork.includes("upstream-skill: research-notes"));
  const edit = fork + "\n[引用示例](references/example.md)\n";
  await replaceText(edit);
  const draftFiles = studio.getByRole("tabpanel", { name: "文件", exact: true }).getByTestId("file-manager");
  await fileRow(draftFiles, "references").dblclick();
  await fileRow(draftFiles, "references/template.md").click();
  await click(page.getByRole("dialog", { name: "放弃修改", exact: true }), "取消");
  await draftFiles.locator('[data-file-row="SKILL.md"][aria-selected="true"]').waitFor();
  await text.locator(".view-lines").getByText(/引用示例/).first().waitFor();
  const [saveRequest] = await Promise.all([
    page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/acp/skills/studio")),
    click(studio, "保存并校验"),
  ]);
  assert.equal(saveRequest.postDataJSON().content, edit);
  await studio.getByRole("status").getByText(/references\/example\.md/).first().waitFor();
  const studioTab = name => studio.getByRole("tab", { name, exact: true });
  await studioTab("安装").click();
  assert(await studio.getByRole("button", { name: "导出 ZIP" }).isDisabled());
  await studioTab("文件").click();
  await click(studio, "新建文件");
  await studio.getByRole("textbox", { name: "文件相对路径" }).fill("references/example.md");
  await replaceText("请记录研究问题和证据来源。");
  await click(studio, "保存并校验");
  await studio.getByText("校验通过").waitFor();
  await draftFiles.locator('[data-file-row="references/example.md"][aria-selected="true"]').waitFor();
  assert((await draftFiles.getByTestId("file-manager-scroll").boundingBox()).height > 350, "draft browser fills the available space");
  await capture("skill-draft-files");
  await fileRow(draftFiles, "SKILL.md").click();
  await text.locator(".view-lines").getByText(/引用示例/).first().waitFor();
  await fileRow(draftFiles, "references/example.md").click();
  await text.locator(".view-lines").getByText(/请记录研究问题和证据来源/).first().waitFor();
  await studioTab("安装").click();
  await studio.getByText(/^核对文件/).click();
  await capture("skill-studio");
  const archive = await download(studio, "导出 ZIP");
  assert.equal(archive.name, "research-notes-local.zip");
  assert.equal(archive.buffer.subarray(0, 2).toString(), "PK");
  await click(studio, "添加到技能库");
  await button("预览变更 (1)", skillEditor).click();
  await button("安装 (1)", skillEditor).click();
  await button("完成", skillEditor).click();
  await skillEditor.getByRole("heading", { name: "research-notes", exact: true }).waitFor();
  assert.equal(readFileSync(join(home, ".agents/skills/research-notes-local/references/example.md"), "utf8"), "请记录研究问题和证据来源。");
  assert.equal(readFileSync(installed, "utf8"), original);
  await settingsTab.click();
  await manage.click();
  await skillEditor.getByRole("tab", { name: "安装", exact: true }).click();
  await button("卸载", skillEditor).click();
  await apply("卸载", skillEditor);
  await row.waitFor({ state: "hidden" });
  assert(!existsSync(installed));
  assert.equal(readFileSync(projectSkill, "utf8"), original);
  assert(existsSync(manifest));

  // An exported template also installs through the ordinary archive entry point.
  await click(page, "创作技能");
  await studio.getByRole("textbox", { name: "技能名称" }).fill("review-template");
  await studio.getByRole("textbox", { name: "技能用途与使用场景" }).fill("根据文献制作复核表。");
  await click(studio, "创建草稿");
  await studio.getByText("校验通过").waitFor();
  const template = await download(studio, "导出 ZIP");
  const path = join(source, "..", "review-template.zip");
  writeFileSync(path, template.buffer);
  await click(studio, "删除草稿");
  await click(page.getByRole("dialog", { name: "删除草稿", exact: true }), "删除草稿");
  await studio.getByRole("textbox", { name: "技能名称" }).waitFor();
  await page.keyboard.press("Escape");
  await studio.waitFor({ state: "hidden" });
  await click(page, "添加技能");
  await sheet.getByRole("tab", { name: /压缩包/ }).click();
  await sheet.getByRole("textbox", { name: "技能来源" }).fill(path);
  await button("浏览技能").click();
  await button("预览变更 (1)").click();
  await apply("安装");
  const shared = readFileSync(join(home, ".agents/skills/review-template/SKILL.md"), "utf8");
  assert(shared.includes("根据文献制作复核表。"));
  assert.deepEqual(errors, []);
} catch (error) {
  console.error((await page.locator("body").innerText()).slice(-1600));
  throw error;
} finally {
  await browser.close();
}
