"""Compare paired, complete catalog benchmark runs with matching fixtures."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from statistics import median


def read(directory, name):
    return json.loads((directory / name).read_text(encoding="utf-8"))


def compare(baseline: Path, candidate: Path) -> dict:
    before = read(baseline, "manifest.json")
    after = read(candidate, "manifest.json")
    for key in ("seed", "pages", "pairs", "held_out", "concurrency_limit", "browser_sha256", "platform", "python", "machine_id"):
        if before[key] != after[key]:
            raise ValueError(f"Runs differ in {key}")
    for module in ("benchmark_catalog.py", "catalog_metrics.py"):
        if before["module_sha256"][module] != after["module_sha256"][module]:
            raise ValueError(f"Benchmark instrumentation changed: {module}")
    if before["pairs"] < 10 or before["pages"] != 100 or not before["held_out"]:
        raise ValueError("The release comparison requires ten or more held-out 100-page pairs")

    result = {}
    for mode in ("cold", "warm"):
        ratios = []
        for pair in range(before["pairs"]):
            name = f"{pair:02}-{mode}.json"
            old, new = (read(root, name)["metrics"] for root in (baseline, candidate))
            if old["origin_policy_seconds"] != new["origin_policy_seconds"]:
                raise ValueError(f"Trial {name} changed origin rate limits")
            expected_seed = before["seed"] + pair * 2 + int(mode == "warm")
            for sample in (old, new):
                if (sample["seed"] != expected_seed or sample["pair"] != pair or sample["mode"] != mode or
                        sample["status"] != "COMPLETED" or sample["error"] or sample["source_mutations"] or
                        sample["recall"] < .99 or sample["precision"] < .99 or
                        not sample["rss_samples"] or sample["model_call_attempts"]):
                    raise ValueError(f"Trial {name} failed the release criteria")
            if new["precision"] < old["precision"] or new["recall"] < old["recall"]:
                raise ValueError(f"Trial {name} regressed in accuracy")
            ratios.append(new["correct_records_per_minute"] / old["correct_records_per_minute"])
        result[mode] = {
            "paired_ratios": ratios, "median_speedup": median(ratios),
            "min_speedup": min(ratios), "max_speedup": max(ratios),
        }
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    args = parser.parse_args()
    print(json.dumps(compare(args.baseline, args.candidate), indent=2))
