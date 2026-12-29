"""Exercise the CLI archive against disposable state. Only aggregate results leave it."""

import argparse
import hashlib
import json
import os
import platform
import secrets
import shutil
import socket
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread


def require(condition, code):
    if not condition:
        raise RuntimeError(code)


def unpack(archive, root):
    suffix = ".exe" if os.name == "nt" else ""
    cli = "autonomics" + suffix
    worker = "autonomics-embed-worker" + suffix
    gpu = "autonomics-embed-worker-gpu" + suffix
    compressed = zipfile.is_zipfile(archive)
    with zipfile.ZipFile(archive) if compressed else tarfile.open(archive) as package:
        for item in package.infolist() if compressed else package:
            if item.is_dir() if compressed else item.isdir():
                continue
            name = (item.filename if compressed else item.name).replace("\\", "/")
            path = root / name
            require(
                (compressed or item.isfile())
                and ".." not in Path(name).parts
                and root in path.resolve().parents
                and (name in (cli, worker, gpu) or name.startswith("embedding-licenses/"))
                and not name.endswith((".gguf", "tokenizer.json")),
                "archive_layout",
            )
            path.parent.mkdir(parents=True, exist_ok=True)
            with (
                package.open(item) if compressed else package.extractfile(item) as src,
                path.open("xb") as dst,
            ):
                shutil.copyfileobj(src, dst)
    if (root / gpu).is_file():
        (root / gpu).chmod(0o755)
    for name in (cli, worker):
        (root / name).chmod(0o755)
    for name in ("harrier", "llama.cpp"):
        require(
            any(
                p.is_file() and p.stat().st_size
                for p in (root / "embedding-licenses" / name).rglob("*")
            ),
            "missing_license",
        )
    return root / cli


def until(fn, seconds=180):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(0.25)
    raise RuntimeError("timeout_" + fn.__name__)


@contextmanager
def gateway(exe, stopped=False, startup_timeout=60):
    home = exe.parent / "home"
    home.mkdir(exist_ok=True)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        addr = "127.0.0.1:" + str(sock.getsockname()[1])
    token = secrets.token_hex(32)
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper()
        in ("SYSTEMROOT", "TEMP", "TMP", "WINDIR", "COMSPEC", "PATH", "LANG")
    }
    env.update(
        AUTONOMICS_DAEMON_CHILD="1",
        HOME=str(home),
        USERPROFILE=str(home),
        APPDATA=str(home),
        LOCALAPPDATA=str(home),
        AUTONOMICS_STATE_DIR=str(home),
        AUTONOMICS_DATA_DIR=str(home / "data"),
        AUTONOMICS_HTTP_API_TOKEN=token,
        AUTONOMICS_HTTP_API_ADDR=addr,
    )
    if stopped:
        env["AUTONOMICS_HARRIER_STOP_INSTALLS"] = "1"
    elif os.getenv("AUTONOMICS_EMBEDDING_MIRROR"):
        env["AUTONOMICS_EMBEDDING_MIRROR"] = os.environ["AUTONOMICS_EMBEDDING_MIRROR"]
    proc = subprocess.Popen(
        [str(exe), "serve"],
        env=env,
        cwd=home,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def api(path, body=None, method=None, revision=None, reject=None):
        headers = {
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        }
        if revision is not None:
            headers["If-Match"] = f'"{revision}"'
        req = urllib.request.Request(
            "http://" + addr + "/api/v1/" + path,
            None if body is None else json.dumps(body).encode(),
            headers,
            method=method,
        )
        try:
            with opener.open(req, timeout=90) as resp:
                data = resp.read()
        except urllib.error.HTTPError as e:
            if reject == e.code:
                return e.read()
            raise RuntimeError(
                "http_" + str(e.code) + "_" + path.split("/")[0]
            ) from None
        require(not reject, "unexpected_success")
        return json.loads(data) if data else None

    def startup():
        require(proc.poll() is None, "gateway_exit")
        try:
            return api("embedding/runtime")
        except urllib.error.URLError:
            return None

    try:
        until(startup, startup_timeout)
        api.pid = proc.pid
        yield api
    finally:
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def ready(api, base, seconds=180):
    def indexed():
        state = api(base)
        require(state["phase"] != "failed", "index_failed")
        return state if state["phase"] == "ready" else None

    return until(indexed, seconds)


def exercise(api, pin, report):
    entries = "wiki/entries"
    old = "Copper rails expand in summer. TRACK083"
    new = "Snow reflects sunlight. ALBEDO937"
    shared = api(entries, dict(title="Observations", content=""))["id"]
    other = api(entries, dict(title="Notebook", content=""))["id"]
    item = entries + "/" + shared
    api(
        item + "/cells",
        dict(mtime=api(item)["mtime"], cells=[dict(kind="md", body=old)]),
        "PUT",
    )
    cell = api(item + "/cells")["cells"][0]["id"]
    api(f"{entries}/{other}/cell-references/{cell}", {}, "PUT")
    article = api(
        "bib/articles",
        dict(title="Lunar geology", abstract_text="Basalt covers lunar plains."),
    )
    bases = ["wiki/search/semantic/v2", "bib/search/semantic/v2"]
    for base in bases:
        plan = api(base + "/plan", dict(profile=pin))
        api(base, dict(plan_id=plan["plan_id"]), "PUT", plan["revision"])
        ready(api, base)

    def wiki(q):
        return api("wiki/search/v2", dict(query=q, mode="hybrid", limit=50))

    bib = api(
        "bib/search/v2",
        dict(
            semantic_query="月球的岩石",
            mode="hybrid",
            page_size=50,
            include_articles=True,
        ),
    )
    require(
        bib["retrieval"]["hits"][article["article"]["id"]]["semantic_evidence"],
        "article_evidence",
    )

    def evidence(q, marker):
        result = wiki(q)
        require(result["effective_mode"] == "hybrid", "wiki_fallback")
        matches = set()
        for hit in result["hits"]:
            ev = hit.get("evidence")
            if ev and ev["cell_id"] == cell and marker in ev["snippet"]:
                matches.add(hit["entry_id"])
        require(matches == {shared, other}, "shared_evidence")

    evidence("夏天的铁轨", "TRACK083")
    api("wiki/cells/" + cell, dict(kind="md", expected_body=old, body=new), "PUT")
    ready(api, bases[0])
    evidence("积雪反光", "ALBEDO937")
    require("TRACK083" not in json.dumps(wiki("TRACK083")), "stale_evidence")
    with ThreadPoolExecutor(4) as pool:
        replies = list(pool.map(wiki, ["snow", "反光", "albedo", "sunlight"]))
    require(all(r["effective_mode"] == "hybrid" for r in replies), "concurrency")
    report["clients"] = len(replies)
    for base in bases:
        for action in ("disable", "resume"):
            api(
                base + "/maintenance",
                dict(action=action),
                revision=api(base)["revision"],
            )
            if action == "disable":
                require(not api(base)["enabled"], "disable")
                if base == bases[0]:
                    api(
                        "wiki/search/v2",
                        dict(query="ALBEDO937", mode="hybrid", fallback="lexical"),
                        reject=403,
                    )
                    require(
                        api("wiki/search/v2", dict(query="ALBEDO937"))["hits"],
                        "keyword",
                    )
        ready(api, base)
    evidence("反光", "ALBEDO937")
    api("embedding/runtime/unload", pin)
    require(not api("embedding/runtime")["pid"], "unload")


def install(exe, api, pin, package):
    if package:
        inbox = exe.parent / "home/embeddings/inbox"
        inbox.mkdir(parents=True)
        for name in ("harrier-q8_0.gguf", "tokenizer.json"):
            shutil.copyfile(package / name, inbox / name)
    api("embedding/installations", pin)

    def installed():
        state = api("embedding/runtime")
        job = state["job"]
        require(job["phase"] != "failed", job.get("error") or "install_failed")
        return job["phase"] == "ready" and state["installed"]

    until(installed, 900)
    if package:
        shutil.rmtree(inbox)


@contextmanager
def disabled_endpoint(report):
    class Counter(BaseHTTPRequestHandler):
        def handle(self):
            report["disabled_endpoint_connections"] += 1
            self.close_connection = True

    report["disabled_endpoint_connections"] = 0
    with HTTPServer(("127.0.0.1", 0), Counter) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()
    require(report["disabled_endpoint_connections"] == 0, "unexpected_external_call")


def run(args, report):
    with tempfile.TemporaryDirectory() as tmp, disabled_endpoint(report) as endpoint:
        exe = unpack(args.archive, Path(tmp).resolve())
        with gateway(exe) as api:
            config = api("embedding-config")
            config.update(enabled=False, model="disabled", base_url=endpoint)
            api("embedding-config", {"config": config}, "PUT")
            cat = api("embedding/catalog")
            pin = cat["builtin_default"]
            state = api("embedding/runtime")
            report.update(
                platform=state["platform"], space_id=cat["presets"][0]["space_id"]
            )
            require(
                state["worker_available"]
                and not state["installed"]
                and not state["pid"],
                "startup",
            )
            require(
                state["install_allowed"]
                == cat["presets"][0]["install_allowed"]
                == (not args.closed),
                "rollout",
            )
            api("wiki/search/v2", dict(query="offline", mode="lexical"))
            api("bib/search/v2", dict(query="offline", mode="lexical"))
            require(not api("embedding/runtime")["pid"], "unexpected_inference")
            if args.closed:
                require(
                    b"installation_paused"
                    in api("embedding/installations", pin, reject=503),
                    "pause",
                )
                return
            inbox = exe.parent / "home/embeddings/inbox"
            inbox.mkdir(parents=True)
            for filename in ("harrier-q8_0.gguf", "tokenizer.json"):
                (inbox / filename).write_bytes(b"invalid")
            api("embedding/installations", pin)

            def invalid_rejected():
                status = api("embedding/runtime")
                require(
                    not status["installed"] and not status["pid"], "invalid_published"
                )
                return status["job"]["phase"] == "failed"

            until(invalid_rejected, 30)
            shutil.rmtree(inbox)
            install(exe, api, pin, args.package)
        with gateway(exe, stopped=True) as api:
            require(
                b"installation_paused"
                in api("embedding/installations", pin, reject=503),
                "restart_pause",
            )
            require(api("embedding-config") == config, "legacy_settings_changed")
            api(f"embedding/profiles/{pin['id']}/probe", pin)
            exercise(api, pin, report)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--package", type=Path)
    parser.add_argument("--closed", action="store_true")
    args = parser.parse_args()
    report = dict(
        os=platform.system(),
        arch=platform.machine(),
        cpus=os.cpu_count(),
        closed=args.closed,
        passed=False,
    )
    try:
        with args.archive.open("rb") as src:
            report["archive_sha256"] = hashlib.file_digest(src, "sha256").hexdigest()
        run(args, report)
        report["passed"] = True
    except Exception as error:
        report["failure"] = (
            str(error) if isinstance(error, RuntimeError) else type(error).__name__
        )
        raise
    finally:
        args.output.write_text(json.dumps(report, indent=2) + "\n")
