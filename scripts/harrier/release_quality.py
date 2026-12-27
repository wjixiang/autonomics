"""Paired fixed-corpus evaluation. Never reads or writes a user library."""

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np

from package_smoke import gateway, install, ready, require, unpack
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
BASE = json.loads(
    (HERE / "../../docs/benchmarks/harrier-embedding-baseline-linux.json").read_text()
)


def comparison(ids, candidate, reference):
    delta = candidate - reference
    require(np.isfinite(delta).all(), "invalid_scores")
    rng = np.random.default_rng(13729)
    samples = rng.choice(delta, (5000, len(ids)), axis=0).mean(axis=1)
    return dict(
        mean=candidate.mean(0).tolist(),
        delta=delta.mean(0).tolist(),
        ci95=np.quantile(samples, [0.025, 0.975], axis=0).tolist(),
        ndcg_losses=[ids[i] for i in np.argsort(delta[:, 0])[:5] if delta[i, 0] < 0],
    )


def dense(quality):
    baseline = json.loads((HERE / "paired_reference.json").read_text())
    results = {}
    for tag, n in BASE["queries"].items():
        name = "harrier-oss-v1-0.6b"
        ref = baseline[tag]
        actual = json.loads((quality / f"q8_0.{tag}.json").read_text())
        ids = sorted(ref)
        require(len(ids) == n and ref.keys() == actual.keys(), "unpaired")
        a, b = [np.array([rows[i] for i in ids]) for rows in (actual, ref)]
        require(
            a.shape == b.shape == (n, 3)
            and np.all((a >= 0) & (a <= 1))
            and np.allclose(b.mean(0), BASE["results"][name][tag]),
            "bad_reference",
        )
        result = comparison(ids, a, b)
        result["passed"] = min(result["delta"][::2]) >= -0.01
        results[tag] = result
    return results


def qwen(data, cases):
    import torch
    from transformers import AutoModel, AutoTokenizer

    path = data / "Qwen3-Embedding-0.6B"
    with (path / "model.safetensors").open("rb") as f:
        require(
            hashlib.file_digest(f, "sha256").hexdigest()
            == BASE["sha256"]["Qwen3-Embedding-0.6B/model.safetensors"],
            "qwen_weights",
        )
    tok = AutoTokenizer.from_pretrained(
        path, padding_side="left", local_files_only=True
    )
    model = AutoModel.from_pretrained(path, local_files_only=True).eval()
    if torch.cuda.is_available():
        model.cuda()
    prefix = "Instruct: Given a question, retrieve relevant knowledge base passages that answer it.\nQuery: "
    prompts = [prefix + q for _, _, _, q in cases]
    docs = [x for _, t, b, _ in cases for x in (t, t + "\n" + b)]
    with torch.inference_mode():
        batch = tok(prompts + docs, padding=True, return_tensors="pt").to(model.device)
        vectors = torch.nn.functional.normalize(
            model(**batch).last_hidden_state[:, -1].float()
        )
        sim = vectors[: len(cases)] @ vectors[len(cases) :].T
        return sim.reshape(len(cases), len(cases), 2).amax(-1).cpu().numpy()


def product(api, cases, similarity):
    ids = [
        api("wiki/entries", dict(title=t, content=b, tags=["trial"]))["id"]
        for _, t, b, _ in cases
    ]
    api("wiki/entries", dict(title="Excluded", content=cases[0][2], tags=["outside"]))
    base = "wiki/search/semantic/v2"
    pin = api("embedding/catalog")["builtin_default"]
    plan = api(base + "/plan", dict(profile=pin))
    api(base, dict(plan_id=plan["plan_id"]), "PUT", plan["revision"])
    require(
        ready(api, base)["indexed_chunks"] == 2 * (len(ids) + 1), "unexpected_chunks"
    )
    ranks = dict(lexical=[], harrier_dense=[], harrier_hybrid=[], qwen_hybrid=[])
    for i, (_, _, _, q) in enumerate(cases):
        response = api(
            "wiki/search/v2", dict(query=q, tags=["trial"], mode="hybrid", limit=50)
        )
        hits = response["hits"]
        require(
            response["effective_mode"] == "hybrid"
            and {h["entry_id"] for h in hits} == set(ids),
            "filter_or_coverage",
        )
        by_id = {h["entry_id"]: h for h in hits}
        hit = by_id[ids[i]]
        for name, key in [
            ("lexical", "lexical_rank"),
            ("harrier_dense", "semantic_rank"),
            ("harrier_hybrid", "rank"),
        ]:
            ranks[name].append(hit[key])
        order = np.argsort(-similarity[i], kind="stable").tolist()

        def key(j):
            lex = by_id[ids[j]]["lexical_rank"]
            rrf = 1 / (61 + order.index(j)) + (1 / (60 + lex) if lex else 0)
            return -rrf, lex or 1000, ids[j]

        ranks["qwen_hybrid"].append(sorted(order, key=key).index(i) + 1)
    scores = {
        k: np.array(
            [
                [
                    1 / np.log2(r + 1) if r and r <= 10 else 0,
                    int(bool(r and r <= 10)),
                    int(bool(r and r <= 50)),
                ]
                for r in values
            ]
        )
        for k, values in ranks.items()
    }
    names = [c[0] for c in cases]
    return dict(
        ids=names,
        ranks=ranks,
        vs_lexical={
            k: comparison(names, v, scores["lexical"]) for k, v in scores.items()
        },
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for name in ("data", "quality", "package", "archive", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    result = dict(metrics=BASE["metrics"], dense=dense(args.quality))
    with args.archive.open("rb") as archive:
        result["archive_sha256"] = hashlib.file_digest(archive, "sha256").hexdigest()
    fixture = (HERE / "product_cases.json").read_bytes()
    cases = json.loads(fixture)
    similarity = qwen(args.data, cases)
    with TemporaryDirectory() as tmp:
        exe = unpack(args.archive, Path(tmp).resolve())
        with gateway(exe) as api:
            install(exe, api, api("embedding/catalog")["builtin_default"], args.package)
            result["fixture_sha256"] = hashlib.sha256(fixture).hexdigest()
            result["wiki"] = product(api, cases, similarity)
    args.output.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n")
    raise SystemExit(int(not all(x["passed"] for x in result["dense"].values())))
