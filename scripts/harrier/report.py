"""Recalculate quality and performance gates from the individual PR1 receipts."""

import argparse
import json
from pathlib import Path

import numpy as np


def read(path):
    return Path(path).read_text(encoding="utf-8")


def check(variant, baseline):
    cos = json.loads(read(f"{variant}.cos.json"))
    tokens = json.loads(read(f"{variant}.token.json"))
    tests = {}
    similarity = {}
    for key in ("fp32", "single", "reverse"):
        values = np.array(cos[key]["per_input"])
        if values.shape != (256,) or not np.isfinite(values).all():
            raise ValueError("missing consistency samples")
        similarity[key] = {
            "min": float(values.min()),
            "median": float(np.median(values)),
        }
    tests["token_ids_after_nfc"] = (
        tokens["count"] == 256 and not tokens["nfc_mismatches"]
    )
    tests["reference"] = (
        similarity["fp32"]["median"] >= 0.995 and similarity["fp32"]["min"] >= 0.98
    )
    tests["batch"] = min(similarity[k]["min"] for k in ("single", "reverse")) >= 0.9999
    quality = {}
    for tag, expected in (("scifact", 300), ("zh", 110), ("cross", 110)):
        rows = np.array(list(json.loads(read(f"{variant}.{tag}.json")).values()))
        if rows.shape != (expected, 3) or not np.all((rows >= 0) & (rows <= 1)):
            raise ValueError(f"bad {tag} scores")
        mean = rows.mean(axis=0)
        delta = mean - baseline[tag]
        quality[tag] = {"mean": mean.tolist(), "delta": delta.tolist()}
        tests[tag] = bool(min(delta[0], delta[2]) >= -0.01)
    runs = [json.loads(read(f"{variant}.run{i}.json")) for i in range(1, 4)]
    q = np.asarray([r["query_ms_tokens"] for r in runs])
    b = np.asarray([r["batch_ms_tokens"] for r in runs])
    if (
        q.shape != (3, 66, 2)
        or b.shape != (3, 9, 2)
        or not np.all(q > 0)
        or not np.all(b > 0)
    ):
        raise ValueError("incomplete CPU data")
    times = q[:, 6:, 0]
    batches = b[:, 1:, 0]
    perf = dict(
        query_p50_ms=float(np.median(times)),
        query_p95_ms=float(np.percentile(times, 95)),
        docs_per_s=float(96000 / batches.sum()),
        rss_mib=float(np.median([r["hot_mib"] for r in runs])),
        peak_mib=max(r["peak_mib"] for r in runs),
        load_s=float(np.median([r["load_s"] for r in runs])),
    )
    tests["latency"] = perf["query_p95_ms"] <= 200
    tests["rss"] = perf["rss_mib"] <= 1536
    tests["throughput"] = perf["docs_per_s"] >= 3
    return dict(
        tokenizer=tokens, cosine=similarity, quality=quality, cpu=perf, gates=tests
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("baseline", type=Path)
    args = parser.parse_args()
    base = json.loads(read(args.baseline))["results"]["harrier-oss-v1-0.6b"]
    result = {key: check(key, base) for key in ("q8_0", "f16")}
    print(json.dumps(result, indent=2, allow_nan=False))
    if not all(result["q8_0"]["gates"].values()):
        raise SystemExit(1)
