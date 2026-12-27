// Exercise the browser wizard against a real REST host with an isolated state directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:1458";
const app = spawn(process.execPath, [
  "node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", "1458", "--strictPort",
], { stdio: ["ignore", "pipe", "pipe"] });
const host = spawn("../../target/debug/examples/bibliography_management_native", [], {
  stdio: ["ignore", "pipe", "pipe"],
});

async function waitFor(child, pattern) {
  let logs = "";
  const collect = (chunk) => { logs += chunk; };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  for (let attempt = 0; attempt < 1200; attempt++) {
    const match = logs.match(pattern);
    if (match) return match[1];
    if (child.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(logs || "Test server did not start");
}

let browser;
try {
  const [address] = await Promise.all([waitFor(host, /BIB_MANAGEMENT_ADDR=([^\s]+)/), waitFor(app, /127\.0\.0\.1:1458/)]);
  const api = `http://${address}/api/v1/bib`;
  const seed = async (id, title) => {
    const response = await fetch(`${api}/articles`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, title }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).article.id;
  };
  const id = await seed("fixture-one", "Synthetic study");
  const attachment = new FormData();
  attachment.append("file", new File(["synthetic original bytes"], "sample.bin"));
  const uploaded = await fetch(`${api}/articles/${id}/attachments`, { method: "POST", body: attachment });
  assert.equal(uploaded.status, 201);

  browser = await chromium.launch({
    executablePath: [process.env.PDF_TEST_CHROMIUM, "/usr/bin/chromium", "/opt/google/chrome/chrome"]
      .filter(Boolean).find(existsSync),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage();
  await page.route(`${origin}/`, route => route.fulfill({ contentType: "text/html", body: "<html><body></body></html>" }));
  await page.route("**/api/v1/bib/**", async route => {
    const target = new URL(route.request().url());
    target.host = address;
    const response = await route.fetch({ url: target.toString() });
    await route.fulfill({ response });
  });
  await page.goto(origin);
  await page.evaluate(async () => {
    await import("/src/app.css");
    const { default: refresh } = await import("/@react-refresh");
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { mountMaintenance } = await import("/tests/bibliography-maintenance-mount.tsx");
    mountMaintenance(document.body);
  });

  const dialog = page.getByRole("dialog", { name: "Back up or restore library" });
  assert.equal(await dialog.getByRole("button", { name: "Restore to a new directory" }).count(), 0);
  const created = page.waitForResponse(res => res.url().endsWith("/maintenance/snapshots") && res.request().method() === "POST");
  await dialog.getByRole("button", { name: "Create backup" }).click();
  const backupResponse = await created;
  assert.equal(backupResponse.status(), 200, await backupResponse.text());
  const backup = await backupResponse.json();
  assert.equal(backup.articles, 1);
  const manifest = JSON.parse(await readFile(join(backup.directory, "manifest.json"), "utf8"));
  const original = Object.keys(manifest.files).find(path => path.endsWith("sample.bin"));
  assert.ok(original);
  await seed("fixture-new", "Added after backup");

  await dialog.getByRole("button", { name: "Verify backup" }).click();
  await dialog.getByText("Backup verified.", { exact: true }).waitFor();
  const response = page.waitForResponse(res => res.url().endsWith("/restore"));
  await dialog.getByRole("button", { name: "Restore to a new directory" }).click();
  const restored = await (await response).json();
  await dialog.getByText("Restored successfully.", { exact: true }).waitFor();
  assert.notEqual(restored.directory, backup.directory);
  assert.equal(restored.articles, 1);
  assert.equal(await readFile(join(restored.directory, original), "utf8"), "synthetic original bytes");
  const live = await (await fetch(`${api}/articles`)).json();
  assert.equal(live.total, 2);

  // A later verify must detect a damaged payload. No second destination is published.
  await dialog.getByRole("button", { name: "Create backup" }).click();
  await dialog.getByRole("button", { name: "Verify backup" }).waitFor();
  const list = await (await fetch(`${api}/maintenance/snapshots`)).json();
  const newer = list.snapshots.find(item => item.id !== backup.id);
  await writeFile(join(newer.directory, original), "damaged");
  await dialog.getByRole("button", { name: "Verify backup" }).click();
  await dialog.getByRole("alert").filter({ hasText: "differ from the manifest" }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Restore to a new directory" }).count(), 0);
  assert.equal((await readdir(join(restored.directory, ".."))).length, 1);
  console.log("PASS online backup, verified wizard, isolated restore, concurrent live changes and corruption rejection");
} finally {
  await browser?.close();
  await Promise.all([host, app].map(async (child) => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  }));
}
