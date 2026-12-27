import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
const dir = mkdtempSync(join(tmpdir(), "replica-"));
const root = join(dir, "state");
let proc, base;
async function start(path) {
  proc = spawn("../../target/debug/examples/bibliography_management_native", {
    env: { ...process.env, BIB_TEST_FIXTURE_DIR: path },
  });
  proc.stderr.pipe(process.stderr);
  const [chunk] = await once(proc.stdout, "data");
  base =
    "http://" +
    chunk.toString().match(/BIB_MANAGEMENT_ADDR=(\S+)/)[1] +
    "/api/v1/replica";
}
async function stop() {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    proc.kill();
    await once(proc, "exit");
  }
}
async function request(key, body, error) {
  const r = await fetch(base + (key ? "" : "/admin"), {
    method: "POST",
    headers: { "content-type": "application/json", "x-library-key": key || "" },
    body: JSON.stringify({ protocol: 1, ...body }),
  });
  const value = await r.json();
  assert.equal(
    value.error,
    error,
    body.op + " " + JSON.stringify(value).slice(0, 160),
  );
  return value;
}
function device(key, name) {
  let seq = 0,
    epoch = "",
    cursor = 0,
    records = {};
  const call = (op, data = {}, err) =>
    request(key, { op, device: name, epoch, ...data }, err);
  const pull = async (reset = false) => {
    const p = await call("pull", { cursor, epoch: reset ? "" : epoch });
    records = p.snapshot ? p.records : { ...records, ...p.records };
    epoch = p.epoch;
    seq = p.serial;
    cursor = p.cursor;
    await call("ack", { cursor });
    return p;
  };
  const change = (object, patch, extra = {}) => ({
    id: randomUUID(),
    serial: seq + 1,
    base: records[object]?.version || 0,
    object,
    patch,
    ...extra,
  });
  const send = async (op, err) => {
    const r = await call("push", op, err);
    if (!err) seq = op.serial;
    return r;
  };
  return {
    call,
    pull,
    change,
    send,
    get records() {
      return records;
    },
  };
}
try {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(root);
  writeFileSync(join(root, ".synthetic-fixture"), "");
  await start(root);
  const owner = await request(null, { op: "create", name: "synthetic" });
  const a = device(owner.key, "laptop"),
    b = device(owner.key, "phone");
  await a.pull();
  const first = a.change("paper", { title: "Original", tags: ["bio"] });
  await a.send({ ...first, serial: 2 }, "order");
  await a.send(first);
  await stop();
  await start(root);
  assert.equal((await a.send(first)).duplicate, true);
  await a.send({ ...first, patch: { title: "overwritten" } }, "reused");
  await a.pull();
  await b.pull();
  await a.send(a.change("paper", { title: "Changed" }));
  await b.send(b.change("paper", { tags: ["lab"] }));
  await a.pull();
  await b.pull();
  assert.deepEqual(a.records, b.records);
  assert.deepEqual(a.records.paper.values, { title: "Changed", tags: ["lab"] });
  await a.send(a.change("paper", { title: "A" }));
  await b.send(b.change("paper", { title: "B" }));
  await b.pull();
  let conflict = Object.keys(b.records.paper.conflicts)[0];
  assert.ok(conflict);
  await b.send(b.change("paper", {}, { resolve: conflict, useIncoming: true }));
  await a.pull();
  await b.pull();
  assert.equal(a.records.paper.values.title, "B");
  await a.send(a.change("paper", {}, { deleted: true }));
  await b.send(
    b.change("paper", { "annotation:owner/1": { text: "retained" } }),
  );
  await a.pull();
  assert.ok(a.records.paper.deleted);
  conflict = Object.keys(a.records.paper.conflicts)[0];
  await a.send(a.change("paper", {}, { resolve: conflict, useIncoming: true }));
  await a.pull();
  await b.pull();
  assert.deepEqual(a.records, b.records);
  assert.equal(a.records.paper.values["annotation:owner/1"].text, "retained");
  await a.send(a.change("paper", { "position:owner/laptop": { page: 17 } }));
  await b.send(b.change("paper", { "position:owner/phone": { page: 20 } }));
  await a.pull();
  await b.pull();
  assert.deepEqual(a.records, b.records);
  assert.equal((await b.call("pull", { cursor: 0 })).snapshot, true);
  await b.pull(true);
  await b.call(
    "push",
    { ...b.change("paper", { title: "bad" }), protocol: 0 },
    "readonly",
  );
  console.log(
    "PASS personal, restart, replay, snapshot, conflicts and recovery",
  );
  const file = Buffer.alloc(320000, 76),
    hash = createHash("sha256").update(file).digest("hex");
  const obj = { object: "paper", hash };
  for (const part of [1, 0]) {
    await a.call("stage", {
      ...obj,
      part,
      data: file
        .subarray(part * 262144, (part + 1) * 262144)
        .toString("base64"),
    });
    if (part)
      await a.call(
        "attach",
        { ...obj, base: a.records.paper.version, kind: "pdf" },
        "incomplete",
      );
  }
  await a.call("attach", {
    ...obj,
    base: a.records.paper.version,
    kind: "pdf",
  });
  const bytes = [];
  for (const part of [0, 1])
    bytes.push(
      Buffer.from((await b.call("chunk", { ...obj, part })).data, "base64"),
    );
  assert.deepEqual(Buffer.concat(bytes), file);
  const invite = async (role, user, options = {}) => {
    const reply = await a.call("invite", { role, user, ...options });
    const dev = device(reply.key, user);
    await dev.pull();
    return { ...dev, key: reply.key };
  };
  const admin = await invite("Admin", "admin"),
    editor = await invite("Editor", "editor", { files: true }),
    reader = await invite("Reader", "reader"),
    reviewer = await invite("Reviewer", "reviewer");
  await admin.call("role", { user: "admin", role: "Owner" }, "denied");
  await admin.call("revoke", { user: "owner" }, "denied");
  await a.call("leave", {}, "transfer_first");
  await reader.call("chunk", obj, "denied");
  await reader.call("export", {}, "denied");
  await reader.send(reader.change("paper", { title: "bad" }), "denied");
  await reviewer.send(
    reviewer.change("paper", {
      "annotation:reviewer/2": { kind: "comment", text: "ok" },
    }),
  );
  await reviewer.send(reviewer.change("paper", { title: "bad" }), "denied");
  await editor.call("revoke", { user: "reader" }, "denied");
  const agent = await invite("Agent", "agent", {
    scope: "paper",
    grants: ["read", "search"],
  });
  await agent.call(
    "begin",
    { object: "paper", permission: "external" },
    "denied",
  );
  await agent.call("search", { object: "other" }, "denied");
  await agent.send(agent.change("paper", { title: "bad" }), "denied");
  await a.pull();
  const q = { query: "synthetic question" };
  const source = "annotation:owner/q";
  await a.send(
    a.change("paper", {
      abstract: "restricted abstract",
      [source]: {
        quote: "Synthetic question · n=23",
        hash,
        page: 1,
        anchor: "page-1",
        kind: "comment",
      },
    }),
  );
  const analyst = await invite("Agent", "analyst", {
    scope: "paper",
    grants: ["read", "files", "search", "edit"],
  });
  await analyst.call(
    "begin",
    { object: "paper", permission: "external" },
    "denied",
  );
  const { hits } = await analyst.call("research", q);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].hash, hash);
  assert.deepEqual((await a.call("research", q)).hits, hits);
  for (const low of [reader, agent]) {
    assert.deepEqual(await low.call("research", q, "denied"), {
      error: "denied",
    });
    assert.doesNotMatch(
      JSON.stringify(await low.pull(true)),
      /restricted abstract|Synthetic question|annotation:owner|researchReview/,
    );
  }
  await analyst.call("research", { ...q, object: "other" }, "denied");
  await analyst.send(analyst.change("paper", { summary: "unsafe" }), "denied");
  const { proposal, change } = await analyst.call("propose", {
    object: "paper",
    base: hits[0].version,
    source,
    text: "Proposed summary",
  });
  assert.equal(change.before, null);
  assert.equal(change.after.agent, "analyst");
  assert.ok(!(await a.call("research", q)).hits[0].review);
  const review = { proposal, object: "paper" };
  await editor.call("applyReview", review, "denied");
  assert.equal(
    (await a.call("reviews")).reviews[proposal].quote,
    hits[0].quote,
  );
  await a.call("applyReview", review);
  assert.equal(
    (await a.call("research", q)).hits[0].review.text,
    "Proposed summary",
  );
  assert.doesNotMatch(
    JSON.stringify(await reader.pull(true)),
    /Proposed summary|researchReview/,
  );
  await a.call("undoReview", review);
  assert.equal((await a.call("research", q)).hits[0].review, null);
  await analyst.call(
    "propose",
    { object: "paper", base: hits[0].version, source, text: "Late" },
    "changed",
  );
  console.log(
    "PASS scoped evidence, denied external request, proposal, apply, undo, stale version",
  );
  const updated = (await a.call("research", q)).hits[0];
  const next = await analyst.call("propose", {
    object: "paper",
    base: updated.version,
    source,
    text: "Stale claim",
  });
  await a.call("applyReview", { object: "paper", proposal: next.proposal });
  await a.pull();
  await a.send(
    a.change("paper", {
      [source]: {
        ...a.records.paper.values[source],
        quote: "Synthetic question · revised",
      },
    }),
  );
  assert.equal((await a.call("research", q)).hits[0].review, null);
  await a.pull();
  assert.equal(a.records.paper.values.researchReview, undefined);
  const target = await request(null, { op: "create", name: "other" });
  await reader.call(
    "copy",
    { object: "paper", destination: target.key },
    "denied",
  );
  await editor.call("copy", { object: "paper", destination: target.key });
  const copied = (await device(target.key, "x").pull()).records.paper;
  assert.equal(copied.values.title, "B");
  assert.equal(copied.values.file, undefined);
  assert.deepEqual(await request(target.key, { op: "research", ...q }), {
    hits: [],
  });
  const job = await editor.call("begin", {
    object: "paper",
    permission: "export",
  });
  await a.call("role", { user: "editor", role: "Reader" });
  await editor.call(
    "commit",
    { ...job, object: "paper", permission: "export" },
    "denied",
  );
  await a.call("revoke", { user: "editor" });
  await editor.send(editor.change("paper", { title: "bad" }), "denied");
  await a.call("freeze", { frozen: true });
  await reader.call("pull", {}, "frozen");
  await a.call("freeze", { frozen: false });
  const external = await invite("Agent", "delegated", {
    scope: "paper",
    grants: ["read", "external"],
  });
  const task = await external.call("begin", {
    object: "paper",
    permission: "external",
  });
  await a.call("transfer", { user: "admin" });
  await external.call(
    "commit",
    { ...task, object: "paper", permission: "external" },
    "denied",
  );
  await admin.call("transfer", { user: "owner" });
  await external.call("leave");
  await external.call("pull", {}, "denied");
  const log = (await a.call("audit")).entries;
  assert.ok(log.some((e) => e.result === "denied"));
  assert.ok(!JSON.stringify(log).includes("retained"));
  console.log(
    "PASS attachment, six roles, delegation, copy, audit, revoke and freeze",
  );
  if (process.argv.includes("--ui")) {
    const { exercise } = await import("./replica-browser.mjs");
    await exercise(base, owner.key, request);
    const { publish } = await import("./replica-publish.mjs");
    await publish(base, dir, request);
  }
  await a.pull();
  await b.pull();
  assert.deepEqual(a.records, b.records);
  assert.deepEqual(a.records.paper.conflicts, {});
  const path = base.replace("/replica", "/bib/maintenance/snapshots");
  const snapshot = await (await fetch(path, { method: "POST" })).json();
  assert.ok(snapshot.manifest_sha256, JSON.stringify(snapshot));
  const restored = await (
    await fetch(path + "/" + snapshot.id + "/restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest_sha256: snapshot.manifest_sha256 }),
    })
  ).json();
  assert.ok(restored.directory.startsWith(dir));
  await stop();
  writeFileSync(join(restored.directory, ".synthetic-fixture"), "");
  await start(restored.directory);
  await a.call("pull", {}, "repair");
  const rekey = await request(null, { op: "recover", library: owner.library });
  await a.call("pull", {}, "denied");
  const recovered = device(rekey.key, "new");
  assert.deepEqual((await recovered.pull()).records, a.records);
  const saved = a.records.paper.values.file;
  const checksum = createHash("sha256");
  for (let part = 0; part < saved.parts; part++) {
    const data = await recovered.call("chunk", {
      object: "paper",
      hash: saved.hash,
      part,
    });
    checksum.update(Buffer.from(data.data, "base64"));
  }
  assert.equal(checksum.digest("hex"), saved.hash);
  console.log("PASS isolated restore requires re-pairing");
} finally {
  await stop();
  rmSync(dir, { recursive: true, force: true });
}
