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
  await page.addInitScript(() => localStorage.setItem("autonomics.lang", "zh"));
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("nav").first().getByRole("button", { name: "设置", exact: true }).click();
  await page.locator("[data-settings-shell]").getByRole("tab", { name: /技能|Skills/i }).click();
  const sheet = page.getByTestId("acp-skill-library");
  const button = name => sheet.getByRole("button", { name, exact: true });
  const apply = async name => {
    await button(name + " (1)").click();
    await button("完成").click();
    await sheet.waitFor({ state: "hidden" });
  };
  const row = page.getByRole("table", { name: "全局技能" }).getByRole("row", { name: /research-notes/ });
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
  await sheet.getByText("查看文件与本地修改").click();
  await sheet.getByText("SKILL.md", { exact: true }).click();
  await sheet.getByText(/并附上文献出处/).first().waitFor();
  await capture("skill-inspect");
  await button("预览回退到 1.0").click();
  await apply("回退");
  assert.equal(readFileSync(installed, "utf8"), original);
  await row.getByText("1.0", { exact: true }).waitFor();
  await manage.click();
  await button("卸载").click();
  await apply("卸载");
  await row.waitFor({ state: "hidden" });
  assert(!existsSync(installed));
  assert(existsSync(manifest));
  assert.deepEqual(errors, []);
} catch (error) {
  console.error((await page.locator("body").innerText()).slice(-1600));
  throw error;
} finally {
  await browser.close();
}
