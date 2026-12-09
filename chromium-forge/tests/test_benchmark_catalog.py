"""Correctness oracle for throughput measurements."""

import json
from pathlib import Path
import tempfile
import unittest

from forge.benchmark_catalog import fixture, score
from forge.compare_catalog import compare


class CatalogOracleTests(unittest.TestCase):
    def test_warm_prices_change_at_stable_addresses(self):
        before, expected = fixture(4912, 100)
        after, next_expected = fixture(4913, 100, held_out=True)
        self.assertEqual(before.keys(), after.keys())
        self.assertEqual(len(expected), 400)
        self.assertNotEqual(expected, next_expected)
        self.assertEqual(fixture(4912, 100), (before, expected))
        self.assertTrue(all(b"<thead>" in page for page in after.values()))

    def test_extra_wrong_and_duplicate_rows_lower_precision(self):
        _, expected = fixture(4912, 1)
        path, sku, price = sorted(expected)[0]
        correct = {"_source_url": f"http://127.0.0.1:12345{path}", "SKU": sku, "Price": price}
        metrics = score([correct, correct, {**correct, "Price": "stale"}, None], expected)
        self.assertEqual(metrics["correct_unique"], 1)
        self.assertEqual(metrics["duplicates"], 1)
        self.assertEqual(metrics["precision"], .25)
        self.assertEqual(metrics["recall"], .25)
        self.assertEqual(metrics["failed_pages"], [path])
        malformed = [{**correct, "SKU": []}, {**correct, "_source_url": "http://["},
                     {**correct, "_source_url": "https://wrong.example" + path}]
        self.assertEqual(score(malformed, expected, "http://127.0.0.1:12345")["correct_unique"], 0)

    def test_compare_enforces_matched_trials_and_accuracy(self):
        manifest = dict(seed=123, pages=100, pairs=10, held_out=True, concurrency_limit=4,
                        browser_sha256="fixture", platform="test", python="3", machine_id="same",
                        module_sha256={"benchmark_catalog.py": "same", "catalog_metrics.py": "same"})
        with tempfile.TemporaryDirectory() as tmp:
            before, after = [Path(tmp) / name for name in ("before", "after")]
            for directory, rate in ((before, 12), (after, 18)):
                directory.mkdir()
                (directory / "manifest.json").write_text(json.dumps(manifest))
                for pair in range(10):
                    for mode in ("cold", "warm"):
                        sample = dict(seed=123 + pair * 2 + int(mode == "warm"), pair=pair, mode=mode,
                                      status="COMPLETED", error=None, source_mutations=0, recall=1,
                                      precision=1, correct_records_per_minute=rate, rss_samples=1,
                                      model_call_attempts=0, origin_policy_seconds=[.25, .05, 30])
                        (directory / f"{pair:02}-{mode}.json").write_text(json.dumps({"metrics": sample}))
            self.assertEqual(compare(before, after)["warm"]["median_speedup"], 1.5)
            sample["recall"] = .995
            (after / "09-warm.json").write_text(json.dumps({"metrics": sample}))
            with self.assertRaisesRegex(ValueError, "regressed"):
                compare(before, after)
            (after / "manifest.json").write_text(json.dumps({**manifest, "seed": 456}))
            with self.assertRaisesRegex(ValueError, "seed"):
                compare(before, after)
            (after / "manifest.json").write_text(json.dumps({
                **manifest, "module_sha256": {**manifest["module_sha256"], "benchmark_catalog.py": "changed"},
            }))
            with self.assertRaisesRegex(ValueError, "instrumentation"):
                compare(before, after)
            for directory in (before, after):
                (directory / "manifest.json").write_text(json.dumps({**manifest, "held_out": False}))
            with self.assertRaisesRegex(ValueError, "held-out"):
                compare(before, after)
