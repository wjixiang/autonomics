"""Offline backup and restore of the default local bibliography (POSIX, Python 3.11+)."""
import argparse
from contextlib import closing
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import sqlite3
import tempfile
from urllib.parse import unquote


def inventory(root):
    files = {}
    pending = [root / "bib.db", root / "literature"]
    while pending:
        path = pending.pop()
        if path.is_symlink():
            raise ValueError(f"Symlink not supported: {path}")
        if path == root / "literature" and not path.exists():
            continue
        if path.is_dir() and path != root / "bib.db":
            pending.extend(path.iterdir())
        elif path.is_file() and path != root / "literature":
            with path.open("rb") as stream:
                files[path.relative_to(root).as_posix()] = {
                    "size": path.stat().st_size,
                    "sha256": hashlib.file_digest(stream, "sha256").hexdigest(),
                }
        else:
            raise ValueError(f"Missing or unsupported file: {path}")
    return files


def check_database(root, files):
    uri = (root / "bib.db").as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError("Database integrity check failed")
        if db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("Broken foreign key")
        refs = db.execute("""
            SELECT vfsPath,storageHash FROM itemAttachments WHERE linkMode<>3
            UNION ALL SELECT file_path,file_hash FROM fulltexts
            UNION ALL SELECT vfsExtractedPath,NULL FROM fulltextItems WHERE vfsExtractedPath IS NOT NULL
        """)
        for address, digest in refs:
            if not address:
                raise ValueError("Attachment without an original file address")
            if address.startswith("local://"):
                address = unquote(address[8:], errors="strict")
            elif address.startswith("vfs://"):
                address = address[6:]
            name = address.lstrip("/")
            if not name.startswith("literature/") or name not in files:
                raise ValueError(f"Missing or external object: {name}")
            if digest and digest.lower() != files[name]["sha256"]:
                raise ValueError(f"Database hash mismatch: {name}")
        return db.execute("SELECT COUNT(*) FROM articles").fetchone()[0]


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def publish(staging, destination):
    # The staging directory and destination are on the same filesystem.
    if destination.is_symlink() or destination.exists() and (
        not destination.is_dir() or any(destination.iterdir())
    ):
        raise ValueError("Destination must be absent or empty")
    for root, _, files in os.walk(staging, topdown=False):
        for name in files:
            with (Path(root) / name).open("rb") as stream:
                os.fsync(stream.fileno())
        sync_directory(root)
    os.rename(staging, destination)
    sync_directory(destination.parent)
    sync_directory(staging.parent)


def snapshot(action, source, destination):
    source = Path(source).resolve(strict=True)
    destination = Path(destination).absolute()
    if action == "backup" and os.getenv("AUTONOMICS_BIB_DB"):
        if Path(os.environ["AUTONOMICS_BIB_DB"]).resolve() != source / "bib.db":
            raise ValueError("Custom bibliography path is not supported")
    if destination.is_symlink() or source == destination.resolve() or source in destination.resolve().parents:
        raise ValueError("Use a separate destination outside the source")
    if destination.exists() and (not destination.is_dir() or any(destination.iterdir())):
        raise ValueError("Refusing to overwrite destination")
    if action == "backup":
        lock = os.open(source / "runtime.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(lock, "r+b") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return transfer(source, destination, True)
    if action != "restore":
        raise ValueError("Unknown action")
    return transfer(source, destination, False)


def transfer(source, destination, backup):
    manifest = source / "manifest.json"
    if not backup:
        if manifest.is_symlink():
            raise ValueError("Invalid manifest")
        expected = json.loads(manifest.read_text(encoding="utf8"))
        if expected["version"] != 1:
            raise ValueError("Unsupported snapshot version")
    files = inventory(source)
    if not backup and expected["files"] != files:
        raise ValueError("Manifest mismatch")
    required = sum(entry["size"] for entry in files.values())
    sidecars = [source / ("bib.db" + suffix) for suffix in ("-wal", "-journal", "-shm")]
    for path in sidecars:
        if path.is_symlink() or path.exists() and not path.is_file():
            raise ValueError("Invalid database sidecar")
        if path.exists():
            required += path.stat().st_size
    if not backup and any(p.exists() for p in sidecars):
        raise ValueError("Unexpected snapshot sidecar")
    destination.parent.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(destination.parent).free < required * 2:
        raise ValueError("Insufficient space for staging and database recovery")
    before = [(p.name, p.stat().st_size, p.stat().st_mtime_ns)
              for p in sidecars[:2] if p.exists()]
    with tempfile.TemporaryDirectory(dir=destination.parent) as name:
        stage = Path(name) / "library"
        stage.mkdir(mode=0o700)
        for path in files:
            target = stage / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / path, target)
        if inventory(stage) != files:
            raise ValueError("Copy verification failed")
        if backup:
            # Recover a copied WAL only. SQLite never opens the original Turso file.
            for path in sidecars[:2]:
                if path.exists() and path.stat().st_size:
                    shutil.copyfile(path, stage / path.name)
            if any((stage / p.name).exists() for p in sidecars):
                with closing(sqlite3.connect(stage / "bib.db")) as db:
                    db.execute("SELECT COUNT(*) FROM articles").fetchone()
                    if db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]:
                        raise ValueError("Could not checkpoint copied database")
                if any((stage / p.name).exists() for p in sidecars):
                    raise ValueError("Unresolved database sidecar")
        actual = inventory(stage)
        if any(actual[k] != v for k, v in files.items() if k != "bib.db") or (not backup and actual != files):
            raise ValueError("Copied bytes do not match source")
        count = check_database(stage, actual)
        if backup:
            after = [(p.name, p.stat().st_size, p.stat().st_mtime_ns)
                     for p in sidecars[:2] if p.exists()]
            if before != after or inventory(source) != files:
                raise ValueError("Source changed during backup")
            expected = dict(version=1, created=datetime.now(timezone.utc).isoformat(),
                            articles=count, files=actual)
            (stage / "manifest.json").write_text(json.dumps(expected, indent=2), encoding="utf8")
        elif count != expected["articles"]:
            raise ValueError("Record count mismatch")
        publish(stage, destination)
        return count


def scheduled(source, store, keep):
    """Run one offline timer tick. Only prune verified snapshots from this source."""
    if keep < 1:
        raise ValueError("Keep at least one verified generation")
    root = Path(store).resolve()
    source = Path(source).resolve(strict=True)
    if source == root or source in root.parents:
        raise ValueError("Snapshot store must be outside the source")
    key = hashlib.sha256(os.fsencode(source)).hexdigest()
    root = root / ("bibliography-" + key)
    if root.is_symlink():
        raise ValueError("Invalid store")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (root / ".timer.lock").open("a+b") as timer_lock:
        fcntl.flock(timer_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        current = root / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        count = snapshot("backup", source, current)
        # A clock rollback must not cause the just-created copy to be pruned.
        older = sorted((p for p in root.iterdir() if p.name < current.name
                        and re.fullmatch(r"[0-9]{8}T[0-9]{12}Z", p.name)
                        and p.is_dir() and not p.is_symlink()), reverse=True)
        for path in older[keep-1:]:
            manifest = path / "manifest.json"
            if not manifest.is_file() or manifest.is_symlink():
                continue
            meta = json.loads(manifest.read_text(encoding="utf8"))
            if meta.get("version") != 1 or inventory(path) != meta.get("files"):
                continue
            if any(p.name not in {"manifest.json", "bib.db", "literature"} for p in path.iterdir()):
                continue
            shutil.rmtree(path)
        print(current)
        return count


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["backup", "restore", "scheduled"])
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--keep", type=int, default=7, help="scheduled generations to keep")
    args = parser.parse_args()
    if args.action == "scheduled":
        count = scheduled(args.source, args.destination, args.keep)
    else:
        count = snapshot(args.action, args.source, args.destination)
    print(f"{args.action}: {count} articles")
