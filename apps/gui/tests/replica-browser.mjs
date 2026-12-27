import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { zipSync, strToU8 } from "fflate";
import { PDFDocument } from "pdf-lib";
import assert from "node:assert/strict";
export async function exercise(base, owner, api) {
  const requested = [];
  let fault = "interrupt";
  const server = createServer(async (req, res) => {
    if (req.url === "/api/v1/replica") {
      let body = "";
      for await (const c of req) body += c;
      const op = JSON.parse(body);
      if (op.op === "chunk") {
        requested.push(op.part);
        if (fault === "interrupt" && op.part === 1) {
          fault = "";
          res.writeHead(503);
          res.end('{"error":"interrupted"}');
          return;
        }
      }
      const reply = await fetch(base, {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/json",
          "x-library-key": req.headers["x-library-key"],
        },
      });
      const result = await reply.json();
      if (op.op === "chunk" && fault === "corrupt") {
        fault = "";
        result.data = "AAAA" + result.data.slice(4);
      }
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }
    const file = req.url.split("/").at(-1);
    if (
      ![
        "index.html",
        "worker.js",
        "mobile.js",
        "mobile.css",
        "pdf.worker.min.mjs",
      ].includes(file)
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": file.endsWith("html")
        ? "text/html; charset=utf-8"
        : file.endsWith("css")
          ? "text/css"
          : "text/javascript",
    });
    res.end(readFileSync("public/assets/replica/" + file));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin =
    "http://127.0.0.1:" + server.address().port + "/assets/replica/index.html";
  const browser = await chromium.launch({
    executablePath: process.env.PDF_TEST_CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 824 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const button = (name, p = page) =>
    p.getByRole("button", { name, exact: true });
  const click = async (name, p = page) => button(name, p).click();
  const ready = async (p = page) =>
    p.locator("fieldset:not([disabled])").waitFor();
  const login = async (key, p = page) => {
    await p.getByLabel("成员密钥").fill(key);
    await click("打开副本", p);
    await ready(p);
  };
  const upload = async (name, buffer) => {
    await page.getByText("整理与共享").click();
    await page
      .locator("input[type=file]")
      .setInputFiles({ name, mimeType: "application/octet-stream", buffer });
    await ready();
    await page.getByText("整理与共享").click();
    await page
      .getByText(new RegExp(name.split(".")[1].toUpperCase() + "$"))
      .waitFor();
  };
  const html = Buffer.from(
    "<p>Offline snapshot</p><script>throw Error('must not run')</script>" +
      " ".repeat(270000),
  );
  const book = Buffer.from(
    zipSync({
      "META-INF/container.xml": strToU8(
        '<container><rootfile full-path="OEBPS/book.opf"/></container>',
      ),
      "OEBPS/book.opf": strToU8(
        '<package><manifest><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
      ),
      "OEBPS/a.xhtml": strToU8("<p>First chapter</p>"),
      "OEBPS/b.xhtml": strToU8("<p>Second chapter</p>"),
    }),
  );
  try {
    await page.goto(origin);
    await login(owner);
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await upload("test.html", html);
    await click("下载并阅读");
    await page.getByText("Error: interrupted").waitFor();
    await click("下载并阅读");
    await page.getByText("Offline snapshot").waitFor();
    assert.deepEqual(requested, [0, 1, 1]);
    await click("返回列表");
    await click("移除缓存");
    fault = "corrupt";
    await click("下载并阅读");
    await page.getByText(/校验失败/).waitFor();
    await page.evaluate(() => {
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (data, key) {
        if (typeof key === "string" && key.endsWith(":0")) {
          IDBObjectStore.prototype.put = original;
          throw new DOMException("quota", "QuotaExceededError");
        }
        return original.apply(this, arguments);
      };
    });
    await click("下载并阅读");
    await page.getByText(/空间不足/).waitFor();
    await click("下载并阅读");
    await page.getByText("Offline snapshot").waitFor();
    await context.setOffline(true);
    await click("摘录本页前 1200 字");
    await page.locator("blockquote").waitFor();
    await page.getByPlaceholder("评论").fill("offline");
    await click("保存批注");
    await click("返回列表");
    await click("收藏条目");
    await click("暂停同步");
    await click("锁定并切换账号");
    await page.reload();
    await login(owner);
    await click("下载并阅读");
    await page.getByText(/回到 1 · offline/).click();
    await click("返回列表");
    const pending = page.waitForEvent("download");
    await click("导出待发");
    assert.ok(
      JSON.parse(readFileSync(await (await pending).path())).operations
        .length >= 3,
    );
    await context.setOffline(false);
    await click("继续同步");
    await click("同步");
    await page.getByText(/待发 0/).waitFor();
    await page.getByText("共享证据与复核").click();
    await page.getByPlaceholder("在授权摘录中查找").fill("snapshot");
    await click("查找证据");
    await page
      .locator("blockquote")
      .filter({ hasText: "Offline snapshot" })
      .waitFor();
    await page.getByText("共享证据与复核").click();
    await page.getByText("缓存与恢复").click();
    await click("从快照重建");
    await ready();
    await upload("test.epub", book);
    await click("下载并阅读");
    await page.getByText("First chapter").waitFor();
    await context.setOffline(true);
    await click("下一页");
    await page.getByText("Second chapter").waitFor();
    await page.getByPlaceholder("评论").fill("chapter");
    await click("保存批注");
    await click("上一页");
    await page.getByText(/回到 2 · chapter/).click();
    await page.getByText("Second chapter").waitFor();
    await click("返回列表");
    await context.setOffline(false);
    await click("同步");
    await ready();
    await click("冲突");
    assert.equal(await page.locator("aside").count(), 0);
    await click("全部");
    const pdf = await PDFDocument.create();
    const paper = pdf.addPage([410, 510]);
    paper.drawText("SYNTHETIC RESEARCH NOTE", { x: 25, y: 465, size: 12 });
    paper.drawText("Offline reading and review", { x: 25, y: 405, size: 23 });
    paper.drawText("A two-device study", { x: 25, y: 375, size: 15 });
    paper.drawLine({
      start: { x: 25, y: 355 },
      end: { x: 382, y: 355 },
      thickness: 1,
    });
    paper.drawText("Results", { x: 25, y: 314, size: 16 });
    paper.drawText(
      "Two devices retained their reading positions.\nAn offline annotation was synchronized on return.\nThe source file did not change.",
      { x: 25, y: 286, size: 14, lineHeight: 22 },
    );
    await upload("test.pdf", Buffer.from(await pdf.save()));
    await click("下载并阅读");
    await page.waitForFunction(
      () => document.querySelector("canvas")?.width === 1280,
    );
    await context.setOffline(true);
    await click("手写");
    const box = await page.locator("svg").boundingBox();
    await page.mouse.move(box.x + 18, box.y + 91);
    await page.mouse.down();
    await page.mouse.move(box.x + 254, box.y + 92, { steps: 8 });
    await page.mouse.up();
    await click("保存批注");
    await page.getByText(/回到 1 · 手写/).click();
    if (process.env.REPLICA_SCREENSHOT)
      await page.screenshot({
        path: process.env.REPLICA_SCREENSHOT,
        fullPage: true,
      });
    await click("返回列表");
    await context.setOffline(false);
    await click("同步");
    await ready();
    const second = await browser.newPage();
    second.setDefaultTimeout(6000);
    await second.goto(origin);
    await login(owner, second);
    await click("下载并阅读", second);
    await second.getByText(/回到 1 · 手写/).click();
    assert.ok(
      (await second.locator("polyline").first().getAttribute("points")).length >
        5,
    );
    await second.getByText(/回到 2 · chapter/).click();
    await second.getByText(/锚点已变化/).waitFor();
    const member = await api(owner, {
      op: "invite",
      user: "offline",
      role: "Reviewer",
      files: true,
    });
    await click("锁定并切换账号");
    await login(member.key);
    await click("暂停同步");
    await context.setOffline(true);
    await api(owner, {
      op: "role",
      user: "offline",
      role: "Reader",
      files: false,
    });
    await context.setOffline(false);
    await page.getByText(/offline · Reader/).waitFor();
    await ready();
    assert.equal(await page.getByText("共享证据与复核").count(), 0);
    assert.equal(await button("下载并阅读").count(), 0);
    await api(owner, {
      op: "role",
      user: "offline",
      role: "Reviewer",
      files: true,
    });
    await click("继续同步");
    await click("同步");
    await ready();
    await click("收藏");
    assert.equal(await button("下载并阅读").count(), 0);
    await click("全部");
    await context.setOffline(true);
    await click("收藏条目");
    await api(owner, { op: "revoke", user: "offline" });
    await context.setOffline(false);
    await page.getByText("副本已锁定").waitFor();
    await page.getByText(/待发 1/).waitFor();
    assert.equal(await button("下载并阅读").count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      "PASS mobile service worker, offline restart, quota, resume, checksum, HTML/EPUB/PDF, ink, account lock",
    );
  } catch (e) {
    console.error(
      errors,
      (await page.locator("body").innerText()).slice(0, 550),
    );
    throw e;
  } finally {
    await browser.close();
    server.close();
  }
}
