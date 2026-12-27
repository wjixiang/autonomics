"""CPU-only worker benchmark. Match the original Harrier trial input order."""

import json
from pathlib import Path
import sys
import time

import numpy as np
import psutil

from benchmark import Probe, corpus, instruct, tokenizer


def measure(variant, run):
    docs, eq, _, topics, _ = corpus()
    queries = [
        instruct(t)
        for pair in zip(list(eq.values())[:33], list(topics[0].values())[:33])
        for t in pair
    ]
    articles = list(docs.values())[:36]
    tok = tokenizer()
    limits = [tok, tokenizer(256)]
    start = time.perf_counter()
    with Probe(variant) as worker:
        load = time.perf_counter() - start
        proc = psutil.Process(worker.p.pid)

        def timed(texts, tokenizer):
            before = time.perf_counter()
            ids = [tokenizer.encode(text).ids for text in texts]
            v = worker.batch(ids)
            elapsed = time.perf_counter() - before
            assert np.allclose(np.linalg.norm(v, axis=1), 1, atol=1e-5)
            return elapsed * 1000, sum(map(len, ids))

        q = [timed([text], limits[0]) for text in queries]
        hot = proc.memory_info().rss / 2**20
        b = [timed(articles[i : i + 4], limits[1]) for i in range(0, 36, 4)]
        peak = (
            int(
                next(
                    line.split()[1]
                    for line in Path(f"/proc/{proc.pid}/status")
                    .read_text()
                    .splitlines()
                    if line.startswith("VmHWM:")
                )
            )
            / 1024
        )
    result = dict(
        load_s=load, hot_mib=hot, peak_mib=peak, query_ms_tokens=q, batch_ms_tokens=b
    )
    Path(f"{variant}.run{run}.json").write_text(json.dumps(result))
    print(
        variant,
        run,
        load,
        hot,
        peak,
        np.percentile(np.array(q)[6:, 0], [50, 95]),
        32000 / sum(t for t, _ in b[1:]),
        flush=True,
    )


if __name__ == "__main__":
    measure(*sys.argv[1:])
