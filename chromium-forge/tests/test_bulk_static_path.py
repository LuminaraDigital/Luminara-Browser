"""Verify the accelerated read path against fresh local Chromium navigation responses."""

from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import os
import threading
import time
import unittest
from unittest.mock import patch

from forge.agent_engine import PerDomainThrottle
from forge.cdp_client import CDPError
from forge.benchmark_catalog import browser_client, serving
from forge.extractor import is_passive_table_html
from forge.models import ForkProfile
from forge.verifier_agentic import find_chromium_binary


def table(value):
    return f"<!doctype html><title>Products</title><table><tr><th>SKU</th></tr><tr><td>{value}</td></tr></table>"


class Pages(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/value":
            time.sleep(0.1)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"late")
            return
        html = table(self.server.value)
        if self.path == "/dynamic":
            html += ("<script>fetch('/value').then(r=>r.text()).then(v=>document.querySelector('td').textContent=v);"
                     "document.currentScript.remove()</script>")
        elif self.path == "/gate":
            html += "<p>Verify you are human</p>"
        self.send_response({"/limit": 429, "/unavailable": 503, "/missing": 404}.get(self.path, 200))
        if self.path == "/limit":
            self.send_header("Retry-After", "2")
        if self.path == "/unavailable":
            self.send_header("Retry-After", "90")
        self.send_header("Content-Type", "text/html")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(html.encode())

    def log_message(self, *args):
        pass


class StaticPathTests(unittest.TestCase):
    def test_only_plain_populated_tables_can_skip_settle(self):
        simple = table("A-1")
        self.assertTrue(is_passive_table_html(simple))
        for other in ("<script>x()</script>", "<p onclick='x()'>x</p>", "<meta http-equiv='refresh'>",
                      "<h1>Verify</h1><p>you are human</p>", "<svg></svg>", "<p>Security &#99;heck</p>"):
            self.assertFalse(is_passive_table_html(simple + other), other)
        self.assertFalse(is_passive_table_html("<table><th>SKU</th></table>"))

    def test_cancellation_releases_wait_without_reserving_another_request(self):
        throttle = PerDomainThrottle(initial_delay=3)
        throttle.wait("https://fixture.test")
        bucket = throttle._bucket_for("fixture.test")
        original = bucket.last_request_at
        event = threading.Event()
        thread = threading.Thread(target=throttle.wait, args=("https://fixture.test", event))
        thread.start()
        event.set()
        thread.join(timeout=1)
        self.assertFalse(thread.is_alive())
        self.assertEqual(original, bucket.last_request_at)

    def test_live_static_values_dynamic_settle_challenge_and_429(self):
        binary = find_chromium_binary(Path(__file__).resolve().parents[1], ForkProfile())
        if binary is None:
            self.skipTest("Build portable Chromium for live navigation")
        with ExitStack() as stack:
            server = ThreadingHTTPServer(("127.0.0.1", 0), Pages)
            server.value = "first"
            origin = stack.enter_context(serving(server))
            _, _, runtime = stack.enter_context(browser_client(binary))
            bulk = runtime.bulk

            def read(path, enabled=True):
                with patch.dict(os.environ, {"LUMINARA_BULK_FAST_PATH": "1" if enabled else "0"}):
                    return bulk._process_single_url(origin + path, 0.3, False, threading.Event())

            first = read("/catalog")
            self.assertEqual(first["read_path"], "static_table", first)
            self.assertEqual(first["rows"][0], {"SKU": "first", "_source_url": origin + "/catalog"})
            server.value = "second"
            self.assertEqual(read("/catalog")["rows"][0]["SKU"], "second")
            fallback = read("/catalog", enabled=False)
            self.assertEqual(fallback["read_path"], "settled")
            self.assertGreaterEqual(fallback["timings"]["navigation_ms"], 300)
            dynamic = read("/dynamic")
            self.assertEqual((dynamic["read_path"], dynamic["rows"][0]["SKU"]), ("settled", "late"))
            gate = read("/gate")
            self.assertEqual((gate["status"], gate["gate_type"], gate["rows"]),
                             ("PAUSED_HUMAN_HANDOFF", "human_verification_gate", []))
            missing = read("/missing")
            self.assertEqual((missing["status"], missing["http_status"], missing["rows"]), ("FAILED", 404, []))
            limited = read("/limit")
            self.assertEqual((limited["status"], limited["http_status"], limited["rows"]), ("FAILED", 429, []))
            self.assertGreaterEqual(limited["retry_after"], 2)
            self.assertGreater(bulk.throttle._bucket_for("127.0.0.1").cooldown_until, time.monotonic() + 1)
            unavailable = read("/unavailable")
            self.assertEqual((unavailable["http_status"], unavailable["retry_after"], unavailable["retryable"]),
                             (503, 90, False))
            self.assertEqual(unavailable["rows"], [])
            with self.assertRaisesRegex(CDPError, "cooling down"):
                bulk.throttle.wait(origin)

    def test_long_retry_after_blocks_next_request_even_after_concurrent_success(self):
        throttle = PerDomainThrottle()
        url = "https://example.test/path"
        self.assertEqual(throttle.on_rate_limit(url, "90"), 90)
        throttle.on_success(url)
        with self.assertRaisesRegex(CDPError, "cooling down"):
            throttle.wait(url)
