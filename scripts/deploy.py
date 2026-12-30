"""Publish a SciFleet GUI without rebuilding or restarting the gateway."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
GUI = ROOT / "apps/gui"
MIME = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".wasm": "application/wasm",
    ".webmanifest": "application/manifest+json",
}


def atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
    try:
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def put(root, data):
    digest = hashlib.sha256(data).hexdigest()
    path = root / digest
    if path.is_symlink() or not path.exists() or path.read_bytes() != data:
        atomic(path, data)
    return digest


def load(root, digest):
    if not re.fullmatch("[0-9a-f]{64}", digest):
        raise ValueError("invalid object name")
    path = root / digest
    data = path.read_bytes()
    if path.is_symlink() or hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"invalid object {digest}")
    return data


def publish(root, dist):
    files = {}
    for path in sorted(dist.rglob("*")):
        if path.is_symlink():
            raise ValueError(f"unexpected link {path}")
        if not path.is_file():
            continue
        name = path.relative_to(dist).as_posix()
        if name == "index.html":
            name = ""
        elif name != "manifest.webmanifest" and not name.startswith(
            ("assets/", "icons/", "excalidraw/fonts/")
        ):
            continue
        files["/" + name] = [
            put(root, path.read_bytes()),
            MIME.get(path.suffix, "application/octet-stream"),
        ]
    return put(root, json.dumps({"api": 1, "files": files}, sort_keys=True).encode())


def verify(root, digest):
    manifest = json.loads(load(root, digest))
    if manifest["api"] != 1:
        raise ValueError("unsupported GUI API")
    files = manifest["files"]
    index = load(root, files["/"][0]).decode()
    entries = re.findall(r'(?:src|href)="(/assets/[^"]+)"', index)
    if not entries or any(name not in files for name in entries):
        raise ValueError("missing GUI entry point")
    for obj, _ in files.values():
        load(root, obj)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command", choices=["gui", "rollback", "status", "gateway", "activate"]
    )
    parser.add_argument("--root", type=Path, default=os.getenv("SCIFLEET_GUI_DIR"))
    parser.add_argument("--dist", type=Path, help="publish an already built GUI")
    args = parser.parse_args()
    start = time.monotonic()
    if args.command == "activate":
        from activate import activate

        activate(Path(os.getenv("SCIFLEET_INSTALL_DIR", Path.home() / ".local/bin")))
    elif args.command == "gateway":
        subprocess.run(["npm", "run", "build:gateway"], cwd=GUI, check=True)
        commit = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
        ).strip()
        subprocess.run(
            ["cargo", "build", "--release", "--locked", "--timings", "-p", "scifleet"],
            cwd=ROOT,
            env=dict(os.environ, SCIFLEET_BUILD_COMMIT=commit),
            check=True,
        )
    else:
        root = args.root
        if not root or not root.is_absolute():
            parser.error("set SCIFLEET_GUI_DIR or --root to an absolute directory")
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        pointer = root / "current.json"
        lock = root / ".publish"
        lock.mkdir()
        try:
            ids = json.loads(pointer.read_bytes()) if pointer.exists() else []
            if args.command == "gui":
                if not args.dist:
                    subprocess.run(["npm", "run", "build:gui"], cwd=GUI, check=True)
                digest = publish(root, args.dist or GUI / "dist")
                if ids[:1] != [digest]:
                    ids = [digest] + ids[:1]
            elif args.command == "rollback":
                if len(ids) != 2:
                    parser.error("no previous GUI")
                ids.reverse()
            if not ids:
                parser.error("no published GUI")
            verify(root, ids[0])
            if args.command != "status":
                atomic(pointer, json.dumps(ids).encode())
            print("GUI", ids[0])
        finally:
            lock.rmdir()
    print(f"elapsed {time.monotonic() - start:.2f}s")


if __name__ == "__main__":
    main()
