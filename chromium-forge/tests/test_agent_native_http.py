"""Independent clients discover and exercise the facade over its HTTP endpoint."""

import json
from pathlib import Path
import secrets
import socket
import tempfile
import unittest
from urllib.request import Request, urlopen

from forge.agent_client import LuminaraAgentClient, LuminaraAPIError
from forge.agent_server import LuminaraAgentRuntime, create_agent_http_server
from forge.benchmark_catalog import CatalogHandler, CatalogServer, browser_client, serving
from forge.models import ForkProfile
from forge.verifier_agentic import find_chromium_binary


class AgentNativeHTTPTests(unittest.TestCase):
    def test_discovery_follows_operator_passport_configuration(self):
        with tempfile.TemporaryDirectory() as scratch:
            runtime = LuminaraAgentRuntime(Path(scratch))
            try:
                for token in ("", secrets.token_urlsafe()):
                    with self.subTest(protected=bool(token)):
                        runtime.passport_token = token
                        with serving(create_agent_http_server(runtime, port=0)) as base:
                            with urlopen(base + "/api/agent/openapi.json") as reply:
                                spec = json.load(reply)
                            self.assertEqual(spec["security"], [{"bearerAuth": []}] if token else [])
                            scrape = spec["paths"]["/api/agent/v1/scrape"]["post"]["requestBody"]
                            fields = scrape["content"]["application/json"]["schema"]["properties"]
                            self.assertEqual("mode" in fields, bool(token))
            finally:
                runtime.close()

    def test_disconnected_and_invalid_request_have_distinct_recovery(self):
        # A bound but non-listening socket keeps the fixture independent of local daemons.
        with socket.socket() as unused, tempfile.TemporaryDirectory() as scratch:
            unused.bind(("127.0.0.1", 0))
            runtime = LuminaraAgentRuntime(Path(scratch), cdp_port=unused.getsockname()[1])
            try:
                with serving(create_agent_http_server(runtime, port=0)) as base:
                    client = LuminaraAgentClient(base, token=runtime.passport_token)
                    result = client.connect()
                    self.assertEqual(result["outcome"], "disconnected")
                    self.assertFalse(result["ok"])
                    for operation, code, outcome in (
                        (lambda: client.observe(), 503, "disconnected"),
                        (lambda: client.act(instruction="inspect", max_steps=True), 400, "invalid_request"),
                        (lambda: client.scrape([]), 400, "invalid_request"),
                        (lambda: client.act("navigate", url="file:///unexpected"), 400, "invalid_request"),
                    ):
                        with self.subTest(outcome=outcome), self.assertRaises(LuminaraAPIError) as ctx:
                            operation()
                        self.assertEqual((ctx.exception.status, ctx.exception.outcome), (code, outcome))
                        self.assertTrue(ctx.exception.next_action)
            finally:
                runtime.close()

    def test_discovered_http_contract_reads_rows_and_distinguishes_outcomes(self):
        binary = find_chromium_binary(Path(__file__).resolve().parents[1], ForkProfile())
        if binary is None:
            self.skipTest("Portable Chromium required for live discovery and handoff")
        pages = CatalogServer(("127.0.0.1", 0), CatalogHandler)
        pages.reset({"/item": b"<title>Fixture</title><button>Details</button>"
                    b"<table><tr><th>SKU</th><th>Price</th></tr><tr><td>L-93</td><td>17</td></tr></table>",
                    "/login": b"<title>Login</title><h1>Sign in</h1><input type=password>"})
        with serving(pages) as origin, browser_client(binary) as (client, _, runtime):
            with urlopen(client.base_url + "/api/agent/openapi.json") as reply:
                spec = json.load(reply)
            endpoints = {methods["post"]["operationId"]: path for path, methods in spec["paths"].items()}
            def post(op, **params):
                request = Request(spec["servers"][0]["url"] + endpoints[op], data=json.dumps(params).encode(),
                                  headers={"Content-Type": "application/json", "Authorization": "Bearer " + client.token})
                with urlopen(request, timeout=15) as reply:
                    return json.load(reply)

            connected = post("connect")
            tid = connected["data"]["browser"]["tabs"][0]["target_id"]
            self.assertEqual(post("act", target_id=tid, action="navigate", url=origin + "/item")["outcome"], "completed")
            self.assertIn("Details", post("observe", target_id=tid)["data"]["outline"])
            self.assertEqual(post("extract", target_id=tid)["data"]["extracted"]["rows"][0]["SKU"], "L-93")
            with self.assertRaises(LuminaraAPIError) as stale:
                client.act("click", ref="e9999", target_id=tid)
            self.assertEqual((stale.exception.status, stale.exception.outcome), (409, "stale_ref"))
            self.assertEqual(post("act", target_id=tid, action="click", selector="#missing")["outcome"], "failed")
            runtime.cdp.leases.acquire(tid, "other-client", ttl_sec=10)
            try:
                with self.assertRaises(LuminaraAPIError) as blocked:
                    client.act("click", target_id=tid, selector="button")
                self.assertEqual(blocked.exception.outcome, "blocked")
            finally:
                runtime.cdp.leases.release(tid, "other-client")
            post("act", target_id=tid, action="navigate", url=origin + "/login")
            paused = post("assist", target_id=tid, goal="Read the next page", max_steps=1)
            self.assertEqual(paused["outcome"], "paused")
            self.assertEqual(paused["data"]["status"], "PAUSED_HUMAN_HANDOFF")
            self.assertFalse(paused["ok"])
            instructed = client.act(instruction="Inspect this page", target_id=tid, max_steps=1)
            self.assertEqual(instructed["outcome"], "paused")
