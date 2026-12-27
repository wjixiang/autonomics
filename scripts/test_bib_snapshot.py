"""Fault injection for the offline library snapshot command."""
import fcntl
import hashlib
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from bib_snapshot import snapshot, scheduled


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.state = root / "state"
        self.copy = root / "copy"
        self.restored = root / "restored"
        self.file = self.state / "literature/paper/a b.pdf"
        self.file.parent.mkdir(parents=True)
        self.file.write_bytes(b"original")
        self.db = sqlite3.connect(self.state / "bib.db")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE articles(id);
            CREATE TABLE itemAttachments(vfsPath,storageHash,linkMode);
            CREATE TABLE fulltextItems(vfsExtractedPath);
            CREATE TABLE fulltexts(file_path,file_hash);
            INSERT INTO articles VALUES ('one');
        """)
        digest = hashlib.sha256(b"original").hexdigest()
        self.db.execute("INSERT INTO itemAttachments VALUES (?,?,0)",
                        ("local://literature/paper/a%20b.pdf", digest))
        self.db.commit()

    def backup(self):
        return snapshot("backup", self.state, self.copy)

    def test_pending_wal_and_empty_restore(self):
        self.assertEqual(self.backup(), 1)
        self.restored.mkdir()
        self.assertEqual(snapshot("restore", self.copy, self.restored), 1)
        self.assertEqual((self.restored / "literature/paper/a b.pdf").read_bytes(), b"original")
        with self.assertRaises(ValueError):
            snapshot("restore", self.copy, self.state)
        self.assertEqual(self.db.execute("SELECT id FROM articles").fetchone()[0], "one")

    def test_rotation_only_after_success(self):
        for _ in range(3):
            scheduled(self.state, self.copy, 2)
        prior = sorted(self.copy.rglob("manifest.json"))
        self.assertEqual(len(prior), 2)
        self.file.unlink()
        with self.assertRaises(ValueError):
            scheduled(self.state, self.copy, 2)
        self.assertEqual(prior, sorted(self.copy.rglob("manifest.json")))

    def test_runtime_busy(self):
        with (self.state / "runtime.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                self.backup()
        self.assertFalse(self.copy.exists())

    def test_missing_or_corrupt_original(self):
        self.file.write_bytes(b"corrupt")
        with self.assertRaisesRegex(ValueError, "hash mismatch"):
            self.backup()
        self.file.unlink()
        with self.assertRaisesRegex(ValueError, "Missing or external"):
            self.backup()
        self.assertFalse(self.copy.exists())

    def test_link_escape(self):
        self.file.unlink()
        self.file.symlink_to(self.state / "bib.db")
        with self.assertRaisesRegex(ValueError, "Symlink"):
            self.backup()

    def test_copy_failure_preserves_previous_backup(self):
        self.backup()
        with patch("shutil.copyfile", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                snapshot("backup", self.state, self.restored)
        self.assertFalse(self.restored.exists())
        self.assertEqual(snapshot("restore", self.copy, self.restored), 1)

    def test_sync_failure_does_not_publish(self):
        with patch("os.fsync", side_effect=OSError("writeback failed")):
            with self.assertRaisesRegex(OSError, "writeback failed"):
                self.backup()
        self.assertFalse(self.copy.exists())

    def test_unpublished_database_tampering(self):
        self.backup()
        (self.copy / "bib.db").write_bytes(b"bad")
        with self.assertRaisesRegex(ValueError, "Manifest"):
            snapshot("restore", self.copy, self.restored)
        self.assertFalse(self.restored.exists())


if __name__ == "__main__":
    unittest.main()
