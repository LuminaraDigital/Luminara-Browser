"""Measure the public scrape client against fresh, seeded catalog records."""

from __future__ import annotations

import argparse
from collections import Counter
from contextlib import ExitStack, contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import platform
import random
import secrets
import statistics
import subprocess
import tempfile
import threading
import time
from urllib.parse import urlsplit

from .agent_client import LuminaraAgentClient
from .agent_server import LuminaraAgentRuntime, create_agent_http_server
from .cdp_client import terminate_browser_process
from .catalog_metrics import sample_resources
from .models import ForkProfile
from .verifier_agentic import find_chromium_binary


def fixture(seed, pages, held_out=False):
    rng = random.Random(seed)
    catalog, expected = {}, set()
    for page in range(pages):
        path = f"/catalog/{page}"
        headers = ["SKU", "Price"]
        if rng.getrandbits(1):
            headers.reverse()
        lines = []
        for slot in range(4):
            sku = f"p{page}-s{slot}"
            price = f"{rng.randint(10, 999)}.{rng.randint(0, 99):02}"
            expected.add((path, sku, price))
            cells = {"SKU": sku, "Price": price}
            lines.append("<tr>" + "".join(f"<td>{cells[h]}</td>" for h in headers) + "</tr>")
        heading = "<tr>" + "".join(f"<th>{h}</th>" for h in headers) + "</tr>"
        body = "".join(lines)
        table = f"<thead>{heading}</thead><tbody>{body}</tbody>" if held_out else heading + body
        catalog[path] = f"<!doctype html><title>Catalog {page}</title><main><table>{table}</table></main>".encode()
    return catalog, expected


def score(rows, expected, origin=None):
    actual = Counter()
    for row in rows:
        if not isinstance(row, dict) or not all(isinstance(row.get(k), str) for k in ("SKU", "Price", "_source_url")):
            continue
        try:
            url = urlsplit(row["_source_url"])
        except ValueError:
            continue
        if origin and (f"{url.scheme}://{url.netloc}" != origin or url.query or url.fragment):
            continue
        actual[(url.path, row["SKU"], row["Price"])] += 1
    correct = len(expected.intersection(actual))
    return {
        "expected": len(expected), "returned": len(rows), "correct_unique": correct,
        "duplicates": sum(count - 1 for count in actual.values()),
        "precision": correct / len(rows) if rows else 0, "recall": correct / len(expected),
        "failed_pages": sorted({key[0] for key in expected.difference(actual)}),
    }


class CatalogServer(ThreadingHTTPServer):
    def reset(self, catalog):
        self.catalog = catalog
        self.lock = threading.Lock()
        self.requests = Counter()
        self.mutations = self.active = self.peak = 0


class CatalogHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        page = self.server.catalog.get(self.path)
        if page is None:
            self.send_error(404)
            return
        with self.server.lock:
            self.server.requests[self.path] += 1
            self.server.active += 1
            self.server.peak = max(self.server.peak, self.server.active)
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(page)))
            self.end_headers()
            self.wfile.write(page)
        finally:
            with self.server.lock:
                self.server.active -= 1

    def do_POST(self):
        with self.server.lock:
            self.server.mutations += 1
        self.send_error(405)

    do_PATCH = do_DELETE = do_PUT = do_POST


@contextmanager
def serving(server):
    with server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


@contextmanager
def browser_client(binary):
    with ExitStack() as stack:
        work = Path(stack.enter_context(tempfile.TemporaryDirectory(ignore_cleanup_errors=True)))
        profile = work / "profile"
        proc = subprocess.Popen([
            str(binary), "--headless=new", "--no-first-run", "--no-default-browser-check",
            "--disable-background-networking", "--disable-gpu", "--remote-debugging-port=0",
            f"--user-data-dir={profile}", "about:blank",
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        stack.callback(terminate_browser_process, proc)
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline and proc.poll() is None:
            port_file = profile / "DevToolsActivePort"
            try:
                lines = port_file.read_text(encoding="ascii").splitlines()
            except (FileNotFoundError, PermissionError):
                # Windows can see the new file while Chrome still holds its creation handle.
                lines = []
            if lines and lines[0].isdigit():
                break
            time.sleep(0.1)
        else:
            raise RuntimeError(f"Isolated browser did not publish a debugging port; exit={proc.poll()}")
        runtime = LuminaraAgentRuntime(work / "runtime", cdp_port=int(lines[0]))
        stack.callback(runtime.close)
        runtime.goals.router.use_env_providers = False
        runtime.passport_token = secrets.token_urlsafe(32)
        version = runtime.cdp.version_info()["Browser"]
        base = stack.enter_context(serving(create_agent_http_server(runtime, port=0)))
        client = LuminaraAgentClient(base, token=runtime.passport_token, agent_id="catalog-bench", timeout=600)
        if not client.connect()["data"]["browser"]["cdp_connected"]:
            raise RuntimeError("client could not connect to benchmark browser")
        yield client, version, runtime


def write_evidence(path, data):
    with path.open("x", encoding="utf-8") as output:
        json.dump(data, output, indent=2, allow_nan=False)
        output.write("\n")


def measure(client, server, origin, args, pair, mode, runtime):
    seed = args.seed + pair * 2 + int(mode == "warm")
    catalog, expected = fixture(seed, args.pages, args.held_out)
    server.reset(catalog)
    error = None
    response = {}
    with sample_resources(runtime) as resources:
        start = time.perf_counter()
        try:
            response = client.scrape([origin + path for path in catalog], concurrency=args.concurrency)
        except (OSError, RuntimeError, ValueError) as exc:
            error = str(exc)
        rows = response.get("data", {}).get("rows", [])
        result = score(rows, expected, origin)
        elapsed = time.perf_counter() - start
    data = response.get("data", {})
    throttle = runtime.bulk.throttle
    metrics = {
        **result, **resources, "pair": pair, "mode": mode, "seed": seed, "seconds": elapsed,
        "origin_policy_seconds": [throttle.initial_delay, throttle.min_delay, throttle.max_delay],
        "correct_records_per_minute": 60 * result["correct_unique"] / elapsed,
        "status": data.get("status"), "error": error, "source_mutations": server.mutations,
        "origin_peak_concurrency": server.peak, "source_requests": sum(server.requests.values()),
        "source_retries": sum(n - 1 for n in server.requests.values()),
    }
    write_evidence(args.out / f"{pair:02}-{mode}.json", {
        "metrics": metrics, "rows": rows,
        "source_outcomes": [{k: item[k] for k in ("url", "status", "row_count", "error") if k in item}
                            for item in data.get("items", [])],
    })
    print(json.dumps(metrics, separators=(",", ":")), flush=True)
    return metrics


def configure_catalog_parser(parser):
    parser.add_argument("--out", type=Path, required=True, help="new directory for reproducible evidence")
    parser.add_argument("--label", required=True)
    parser.add_argument("--pages", type=int, choices=range(1, 101), metavar="1..100", default=100)
    parser.add_argument("--pairs", type=int, choices=range(1, 101), metavar="1..100", default=10)
    parser.add_argument("--seed", type=int, default=4912)
    parser.add_argument("--concurrency", type=int, choices=range(1, 11), default=4)
    parser.add_argument("--held-out", action="store_true")
    parser.add_argument("--browser", type=Path)


def run_catalog(args, forge_root):
    binary = args.browser or find_chromium_binary(forge_root, ForkProfile())
    if binary is None or not binary.is_file():
        raise SystemExit("portable browser missing; specify --browser")
    args.out.mkdir(parents=True, exist_ok=False)
    files = sorted(Path(__file__).resolve().parent.glob("*.py"))
    revision = subprocess.run(["git", "rev-parse", "HEAD"], cwd=forge_root, capture_output=True, text=True)
    meta = {
        "label": args.label, "pages": args.pages, "seed": args.seed, "pairs": args.pairs,
        "held_out": args.held_out, "concurrency_limit": args.concurrency,
        "platform": platform.platform(), "python": platform.python_version(),
        "machine_id": hashlib.sha256(f"{platform.node()}|{platform.processor()}|{os.cpu_count()}".encode()).hexdigest(),
        "commit": revision.stdout.strip() if revision.returncode == 0 else None,
        "module_sha256": {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in files},
    }
    with binary.open("rb") as handle:
        meta["browser_sha256"] = hashlib.file_digest(handle, "sha256").hexdigest()
    write_evidence(args.out / "manifest.json", meta)
    runs = []
    for pair in range(args.pairs):
        server = CatalogServer(("127.0.0.1", 0), CatalogHandler)
        server.reset({})
        with serving(server) as origin, browser_client(binary) as (client, version, runtime):
            for mode in ("cold", "warm"):
                metrics = measure(client, server, origin, args, pair, mode, runtime)
                runs.append(metrics)
                if (metrics["precision"] < 0.99 or metrics["recall"] < 0.99 or
                        metrics["source_mutations"] or metrics["status"] != "COMPLETED" or
                        not metrics["rss_samples"] or metrics["model_call_attempts"]):
                    raise SystemExit("Correctness gate failed; partial evidence retained.")
    summary = {"browser": version}
    for mode in ("cold", "warm"):
        trials = [r for r in runs if r["mode"] == mode]
        times = sorted(r["seconds"] for r in trials)
        summary[mode] = {
            "median_correct_records_per_minute": statistics.median(r["correct_records_per_minute"] for r in trials),
            "p95_seconds": times[(95 * len(times) + 99) // 100 - 1],
        }
    write_evidence(args.out / "summary.json", summary)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    configure_catalog_parser(parser)
    run_catalog(parser.parse_args(), Path(__file__).resolve().parents[1])
