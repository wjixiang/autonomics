"""Exercise the shipping CPU sidecar, using the pinned PR1 evaluation inputs."""

import argparse
import hashlib
import json
import platform
import struct
import subprocess
import time
from pathlib import Path

import numpy as np
import psutil
from benchmark import Probe, tokenizer, corpus, instruct
from consistency import cases


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


class Worker(Probe):
    def __init__(self, exe, weights):
        self.capacity, self.sequences = 1024, 4
        self.seq = 0
        self.p = subprocess.Popen(
            [str(exe.resolve()), str(weights), "8"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
        self.process = psutil.Process(self.p.pid)
        self.peak = 0
        if self.read(7).tolist() != [1, 13729, 1024, 512, 4, 1024, 151643]:
            raise ValueError("unexpected handshake")

    def read(self, words):
        if self.p.stdout.read(4) != struct.pack("<I", words):
            raise ValueError("bad response length")
        result = np.frombuffer(self.p.stdout.read(words * 4), dtype="<u4")
        if result.size != words:
            raise ValueError("truncated response")
        self.peak = max(self.peak, self.process.memory_info().rss)
        return result

    def batch(self, rows):
        self.seq += 1
        data = [self.seq, len(rows)]
        for i, row in enumerate(rows):
            data.extend([i, len(row), *row])
        self.p.stdin.write(np.asarray([len(data), *data], dtype="<u4").tobytes())
        self.p.stdin.flush()
        out = self.read(2 + 1025 * len(rows))
        if out[:2].tolist() != data[:2]:
            raise ValueError("response belongs to another batch")
        matrix = out[2:].reshape(-1, 1025)
        if matrix[:, 0].tolist() != list(range(len(rows))):
            raise ValueError("response out of order")
        vectors = matrix[:, 1:].view("<f4")
        if not np.allclose(np.linalg.norm(vectors, axis=1), 1, atol=1e-5):
            raise ValueError("invalid embedding")
        return vectors


def cosine(a, b):
    a, b = a.astype("float64"), b.astype("float64")
    scores = (a * b).sum(1) / (np.linalg.norm(a, axis=1) * np.linalg.norm(b, axis=1))
    return {
        "minimum": float(scores.min()),
        "median": float(np.median(scores)),
        "worst_case": int(scores.argmin()),
    }


def run(args):
    from transformers import AutoTokenizer
    from benchmark import MODEL
    from tokenizers import Tokenizer

    weights = args.package / "harrier-q8_0.gguf"
    tok = Tokenizer.from_file(str(args.package / "tokenizer.json"))
    tok.no_padding()
    tok.enable_truncation(max_length=512)
    texts = cases()
    rows = [tok.encode(t).ids for t in texts]
    golden = AutoTokenizer.from_pretrained(MODEL, local_files_only=True)(
        texts, truncation=True, max_length=512
    )["input_ids"]
    if len(rows) != 256 or rows != golden or any(r[-1] != 151643 for r in rows):
        raise ValueError("golden token mismatch")
    reference = np.load(args.reference, allow_pickle=False)
    if reference.shape != (256, 1024):
        raise ValueError("invalid reference")
    docs, eq, _, topics, _ = corpus()
    queries = [
        instruct(t) for pair in zip(eq.values(), topics[0].values()) for t in pair
    ][:66]
    article_tok = tokenizer(256)
    articles = [v for v in docs.values() if len(article_tok.encode(v).ids) == 256][:36]
    if len(queries) != 66 or len(articles) != 36:
        raise ValueError("incomplete benchmark")
    start = time.perf_counter()
    with Worker(args.exe, weights) as w:
        load = time.perf_counter() - start
        timings, batches = [], []
        for q in queries:
            t = time.perf_counter()
            w.batch([tok.encode(q).ids])
            timings.append(1000 * (time.perf_counter() - t))
        hot = w.process.memory_info().rss / 2**20
        for i in range(0, 36, 4):
            t = time.perf_counter()
            w.batch([article_tok.encode(x).ids for x in articles[i : i + 4]])
            batches.append(time.perf_counter() - t)
        normal = w.encode(rows)
        reverse = w.encode(rows[::-1])[::-1]
        single = np.concatenate([w.batch([r]) for r in rows])
        peak = w.peak / 2**20
    fp, ordered, alone = (cosine(normal, x) for x in (reference, reverse, single))
    p50, p95 = map(float, np.percentile(timings[6:], [50, 95]))
    rate = 32 / sum(batches[1:])
    return dict(
        platform=platform.system(),
        arch=platform.machine(),
        threads=8,
        worker_sha256=digest(args.exe),
        weights_sha256=digest(weights),
        tokenizer_sha256=digest(args.package / "tokenizer.json"),
        reference_sha256=digest(args.reference),
        token_matches=len(rows),
        fp32=fp,
        reverse=ordered,
        single=alone,
        load_s=load,
        first_ms=timings[0],
        warm_p50_ms=p50,
        warm_p95_ms=p95,
        docs_per_second=rate,
        query_rss_mib=hot,
        sampled_peak_mib=peak,
        query_ms=timings,
        batch_4x256_s=batches,
        gates=dict(
            fp32=fp["minimum"] >= 0.98 and fp["median"] >= 0.995,
            isolation=min(ordered["minimum"], alone["minimum"]) >= 0.9999,
            latency=p95 <= 200,
            rss=hot <= 1536,
            throughput=rate >= 3,
        ),
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for name in ("exe", "package", "reference", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    result = run(args)
    args.output.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n")
    print(result["gates"])
    raise SystemExit(int(not all(result["gates"].values())))
