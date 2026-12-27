import assert from "node:assert/strict";
import test from "node:test";
import { processCpu, createProcessSampler } from "../electron/process-cpu.cjs";

const metric = (seconds, creationTime = 1) => ({
  pid: 42, creationTime, cpu: { cumulativeCPUUsage: seconds },
});

test("uses interval CPU seconds and allows multiple cores", () => {
  assert.equal(processCpu(metric(100), metric(100), 2000), 0);
  assert.equal(processCpu(metric(101), metric(100), 2000), 50);
  assert.equal(processCpu(metric(104), metric(100), 2000), 200);
  assert.equal(processCpu(metric(104, 2), metric(100), 2000), 0);
  assert.equal(processCpu(metric(104), undefined, 2000), 0);
  assert.equal(processCpu(metric(1), metric(100), 2000), 0);
});

test("concurrent first reads share the warm-up interval", async () => {
  let reads = 0;
  const sample = createProcessSampler(() => [metric(++reads)]);
  const [a, b] = await Promise.all([sample(), sample()]);
  assert.equal(reads, 2);
  assert.equal(a, b);
  assert.ok(a[0].cpuPercent > 0);
});
