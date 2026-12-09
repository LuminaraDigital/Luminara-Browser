"""Exercise a portable Chromium tab through an independent HTTP client."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import secrets
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.request import Request, urlopen

from forge.agent_client import LuminaraAgentClient
from forge.agent_server import LuminaraAgentRuntime, create_agent_http_server
from forge.cdp_client import terminate_browser_process, wait_for_cdp_page_ready
from forge.models import ForkProfile
from forge.verifier_agentic import find_chromium_binary


class SharedTabLiveTests(unittest.TestCase):
    def test_client_reads_visible_row_and_queued_click_stops_after_takeover(self):
        browser = find_chromium_binary(Path(__file__).resolve().parents[1], ForkProfile())
        if browser is None:
            self.skipTest("Build the portable Chromium runtime to exercise a live tab")
        scratch = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        marker = "Catalog-" + secrets.token_hex(4)
        page = root / "catalog.html"
        page.write_text(
            f"<title>{marker}</title><h1>{marker}</h1>"
            "<button id='mark' onclick='document.body.dataset.count++'>Mark row</button>"
            "<table><tr><th>SKU</th><th>Price</th></tr>"
            f"<tr><td>{marker}</td><td>17.50</td></tr></table>"
            "<script>document.body.dataset.count=0</script>", encoding="utf-8"
        )
        profile = root / "profile"
        process = subprocess.Popen(
            [str(browser), "--headless=new", "--disable-gpu", "--no-first-run",
             "--no-default-browser-check", f"--user-data-dir={profile}",
             "--remote-debugging-port=0", page.as_uri()],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.addCleanup(terminate_browser_process, process)
        port_file = profile / "DevToolsActivePort"
        deadline = time.monotonic() + 15
        port = 0
        while process.poll() is None and time.monotonic() < deadline:
            try:
                port = int(port_file.read_text().splitlines()[0])
                break
            except (OSError, IndexError, ValueError):
                time.sleep(0.05)
        self.assertGreater(port, 0, "Isolated Chromium did not publish its debug endpoint")
        runtime = LuminaraAgentRuntime(root / "forge", cdp_port=port)
        self.addCleanup(runtime.close)
        self.assertTrue(wait_for_cdp_page_ready(
            runtime.cdp, js_predicate="document.body?.dataset.count === '0'", timeout=15.0
        ))
        server = create_agent_http_server(runtime, port=0)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}"
        client = LuminaraAgentClient(base, token=runtime.passport_token, agent_id="fixture-reader")
        tabs = client.connect()["data"]["browser"]["tabs"]
        targets = [t["target_id"] for t in tabs if t["title"] == marker]
        self.assertEqual(len(targets), 1)
        tid = targets[0]
        outline = client.observe(target_id=tid)["data"]
        self.assertEqual(outline["target_id"], tid)
        self.assertIn(marker, outline["outline"])
        extracted = client.extract(target_id=tid)["data"]
        self.assertEqual(extracted["target_id"], tid)
        rows = extracted["extracted"]["rows"]
        self.assertEqual([(row["SKU"], row["Price"]) for row in rows], [(marker, "17.50")])

        # Establish a live actor on this target. Hold a second client command
        # in its queue until the same human endpoint used by the tray returns.
        def click():
            return client.act("click", target_id=tid, selector="#mark")

        click()
        self.assertEqual(runtime.cdp.evaluate_js(tid, "document.body.dataset.count"), "1")
        release_queue = threading.Event()
        with ThreadPoolExecutor(max_workers=1) as queue:
            queue.submit(release_queue.wait, 15)
            pending = queue.submit(click)
            try:
                request = Request(
                    base + "/api/agent/desktop/takeover", data=b"{}",
                    headers={"Content-Type": "application/json",
                             "X-Luminara-UI-Key": runtime.local_ui_key},
                )
                with urlopen(request, timeout=5) as response:
                    self.assertIn(tid, json.load(response)["preempted_tabs"])
            finally:
                release_queue.set()
            with self.assertRaisesRegex(RuntimeError, "person took control"):
                pending.result(timeout=10)
        self.assertEqual(runtime.cdp.evaluate_js(tid, "document.body.dataset.count"), "1")
