from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest

from forge.batch_jobs import BatchJobs
from forge.extraction_recipe import build_recipe


ORIGIN = "https://catalog.example"


def success(url, event):
    return {"url": url, "status": "COMPLETED", "rows": [{"SKU": url.rsplit("/", 1)[-1]}]}


def handle(result):
    return {key: result[key] for key in ("job_id", "job_token")}


class BatchJobsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.jobs = BatchJobs(tmp.name)
        self.addCleanup(self.jobs.close)

    def call(self, body, process=success, *, owner="local-operator-identity", authorize=lambda: True, recipe=None):
        return self.jobs.handle(body, owner=owner, process=process, authorize=authorize, recipe=recipe)

    def wait_status(self, ticket, status):
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            result = self.call({"mode": "progress", **ticket, "limit": 100})
            if result["status"] == status:
                return result
            time.sleep(0.02)
        self.fail(f"Job did not reach {status}: {result['status']}, {result['completed']}")

    def test_abrupt_exit_and_reconnect_to_one_hundred_unique_source_outcomes(self):
        # Leave an actual RUNNING manifest behind, including one in-flight read.
        child = """
import json, os, sys, time
from forge.batch_jobs import BatchJobs
store = BatchJobs(sys.argv[1])
def read(url, stop):
    if int(url.rsplit('/', 1)[-1]) >= 13:
        stop.wait(30)
    return {'url': url, 'status': 'COMPLETED', 'rows': [{'SKU':url.rsplit('/',1)[-1]}]}
def call(body):
    return store.handle(body, owner='local-operator-identity', process=read, authorize=lambda:True)
started = call({'mode':'start','concurrency':2,'urls':['https://catalog.example/'+str(i) for i in range(100)]*2})
ticket = {k:started[k] for k in ('job_id','job_token')}
while call({'mode':'progress', **ticket})['completed'] < 13:
    time.sleep(.01)
print(json.dumps(ticket),flush=True)
os._exit(0)
"""
        completed = subprocess.run([sys.executable, "-c", child, str(self.directory)], capture_output=True,
                                   text=True, check=True, timeout=30)
        ticket = json.loads(completed.stdout)
        paused = self.call({"mode": "progress", **ticket})
        self.assertEqual((paused["status"], paused["completed"]), ("PAUSED", 13))
        before = paused["items"]
        self.assertEqual({item["source_index"] for item in before}, set(range(13)))
        attempts, lock = Counter(), threading.Lock()

        def read(url, stop):
            idx = int(url.rsplit("/", 1)[-1])
            with lock:
                attempts[idx] += 1
                attempt = attempts[idx]
            if idx == 17 and attempt == 1:
                return {"url": url, "status": "FAILED", "http_status": 429, "retryable": True, "retry_after": 0.01}
            if idx == 43:
                return {"url": url, "status": "FAILED", "http_status": 404, "error": "Source unavailable", "rows": []}
            return {"url": url, "status": "COMPLETED", "rows": [{"SKU": str(idx)}] * 2}

        with ThreadPoolExecutor(4) as callers:
            resumes = [callers.submit(self.call, {"mode": "resume", **ticket}, read) for _ in range(4)]
            for reply in resumes:
                reply.result()
        complete = self.wait_status(ticket, "COMPLETED")
        self.assertEqual((complete["completed"], complete["failed"], complete["total"]), (100, 1, 100))
        items, cursor = [], 0
        while cursor < complete["total"]:
            page = self.call({"mode": "progress", **ticket, "cursor": cursor, "limit": 7})
            self.assertGreater(page["next_cursor"], cursor)
            items.extend(page["items"])
            cursor = page["next_cursor"]
        self.assertEqual(items[:13], before)
        self.assertEqual([item["cursor"] for item in items], list(range(1, 101)))
        self.assertEqual({item["source_index"] for item in items}, set(range(100)))
        self.assertEqual(len([row for item in items for row in item["rows"]]), 99)
        self.assertEqual({int(row["SKU"]) for item in items for row in item["rows"]}, set(range(100)) - {43})
        self.assertEqual(set(attempts), set(range(13, 100)))
        self.assertEqual(attempts[17], 2)
        self.assertEqual(sum(attempts.values()), 88)
        self.assertEqual(next(item for item in items if item["source_index"] == 43)["http_status"], 404)
        self.assertEqual(self.call({"mode": "resume", **ticket, "cursor": 100})["items"], [])

    def test_cancel_drains_and_checks_owner_token_and_cursor_before_mutating(self):
        entered, stopping, finish = threading.Event(), threading.Event(), threading.Event()

        def read(url, stop):
            entered.set()
            if stop.wait(6):
                stopping.set()
            finish.wait(6)
            return success(url, stop)

        urls = [ORIGIN + "/a", ORIGIN.upper() + ":443/a", ORIGIN + "/b"]
        ticket = handle(self.call({"mode": "start", "urls": urls, "concurrency": 1}, read))
        self.assertTrue(entered.wait(3))
        for body, changes, error in (
            ({"mode": "cancel", **ticket}, {"owner": "another-agent"}, PermissionError),
            ({"mode": "cancel", **ticket, "job_token": "a" * 43}, {}, PermissionError),
            ({"mode": "cancel", **ticket, "job_id": "b" * 32}, {}, PermissionError),
            ({"mode": "cancel", **ticket, "cursor": 1}, {}, ValueError),
            ({"mode": "progress", **ticket, "cursor": -1}, {}, ValueError),
            ({"mode": "progress", **ticket, "cursor": False}, {}, ValueError),
            ({"mode": "resume", **ticket, "urls": [ORIGIN + "/new"]}, {}, ValueError),
            ({"mode": "resume", **ticket, "recipe": {}}, {}, ValueError),
            ({"mode": "progress", **ticket, "limit": 101}, {}, ValueError),
        ):
            with self.subTest(mode=body["mode"], error=error), self.assertRaises(error):
                self.call(body, **changes)
        self.assertEqual(self.call({"mode": "progress", **ticket})["status"], "RUNNING")
        with ThreadPoolExecutor(1) as pool:
            cancelled = pool.submit(self.call, {"mode": "cancel", **ticket})
            self.assertTrue(stopping.wait(2))
            self.assertFalse(cancelled.done())
            finish.set()
            page = cancelled.result(timeout=2)
        self.assertEqual((page["status"], page["completed"], page["total"]), ("CANCELLED", 0, 2))
        self.assertNotIn("job_token", page)
        self.call({"mode": "resume", **ticket})
        self.assertEqual(len(self.wait_status(ticket, "COMPLETED")["items"]), 2)
        self.jobs.close()
        data = (self.directory / "jobs.sqlite3").read_bytes()
        self.assertNotIn(ticket["job_token"].encode(), data)
        self.assertNotIn(b"local-operator-identity", data)

    def test_revoked_authority_drops_inflight_results_and_stops_scheduling(self):
        authorized, entered, finish = threading.Event(), threading.Event(), threading.Event()
        authorized.set()
        calls = []

        def read(url, stop):
            calls.append(url)
            entered.set()
            finish.wait(5)
            return {"status": "COMPLETED", "url": url, "rows": [{"SKU": "retired-document"}]}

        ticket = handle(self.call({"mode": "start", "urls": [ORIGIN + "/a", ORIGIN + "/b"], "concurrency": 1},
                                  read, authorize=authorized.is_set))
        self.assertTrue(entered.wait(3))
        authorized.clear()
        finish.set()
        with self.assertRaises(PermissionError):
            self.call({"mode": "progress", **ticket}, authorize=authorized.is_set)
        paused = self.wait_status(ticket, "PAUSED")
        self.assertEqual((len(calls), paused["completed"], paused["items"]), (1, 0, []))

    def test_pinned_recipe_origin_and_completeness_are_rechecked_in_workers(self):
        schema = {"properties": {"sku": {"type": "string"}, "price": {"type": "number"}}, "required": ["sku", "price"]}
        recipe = build_recipe([{"Code": "learned", "Cost": "1.50"}], schema, ORIGIN, {"sku": "Code", "price": "Cost"})
        with self.assertRaises(ValueError):
            self.call({"mode": "start", "urls": ["https://other.example/a"]}, recipe=recipe)

        def read(url, stop):
            # Mutating a callback's recipe copy cannot alter the durable binding.
            stop.recipe["mapping"]["price"] = "bogus"
            label = url.rsplit("/", 1)[-1]
            return {"status": "COMPLETED", "url": ORIGIN.replace("catalog", "elsewhere") if label == "redirect" else url,
                    "capture_incomplete": label == "truncated",
                    "rows": [{"Code": label, "Cost": "8.75" if label != "wrong" else "$8.75",
                              "_source_url": "https://other.example/x" if label == "foreign" else url}] * 2}

        labels = ["valid", "truncated", "wrong", "redirect", "foreign"]
        first = self.call({"mode": "start", "urls": [ORIGIN + "/" + name for name in labels]}, read, recipe=recipe)
        result = self.wait_status(handle(first), "COMPLETED")
        self.assertEqual(result["failed"], 4)
        self.assertEqual(result["recipe_version"], first["recipe_version"])
        outcomes = {item["source_index"]: item for item in result["items"]}
        self.assertEqual(outcomes[0]["rows"], [{"sku": "valid", "price": 8.75}])
        self.assertTrue(all(not outcomes[index]["rows"] for index in range(1, 5)))

    def test_incomplete_raw_capture_commits_a_failed_cursor_and_zero_rows(self):
        def read(url, stop):
            return {"url": url, "status": "COMPLETED", "capture_incomplete": True, "rows": [{"SKU": "partial"}]}

        ticket = handle(self.call({"mode": "start", "urls": [ORIGIN + "/partial"]}, read))
        finished = self.wait_status(ticket, "COMPLETED")
        self.assertEqual((finished["completed"], finished["failed"], finished["next_cursor"]), (1, 1, 1))
        item = finished["items"][0]
        self.assertEqual((item["status"], item["error_code"], item["cursor"]), ("FAILED", "incomplete_capture", 1))
        self.assertEqual((item["row_count"], item["rows"]), (0, []))
        self.assertEqual(self.call({"mode": "progress", **ticket, "cursor": 1})["items"], [])

    def test_worker_and_storage_limits_permanent_failures_and_retry_backoff(self):
        self.jobs.MAX_ACTIVE = 1
        self.jobs.MAX_JOBS = 1
        self.jobs.MAX_SOURCE_BYTES = 256
        lock, entered, finish = threading.Lock(), threading.Event(), threading.Event()
        count = peak = 0
        times = {}

        def read(url, stop):
            nonlocal count, peak
            idx = int(url.rsplit("/", 1)[-1])
            with lock:
                times.setdefault(idx, []).append(time.monotonic())
                count += 1
                peak = max(peak, count)
                if count == 3:
                    entered.set()
            finish.wait(5)
            with lock:
                count -= 1
            if idx == 0:
                return {"url": url, "status": "RETRY", "http_status": 429, "retry_after": 0.12}
            if idx == 1:
                return {"url": url, "status": "RETRY", "http_status": 503, "retry_after": 45}
            if idx == 2:
                return {"url": url, "status": "COMPLETED", "rows": [{"SKU": "z" * 512}]}
            return success(url, stop)

        urls = [f"{ORIGIN}/{i}" for i in range(9)]
        ticket = handle(self.call({"mode": "start", "urls": urls, "concurrency": 3}, read))
        self.assertTrue(entered.wait(3))
        with self.assertRaises(ValueError):
            self.call({"mode": "start", "urls": urls})
        finish.set()
        result = self.wait_status(ticket, "COMPLETED")
        self.assertEqual(peak, 3)
        self.assertEqual(result["failed"], 3)
        self.assertEqual(len(times[0]), 2)
        self.assertGreaterEqual(times[0][1] - times[0][0], 0.11)
        self.assertEqual(len(times[1]), 1)
        rival = BatchJobs(self.directory)
        self.addCleanup(rival.close)
        with self.assertRaises(sqlite3.OperationalError):
            rival.handle({"mode": "resume", **ticket}, owner="local-operator-identity", process=read, authorize=lambda: True)

    def test_rejects_invalid_manifest_before_dispatch_or_storage(self):
        for urls, concurrency in (
            ([], 2), ([ORIGIN] * 1001, 2), ([f"{ORIGIN}/{i}" for i in range(101)], 2),
            ([ORIGIN], 9), ([ORIGIN], True), (["file:///local"], 1),
            (["https://name:password@catalog.example"], 1),
        ):
            with self.subTest(concurrency=concurrency, size=len(urls)), self.assertRaises(ValueError):
                self.call({"mode": "start", "urls": urls, "concurrency": concurrency})
        self.assertFalse((self.directory / "jobs.sqlite3").exists())

    def test_cancel_queued_job_without_waiting_for_an_unrelated_job(self):
        occupied, finish = threading.Event(), threading.Event()
        lock, active = threading.Lock(), []

        def slow(url, stop):
            with lock:
                active.append(url)
                if len(active) == self.jobs.MAX_WORKERS:
                    occupied.set()
            finish.wait(5)
            return success(url, stop)

        urls = [f"{ORIGIN}/{idx}" for idx in range(self.jobs.MAX_WORKERS)]
        first = handle(self.call({"mode": "start", "urls": urls, "concurrency": self.jobs.MAX_WORKERS}, slow))
        self.assertTrue(occupied.wait(3))
        unexpected = threading.Event()

        def queued(url, stop):
            unexpected.set()
            return success(url, stop)

        second = handle(self.call({"mode": "start", "urls": urls, "concurrency": 2}, queued))
        try:
            with ThreadPoolExecutor(1) as requester:
                cancel = requester.submit(self.call, {"mode": "cancel", **second})
                self.assertEqual(cancel.result(timeout=1)["status"], "CANCELLED")
            self.assertFalse(unexpected.is_set())
        finally:
            finish.set()
        self.assertEqual(self.wait_status(first, "COMPLETED")["completed"], self.jobs.MAX_WORKERS)

    def test_cancel_after_last_commit_before_worker_exits_remains_completed(self):
        committed, release = threading.Event(), threading.Event()

        class DelayedExit(BatchJobs):
            def _worker_finished(self, jid, run):
                committed.set()
                release.wait(5)
                super()._worker_finished(jid, run)

        self.jobs = DelayedExit(self.directory)
        self.addCleanup(self.jobs.close)
        ticket = handle(self.call({"mode": "start", "urls": [ORIGIN + "/final"]}))
        try:
            self.assertTrue(committed.wait(2))
            for mode in ("cancel", "resume", "progress"):
                result = self.call({"mode": mode, **ticket})
                self.assertEqual((result["status"], result["completed"]), ("COMPLETED", 1))
                self.assertEqual(result["items"][0]["attempts"], 1)
        finally:
            release.set()

    def test_finished_manifests_remain_readable_under_storage_quota_and_after_archive(self):
        live = self.directory / "batch_jobs"
        self.jobs = BatchJobs(live)
        self.jobs.MAX_JOBS = 1
        self.jobs.MAX_SOURCE_BYTES = 4096
        self.jobs.MAX_STORE_BYTES = 128 * 1024
        self.addCleanup(self.jobs.close)
        tickets = []

        def read(url, stop):
            return {"url": url, "status": "COMPLETED", "rows": [{"SKU": "x" * 3400}]}

        for idx in range(100):
            try:
                ticket = handle(self.call({"mode": "start", "urls": [f"{ORIGIN}/{idx}"]}, read))
            except ValueError as exc:
                self.assertIn("archive", str(exc))
                break
            tickets.append(ticket)
            self.wait_status(ticket, "COMPLETED")
        else:
            self.fail("Store should reject new admissions before consuming more than its byte limit")
        self.assertGreater(len(tickets), self.jobs.MAX_JOBS)
        self.assertLessEqual((live / "jobs.sqlite3").stat().st_size, self.jobs.MAX_STORE_BYTES)
        old_page = self.call({"mode": "progress", **tickets[0]})
        self.jobs.close()
        archive = self.directory / "saved-jobs"
        live.rename(archive)
        self.jobs = BatchJobs(live)
        self.addCleanup(self.jobs.close)
        fresh = handle(self.call({"mode": "start", "urls": [ORIGIN + "/after-archive"]}))
        self.assertEqual(self.wait_status(fresh, "COMPLETED")["total"], 1)
        archived = BatchJobs(archive)
        self.addCleanup(archived.close)
        restored = archived.handle({"mode": "progress", **tickets[0]}, owner="local-operator-identity",
                                   process=success, authorize=lambda: True)
        self.assertEqual(restored, old_page)


if __name__ == "__main__":
    unittest.main()
