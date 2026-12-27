"""Prepare a token-keyed Q8 vector fixture with the PR1 GPU probe."""

import argparse
import hashlib
import json
import struct
import time
from pathlib import Path

import numpy as np
from benchmark import Probe, tokenizer
from capacity_seed import document


def documents(count, wiki):
    for i in range(count):
        yield "\n".join(document(i))
    for i in range(wiki):
        yield document(i)[0]


def verify(args):
    """Compare evenly spaced samples with the native CPU worker before replay."""
    from release_worker import Worker, digest

    tok = tokenizer()
    texts = list(documents(max(args.bib, args.wiki), args.wiki))
    stride = 32 + 4096
    if args.output.stat().st_size != len(texts) * stride:
        raise ValueError("fixture size mismatch")
    with (
        args.output.open("rb") as src,
        Worker(args.verify, Path("harrier-q8_0.gguf")) as w,
    ):
        scores, durations = [], []
        for block in np.array_split(
            np.linspace(0, len(texts) - 1, min(512, len(texts)), dtype=int), 2
        ):
            rows, references = [], []
            for i in block:
                src.seek(int(i) * stride)
                ids = tok.encode(texts[i]).ids
                if hashlib.sha256(
                    struct.pack(f"<{len(ids)}I", *ids)
                ).digest() != src.read(32):
                    raise ValueError("fixture token mismatch")
                rows.append(ids)
                references.append(np.frombuffer(src.read(4096), dtype="<f4"))
            if not rows:
                continue
            start = time.monotonic()
            cpu = w.encode(rows)
            durations.append(time.monotonic() - start)
            scores.extend(np.sum(cpu * np.stack(references), axis=1).tolist())
        result = dict(
            samples=len(scores),
            minimum=min(scores),
            median=float(np.median(scores)),
            cpu_seconds=sum(durations),
            fixture_sha256=digest(args.output),
            worker_sha256=digest(args.verify),
        )
        print(json.dumps(result, allow_nan=False))
        if result["minimum"] < 0.995:
            raise ValueError("fixture diverged from native worker")


def main(args):
    tok = tokenizer()
    start = time.monotonic()
    texts = list(documents(max(args.bib, args.wiki), args.wiki))
    with Probe("q8_0", gpu=True) as probe, args.output.open("xb") as out:
        for i in range(0, len(texts), 4096):
            rows = [tok.encode(t).ids for t in texts[i : i + 4096]]
            for ids, vector in zip(rows, probe.encode(rows), strict=True):
                out.write(hashlib.sha256(struct.pack(f"<{len(ids)}I", *ids)).digest())
                out.write(vector.astype("<f4").tobytes())
            print(min(i + 4096, len(texts)), time.monotonic() - start, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--wiki", type=int, default=10000)
    parser.add_argument("--bib", type=int, default=100000)
    parser.add_argument("--verify", type=Path, metavar="WORKER")
    args = parser.parse_args()
    if args.verify:
        verify(args)
    else:
        main(args)
