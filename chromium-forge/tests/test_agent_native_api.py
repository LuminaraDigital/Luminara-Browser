"""Agent-native compatibility facade tests."""

from __future__ import annotations

import unittest

from forge.agent_native import (
    AGENT_NATIVE_OPERATIONS,
    build_agent_native_capabilities,
    build_agent_native_openapi,
    dispatch_agent_native,
)


class _Runtime:
    server_port = 8796

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.cdp = type("CDP", (), {"port": 9333})()

    def dispatch_tool(self, name: str, args: dict) -> dict:
        self.calls.append((name, args))
        if name == "browser_list_tabs":
            return {"cdp_connected": True, "tabs": []}
        if name == "browser_outline":
            return {"ok": True, "target_id": "tab-1", "outline": "button Save [ref=e7]"}
        if name == "browser_extract_structured":
            return {"target_id": "tab-1", "extracted": {"rows": [{"Product Name": "GPU", "Price": "$99"}]}}
        if name == "browser_bulk_extract":
            return {"rows": [{"title": "One"}], "status": "COMPLETED"}
        return {"status": "COMPLETED", "receipt": {"receipt_id": "LUM-test"}}


class AgentNativeAPITests(unittest.TestCase):
    def test_discovery_describes_small_compatibility_surface(self) -> None:
        caps = build_agent_native_capabilities("127.0.0.1", 8796)
        self.assertEqual(set(caps["operations"]), set(AGENT_NATIVE_OPERATIONS))
        self.assertEqual(caps["interface_patterns"]["stagehand"], ["observe", "act", "extract"])
        spec = build_agent_native_openapi("127.0.0.1", 8796)
        self.assertEqual(spec["openapi"], "3.1.0")
        self.assertIn("/api/agent/v1/assist", spec["paths"])

    def test_connect_returns_live_browser_and_runtime_cdp_address(self) -> None:
        runtime = _Runtime()
        connected = dispatch_agent_native(runtime, "connect", {"agent_id": "codex"})
        self.assertTrue(connected["data"]["browser"]["cdp_connected"])
        self.assertEqual(connected["data"]["capabilities"]["cdp"], "http://127.0.0.1:9333")
        self.assertEqual(runtime.calls[-1][0], "browser_list_tabs")

    def test_observe_and_ref_act_use_stable_outline_tools(self) -> None:
        runtime = _Runtime()
        observed = dispatch_agent_native(runtime, "observe", {"agent_id": "claude", "query": "Save"})
        self.assertTrue(observed["ok"])
        self.assertEqual(runtime.calls[-1][0], "browser_outline")
        self.assertEqual(runtime.calls[-1][1]["action"], "grep")
        dispatch_agent_native(runtime, "act", {"agent_id": "claude", "action": "click", "ref": "e7"})
        self.assertEqual(runtime.calls[-1][0], "browser_outline")
        self.assertEqual(runtime.calls[-1][1]["ref"], "e7")

    def test_instruction_act_and_assist_delegate_to_luminara_agent(self) -> None:
        runtime = _Runtime()
        dispatch_agent_native(runtime, "act", {"instruction": "Open billing", "max_steps": 3})
        self.assertEqual(runtime.calls[-1][0], "browser_run_goal")
        self.assertEqual(runtime.calls[-1][1]["goal"], "Open billing")
        assisted = dispatch_agent_native(runtime, "assist", {"goal": "Compare plans", "agent_id": "outside"})
        self.assertEqual(assisted["delegated_to"], "luminara-agent")
        self.assertEqual(runtime.calls[-1][1]["agent_id"], "outside")

    def test_external_actions_are_limited_to_browser_interactions(self) -> None:
        runtime = _Runtime()
        with self.assertRaisesRegex(ValueError, "Unsupported external-agent action"):
            dispatch_agent_native(runtime, "act", {"action": "human_takeover"})
        self.assertEqual(runtime.calls, [])

    def test_extract_projects_and_validates_json_schema(self) -> None:
        runtime = _Runtime()
        schema = {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"product_name": {"type": "string"}, "price": {"type": "string"}},
                "required": ["product_name", "price"],
            },
        }
        result = dispatch_agent_native(runtime, "extract", {"schema": schema})
        self.assertEqual(result["structured_data"], [{"product_name": "GPU", "price": "$99"}])
        self.assertTrue(result["schema_validation"]["valid"])

    def test_scrape_maps_to_guarded_bulk_engine(self) -> None:
        runtime = _Runtime()
        result = dispatch_agent_native(runtime, "scrape", {"urls": ["https://example.com"], "agent_id": "crawler"})
        self.assertTrue(result["ok"])
        self.assertEqual(runtime.calls[-1][0], "browser_bulk_extract")
        self.assertEqual(runtime.calls[-1][1]["agent_id"], "crawler")

    def test_rejects_invalid_batch_and_schema_before_dispatch(self):
        runtime = _Runtime()
        for operation, body in (
            ("scrape", {"urls": ["https://example.com", "file:///local"]}),
            ("extract", {"schema": {"type": "object", "properties": []}}),
            ("observe", {"interactive_only": "false"}),
            ("act", {"action": "click", "index": False}),
        ):
            with self.subTest(operation=operation), self.assertRaises(ValueError):
                dispatch_agent_native(runtime, operation, body)
        self.assertEqual(runtime.calls, [])

    def test_mixed_batch_preserves_rows_and_surfaces_failure(self):
        runtime = _Runtime()
        partial = {"status": "COMPLETED", "items": [{"status": "COMPLETED"}, {"status": "FAILED"}],
                   "rows": [{"SKU": "ok"}]}
        runtime.dispatch_tool = lambda name, args: partial
        result = dispatch_agent_native(runtime, "scrape", {"urls": ["https://a.example", "https://b.example"]})
        self.assertEqual(result["outcome"], "failed")
        self.assertFalse(result["ok"])
        self.assertEqual(result["data"], partial)


if __name__ == "__main__":
    unittest.main()
