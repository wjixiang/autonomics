"""Offline tests of the PR1 acceptance rules, no model weights required."""

import json
import unittest
from unittest.mock import patch

from report import check


class AcceptanceTests(unittest.TestCase):
    def setUp(self):
        self.baseline = {tag: [0.75, 0.8, 0.9] for tag in ("scifact", "zh", "cross")}
        self.files = {
            "cos": {
                k: {"per_input": [1.0] * 256} for k in ("fp32", "single", "reverse")
            },
            "token": {"count": 256, "nfc_mismatches": []},
        }
        for tag in self.baseline:
            self.files[tag] = {
                str(i): [0.75, 0.8, 0.9]
                for i in range(300 if tag == "scifact" else 110)
            }
        for i in (1, 2, 3):
            self.files[f"run{i}"] = dict(
                load_s=0.2,
                hot_mib=960,
                peak_mib=1040,
                query_ms_tokens=[[9999, 42]] * 6 + [[120, 42]] * 60,
                batch_ms_tokens=[[9999, 700]] + [[1000, 700]] * 8,
            )

    def evaluate(self):
        with patch(
            "report.read", side_effect=lambda p: json.dumps(self.files[p.split(".")[1]])
        ):
            return check("q8_0", self.baseline)

    def test_warmup_is_excluded(self):
        result = self.evaluate()
        self.assertEqual(result["cpu"]["query_p95_ms"], 120)
        self.assertEqual(result["cpu"]["docs_per_s"], 4)
        self.assertTrue(all(result["gates"].values()))

    def test_regressions_are_gated_separately(self):
        self.files["cos"]["reverse"]["per_input"][10] = 0.9998
        self.files["run2"]["batch_ms_tokens"][1] = [30000, 700]
        self.files["cross"] = {str(i): [0.75, 0.8, 0.88] for i in range(110)}
        gates = self.evaluate()["gates"]
        self.assertEqual(
            {k for k, v in gates.items() if not v}, {"batch", "throughput", "cross"}
        )

    def test_missing_queries_and_bad_vectors(self):
        del self.files["scifact"]["0"]
        with self.assertRaisesRegex(ValueError, "scifact"):
            self.evaluate()
        self.files["cos"]["fp32"]["per_input"][0] = float("nan")
        with self.assertRaisesRegex(ValueError, "consistency"):
            self.evaluate()


if __name__ == "__main__":
    unittest.main()
