"""Explicit, slow 10k Wiki / 100k bibliography gate for a local CLI archive."""

import argparse
import json
import math
import os
import platform
import shutil
import statistics
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from hashlib import file_digest
from pathlib import Path

from capacity_seed import document, seed
from package_smoke import gateway, install, require, unpack


def usage(home):
    size = 0
    for path in home.rglob("*"):
        try:
            if path.is_file() and "embeddings" not in path.relative_to(home).parts:
                size += path.stat().st_size
        except FileNotFoundError:  # WAL rollover
            continue
    return size


def rss_mib(pid):
    if sys.platform != "linux" or not pid:
        return None
    for line in Path(f"/proc/{pid}/status").read_text().splitlines():
        if line.startswith("VmRSS:"):
            return int(line.split()[1]) / 1024
    return None


def measure(api, lib, count, rounds, hybrid=False):
    def query(i):
        topic = f"sample{(i * 7919) % count:07}"
        params = dict(query=topic, mode="lexical")
        if hybrid:
            params = {
                "semantic_query" if lib == "bib" else "query": topic,
                "mode": "hybrid",
            }
        start = time.monotonic()
        response = api(lib + "/search/v2", params)
        elapsed = (time.monotonic() - start) * 1000
        require(response["hits"], "missing_hit")
        if hybrid:
            require(
                response.get("retrieval") or response.get("effective_mode") == "hybrid",
                "unexpected_fallback",
            )
        return elapsed

    with ThreadPoolExecutor(4) as pool:
        warmup = list(pool.map(query, range(4)))
        start = time.monotonic()
        values = list(pool.map(query, range(rounds)))
    return dict(
        ms=values,
        warmup_ms=warmup,
        queries_per_s=rounds / (time.monotonic() - start),
        p50_ms=statistics.median(values),
        p95_ms=sorted(values)[math.ceil(0.95 * rounds) - 1],
    )


@contextmanager
def index_driver(api, exe, pin, fixture):
    # Isolate index persistence costs from inference. Only the unpacked
    # temporary copy changes. Probe, installation and queries use the CPU binary.
    if fixture is None:
        yield
        return
    require(sys.platform == "linux", "replay_requires_linux")
    api("embedding/runtime/unload", pin)
    worker = exe.with_name("autonomics-embed-worker")
    backup = worker.with_suffix(".native")
    worker.rename(backup)
    try:
        shutil.copyfile(Path(__file__).with_name("capacity_replay.py"), worker)
        worker.chmod(0o755)
        yield
    finally:
        api("embedding/runtime/unload", pin)
        backup.replace(worker)


def wait_for_index(api, base, expected):
    deadline = time.monotonic() + 48 * 3600
    last = 0
    while time.monotonic() < deadline:
        status = api(base)
        if status["phase"] == "ready":
            require(status["indexed_chunks"] == expected, "incomplete_coverage")
            return status["indexed_chunks"]
        if status["phase"] == "failed":
            raise RuntimeError("index_failed: " + str(status.get("last_error")))
        if time.monotonic() - last > 15:
            print(
                base,
                status["phase"],
                status.get("pending_entries"),
                status.get("progress"),
                flush=True,
            )
            last = time.monotonic()
        time.sleep(1 if expected > 500 else 0.1)
    raise TimeoutError("index_not_ready")


def run(args, report):
    with tempfile.TemporaryDirectory() as tmp:
        exe = unpack(args.archive, Path(tmp).resolve())
        home = exe.parent / "home"
        if args.fixture:
            with args.fixture.open("rb") as f:
                report["fixture_sha256"] = file_digest(f, "sha256").hexdigest()
            (exe.parent / "fixture.bin").symlink_to(args.fixture.resolve())
        if args.bulk:
            seed(home, args.wiki, args.bib)
        start = time.monotonic()
        print("starting gateway", flush=True)
        with gateway(exe, startup_timeout=1800) as api:
            report["startup_s"] = time.monotonic() - start
            pin = api("embedding/catalog")["builtin_default"]
            install(exe, api, pin, args.package)
            for lib, count in (("wiki", args.wiki), ("bib", args.bib)):
                if not count:
                    continue
                print("measuring", lib, count, flush=True)
                result = report[lib] = {"count": count}
                base = lib + "/search/semantic/v2"
                if not args.bulk:
                    for i in range(count):
                        title, body = document(i)
                        if lib == "wiki":
                            api("wiki/entries", dict(title=title, content=body))
                        else:
                            api("bib/articles", dict(title=title, abstract_text=body))
                result["before"] = measure(api, lib, count, args.rounds)
                result["gateway_before_mib"] = rss_mib(api.pid)
                before = usage(home)
                with index_driver(api, exe, pin, args.fixture):
                    start = time.monotonic()
                    plan = api(base + "/plan", dict(profile=pin))
                    require(
                        plan["entries" if lib == "wiki" else "documents"] == count,
                        "wrong_source_count",
                    )
                    api(base, dict(plan_id=plan["plan_id"]), "PUT", plan["revision"])
                    result["chunks"] = wait_for_index(
                        api, base, count * (2 if lib == "wiki" else 1)
                    )
                    result["index_s"] = time.monotonic() - start
                result["gateway_indexed_mib"] = rss_mib(api.pid)
                result["state_growth_bytes"] = usage(home) - before
                result["after"] = measure(api, lib, count, args.rounds)
                result["keyword_ratio"] = (
                    result["after"]["p95_ms"] / result["before"]["p95_ms"]
                )
                args.output.write_text(json.dumps(report, indent=2) + "\n")
                print("querying", lib, result["index_s"], flush=True)
                result["hybrid"] = measure(api, lib, count, args.rounds, True)
                result["gateway_after_search_mib"] = rss_mib(api.pid)
                result["cpu_worker_mib"] = rss_mib(api("embedding/runtime")["pid"])
                api("embedding/runtime/unload", pin)
                args.output.write_text(json.dumps(report, indent=2) + "\n")
                print("finished", lib, result["hybrid"]["p95_ms"], flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for name in ("archive", "package", "output"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--wiki", type=int, default=10000)
    parser.add_argument("--bib", type=int, default=100000)
    parser.add_argument("--rounds", type=int, default=100)
    parser.add_argument(
        "--bulk",
        action="store_true",
        help="Preseed fresh SQLite sources before migration",
    )
    parser.add_argument(
        "--fixture",
        type=Path,
        help="Linux only, replay precomputed document vectors during indexing",
    )
    args = parser.parse_args()
    require(
        min(args.wiki, args.bib) >= 0 and args.wiki + args.bib > 0 and args.rounds > 0,
        "invalid_size",
    )
    with args.archive.open("rb") as f:
        report = dict(
            os=platform.system(),
            cpus=os.cpu_count(),
            clients=4,
            bulk=args.bulk,
            index_driver="replay" if args.fixture else "cpu",
            archive_sha256=file_digest(f, "sha256").hexdigest(),
        )
    run(args, report)
    raise SystemExit(
        int(
            any(
                report[k]["keyword_ratio"] > 1.05
                for k in ("wiki", "bib")
                if k in report
            )
        )
    )
