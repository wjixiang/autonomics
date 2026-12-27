"""Offline tests for the isolated capacity benchmark."""

import hashlib
import io
import sqlite3
import struct
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import capacity_replay
from capacity_seed import document, seed


class CapacityTest(unittest.TestCase):
    def test_fresh_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            seed(home, 10, 12)
            with self.assertRaises(FileExistsError):
                seed(home, 0, 0)
            with closing(sqlite3.connect(home / "wiki.db")) as db:
                self.assertEqual(
                    db.execute("select count(*) from entries").fetchone(), (10,)
                )
                title, body = document(3)
                self.assertEqual(
                    db.execute(
                        "select content from entries where title=?", (title,)
                    ).fetchone(),
                    (body,),
                )
                self.assertEqual(
                    db.execute(
                        "select tf from search_postings where term=?", (title,)
                    ).fetchone(),
                    (1,),
                )
            with closing(sqlite3.connect(home / "bib.db")) as db:
                self.assertEqual(
                    db.execute("select count(*) from articles").fetchone(), (12,)
                )
                self.assertEqual(
                    db.execute(
                        "select abstract from articles where title=?", (title,)
                    ).fetchone(),
                    (body,),
                )

    def replay(self, ids):
        data = hashlib.sha256(struct.pack("<2I", 123, 151643)).digest() + bytes(4096)
        request = struct.pack("<7I", 6, 42, 1, 0, len(ids), *ids)
        with (
            patch.object(capacity_replay.sys, "stdin") as src,
            patch.object(capacity_replay.sys, "stdout") as dst,
        ):
            src.buffer = io.BytesIO(request)
            dst.buffer = io.BytesIO()
            capacity_replay.serve(data)
            return dst.buffer.getvalue()

    def test_exact_token_match_only(self):
        self.assertEqual(
            self.replay([123, 151643])[32:],
            struct.pack("<4I", 1027, 42, 1, 0) + bytes(4096),
        )
        with self.assertRaises(KeyError):
            self.replay([124, 151643])


if __name__ == "__main__":
    unittest.main()
