const { setTimeout: delay } = require("node:timers/promises");

// A fully occupied logical CPU is 100%, matching the gateway's /proc samples.
function processCpu(metric, previous, elapsedMs) {
  const seconds = metric.cpu?.cumulativeCPUUsage;
  const before = previous?.cpu?.cumulativeCPUUsage;
  if (!previous || metric.creationTime !== previous.creationTime ||
      !Number.isFinite(seconds) || !Number.isFinite(before) || elapsedMs <= 0) return 0;
  return Math.max(0, seconds - before) * 100_000 / elapsedMs;
}

function createProcessSampler(read) {
  let last;
  let pending;
  function snapshot() {
    return { at: performance.now(), metrics: read() };
  }
  async function sample() {
    if (!last || performance.now() - last.at > 5000) last = snapshot();
    const wait = 250 - (performance.now() - last.at);
    if (wait > 0) await delay(wait);
    const previous = new Map(last.metrics.map(m => [m.pid, m]));
    const next = snapshot();
    const elapsed = next.at - last.at;
    last = next;
    return next.metrics.map(metric => ({
      ...metric, cpuPercent: processCpu(metric, previous.get(metric.pid), elapsed),
    }));
  }
  return () => pending ??= sample().finally(() => { pending = undefined; });
}

module.exports = { createProcessSampler, processCpu };
