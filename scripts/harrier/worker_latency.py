"""Measure resident inference separately from tokenization and gateway queues."""

import argparse
import json
import time
from pathlib import Path

import numpy as np
from benchmark import corpus, instruct, tokenizer
from release_worker import Worker, digest


def run(args):
    _, eq, _, topics, _ = corpus()
    tok = tokenizer()
    queries = [
        tok.encode(instruct(t)).ids
        for pair in zip(eq.values(), topics[0].values())
        for t in pair
    ][:66]
    ms, cpu, starts = [], [], []
    for _ in range(args.runs):
        with Worker(args.exe, args.weights) as w:

            def cpu_ms():
                t = w.process.cpu_times()
                return 1000 * (t.user + t.system)

            measurements = []
            for ids in queries:
                c = cpu_ms()
                t = time.perf_counter()
                w.batch([ids])
                measurements.append(1000 * (time.perf_counter() - t))
                cpu.append(cpu_ms() - c)
            starts.append(measurements[:6])
            ms.extend(measurements[6:])
    return dict(
        worker_sha256=digest(args.exe),
        threads=8,
        warmup_ms=starts,
        warm_ms=ms,
        process_cpu_ms=cpu,
        token_lengths=list(map(len, queries)),
        percentiles_ms=dict(
            zip(
                ("p50", "p95", "p99", "max"),
                np.percentile(ms, [50, 95, 99, 100]).tolist(),
            )
        ),
    )


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    for name in ("exe", "weights", "output"):
        p.add_argument(name, type=Path)
    p.add_argument("--runs", type=int, default=3)
    args = p.parse_args()
    data = run(args)
    print(data["percentiles_ms"])
    args.output.write_text(json.dumps(data, indent=2) + "\n")
