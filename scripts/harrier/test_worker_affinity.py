"""Linux integration check. Run with HARRIER_TEST_DIR set to worker/package assets."""

import os
from pathlib import Path
import struct
import subprocess
import sys
import unittest


@unittest.skipUnless(
    sys.platform == "linux" and os.getenv("HARRIER_TEST_DIR"),
    "Linux Q8 assets required",
)
class AffinityTest(unittest.TestCase):
    def test_thread_budget_is_bounded_by_inherited_mask(self):
        assets = Path(os.environ["HARRIER_TEST_DIR"])
        original = os.sched_getaffinity(0)
        # Use nonzero and noncontiguous logical CPUs when possible.
        for count in (1, 2):
            allowed = set(sorted(original)[::-2][:count])
            if len(allowed) < count:
                continue
            with self.subTest(allowed=allowed):
                try:
                    os.sched_setaffinity(0, allowed)
                    process = subprocess.Popen(
                        [
                            assets / "worker/autonomics-embed-worker",
                            assets / "package/harrier-q8_0.gguf",
                            "8",
                        ],
                        stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL,
                    )
                finally:
                    os.sched_setaffinity(0, original)
                with process:
                    try:
                        self.assertEqual(
                            process.stdout.read(32),
                            struct.pack("<8I", 7, 1, 13729, 1024, 512, 4, 1024, 151643),
                        )
                        process.stdin.write(
                            struct.pack("<7I", 6, 1, 1, 0, 2, 1944, 151643)
                        )
                        process.stdin.flush()
                        self.assertEqual(len(process.stdout.read(4112)), 4112)
                        tasks = Path(f"/proc/{process.pid}/task")
                        masks = [
                            os.sched_getaffinity(int(entry.name))
                            for entry in tasks.iterdir()
                        ]
                        self.assertEqual(len(masks), count)
                        self.assertEqual(set.union(*masks), allowed)
                        if all(
                            (
                                Path(
                                    f"/sys/devices/system/cpu/cpu{i}/topology/thread_siblings_list"
                                )
                            ).exists()
                            and i < 512
                            for i in allowed
                        ):
                            self.assertTrue(all(len(mask) == 1 for mask in masks))
                    finally:
                        process.stdin.close()
                    self.assertEqual(process.wait(timeout=10), 0)


if __name__ == "__main__":
    unittest.main()
