// Synthetic cross-channel ingestion, recovery and guarded collection updates.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, rename, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const scratch = await mkdtemp(join(tmpdir(), "bib-daily-"));
import { createServer } from "node:http";
import { inboxRequest } from "../../bib-connector/client.js";
const rss = createServer((_, res) =>
  res.end(
    '<rss version="2.0"><channel><item><guid>test1</guid><title>Fixture</title><link>https://doi.org/10.1000/daily</link></item></channel></rss>',
  ),
);
const host = spawn(
  "../../target/debug/examples/bibliography_management_native",
  [],
  {
    env: { ...process.env, TMPDIR: scratch },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let output = "";
host.stdout.on("data", (value) => (output += value));
host.stderr.on("data", (value) => (output += value));
try {
  for (let n = 0; !/BIB_MANAGEMENT_ADDR=([^\s]+)/.test(output); n++) {
    if (host.exitCode !== null || n > 1200)
      throw new Error(output || "Integration host did not start");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const origin = "http://" + output.match(/BIB_MANAGEMENT_ADDR=([^\s]+)/)[1];
  const request = async (method, path, body, options) => {
    const headers = body ? { "Content-Type": "application/json" } : {};
    if (options?.migration) headers["x-zotero-migration"] = options.migration;
    const response = await fetch(origin + "/api/v1" + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${response.status}: ${result.error}`);
    return result;
  };
  const post = (path, body) => request("POST", "/bib/" + path, body);
  const get = (path) => request("GET", "/bib/" + path);
  const doi = "10.1000/daily";
  const captured = inboxRequest(
    { source_url: "https://example.test/fixture", title: "Fixture", doi },
    null,
  );
  const { article } = await post("inbox", captured);
  const id = article.id;
  for (const channel of ["identifier", "pdf", "connector"]) {
    for (let i = 0; i < 2; i++)
      assert.equal(
        (await post("inbox", { ...captured, channel })).article.id,
        id,
      );
  }
  assert.equal((await post("inbox", { kind: "doi", value: doi })).local, true);
  assert.deepEqual(
    (await post("inbox", { kind: "doi", value: "10.1000/no" })).failed_sources,
    [],
  );
  assert.deepEqual(
    (
      await post("inbox", {
        kind: "doi",
        value: "10.1000/no",
        sources: ["fixture-offline"],
      })
    ).failed_sources,
    ["fixture-offline"],
  );
  rss.listen(0, "127.0.0.1");
  await once(rss, "listening");
  const { feed } = await post("rss/feeds", {
    name: "fixture",
    url: "http://127.0.0.1:" + rss.address().port,
    enabled: false,
    interval_seconds: 3600,
    max_items_per_feed: 50,
  });
  for (const n of [1, 0])
    assert.equal((await post("rss/feeds/" + feed.id)).outcome.new_items, n);
  const { items } = await get("rss/items");
  assert.equal(items.length, 1);
  assert.equal((await post("rss/items/" + items[0].id, {})).article_id, id);
  assert.equal((await get("articles")).total, 1);
  const provenance = await get("articles/" + id + "/discovery-provenance");
  assert.deepEqual(
    provenance.entries.map((e) => e.provenance.selected.source).sort(),
    ["connector", "identifier", "pdf", "rss"],
  );
  const { collection } = await post("collections", { name: "test" });
  const member = (body = {}) =>
    post("collections/membership", { collection: collection.id, id, ...body });
  const before = await member();
  const added = await member({ expected: before.revision, value: true });
  assert.ok(added.value);
  await assert.rejects(
    member({ expected: before.revision, value: false }),
    /409/,
  );
  const removed = await member({ expected: added.revision, value: false });
  assert.equal(removed.value, false);
  assert.deepEqual(
    (await member({ expected: removed.revision, value: added.value })).value,
    added.value,
  );
  const upload = async (id, text) => {
    const form = new FormData();
    form.append("file", new Blob([text], { type: "text/plain" }), "same.txt");
    const response = await fetch(
      origin + "/api/v1/bib/articles/" + id + "/attachments",
      { method: "POST", body: form },
    );
    assert.ok(response.ok, await response.clone().text());
    return (await response.json()).attachment;
  };
  const second = (
    await post("articles/manual", {
      ...captured.article,
      identifiers: [],
      title: "Other",
    })
  ).article.id;
  const a = await upload(id, "Version one");
  for (let n = 0; ; n++) {
    const result = await post("search/v2", { query: "version" });
    if (result.total === 1) break;
    if (n >= 100) throw Error(JSON.stringify(result).slice(0,500));
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  console.log("PASS · attachment-only term found via library search");
  const b = await upload(second, "Version one");
  const c = await upload(id, "Version two");
  assert.notEqual(a.key, c.key);
  const scan = () => post("maintenance/attachments", { scan: true });
  const inventory = await scan();
  assert.equal(inventory.files.length, 3);
  assert.equal(
    inventory.files.filter((f) => f.hash === a.storage_hash).length,
    2,
  );
  await post("maintenance/attachments", { id, key: a.key, title: "Retitled" });
  assert.equal(
    (await scan()).files.find((f) => f.key === a.key).title,
    "Retitled",
  );
  const library = (await readdir(scratch, { recursive: true })).find(path => path.endsWith("/literature"));
  assert.ok(library, "the temporary host must own its own literature directory");
  const root = join(scratch, library);
  const original = (await readdir(root, { recursive: true })).find(
    (path) => path.endsWith("same.txt") && path.includes(c.key),
  );
  await rename(join(root, original), join(root, "moved.txt"));
  await writeFile(join(root, "orphan.txt"), "unrelated bytes");
  const lost = await scan();
  assert.ok(lost.orphans.includes("orphan.txt"));
  assert.ok(lost.files.find((f) => f.key === c.key).missing);
  await post("maintenance/attachments", { scan: true, id, key: c.key });
  assert.ok((await scan()).orphans.includes("orphan.txt"));
  await request("DELETE", "/bib/articles/" + id + "/attachments/" + a.key);
  const raw = async (id, key) =>
    (
      await fetch(
        origin + "/api/v1/bib/articles/" + id + "/attachments/" + key + "/raw",
      )
    ).text();
  assert.equal(await raw(second, b.key), "Version one");
  assert.equal(await raw(id, c.key), "Version two");
  console.log(
    "PASS · four channels, idempotence, provenance, conflict, undo, duplicate bytes, versions and rename",
  );
} finally {
  rss.close();
  host.kill();
  if (host.exitCode === null && host.signalCode === null)
    await once(host, "exit");
  await rm(scratch, { recursive: true, force: true });
}
