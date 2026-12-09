from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
import time
import unittest
from unittest.mock import patch

from forge.agent_engine import PerDomainThrottle
from forge.batch_source import read_batch_source
from forge.benchmark_catalog import serving


class BatchSourceTests(unittest.TestCase):
    def test_streaming_response_obeys_cancel_and_wall_clock_limit(self):
        started = threading.Event()
        class SlowPage(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.end_headers()
                started.set()
                try:
                    for _ in range(120):
                        self.wfile.write(b" ")
                        self.wfile.flush()
                        time.sleep(.025)
                except OSError:
                    pass
        with serving(ThreadingHTTPServer(("127.0.0.1", 0), SlowPage)) as origin:
            for cancel in (True, False):
                started.clear()
                event = threading.Event()
                with self.subTest(cancel=cancel), patch("forge.batch_source.REQUEST_TIMEOUT", .35), ThreadPoolExecutor(1) as pool:
                    begin = time.monotonic()
                    response = pool.submit(read_batch_source, origin + "/", origin=origin, throttle=PerDomainThrottle(),
                                           cancel_event=event, authorize=lambda: True)
                    self.assertTrue(started.wait(1))
                    if cancel:
                        event.set()
                        self.assertEqual(response.result(timeout=2)["status"], "CANCELLED")
                    else:
                        with self.assertRaises(TimeoutError):
                            response.result(timeout=2)
                    self.assertLess(time.monotonic() - begin, 1.8)
