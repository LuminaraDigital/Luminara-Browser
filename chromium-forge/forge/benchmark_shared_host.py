"""Measure the public SDK against operator-issued site grants on real launchers."""

import argparse
from contextlib import contextmanager
import json
from pathlib import Path
import platform
import statistics
import sys
import time

from .agent_client import LuminaraAgentClient
from .benchmark_catalog import CatalogHandler, CatalogServer, fixture, score, serving, write_evidence


def run_host_pairs(share, out, *, host, pairs=10):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=False)
    schema = {"type": "object", "properties": {"SKU": {"type": "string"}, "Price": {"type": "string"}},
              "required": ["SKU", "Price"]}
    write_evidence(out / "manifest.json", {"host": host, "pairs": pairs, "python": platform.python_version(),
                                          "seed": 4912, "pages": 100, "concurrency": 4, "held_out": True})
    runs = []
    for pair in range(pairs):
        server = CatalogServer(("127.0.0.1", 0), CatalogHandler)
        marker = f"shared-teaching-row-{pair}"
        server.reset({"/shared": ("<!doctype html><title>Shared catalog</title><table><tr><th>SKU</th>"
                                  f"<th>Price</th></tr><tr><td>{marker}</td><td>1.00</td></tr></table>").encode()})
        with serving(server) as origin, share(origin + "/shared") as client:
            tabs = client.connect()["data"]["browser"]["tabs"]
            if len(tabs) != 1 or tabs[0]["url"] != origin + "/shared":
                raise RuntimeError("Client did not receive the operator-selected document")
            target = tabs[0]["target_id"]
            start = time.perf_counter()
            taught = client.extract(target_id=target, schema=schema, save_recipe=True)
            teaching_seconds = time.perf_counter() - start
            if taught.get("structured_data") != [{"SKU": marker, "Price": "1.00"}]:
                raise RuntimeError("Teaching sample did not match the visible document")
            for mode in ("cold", "warm"):
                seed = 4912 + pair * 2 + int(mode == "warm")
                pages, expected = fixture(seed, 100, held_out=True)
                server.reset(pages)
                start = time.perf_counter()
                handle = client.start_batch([origin + p for p in pages], concurrency=4, recipe=taught["recipe"])["data"]
                rows, outcomes, cursor = [], [], 0
                while True:
                    page = client.batch_progress(handle, cursor=cursor, limit=100)["data"]
                    cursor = page["next_cursor"]
                    for item in page["items"]:
                        source = item.get("final_url", item["url"])
                        rows.extend({"_source_url": source, **row} for row in item["rows"])
                        outcomes.append({k: item.get(k) for k in ("url", "status", "row_count", "attempts")})
                    if page["status"] == "COMPLETED" and cursor == page["total"]:
                        break
                    if page["status"] not in ("RUNNING", "COMPLETED") or time.perf_counter() - start > 180:
                        raise RuntimeError("Batch stopped before delivering the complete source cursor")
                    time.sleep(.025)
                metrics = score(rows, expected, origin)
                seconds = time.perf_counter() - start
                metrics.update(pair=pair, mode=mode, seed=seed, seconds=seconds,
                               correct_records_per_minute=60 * metrics["correct_unique"] / seconds,
                               teaching_seconds=teaching_seconds, failed_sources=page["failed"],
                               retries=sum(item["attempts"] - 1 for item in outcomes), source_mutations=server.mutations,
                               peak_origin_requests=server.peak)
                write_evidence(out / f"{pair:02}-{mode}.json", {"metrics": metrics, "source_outcomes": outcomes, "rows": rows})
                if metrics["precision"] != 1 or metrics["recall"] != 1 or page["failed"] or server.mutations:
                    raise RuntimeError("Held-out catalog correctness gate failed")
                runs.append(metrics)
    summary = {}
    for mode in ("cold", "warm"):
        samples = [r for r in runs if r["mode"] == mode]
        rates = [r["correct_records_per_minute"] for r in samples]
        times = sorted(r["seconds"] for r in samples)
        summary[mode] = {"median_correct_records_per_minute": statistics.median(rates),
                         "range": [min(rates), max(rates)], "p95_seconds": times[(95 * pairs + 99) // 100 - 1],
                         "correct_rows": sum(r["correct_unique"] for r in samples),
                         "retries": sum(r["retries"] for r in samples)}
    write_evidence(out / "summary.json", summary)
    return summary


def configure_parser(parser):
    parser.add_argument("--stdio", required=True, action="store_true")
    parser.add_argument("--host", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--pairs", type=int, choices=range(1, 101), default=10)


def run_stdio(args):
    pair = 0
    @contextmanager
    def share(url):
        nonlocal pair
        print(json.dumps({"operation": "share", "url": url, "pair": pair}), flush=True)
        pair += 1
        issued = json.loads(sys.stdin.readline(8192))
        yield LuminaraAgentClient(issued["base_url"], token=issued["token"])
    run_host_pairs(share, args.out, host=args.host, pairs=args.pairs)
    print(json.dumps({"operation": "done"}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    configure_parser(parser)
    run_stdio(parser.parse_args())
