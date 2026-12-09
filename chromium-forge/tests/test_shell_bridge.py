"""The Electron sidecar process grants one document to standard HTTP clients."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from queue import Queue
import subprocess
import sys
import threading
import unittest
from urllib.request import Request, urlopen

from forge.agent_client import LuminaraAgentClient, LuminaraAPIError
from forge.shell_bridge import ShellBridge


class ShellBridgeTests(unittest.TestCase):
    def test_expiry_revocation_and_late_renderer_response(self):
        requests = Queue()
        now = [1000.0]
        bridge = ShellBridge(requests.put, clock=lambda: now[0])
        grant = dict(id=1, operation="grant", target_id="one", document_id="v1",
                     url="https://catalog.example/table?key=private", title="catalog")
        bridge.frame(grant, "base")
        token = requests.get(timeout=1)["token"]
        self.assertEqual(bridge.resolve(token)["url"], "https://catalog.example/table")
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(bridge.dispatch, token, "extract", {"target_id": "one"})
            request = requests.get(timeout=1)
            bridge.frame({"id": request["id"], "ok": True, "data": {"document_id": "v2"}}, "base")
            with self.assertRaises(PermissionError):
                pending.result(timeout=2)
            pending = pool.submit(bridge.dispatch, token, "observe", {"target_id": "one"})
            request = requests.get(timeout=1)
            bridge.revoke()
            bridge.frame({"id": request["id"], "ok": True, "data": {"document_id": "v1"}}, "base")
            with self.assertRaises(PermissionError):
                pending.result(timeout=2)
        self.assertIsNone(bridge.resolve(token))
        bridge.frame(grant, "base")
        next_token = requests.get(timeout=1)["token"]
        now[0] += 3601
        self.assertIsNone(bridge.resolve(next_token))
        self.assertIsNone(bridge.resolve("non-ascii-ß"))

    def test_real_child_process_and_native_and_mcp_readers(self):
        proc = subprocess.Popen([sys.executable, "-B", "-u", "-m", "forge", "shell-bridge"],
                                cwd=Path(__file__).resolve().parents[1],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8")
        received = Queue()
        def read_output():
            for line in proc.stdout:
                received.put(json.loads(line))

        reader = threading.Thread(target=read_output, daemon=True)
        reader.start()

        def send(**frame):
            proc.stdin.write(json.dumps(frame) + "\n")
            proc.stdin.flush()

        def cleanup():
            proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
            reader.join(5)
            proc.stdout.close()

        self.addCleanup(cleanup)
        url = "https://catalog.example/table"
        send(id=1, operation="grant", target_id="shared", document_id="page1", url=url, title="Catalog")
        grant = received.get(timeout=6)
        self.assertTrue(grant["ok"])
        client = LuminaraAgentClient(grant["base_url"], token=grant["token"], timeout=5)
        self.assertEqual(client.connect()["data"]["browser"]["tabs"][0]["target_id"], "shared")
        with self.assertRaises(LuminaraAPIError) as unauth:
            LuminaraAgentClient(grant["base_url"]).connect()
        self.assertEqual(unauth.exception.status, 401)
        with self.assertRaises(LuminaraAPIError) as wrong:
            client.extract(target_id="private")
        self.assertEqual(wrong.exception.status, 403)
        with self.assertRaises(LuminaraAPIError) as mutation:
            client.act("click", target_id="shared", ref="e7")
        self.assertEqual(mutation.exception.status, 403)

        reply = {"document_id": "page1", "url": url, "title": "Catalog", "text": "Visible marker",
                 "rows": [{"SKU": "Visible marker"}]}
        def call_mcp():
            req = Request(grant["base_url"] + "/api/agent/mcp",
                          data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                                           "params": {"name": "browser_extract_structured"}}).encode(),
                          headers={"Authorization": "Bearer " + grant["token"], "Content-Type": "application/json"})
            with urlopen(req, timeout=5) as response:
                return json.load(response)["result"]["structuredContent"]["extracted"]["rows"]

        with ThreadPoolExecutor(max_workers=1) as workers:
            read = workers.submit(client.observe, target_id="shared")
            command = received.get(timeout=5)
            self.assertEqual(command["document_id"], "page1")
            send(id=command["id"], ok=True, data=reply)
            outline = read.result(timeout=5)["data"]["outline"]
            self.assertEqual(outline.splitlines()[1], "Visible marker")
            self.assertTrue(outline.startswith("<<LUMINARA_UNTRUSTED_PAGE "))
            extract = workers.submit(call_mcp)
            command = received.get(timeout=5)
            self.assertEqual(command["operation"], "extract")
            send(id=command["id"], ok=True, data=reply)
            self.assertEqual(extract.result(timeout=5), [{"SKU": "Visible marker", "_source_url": url}])
        send(id=2, operation="revoke", target_id="shared")
        self.assertTrue(received.get(timeout=5)["ok"])
        with self.assertRaises(LuminaraAPIError) as revoked:
            client.connect()
        self.assertEqual(revoked.exception.status, 401)
