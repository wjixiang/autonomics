"""Validate golden token IDs and compare both GGUFs against CPU FP32."""

from pathlib import Path
import json
import sys

import numpy as np

from benchmark import MODEL, Probe, corpus, instruct, tokenizer


def cases():
    _, eq, _, topics, _ = corpus()
    texts = [instruct(t) for t in list(eq.values())[:96]]
    texts += [instruct(t) for q in topics for t in list(q.values())[:72]]
    texts += [
        "test",
        "单细胞 RNA-seq",
        "α-Synuclein\nβ₂",
        "e\u0301",
        "é",
        "p<0.05",
        "A\tB\r\nC",
        "  ",
        "🧬",
        "A<|endoftext|>B",
        "ＡＢＣ１２３",
        "Na⁺/K⁺",
        " x" * 510,
        " x" * 511,
        " x" * 512,
        "基因表达 " * 700,
    ]
    return texts


def reference(texts, rows):
    import torch
    from transformers import AutoModel, AutoTokenizer

    torch.set_num_threads(8)
    tok = AutoTokenizer.from_pretrained(
        MODEL, local_files_only=True, padding_side="right"
    )
    model = AutoModel.from_pretrained(
        MODEL, local_files_only=True, dtype=torch.float32, attn_implementation="sdpa"
    ).eval()
    vectors = []
    with torch.inference_mode():
        for start in range(0, len(texts), 4):
            x = tok(
                texts[start : start + 4],
                return_tensors="pt",
                padding=True,
                max_length=512,
                truncation=True,
            )
            lengths = x.attention_mask.sum(1)
            for i, length in enumerate(lengths):
                assert x.input_ids[i, :length].tolist() == rows[start + i]
            h = model(**x, use_cache=False).last_hidden_state
            v = h[torch.arange(len(lengths)), lengths - 1]
            vectors.append(torch.nn.functional.normalize(v).numpy())
    np.save("reference.npy", np.concatenate(vectors))


def compare(variant, rows):
    ref = np.load("reference.npy")
    with Probe(variant) as worker:
        batch = worker.encode(rows)
        singles = np.concatenate([worker.batch([r]) for r in rows])
        # Reverse the input order, including the longest sequences.
        reverse = worker.encode(rows[::-1])[::-1]
    scores = {}
    for key, a, b in [
        ("fp32", ref, batch),
        ("single", batch, singles),
        ("reverse", batch, reverse),
    ]:
        for array in (a, b):
            assert np.allclose(np.linalg.norm(array, axis=1), 1, atol=1e-5)
        x, y = a.astype("float64"), b.astype("float64")
        cos = (x * y).sum(1) / (np.linalg.norm(x, axis=1) * np.linalg.norm(y, axis=1))
        scores[key] = dict(
            min=float(cos.min()),
            median=float(np.median(cos)),
            worst_index=int(cos.argmin()),
            per_input=cos.tolist(),
        )
        print(variant, key, cos.min(), np.median(cos), cos.argmin(), flush=True)
    Path(f"{variant}.cos.json").write_text(json.dumps(scores))


if __name__ == "__main__":
    samples = cases()
    tok = tokenizer()
    rows = [tok.encode(t).ids for t in samples]
    assert len(rows) == 256 and all(r[-1] == 151643 and len(r) <= 512 for r in rows)
    assert rows[240] == [1944, 151643]
    assert rows[241] == [23990, 102150, 40114, 7806, 80, 151643]
    assert list(map(len, rows[-4:])) == [511, 512, 512, 512]
    if sys.argv[1] == "reference":
        reference(samples, rows)
    else:
        compare(sys.argv[1], rows)
