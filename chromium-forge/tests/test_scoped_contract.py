"""Check MCP discovery, schema projection and recovery against a scoped HTTP endpoint."""

import json
import unittest
from urllib.request import Request, urlopen

from forge.agent_client import LuminaraAgentClient, LuminaraAPIError
from forge.agent_native import _envelope
from forge.benchmark_catalog import serving
from forge.cdp_client import CDPError, PersonControlError
from forge.scoped_tab_http import create_scoped_server
from forge.agent_native import build_agent_native_openapi
from forge.agent_native_contract import REQUESTS, validate_request
from urllib.error import HTTPError


class ScopedContractTests(unittest.TestCase):
    def test_bearer_openapi_and_mcp_disclose_only_the_authorized_batch_schema(self):
        resolve = lambda token: {"operations": ["scrape"]} if token == "batch" else None
        base = self.enterContext(serving(create_scoped_server(resolve, lambda *args: None,
                                                               operations=("connect", "scrape", "act"))))
        url = base + "/api/agent/openapi.json"
        with self.assertRaises(HTTPError) as denied:
            urlopen(url, timeout=3)
        self.assertIn(denied.exception.code, (401, 403))
        denied.exception.close()
        headers = {"Authorization": "Bearer batch", "Content-Type": "application/json"}
        with urlopen(Request(url, headers=headers), timeout=3) as response:
            spec = json.load(response)
        self.assertEqual(set(spec["paths"]), {"/api/agent/v1/scrape"})
        self.assertEqual(spec["security"], [{"bearerAuth": []}])
        self.assertEqual(spec["components"]["securitySchemes"]["bearerAuth"]["scheme"], "bearer")
        payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).encode()
        with urlopen(Request(base + "/api/agent/mcp", data=payload, headers=headers), timeout=3) as response:
            tools = json.load(response)["result"]["tools"]
        self.assertEqual([tool["name"] for tool in tools], ["browser_batch"])
        schema = spec["paths"]["/api/agent/v1/scrape"]["post"]["requestBody"]["content"]["application/json"]["schema"]
        self.assertEqual(tools[0]["inputSchema"], schema)
        start, manage = schema["oneOf"]
        self.assertEqual(set(start["required"]), {"mode", "urls"})
        self.assertFalse(start["additionalProperties"])
        self.assertEqual(start["properties"]["urls"]["maxItems"], 1000)
        self.assertEqual(start["properties"]["concurrency"]["maximum"], 8)
        self.assertNotIn("job_token", start["properties"])
        self.assertEqual(set(manage["required"]), {"mode", "job_id", "job_token"})
        self.assertNotIn("urls", manage["properties"])
        self.assertNotIn("concurrency", manage["properties"])
        for body in [{"mode":"start","urls":["https://example.test"] * 1001},
                     {"mode":"start","urls":["https://example.test"],"concurrency":9},
                     {"mode":"start","urls":["https://example.test"],"limit":2},
                     {"mode":"cancel","job_id":"i","job_token":"t","urls":["https://example.test"]},
                     {"mode":"progress","job_id":"i"}, {"url":"https://example.test"}]:
            with self.assertRaises(ValueError):
                validate_request("scrape", body, schema)
        operator = build_agent_native_openapi("127.0.0.1", 8796)
        self.assertEqual(operator["security"], spec["security"])
        validate_request("scrape", {"urls":["https://example.test"], "concurrency":10})
        validate_request("scrape", {"url":"https://example.test", "format":"json"})
        self.assertEqual(REQUESTS["scrape"]["oneOf"][1:], schema["oneOf"])

    def setUp(self):
        self.error = None
        def dispatch(token, op, args):
            if self.error:
                raise self.error
            return _envelope(op, {"target_id": "alias", "extracted": {"rows": [{"SKU": "P"}]}},
                             structured_data=[{"sku": "P"}], schema_validation={"valid": True})

        resolve = lambda token: (dict(target_id="alias", title="Test", url="https://example.org", document_id="d")
                                 if token == "fixture" else None)
        self.base = self.enterContext(serving(create_scoped_server(
            resolve, dispatch, operations=("connect", "observe", "extract", "act"), interactive_observations=True)))
        self.client = LuminaraAgentClient(self.base, token="fixture")

    def rpc(self, method, params):
        req = Request(self.base + "/api/agent/mcp",
                      data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
                      headers={"Content-Type": "application/json", "Authorization": "Bearer fixture"})
        with urlopen(req, timeout=5) as response:
            return json.load(response)["result"]

    def test_listed_schema_is_enforced_and_projection_is_preserved(self):
        tools = {item["name"]: item["inputSchema"] for item in self.rpc("tools/list", {})["tools"]}
        self.assertEqual(set(tools["browser_act"]["properties"]),
                         {"action", "ref", "text", "press_enter", "agent_id", "target_id"})
        self.assertEqual(tools["browser_act"]["required"], ["action", "ref"])
        self.assertFalse(tools["browser_act"]["additionalProperties"])
        self.assertEqual(set(tools["browser_extract_structured"]["properties"]),
                         {"agent_id", "target_id", "schema", "format", "recipe_id", "recipe", "save_recipe"})
        self.assertNotIn("instruction", tools["browser_outline"]["properties"])
        denied = self.rpc("tools/call", {"name": "browser_act", "arguments": {"action": "click"}})
        self.assertEqual(denied["structuredContent"]["outcome"], "invalid_request")
        result = self.rpc("tools/call", {"name": "browser_extract_structured", "arguments": {
            "schema": {"type": "object", "properties": {"sku": {"type": "string"}}}
        }})
        self.assertFalse(result["isError"])
        self.assertEqual(result["structuredContent"]["structured_data"], [{"sku": "P"}])
        self.assertTrue(result["structuredContent"]["schema_validation"]["valid"])
        self.assertEqual(json.loads(result["content"][0]["text"]), result["structuredContent"])

    def test_both_transports_agree_on_stale_lease_and_handoff_errors(self):
        for exc, outcome in [
            (ValueError("Unknown or stale ref 'e66': take a new outline snapshot"), "stale_ref"),
            (CDPError("Tab PRIVATE_ID is currently leased by agent PRIVATE_AGENT"), "blocked"),
            (PersonControlError("A person took control of tab PRIVATE_ID"), "paused"),
        ]:
            self.error = exc
            with self.subTest(outcome=outcome), self.assertRaises(LuminaraAPIError) as error:
                self.client.act("click", ref="e66")
            self.assertEqual((error.exception.status, error.exception.outcome), (409, outcome))
            self.assertNotIn("PRIVATE", str(error.exception))
            result = self.rpc("tools/call", {"name": "browser_act", "arguments": {"action": "click", "ref": "e66"}})
            self.assertTrue(result["isError"])
            self.assertEqual(result["structuredContent"]["outcome"], outcome)
            self.assertEqual(result["structuredContent"]["next_action"], error.exception.next_action)
            self.assertNotIn("PRIVATE", json.dumps(result))
