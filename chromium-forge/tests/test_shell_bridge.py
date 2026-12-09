"""The Electron sidecar process grants one document to standard HTTP clients."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from queue import Queue
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.request import Request, urlopen

from forge.agent_client import LuminaraAgentClient, LuminaraAPIError
from forge.action_ledger import ActionLedger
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

    def test_regrant_while_repair_is_running_discards_result_and_records_cancellation(self):
        requests = Queue()
        started, resume = threading.Event(), threading.Event()
        with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(max_workers=1) as pool:
            bridge = ShellBridge(requests.put, recipe_dir=Path(folder))
            grant = dict(id=1, operation="grant", target_id="one", document_id="v1", url="https://catalog.example/table")
            bridge.frame(grant, "base")
            token = requests.get(timeout=1)["token"]

            def delayed(rows, url, args, *, cancelled, capture_incomplete):
                started.set()
                self.assertTrue(resume.wait(3))
                self.assertTrue(cancelled())
                return {"status": "cancelled"}

            with patch("forge.shell_bridge.prepare_repair", side_effect=delayed):
                pending = pool.submit(bridge.dispatch, token, "assist", {"mode": "repair", "target_id": "one"})
                read = requests.get(timeout=1)
                self.assertEqual(read["operation"], "extract")
                bridge.frame({"id": read["id"], "ok": True, "data": {
                    "url": grant["url"], "document_id": "v1", "rows": [{"SKU": "A-1"}], "capture_issues": []}}, "base")
                self.assertTrue(started.wait(3))
                bridge.frame({**grant, "id": 2, "document_id": "v2"}, "base")
                resume.set()
                with self.assertRaises(PermissionError):
                    pending.result(timeout=3)
                self.assertEqual(bridge.ledger.recent(1)[0]["status"], "cancelled")

    def test_real_child_process_and_native_and_mcp_readers(self):
        storage = tempfile.TemporaryDirectory()
        self.addCleanup(storage.cleanup)
        proc = subprocess.Popen([sys.executable, "-B", "-u", "-m", "forge", "shell-bridge", "--recipe-dir", storage.name],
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
        connection = client.connect()["data"]
        self.assertEqual(connection["browser"]["tabs"][0]["target_id"], "shared")
        self.assertIn("assist", connection["capabilities"]["operations"])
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
                 "rows": [{"SKU": "Visible marker"}], "capture_issues": []}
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

            def native(op, args, rows):
                pending = workers.submit(client._post, op, {"target_id": "shared", **args})
                read = received.get(timeout=5)
                self.assertEqual((read["operation"], read["document_id"]), ("extract", "page1"))
                send(id=read["id"], ok=True, data={**reply, "rows": rows})
                return pending.result(timeout=5)

            schema = {"type": "object", "properties": {"SKU": {"type": "string"}}, "required": ["SKU"]}
            taught = native("extract", {"schema": schema, "save_recipe": True}, reply["rows"])
            for key in ("recipe", "recipe_id"):
                replay = native("extract", {key: taught[key]}, [{"SKU": "Changed"}])
                self.assertEqual(replay["structured_data"], [{"SKU": "Changed"}])
            changed = [{"Product code": "A-1"}]
            drift = native("extract", {"recipe": taught["recipe"]}, changed)
            self.assertFalse(drift["schema_validation"]["valid"])
            repair = native("assist", {"mode": "repair", "schema": schema,
                                       "evidence": drift["schema_validation"]["errors"]}, changed)
            self.assertEqual(repair["data"]["repair"]["status"], "repaired")
            self.assertEqual(repair["structured_data"], [{"SKU": "A-1"}])
            self.assertTrue(repair["schema_validation"]["valid"])
            fresh = native("extract", {"recipe": repair["recipe"]}, [{"Product code": "A-2"}])
            self.assertEqual(fresh["structured_data"], [{"SKU": "A-2"}])
            ledger_file, = (Path(storage.name) / "receipts").glob("*.jsonl")
            ledger = ActionLedger(ledger_file)
            child, parent = ledger.recent(2)
            self.assertTrue(ledger.verify_ledger()["valid"])
            self.assertEqual(parent["receipt_id"], repair["data"]["parent_receipt_id"])
            self.assertEqual(child["receipt_id"], repair["data"]["child_receipt_id"])
            self.assertEqual(child["params"]["parent_receipt_id"], parent["receipt_id"])
            self.assertEqual(child["target_id"], parent["target_id"])
            self.assertNotIn("A-1", ledger_file.read_text(encoding="utf-8"))
            pending = workers.submit(client.repair, target_id="shared", schema=schema,
                                     evidence=drift["schema_validation"]["errors"], cancel_id="stop-reading")
            command = received.get(timeout=5)
            self.assertEqual(command["operation"], "extract")
            self.assertTrue(client.cancel_repair("stop-reading")["data"]["cancelled"])
            send(id=command["id"], ok=True, data={**reply, "rows": changed})
            cancelled = pending.result(timeout=5)
            self.assertEqual(cancelled["data"]["repair"]["status"], "cancelled")
            self.assertNotIn("recipe", cancelled)
            exhausted = native("assist", {"mode": "repair", "schema": schema, "evidence": [],
                                          "max_steps": 1, "max_tokens": 0}, [{"Other": "A-1"}])
            self.assertEqual(exhausted["data"]["repair"]["status"], "exhausted")
            self.assertEqual(exhausted["data"]["repair"]["model_calls"], 0)
            with self.assertRaises(LuminaraAPIError):
                client.assist("navigate elsewhere", start_url="https://example.org")
        send(id=2, operation="revoke", target_id="shared")
        self.assertTrue(received.get(timeout=5)["ok"])
        with self.assertRaises(LuminaraAPIError) as revoked:
            client.connect()
        self.assertEqual(revoked.exception.status, 401)
