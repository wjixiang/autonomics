"""Activate a staged Linux release under the SciFleet user service."""

import http.client
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time


def systemctl(*args):
    return subprocess.check_output(
        ["systemctl", "--user", *args, "scifleet.service"], text=True, timeout=150
    ).strip()


def running():
    pid = int(systemctl("show", "--property=MainPID", "--value"))
    return Path(f"/proc/{pid}/exe").resolve(strict=True)


def request(drain=None, *, status=False):
    state = Path(os.getenv("SCIFLEET_STATE_DIR", Path.home() / ".scifleet"))
    host, port = os.getenv("SCIFLEET_HTTP_API_ADDR", "127.0.0.1:8765").rsplit(":", 1)
    if host != "127.0.0.1":
        raise ValueError("managed activation requires IPv4 loopback")
    conn = http.client.HTTPConnection(host, int(port), timeout=5)
    try:
        if drain is None and not status:
            conn.request("GET", "/api/ready")
        else:
            token = (
                os.getenv("SCIFLEET_HTTP_API_TOKEN")
                or (state / "gateway.token").read_text().strip()
            )
            headers = {
                "Content-Type": "application/json",
                "Authorization": "Bearer " + token,
            }
            if status:
                conn.request("GET", "/api/v1/gateway/status", headers=headers)
            else:
                conn.request("PUT", "/api/v1/gateway/drain", json.dumps(drain), headers)
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f"gateway returned {response.status}")
        return json.loads(response.read())
    finally:
        conn.close()


def restart(release):
    systemctl("restart")
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        try:
            if running() == release / "scifleet" and request()["status"] == "ok":
                return
        except (OSError, RuntimeError, http.client.HTTPException):
            pass
        time.sleep(0.5)
    raise RuntimeError(f"gateway readiness failed for {release}")


def activate(directory):
    lock = directory / ".scifleet-server-lock"
    lock.mkdir()
    try:
        current = directory / ".scifleet-current"
        previous = directory / ".scifleet-previous"
        candidate = directory / ".scifleet-candidate"
        old = current.resolve(strict=True)
        new = candidate.resolve(strict=True)
        if running() != old / "scifleet" or new == old:
            raise RuntimeError("expected the current managed release to be running")
        epoch = (old / "storage-epoch").read_bytes()
        if not epoch.strip().isdigit() or epoch != (new / "storage-epoch").read_bytes():
            raise RuntimeError("storage compatibility unconfirmed")
        request()
        if request(status=True)["pid"] != int(
            systemctl("show", "--property=MainPID", "--value")
        ):
            raise RuntimeError("gateway PID does not match the user service")
        try:
            if not request(True)["idle"]:
                raise RuntimeError(
                    "live ACP sessions or pending tasks, retry when idle"
                )
        except Exception:
            request(False)
            raise
        with tempfile.TemporaryDirectory(dir=directory) as tmp:

            def switch(target, dest):
                link = Path(tmp) / "link"
                link.symlink_to(target)
                link.replace(dest)

            try:
                switch(old, previous)
                switch(new, current)
            except Exception:
                request(False)
                raise
            try:
                restart(new)
            except Exception:
                systemctl("stop")
                switch(old, current)
                restart(old)
                raise
            candidate.unlink()
    finally:
        lock.rmdir()
