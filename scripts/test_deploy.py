"""Isolated Linux deployment checks. Set SCIFLEET_TEST_BINARY to exercise HTTP."""

import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import tarfile
import tempfile
import time
import unittest
import urllib.error
import urllib.request

from deploy import ROOT
from unittest.mock import patch
import activate


class Deployment(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.gui = self.home / "gui"
        self.gui.mkdir()
        self.dist = self.home / "dist"
        (self.dist / "assets").mkdir(parents=True)
        self.env = dict(
            HOME=str(self.home),
            PATH=os.environ["PATH"],
            SCIFLEET_GUI_DIR=str(self.gui),
            SCIFLEET_STATE_DIR=str(self.home / "state"),
        )

    def deploy(self, *args, ok=True):
        result = subprocess.run(
            ["python3", str(ROOT / "scripts/deploy.py"), *args],
            env=self.env,
            capture_output=True,
        )
        self.assertEqual(result.returncode == 0, ok, result.stderr)

    def build(self, tag):
        path = f"assets/index-{tag}.js"
        (self.dist / path).write_text(tag)
        (self.dist / "index.html").write_text(f'<script src="/{path}"></script>')
        self.deploy("gui", "--dist", self.dist)
        (self.dist / path).unlink()
        return json.loads((self.gui / "current.json").read_bytes())[0]

    def test_invalid_publication(self):
        first = self.build("11111111")
        self.deploy("gui", "--dist", self.dist, ok=False)
        self.assertEqual(json.loads((self.gui / "current.json").read_bytes()), [first])
        self.build("22222222")
        (self.gui / first).write_text("invalid")
        self.deploy("rollback", ok=False)
        self.deploy("status")

    @unittest.skipUnless(os.environ.get("SCIFLEET_TEST_BINARY"), "needs a compiled CLI")
    def test_live_switch(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            addr = f"127.0.0.1:{sock.getsockname()[1]}"
        self.env["SCIFLEET_HTTP_API_ADDR"] = addr
        first = self.build("11111111")
        with subprocess.Popen(
            [os.environ["SCIFLEET_TEST_BINARY"], "serve", "--foreground"],
            env=self.env,
            cwd=self.home,
        ) as proc:

            def get(path, code=200, drain=None):
                req = urllib.request.Request("http://" + addr + path)
                if drain is not None:
                    req.method = "PUT"
                    req.data = json.dumps(drain).encode()
                    req.add_header("Content-Type", "application/json")
                    req.add_header(
                        "Authorization",
                        "Bearer "
                        + (self.home / "state/gateway.token").read_text().strip(),
                    )
                try:
                    resp = urllib.request.urlopen(req, timeout=5)
                except urllib.error.HTTPError as exc:
                    resp = exc
                with resp:
                    self.assertEqual(resp.status, code, path)
                    if path.endswith(".js") and code == 200:
                        self.assertIn("immutable", resp.headers["Cache-Control"])
                    return resp.read()

            try:
                for _ in range(200):
                    self.assertIsNone(proc.poll())
                    try:
                        get("/api/health")
                        break
                    except urllib.error.URLError:
                        time.sleep(0.1)
                self.assertEqual(json.loads(get("/api/ready"))["gui"], first)
                second = self.build("22222222")
                self.assertEqual(json.loads(get("/api/version"))["gui"], second)
                self.assertIn(b"22222222", get("/"))
                self.assertEqual(get("/assets/index-11111111.js"), b"11111111")
                get("/assets/../current.json", 404)
                get("/assets/%2e%2e/current.json", 404)
                self.deploy("rollback")
                self.assertIn(b"11111111", get("/"))
                get("/api/v1/gateway/drain", 401)
                self.assertTrue(
                    json.loads(get("/api/v1/gateway/drain", drain=True))["idle"]
                )
                get("/api/ready", 503)
                get("/api/v1/gateway/drain", drain=False)
                get("/api/ready")
                (self.gui / first).write_text("broken")
                get("/api/ready", 503)
                get("/", 503)
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=30)
            self.assertEqual(proc.returncode, 0)

    def test_managed_activation(self):
        old = self.home / "old"
        new = self.home / "new"
        current = self.home / ".scifleet-current"
        previous = self.home / ".scifleet-previous"
        candidate = self.home / ".scifleet-candidate"
        for path, link in ((old, current), (new, candidate)):
            path.mkdir()
            link.symlink_to(path)
            (path / "storage-epoch").write_text("1")
        with (
            patch.object(activate, "running", return_value=old / "scifleet"),
            patch.object(activate, "systemctl") as ctl,
            patch.object(activate, "request") as request,
            patch.object(activate, "restart") as restart,
        ):
            ctl.return_value = "123"
            request.return_value = {"idle": False, "pid": 123}
            with self.assertRaisesRegex(RuntimeError, "pending"):
                activate.activate(self.home)
            request.assert_called_with(False)
            restart.assert_not_called()
            request.return_value = {"idle": True, "pid": 123}
            restart.side_effect = [RuntimeError("readiness"), None]
            with self.assertRaisesRegex(RuntimeError, "readiness"):
                activate.activate(self.home)
            ctl.assert_called_with("stop")
            restart.assert_called_with(old)
            self.assertEqual(current.resolve(), old)
            self.assertEqual(candidate.resolve(), new)
            restart.side_effect = None
            activate.activate(self.home)
            self.assertEqual(current.resolve(), new)
            self.assertEqual(previous.resolve(), old)

    def test_server_rollback(self):
        package = self.home / "scifleet-x86_64-unknown-linux-gnu.tar.gz"
        install = self.home / "bin"
        self.env.update(
            SCIFLEET_INSTALL_DIR=str(install), SCIFLEET_PACKAGE_DIR=str(self.home)
        )

        def run(*args, ok=True):
            result = subprocess.run(
                ["bash", ROOT / "scripts/install.sh", *args],
                env=self.env,
                capture_output=True,
            )
            self.assertEqual(result.returncode == 0, ok, result.stderr)

        def build(version, epoch):
            self.env["SCIFLEET_VERSION"] = version
            (self.dist / "storage-epoch").write_text(epoch)
            (self.dist / "embedding-licenses").mkdir(exist_ok=True)
            for name in [
                "scifleet",
                "scifleet-embed-worker",
                "scifleet-embed-worker-gpu",
            ]:
                file = self.dist / name
                file.write_text(f"#!/bin/sh\necho {version}\n")
                file.chmod(0o755)
            with tarfile.open(package, "w:gz") as tar:
                for file in self.dist.iterdir():
                    tar.add(file, arcname=file.name)
            (self.home / "SHA256SUMS").write_text(
                hashlib.sha256(package.read_bytes()).hexdigest() + "  " + package.name
            )

        build("one", "1")
        run()
        build("two", "1")
        run("--stage")
        self.assertIn("one", (install / "scifleet").read_text())
        run("--update")
        run("--rollback")
        for name in ("scifleet", "scifleet-embed-worker", "scifleet-embed-worker-gpu"):
            self.assertIn("one", (install / name).read_text())
        build("three", "2")
        run("--update")
        run("--rollback", ok=False)
        self.assertIn("three", (install / "scifleet").read_text())


if __name__ == "__main__":
    unittest.main()
