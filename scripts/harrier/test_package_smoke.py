import io
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
import zipfile

from package_smoke import unpack


class PackageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.suffix = ".exe" if os.name == "nt" else ""
        self.files = [
            "autonomics" + self.suffix,
            "autonomics-embed-worker" + self.suffix,
            "embedding-licenses/harrier/MODEL-LICENSE.txt",
            "embedding-licenses/llama.cpp/LICENSE",
        ]

    def archive(self):
        path = self.root / "fixture.zip"
        with zipfile.ZipFile(path, "w") as package:
            for name in self.files:
                package.writestr(name, "test")
        return path

    def test_zip(self):
        self.assertTrue(unpack(self.archive(), self.root).exists())

    def test_gpu_companion(self):
        name = "autonomics-embed-worker-gpu" + self.suffix
        self.files.append(name)
        unpack(self.archive(), self.root)
        self.assertTrue(os.access(self.root / name, os.X_OK))

    def test_missing_license(self):
        self.files.pop()
        with self.assertRaisesRegex(RuntimeError, "missing_license"):
            unpack(self.archive(), self.root)

    def test_traversal(self):
        self.files.append("embedding-licenses/../../escape")
        with self.assertRaisesRegex(RuntimeError, "archive_layout"):
            unpack(self.archive(), self.root)

    def test_no_model_in_archive(self):
        self.files.append("harrier-q8_0.gguf")
        with self.assertRaisesRegex(RuntimeError, "archive_layout"):
            unpack(self.archive(), self.root)

    def test_no_tar_link(self):
        path = self.root / "fixture.tar"
        with tarfile.open(path, "w") as package:
            info = tarfile.TarInfo(self.files[0])
            info.type = tarfile.SYMTYPE
            info.linkname = "escape"
            package.addfile(info, io.BytesIO())
        with self.assertRaisesRegex(RuntimeError, "archive_layout"):
            unpack(path, self.root)


if __name__ == "__main__":
    unittest.main()
