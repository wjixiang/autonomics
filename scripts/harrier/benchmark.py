"""Run from the prepared PR1 directory. Input order matches the original trial."""

import gzip
import json
import os
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path

import numpy as np
from tokenizers import Tokenizer

DATA = Path(os.environ.get("HARRIER_DATA", "..")).resolve()
MODEL = DATA / "harrier-oss-v1-0.6b"


def corpus():
    en = defaultdict(dict)
    for line in (DATA / "scifact/qrels/test.tsv").read_text().splitlines()[1:]:
        q, d, g = line.split()
        en[q][d] = int(g)
    with (DATA / "scifact/queries.jsonl").open() as f:
        eq = {x["_id"]: x["text"] for x in map(json.loads, f) if x["_id"] in en}
    with (DATA / "scifact/corpus.jsonl").open() as f:
        docs = {x["_id"]: x["title"] + "\n" + x["text"] for x in map(json.loads, f)}
    zh = defaultdict(dict)
    for line in (DATA / "qrels.gains.txt").read_text().splitlines():
        q, _, d, g = line.split()
        zh[q][d] = int(g)
    topics = [
        dict(
            line.rstrip().split("\t", 1)
            for line in (DATA / fn).read_text().splitlines()
        )
        for fn in ("zho.tsv", "eng.tsv")
    ]
    assert len(eq) == 300 and len(docs) == 5183 and set(eq) == set(en)
    assert len(zh) == 110 and all(set(q) == set(zh) for q in topics)
    return docs, eq, en, topics, zh


def instruct(text):
    return (
        "Instruct: Given a scientific claim, retrieve scientific papers that provide relevant evidence.\nQuery: "
        + text
    )


def tokenizer(limit=512):
    tok = Tokenizer.from_file(str(MODEL / "tokenizer.json"))
    tok.no_padding()
    tok.enable_truncation(max_length=limit)
    return tok


class Probe:
    def __init__(self, variant, gpu=False):
        self.variant = variant
        self.capacity, self.sequences = (2048, 64) if gpu else (1024, 4)
        exe = "llama-b13729/probe-isolated" if gpu else "cpu/probe-isolated"
        self.p = subprocess.Popen(
            [exe, f"harrier-{variant}.gguf", "gpu" if gpu else "cpu"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        if self.p.stdout.readline() != b"READY\n":
            raise RuntimeError("worker failed to start")

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.p.stdin.close()
        self.p.stdout.close()
        if self.p.wait(timeout=30) and not exc[0]:
            raise RuntimeError("worker failed to exit")

    def batch(self, ids):
        frame = [len(ids)]
        for row in ids:
            frame.append(len(row))
            frame.extend(row)
        self.p.stdin.write(np.asarray(frame, dtype="<i4").tobytes())
        self.p.stdin.flush()
        buf = self.p.stdout.read(4096 * len(ids))
        if len(buf) != 4096 * len(ids):
            raise RuntimeError(f"worker stopped with code {self.p.poll()}")
        return np.frombuffer(buf, dtype="<f4").reshape(len(ids), 1024)

    def encode(self, rows):
        result = np.empty((len(rows), 1024), dtype=np.float32)
        order = sorted(range(len(rows)), key=lambda i: len(rows[i]))
        offset = 0
        while offset < len(order):
            batch, total = [], 0
            for i in order[offset : offset + self.sequences]:
                if total + len(rows[i]) > self.capacity:
                    break
                total += len(rows[i])
                batch.append(i)
            if not batch:
                raise ValueError("sequence too long")
            result[batch] = self.batch([rows[i] for i in batch])
            offset += len(batch)
        if not np.allclose(np.linalg.norm(result, axis=1), 1, atol=1e-5):
            raise ValueError("invalid vectors")
        return result


def evaluate(probe, tag, docs, vectors, queries, labels, tok):
    qv = probe.encode([tok.encode(instruct(t)).ids for t in queries.values()])
    ids = list(docs)
    per = {}
    for q, row in zip(queries, qv @ vectors.T):
        ordered = np.argsort(-row, kind="stable")[:50]
        gains = np.array([labels[q].get(ids[j], 0) for j in ordered])
        ideal = sorted(labels[q].values(), reverse=True)
        n = sum(g > 0 for g in ideal)

        def dcg(g):
            return np.sum(
                np.asarray(g[:10]) / np.log2(np.arange(2, min(10, len(g)) + 2))
            )

        per[q] = [
            dcg(gains) / dcg(ideal),
            np.sum(gains[:10] > 0) / n,
            np.sum(gains > 0) / n,
        ]
    print(probe.variant, tag, np.mean(list(per.values()), axis=0), flush=True)
    Path(f"{probe.variant}.{tag}.json").write_text(json.dumps(per))


def quality(variant):
    tok = tokenizer()
    docs, eq, en, topics, zh = corpus()
    wanted = {d for rels in zh.values() for d in rels}
    with gzip.open(DATA / "csl.jsonl.gz", "rt") as f:
        titles = {
            x["doc_id"]: x["title"] for x in map(json.loads, f) if x["doc_id"] in wanted
        }
    assert set(titles) == wanted and len(titles) == 27397
    with Probe(variant, gpu=True) as worker:
        for source, count, tasks in [
            (docs, 1646608, [("scifact", eq, en)]),
            (titles, 392176, [("zh", topics[0], zh), ("cross", topics[1], zh)]),
        ]:
            rows = [tok.encode(t).ids for t in source.values()]
            assert sum(map(len, rows)) == count
            start = time.monotonic()
            vecs = worker.encode(rows)
            print(variant, len(rows), time.monotonic() - start, flush=True)
            for tag, queries, labels in tasks:
                evaluate(worker, tag, source, vecs, queries, labels, tok)


if __name__ == "__main__":
    quality(sys.argv[1])
