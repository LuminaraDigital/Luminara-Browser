"""Portable tab grants exercised through the shared HTTP client and MCP transport."""

from contextlib import ExitStack
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
import time
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from forge.agent_client import LuminaraAgentClient, LuminaraAPIError
from forge.agent_server import create_agent_http_server
from forge.benchmark_catalog import CatalogHandler, CatalogServer, browser_client, serving
from forge.models import ForkProfile
from forge.verifier_agentic import find_chromium_binary


def _post(url, body, *, token="", ui_key=""):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if ui_key:
        headers["X-Luminara-UI-Key"] = ui_key
    with urlopen(Request(url, data=json.dumps(body).encode(), headers=headers), timeout=10) as response:
        return json.load(response)


class PortableSessionTests(unittest.TestCase):
    def setUp(self):
        binary = find_chromium_binary(Path(__file__).resolve().parents[1], ForkProfile())
        if not binary:
            self.skipTest("Build portable Chromium to exercise real tab grants")
        fixtures = CatalogServer(("127.0.0.1", 0), CatalogHandler)
        self.fixtures = fixtures
        fixtures.reset({
            "/" + name: (
                f"<title>{name}</title><h1>{name}</h1><table><tr><th>SKU</th><th>Qty</th></tr>"
                f"<tr><td>{name}</td><td>12</td></tr></table>"
                "<button onclick='document.body.dataset.clicked=1'>Mark item</button>"
            ).encode() for name in ("Alpha", "Bravo", "Unshared")
        })
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.origin = stack.enter_context(serving(fixtures))
        self.admin, _, self.runtime = stack.enter_context(browser_client(binary))
        self.control = self.admin.base_url + "/api/agent/shared-tabs"
        self.targets = {}
        for name in ("Alpha", "Bravo", "Unshared"):
            url = self.origin + "/" + name
            target = self.runtime.cdp.open_tab("about:blank", background=True)["target_id"]
            self.runtime.cdp.navigate(target, url)
            self.targets[name] = target

    def manage(self, **body):
        return _post(self.control, body, token=self.admin.token, ui_key=self.runtime.local_ui_key)

    def share(self, name, **options):
        if options.get("allow_actions"):
            self.runtime.mutation_firewall.enable_guard(self.targets[name])
        grant = self.manage(action="share", target_id=self.targets[name], **options)
        return grant, LuminaraAgentClient(grant["base_url"], token=grant["token"], agent_id="external-test")

    def test_separate_grants_limit_discovery_actions_and_mcp_to_shared_target(self):
        reader, client = self.share("Alpha")
        writer, second = self.share("Bravo", allow_actions=True)
        self.assertTrue(reader["token"] != writer["token"], "Separate grants must have independent tokens")
        self.assertNotEqual(reader["target_id"], self.targets["Alpha"])
        self.assertNotEqual(writer["target_id"], self.targets["Bravo"])
        for grant, scoped, name in ((reader, client, "Alpha"), (writer, second, "Bravo")):
            discovery = scoped.connect()
            self.assertEqual([t["target_id"] for t in discovery["data"]["browser"]["tabs"]], [grant["target_id"]])
            self.assertIn(name, scoped.observe(target_id=grant["target_id"])["data"]["outline"])
            result = scoped.extract(target_id=grant["target_id"])
            self.assertEqual(result["data"]["extracted"]["rows"][0]["SKU"], name)
            payload = json.dumps([discovery, result])
            self.assertFalse(any(grant["token"] in payload for grant in (reader, writer)), "Credential in response")
            self.assertNotIn(self.targets["Unshared"], payload)
            inventory = _post(grant["base_url"] + "/api/agent/mcp", {
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": "browser_list_tabs", "arguments": {}},
            }, token=grant["token"])
            self.assertNotIn("error", inventory)
            tabs = inventory["result"]["structuredContent"]["tabs"]
            self.assertEqual([tab["target_id"] for tab in tabs], [grant["target_id"]])
            self.assertNotIn(self.targets["Unshared"], json.dumps(inventory))

        for wrong in (writer["target_id"], self.targets["Unshared"], self.targets["Alpha"]):
            with self.subTest(alias=wrong), self.assertRaises(LuminaraAPIError):
                client.observe(target_id=wrong)
        def button_ref(scoped, alias):
            observed = scoped.observe(target_id=alias)["data"]["outline"]
            match = re.search(r"Mark item[^\n]*\[ref=(e\d+)\]", observed)
            self.assertIsNotNone(match, "Observed button must have a stable ref")
            return match.group(1)

        reader_ref = button_ref(client, reader["target_id"])
        with self.assertRaises(LuminaraAPIError):
            client.act("click", target_id=reader["target_id"], ref=reader_ref)
        legacy = LuminaraAgentClient(self.admin.base_url, token=reader["token"])
        with self.assertRaises(LuminaraAPIError) as wrong_endpoint:
            legacy.connect()
        self.assertIn(wrong_endpoint.exception.status, (401, 403))
        with self.assertRaises(LuminaraAPIError):
            second.act("click", target_id=writer["target_id"], selector="button")
        writer_ref = button_ref(second, writer["target_id"])
        self.assertEqual(self.runtime.cdp.evaluate_js(self.targets["Bravo"], "document.visibilityState"), "hidden")
        with self.assertRaises(LuminaraAPIError) as hidden:
            second.act("click", target_id=writer["target_id"], ref=writer_ref)
        self.assertEqual(hidden.exception.outcome, "blocked")
        self.assertIsNone(self.runtime.cdp.evaluate_js(self.targets["Bravo"], "document.body.dataset.clicked || null"))
        self.runtime.cdp.run_session(self.targets["Bravo"], [("Page.bringToFront", {})])
        second.act("click", target_id=writer["target_id"], ref=button_ref(second, writer["target_id"]))
        self.assertEqual(self.runtime.cdp.evaluate_js(self.targets["Bravo"], "document.body.dataset.clicked"), "1")
        self.assertIsNone(self.runtime.cdp.evaluate_js(self.targets["Alpha"], "document.body.dataset.clicked || null"))
        self.manage(action="revoke", session_id=writer["session_id"])
        with self.assertRaises(LuminaraAPIError):
            second.observe(target_id=writer["target_id"])
        self.assertIn("Alpha", client.observe(target_id=reader["target_id"])["data"]["outline"])

    def test_grant_expires_and_navigation_and_takeover_invalidate_access(self):
        grant, client = self.share("Alpha", ttl_sec=1)
        time.sleep(1.1)
        with self.assertRaises(LuminaraAPIError):
            client.observe(target_id=grant["target_id"])
        grant, client = self.share("Alpha")
        self.runtime.cdp.navigate(self.targets["Alpha"], self.origin + "/Unshared")
        with self.assertRaises(LuminaraAPIError):
            client.extract(target_id=grant["target_id"])
        closed, closed_client = self.share("Unshared")
        self.runtime.cdp.close_tab(self.targets["Unshared"])
        with self.assertRaises(LuminaraAPIError):
            closed_client.connect()
        grant, client = self.share("Bravo", allow_actions=True)
        self.runtime.cdp.run_session(self.targets["Bravo"], [("Page.bringToFront", {})])
        observed = client.observe(target_id=grant["target_id"])["data"]["outline"]
        ref = re.search(r"Mark item[^\n]*\[ref=(e\d+)\]", observed)
        self.assertIsNotNone(ref)
        _post(self.admin.base_url + "/api/agent/desktop/takeover", {}, token=self.admin.token,
              ui_key=self.runtime.local_ui_key)
        with self.assertRaises(LuminaraAPIError):
            client.act("click", ref=ref.group(1), target_id=grant["target_id"])
        self.assertIsNone(self.runtime.cdp.evaluate_js(self.targets["Bravo"], "document.body.dataset.clicked || null"))

    def test_already_queued_writer_cannot_mutate_after_operator_revocation(self):
        grant, client = self.share("Bravo", allow_actions=True)
        tid = self.targets["Bravo"]
        self.runtime.cdp.run_session(tid, [("Page.bringToFront", {})])
        outline = client.observe(target_id=grant["target_id"])["data"]["outline"]
        ref = re.search(r"Mark item[^\n]*\[ref=(e\d+)\]", outline).group(1)
        entry = self.runtime.shared_tabs._grants[grant["token"]]
        entered = threading.Event()
        lock = entry.lane

        class ObservedLane:
            def __enter__(self):
                entered.set()
                return lock.__enter__()

            def __exit__(self, *exc):
                return lock.__exit__(*exc)

        entry.lane = ObservedLane()
        with ThreadPoolExecutor(max_workers=2) as workers:
            with lock:
                pending = workers.submit(client.act, "click", target_id=grant["target_id"], ref=ref)
                self.assertTrue(entered.wait(timeout=5), "Agent action never reached its serialization lane")
                revoked = workers.submit(self.manage, action="revoke", session_id=grant["session_id"])
                deadline = time.monotonic() + 5
                while self.runtime.shared_tabs.resolve(grant["token"]) is not None:
                    self.assertLess(time.monotonic(), deadline, "Operator did not retire queued grant")
                    time.sleep(0.01)
            revoked.result(timeout=5)
            with self.assertRaises(LuminaraAPIError):
                pending.result(timeout=5)
        self.assertIsNone(self.runtime.cdp.evaluate_js(tid, "document.body.dataset.clicked || null"))

    def test_in_page_takeover_retires_readers_and_writer_and_keeps_operator_guard(self):
        target = self.targets["Bravo"]
        self.runtime.cdp.run_session(target, [("Page.bringToFront", {})])
        writer, second = self.share("Bravo", allow_actions=True)
        reader, first = self.share("Bravo")
        outline = second.observe(target_id=writer["target_id"])["data"]["outline"]
        ref = re.search(r"Mark item[^\n]*\[ref=(e\d+)\]", outline).group(1)
        second.act("click", ref=ref, target_id=writer["target_id"])
        self.assertTrue(self.runtime.cdp.evaluate_js(target,
            "!!document.querySelector('#__luminara_presence_host')?.shadowRoot.querySelector('button')"))
        self.runtime.cdp.run_session(target, [
            ("Input.dispatchKeyEvent", {"type": event, "key": "Escape", "code": "Escape", "windowsVirtualKeyCode": 27})
            for event in ("keyDown", "keyUp")
        ])
        for client, grant in [(first, reader), (second, writer)]:
            with self.assertRaises(LuminaraAPIError):
                client.observe(target_id=grant["target_id"])
        self.assertTrue(self.runtime.mutation_firewall.guards_all_requests(target))

    def test_escape_retires_read_only_document_and_new_document_can_be_shared(self):
        target = self.targets["Alpha"]
        self.runtime.cdp.run_session(target, [("Page.bringToFront", {})])
        grant, client = self.share("Alpha")
        self.assertTrue(self.runtime.cdp.evaluate_js(target, "typeof window.__luminaraTakeoverCount === 'undefined'"))
        self.runtime.cdp.evaluate_js(target,
            "window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))")
        self.assertIn("Alpha", client.observe(target_id=grant["target_id"])["data"]["outline"])
        self.runtime.cdp.run_session(target, [
            ("Input.dispatchKeyEvent", {"type": event, "key": "Escape", "code": "Escape", "windowsVirtualKeyCode": 27})
            for event in ("keyDown", "keyUp")
        ])
        with self.assertRaises(LuminaraAPIError):
            client.observe(target_id=grant["target_id"])
        self.runtime.cdp.navigate(target, self.origin + "/Bravo")
        fresh, reader = self.share("Alpha")
        self.assertIn("Bravo", reader.observe(target_id=fresh["target_id"])["data"]["outline"])

    def test_blocked_operation_does_not_disclose_another_sessions_findings(self):
        grant, client = self.share("Alpha")
        blocked = {"blocked": True, "status": "PAUSED_SEQUENCE_BLOCK",
                   "findings": [{"agent_id": "private-elsewhere"}],
                   "receipt": {"receipt_id": "operator-review", "origin": "private-elsewhere"}}
        with patch.object(self.runtime, "dispatch_tool", return_value=blocked):
            result = client.observe(target_id=grant["target_id"])
        self.assertEqual(result["outcome"], "blocked")
        self.assertEqual(result["data"]["receipt"], {"receipt_id": "operator-review"})
        self.assertNotIn("private-elsewhere", json.dumps(result))

    def test_external_client_teaches_repairs_and_replays_on_a_second_document(self):
        grant, client = self.share("Alpha")
        target = grant["target_id"]
        schema = {"type": "object", "properties": {"SKU": {"type": "string"}, "Qty": {"type": "integer"}},
                  "required": ["SKU", "Qty"]}
        taught = client.extract(target_id=target, schema=schema, save_recipe=True)
        self.assertEqual(taught["structured_data"], [{"SKU": "Alpha", "Qty": 12}])
        self.runtime.cdp.evaluate_js(self.targets["Alpha"], "document.querySelectorAll('td')[1].textContent='31'")
        replay = client.extract(target_id=target, recipe_id=taught["recipe_id"])
        self.assertEqual(replay["structured_data"], [{"SKU": "Alpha", "Qty": 31}])
        self.runtime.cdp.evaluate_js(self.targets["Alpha"], "document.querySelector('th').textContent='Item Code'")
        drift = client.extract(target_id=target, recipe=taught["recipe"])
        self.assertFalse(drift["ok"])
        evidence = drift["schema_validation"]["errors"]
        repaired = client.repair(target_id=target, schema=schema, evidence=evidence)
        self.assertTrue(repaired["ok"], repaired["data"]["repair"]["status"])
        parent = repaired["data"]["parent_receipt_id"]
        child = repaired["data"]["child_receipt_id"]
        self.assertNotEqual(parent, child)
        self.assertEqual(next(r for r in self.runtime.ledger.recent(10) if r["receipt_id"] == child)
                         ["params"]["parent_receipt_id"], parent)
        self.runtime.cdp.evaluate_js(self.targets["Bravo"], "document.querySelector('th').textContent='Item Code'")
        second, other = self.share("Bravo")
        sample = other.extract(target_id=second["target_id"], recipe=repaired["recipe"])
        self.assertEqual(sample["structured_data"], [{"SKU": "Bravo", "Qty": 12}])
        self.assertEqual(repaired["data"]["repair"]["model_calls"], 0)

    def test_only_owner_can_cancel_pending_read_only_repair(self):
        from forge.read_extraction import prepare_repair
        grant, client = self.share("Alpha")
        _, other = self.share("Bravo")
        entered, proceed = threading.Event(), threading.Event()
        def delayed(*args, **kwargs):
            entered.set()
            if not proceed.wait(8):
                raise TimeoutError("Fixture timed out waiting for cancellation")
            return prepare_repair(*args, **kwargs)
        schema = {"type": "object", "properties": {"quantity": {"type": "integer"}}, "required": ["quantity"]}
        with patch("forge.agent_native.prepare_repair", delayed), ThreadPoolExecutor(max_workers=1) as workers:
            pending = workers.submit(client.repair, target_id=grant["target_id"], schema=schema,
                                     evidence=[{"field": "quantity"}], cancel_id="pending")
            try:
                self.assertTrue(entered.wait(5))
                self.assertFalse(other.cancel_repair("pending")["data"]["cancelled"])
                self.assertTrue(client.cancel_repair("pending")["data"]["cancelled"])
            finally:
                proceed.set()
            result = pending.result(timeout=8)
        self.assertEqual(result["data"]["repair"]["status"], "cancelled")
        self.assertFalse(result["ok"])
        self.assertNotIn("recipe", result)

    def test_operator_takeover_cancels_unnamed_native_repair(self):
        from forge.read_extraction import prepare_repair
        entered, proceed = threading.Event(), threading.Event()
        def delayed(*args, **kwargs):
            entered.set()
            if not proceed.wait(8):
                raise TimeoutError("Fixture timed out waiting for takeover")
            return prepare_repair(*args, **kwargs)
        schema = {"type": "object", "properties": {"quantity": {"type": "integer"}}, "required": ["quantity"]}
        with patch("forge.agent_native.prepare_repair", delayed), ThreadPoolExecutor(max_workers=1) as workers:
            pending = workers.submit(self.admin.repair, target_id=self.targets["Alpha"], schema=schema,
                                     evidence=[{"field": "quantity"}])
            try:
                self.assertTrue(entered.wait(5))
                _post(self.admin.base_url + "/api/agent/desktop/takeover", {},
                      token=self.admin.token, ui_key=self.runtime.local_ui_key)
            finally:
                proceed.set()
            result = pending.result(timeout=8)
        self.assertEqual(result["data"]["repair"]["status"], "cancelled")
        self.assertNotIn("recipe", result)

    def test_typed_multi_url_capture_reports_rows_beyond_the_extractor_limit(self):
        fixtures = CatalogServer(("127.0.0.1", 0), CatalogHandler)
        lines = "".join(f"<tr><td>{i}</td><td>1</td></tr>" for i in range(61))
        fixtures.reset({"/long": f"<table><tr><th>SKU</th><th>Qty</th></tr>{lines}</table>".encode()})
        schema = {"type": "object", "properties": {"SKU": {"type": "string"}}, "required": ["SKU"]}
        with serving(fixtures) as origin:
            result = self.admin.extract(urls=[origin + "/long", self.origin + "/Alpha"], schema=schema)
        self.assertTrue(result["data"]["items"][0]["capture_incomplete"])
        self.assertFalse(result["schema_validation"]["valid"])
        self.assertEqual(result["schema_validation"]["errors"][0]["code"], "incomplete_capture")
        self.assertEqual(result["structured_data"], [{"SKU": "Alpha"}])

    def test_explicit_site_batch_resumes_100_sources_without_duplicates(self):
        from forge.benchmark_catalog import fixture, score
        from urllib.parse import urlsplit
        pages, expected = fixture(7301, 100, held_out=True)
        self.fixtures.reset(pages)
        urls = [self.origin + path for path in pages]
        _, reader = self.share("Alpha")
        with self.assertRaises(LuminaraAPIError):
            reader.start_batch(urls[:1])
        _, client = self.share("Alpha", allow_site_batch=True)
        _, other = self.share("Bravo", allow_site_batch=True)
        with self.assertRaises(LuminaraAPIError):
            client.start_batch([self.admin.base_url + "/newtab"])
        handle = client.start_batch([*urls, urls[0]], concurrency=4)["data"]
        with self.assertRaises(LuminaraAPIError):
            other.batch_progress(handle)
        def wait_for(predicate):
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                progress = client.batch_progress(handle)["data"]
                if predicate(progress):
                    return progress
                time.sleep(.08)
            self.fail("Batch did not reach its expected state")
        wait_for(lambda p: p["completed"] > 0)
        paused = client.cancel_batch(handle)["data"]
        self.assertLess(paused["completed"], 100)
        # Reconnect with only the issued credentials and durable job handle.
        client = LuminaraAgentClient(client.base_url, token=client.token, agent_id="reconnected")
        client.resume_batch(handle)
        final = wait_for(lambda p: p["status"] == "COMPLETED")
        self.assertEqual((final["total"], final["completed"], final["failed"]), (100, 100, 0))
        items, cursor = [], 0
        while len(items) < final["total"]:
            page = client.batch_progress(handle, cursor=cursor, limit=11)["data"]
            self.assertGreater(page["next_cursor"], cursor)
            cursor = page["next_cursor"]
            items.extend(page["items"])
        self.assertEqual(len({urlsplit(item["url"]).path for item in items}), 100)
        rows = [row for item in items for row in item["rows"]]
        metrics = score(rows, expected, self.origin)
        self.assertEqual((metrics["correct_unique"], metrics["precision"], metrics["recall"]), (400, 1, 1))
        self.assertEqual(self.fixtures.mutations, 0)

    def test_operator_and_shared_batches_honor_the_sequence_guard(self):
        _, client = self.share("Alpha", allow_site_batch=True)
        url = self.origin + "/Alpha"
        with patch.object(self.runtime.sequence_guard, "active_daemon_block", return_value={"private": "other-scope"}):
            for caller in (self.admin, client):
                with self.assertRaises(LuminaraAPIError) as denied:
                    caller.start_batch([url])
                self.assertEqual(denied.exception.outcome, "blocked")
                self.assertNotIn("other-scope", str(denied.exception))
        count = self.fixtures.requests["/Alpha"]
        with patch.object(self.runtime.sequence_guard, "evaluate_step", return_value={"blocked": True, "private": "other-scope"}):
            for caller in (self.admin, client):
                handle = caller.start_batch([url])["data"]
                deadline = time.monotonic() + 10
                while True:
                    job = caller.batch_progress(handle)["data"]
                    if job["status"] == "COMPLETED":
                        break
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(.02)
                self.assertEqual(job["items"][0]["status"], "PAUSED_SEQUENCE_BLOCK")
                self.assertNotIn("other-scope", json.dumps(job))
        self.assertEqual(self.fixtures.requests["/Alpha"], count)

    def test_grant_creation_requires_human_authorization_and_bounded_ttl(self):
        body = {"action": "share", "target_id": self.targets["Alpha"]}
        with self.assertRaises(HTTPError) as denied:
            _post(self.control, body, token=self.admin.token)
        self.assertEqual(denied.exception.code, 403)
        denied.exception.close()
        with self.assertRaises(HTTPError) as unguarded:
            self.manage(**body, allow_actions=True)
        self.assertEqual(unguarded.exception.code, 403)
        unguarded.exception.close()
        self.assertFalse(self.runtime.mutation_firewall.guards_all_requests(self.targets["Alpha"]))
        for ttl in (0, 3601):
            with self.subTest(ttl=ttl), self.assertRaises(HTTPError) as invalid:
                self.manage(**body, ttl_sec=ttl)
            self.assertEqual(invalid.exception.code, 400)
            invalid.exception.close()
        self.runtime.passport_token = ""
        with serving(create_agent_http_server(self.runtime, port=0)) as unconfigured:
            with self.assertRaises(HTTPError) as disabled:
                _post(unconfigured + "/api/agent/shared-tabs", body, ui_key=self.runtime.local_ui_key)
            self.assertIn(disabled.exception.code, (400, 403, 503))
            disabled.exception.close()
