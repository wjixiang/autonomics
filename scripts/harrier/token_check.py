"""Check the bundled vocabulary independently of the ID-based worker."""

import json
import struct
import subprocess
import unicodedata
from pathlib import Path

from consistency import cases
from benchmark import tokenizer


def mismatches(variant, texts, expected):
    frame = b"".join(struct.pack("<i", len(b)) + b for b in (s.encode() for s in texts))
    buf = subprocess.check_output(
        ["cpu/tokenize", f"harrier-{variant}.gguf"], input=frame
    )
    failures = []
    for i, tokens in enumerate(expected):
        (n,) = struct.unpack_from("<i", buf)
        ids = list(struct.unpack_from(f"<{n}i", buf, 4))
        buf = buf[4 + 4 * n :]
        if ids != tokens:
            failures.append(i)
    if buf:
        raise ValueError("unexpected trailing data")
    return failures


if __name__ == "__main__":
    texts = cases()
    tok = tokenizer()
    tok.no_truncation()
    expected = [tok.encode(text).ids for text in texts]
    for variant in ("f16", "q8_0"):
        raw = mismatches(variant, texts, expected)
        normalized = [unicodedata.normalize("NFC", t) for t in texts]
        fixed = mismatches(variant, normalized, expected)
        result = dict(count=len(texts), raw_mismatches=raw, nfc_mismatches=fixed)
        print(variant, result)
        Path(f"{variant}.token.json").write_text(json.dumps(result))
        if fixed:
            raise ValueError("tokenization differs even with NFC")
