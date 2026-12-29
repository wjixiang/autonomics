import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRemaining, indexSpeed, recordSample, STALE_AFTER_MS } from "../src/features/embedding/index-speed.ts";

function samples(...points) {
  return points.reduce((history, [at, items, chunks]) => recordSample(history, { at, items, chunks }), []);
}

test("wiki speed uses chunks while the ETA uses remaining entries", () => {
  const history = samples([0, 100, 500], [3000, 106, 560]);
  assert.deepEqual(indexSpeed(history, 200, false), { byChunk: true, perSecond: 20, remaining: 47 });
  assert.equal(indexSpeed(history, 106, false), null);
  const updates = samples([0, 100], [4000, 102]);
  assert.deepEqual(indexSpeed(updates, 200, false), { byChunk: false, perSecond: 0.5, remaining: 196 });
});

test("a long article can advance chunks before the next batch of articles completes", () => {
  const firstBatch = samples([0, 0, 0], [2000, 0, 16]);
  assert.deepEqual(indexSpeed(firstBatch, 200, true), { byChunk: true, perSecond: 8, remaining: null });
  const partial = samples([0, 64, 624], [2000, 64, 640]);
  assert.deepEqual(indexSpeed(partial, 128, true), { byChunk: true, perSecond: 8, remaining: 80 });
  // A first batch may have started before we opened the panel.
  const batches = samples([0, 32, 624], [2000, 64, 640], [12000, 96, 720]);
  assert.equal(indexSpeed(batches.slice(0, 2), 128, true).remaining, 80);
  assert.equal(indexSpeed(batches, 128, true).remaining, 10);
});

test("old throughput expires during a stall and recent estimates stay bounded in memory", () => {
  let history = samples([0, 0, 0], [3000, 2, 60]);
  for (let at = 6000; at <= 135000; at += 3000) {
    history = recordSample(history, { at, items: 2, chunks: 60 });
    if (at === 6000) assert.equal(indexSpeed(history, 100, false).perSecond, 10);
    if (at === 33000) assert.deepEqual(indexSpeed(history, 100, false), { byChunk: true, perSecond: 0, remaining: null });
  }
  assert.equal(history.length, 41);
});

test("fast refreshes, gaps and counter resets do not yield misleading measurements", () => {
  const history = samples([0, 10, 20], [100, 11, 30]);
  assert.equal(indexSpeed(history, 100, false), null);
  for (const next of [[3000, 9, 30], [3000, 12, 19], [STALE_AFTER_MS, 12, 30]]) {
    assert.equal(indexSpeed(samples([0, 10, 20], next), 100, false), null);
  }
});

test("duration shows at most two adjacent localized units", () => {
  assert.equal(formatRemaining(0.1, "zh"), "1秒");
  assert.equal(formatRemaining(61, "zh"), "1分钟 1秒");
  assert.equal(formatRemaining(3601, "zh"), "1小时");
  assert.equal(formatRemaining(90065, "zh"), "1天 1小时");
  assert.equal(formatRemaining(7321, "en"), "2 hr 2 min");
});
