"""Luminara AI provider (Suite relay -> Edge Gateway), LSI MCP bridge and `stack_status`."""

from __future__ import annotations

import http.server
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock
import urllib.error
import urllib.request

FORGE_ROOT = Path(__file__).resolve().parent.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.agent_engine import MultiLLMPlannerRouter  # noqa: E402
from forge.agent_server import LuminaraAgentRuntime, create_agent_http_server  # noqa: E402
from forge.agent_team_hub import LLMConfigStore  # noqa: E402
from forge.cdp_client import CDPError  # noqa: E402
from forge.llm_client import PROVIDER_DEFAULTS, ToolFirewallBlockedError, call_llm_completion, luminara_env_config, probe_ollama  # noqa: E402
from forge.luminara_security import DEFAULT_REDACTOR  # noqa: E402
from forge.suite_bridge import (  # noqa: E402
    lsi_mcp_call,
    lsi_mcp_list_tools,
    stack_status,
    suite_device_login_poll,
    suite_device_login_start,
    suite_mcp_call,
    suite_mcp_list_tools,
)

KEY = "lm_live_" + "a1" * 24
CHAT = "/api/providers/luminara/v1/chat/completions"


class _Stack(http.server.BaseHTTPRequestHandler):
    """Stands in for Suite (`/api/mcp`), Browser Mesh, Ollama and LSI (`/mcp`), rejecting wrong MCP paths."""

    seen: list[tuple[str, dict[str, str], dict]] = []
    chat_replies: list[tuple[int, dict]] = []
    device_replies: list[tuple[int, dict]] = []

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def _send(self, code: int, payload: dict, headers: dict[str, str] | None = None) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        for name, value in {"Content-Type": "application/json", "Content-Length": str(len(raw)), **(headers or {})}.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:  # noqa: N802
        self.seen.append((self.path, dict(self.headers), {}))
        if self.path == "/api/tags":
            self._send(200, {"models": [{"name": "llama3.2"}, {"name": "luminara-code:latest"}, {"name": "luminara-mini:v5"}]})
            return
        if self.path.startswith("/api/visibility/probe-crawl"):
            self._send(200, {"ok": True, "url": "https://example.com", "robots": "allow"})
            return
        self._send(200 if self.path in ("/api/health", "/api/v1/health") else 404, {"ok": True})

    def do_POST(self) -> None:  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        self.seen.append((self.path, dict(self.headers), body))
        if self.path == CHAT:
            code, payload = self.chat_replies.pop(0) if self.chat_replies else (200, {"choices": [{"message": {"content": "ready"}}]})
            self._send(code, payload)
        elif self.path == "/api/mcp":
            if not self.headers.get("Authorization", "").startswith("Bearer "):
                self._send(401, {"error": "Suite Bearer required"})
                return
            self._send(200, {"jsonrpc": "2.0", "id": 1, "result": {"endpoint": "/api/mcp", "method": body["method"]}})
        elif self.path == "/mcp":
            if "Authorization" in self.headers:
                self._send(400, {"error": "Suite key leaked to LSI"})
                return
            if body.get("method") == "tools/call" and body.get("params", {}).get("name") == "request_computer_use_approval":
                self._send(200, {"jsonrpc": "2.0", "id": 1, "result": {"status": "input_required", "structuredContent": {"approvalRequired": True}}})
                return
            self._send(200, {"jsonrpc": "2.0", "id": 1, "result": {"endpoint": "/mcp", "method": body["method"]}})
        elif self.path == "/api/oauth/device/code":
            self._send(200, {"device_code": "lm_dev_" + "b2" * 16, "user_code": "ABCD-EFGH", "verification_uri": "https://luminarasuite.com/device", "interval": 5, "expires_in": 600})
        elif self.path == "/api/oauth/device/token":
            code, payload = self.device_replies.pop(0) if self.device_replies else (200, {"access_token": KEY, "token_type": "Bearer", "scope": "mcp:free"})
            self._send(code, payload)
        elif self.path == "/moved/api/mcp":
            self._send(302, {"error": "moved"}, {"Location": "/api/mcp"})
        else:
            self._send(404, {"error": "unknown"})


class LuminaraStackTests(unittest.TestCase):
    def setUp(self) -> None:
        _Stack.seen, _Stack.chat_replies, _Stack.device_replies = [], [], []
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Stack)
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.srv.server_address[1]}"

    def tearDown(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()
        self.thread.join(timeout=2.0)

    def _chat(self, **kwargs: object) -> str:
        return call_llm_completion("luminara", api_key=KEY, model="", base_url=f"{self.base}/api/providers/luminara/v1", user_prompt="hi", **kwargs)  # type: ignore[arg-type]

    def test_completion_uses_the_suite_contract(self) -> None:
        self.assertEqual(self._chat(max_tokens=300), "ready")
        path, headers, body = _Stack.seen[0]
        self.assertEqual(path, CHAT)
        self.assertEqual(headers["Authorization"], f"Bearer {KEY}")
        self.assertTrue(headers["User-Agent"].startswith("LuminaraBrowser/"))
        self.assertEqual((body["model"], body["reasoning_effort"], body["max_tokens"]), ("luminara-code", "none", 300))

    def test_errors_and_tool_firewall_422(self) -> None:
        _Stack.chat_replies = [
            (402, {"error": "Monthly hosted cap reached.", "code": "PLAN_BUDGET_CAP_REACHED"}),
            (422, {"error": {"code": "TOOL_FIREWALL_BLOCKED", "reason": "Confirm outbound send", "confirmation_token": "123.abc.sig", "blocked_call": {"name": "send_email"}}}),
            (200, {"choices": [{"message": {"content": "confirmed"}}]}),
        ]
        with self.assertRaisesRegex(ValueError, "402: Monthly hosted cap reached"):
            self._chat()
        with self.assertRaises(ToolFirewallBlockedError) as cm:
            self._chat(json_mode=True)
        self.assertEqual(cm.exception.confirmation_token, "123.abc.sig")
        self.assertEqual(cm.exception.blocked_call, {"name": "send_email"})
        # Must NOT have retried 422 automatically without confirmation token
        self.assertEqual(len(_Stack.seen), 2)
        self.assertEqual(self._chat(json_mode=True, confirm_token=cm.exception.confirmation_token), "confirmed")
        self.assertEqual(_Stack.seen[-1][1]["X-Luminara-Confirm-Token"], "123.abc.sig")

    def test_saved_key_and_planner(self) -> None:
        _Stack.chat_replies = [(200, {"choices": [{"message": {"content": '{"action":"click","index":2}'}}]})]
        with tempfile.TemporaryDirectory() as td:
            store = LLMConfigStore(Path(td), "c" * 64)
            saved = store.save_config({"provider": "luminara", "api_key": KEY})
            self.assertTrue(saved["configured"])
            self.assertEqual((saved["base_url"], saved["model"]), PROVIDER_DEFAULTS["luminara"])
            store.save_config({"provider": "luminara", "api_key": KEY, "base_url": f"{self.base}/api/providers/luminara/v1"})
            router = MultiLLMPlannerRouter(use_env_providers=False, llm_config_getter=store.get_runtime_config)
            self.assertEqual(router.decide("Buy", {"elements": []}, "", [])["index"], 2)
            self.assertEqual(router.last_provider_used, "luminara")

    def test_env_key_and_redaction(self) -> None:
        with mock.patch.dict("os.environ", {"LUMINARA_SUITE_API_KEY": " "}):
            self.assertIsNone(luminara_env_config())
        with mock.patch.dict("os.environ", {"LUMINARA_SUITE_API_KEY": KEY}):
            self.assertEqual((luminara_env_config() or {})["api_key"], KEY)
        self.assertNotIn(KEY, DEFAULT_REDACTOR.redact_text(f"leaked {KEY}"))

    def test_lsi_calls_never_carry_the_suite_key_and_suite_uses_api_mcp(self) -> None:
        with mock.patch.dict("os.environ", {"LUMINARA_SUITE_API_KEY": KEY}):
            self.assertTrue(lsi_mcp_call("calculate_cma", {"comps": []}, lsi_url=self.base)["ok"])
            self.assertTrue(lsi_mcp_list_tools(lsi_url=self.base)["ok"])
            approval = lsi_mcp_call("request_computer_use_approval", {"targetSystem": "rex"}, lsi_url=self.base)
            self.assertTrue(approval["ok"])
            self.assertTrue(approval["approval_required"])
            suite_res = suite_mcp_call("get_project_history", {}, api_key=KEY, suite_url=self.base)
            self.assertTrue(suite_res["ok"])
            self.assertEqual(suite_res["data"]["result"]["endpoint"], "/api/mcp")
            self.assertTrue(suite_mcp_list_tools(api_key=KEY, suite_url=self.base)["ok"])
        lsi_calls = [s for s in _Stack.seen if s[0] == "/mcp"]
        self.assertEqual(len(lsi_calls), 3)
        self.assertTrue(all("Authorization" not in headers for _path, headers, _body in lsi_calls))
        suite_calls = [s for s in _Stack.seen if s[0] == "/api/mcp"]
        self.assertEqual(len(suite_calls), 2)

    def test_redirects_are_not_followed_with_a_key(self) -> None:
        res = suite_mcp_call("x", api_key=KEY, suite_url=f"{self.base}/moved")
        self.assertEqual((res["ok"], res["status"]), (False, 302))
        self.assertEqual([path for path, _headers, _body in _Stack.seen], ["/moved/api/mcp"])

    def test_ollama_prioritizes_luminara_models_and_jwt_redaction(self) -> None:
        parsed = probe_ollama(self.base)
        self.assertTrue(parsed["running"])
        self.assertEqual(parsed["models"], ["luminara-code:latest", "luminara-mini:v5", "llama3.2"])
        jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvcmdfMSJ9.signaturepart012345"
        self.assertNotIn(jwt, DEFAULT_REDACTOR.redact_text(f"token={jwt}"))

    def test_device_login_flow_and_daemon_routes(self) -> None:
        started = suite_device_login_start(suite_url=self.base)
        self.assertTrue(started["ok"])
        self.assertEqual(started["user_code"], "ABCD-EFGH")
        _Stack.device_replies = [
            (400, {"error": "authorization_pending"}),
            (400, {"error": "slow_down", "interval": 10}),
            (200, {"access_token": KEY, "token_type": "Bearer", "scope": "mcp:free"}),
        ]
        self.assertEqual(suite_device_login_poll(started["device_code"], suite_url=self.base)["state"], "authorization_pending")
        self.assertEqual(suite_device_login_poll(started["device_code"], suite_url=self.base)["interval"], 10)
        approved = suite_device_login_poll(started["device_code"], suite_url=self.base)
        self.assertTrue(approved["ok"])
        self.assertEqual(approved["access_token"], KEY)

    def test_daemon_suite_ui_key_gate_and_stack_mcp_tools(self) -> None:
        with tempfile.TemporaryDirectory() as td, mock.patch("forge.suite_bridge.DEFAULT_SUITE_URL", self.base), mock.patch("forge.suite_bridge.DEFAULT_LSI_URL", self.base), mock.patch.dict("os.environ", {"LUMINARA_MESH_HUB_URL": self.base, "LUMINARA_SUITE_API_KEY": KEY}, clear=False):
            rt = LuminaraAgentRuntime(Path(td), cdp_port=65520)
            srv = create_agent_http_server(rt, port=0)
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                d_base = f"http://127.0.0.1:{srv.server_port}"
                # Stored/env suite call, suite tools, and metered stack probe without UI key must fail with 403
                for method, path, body in (
                    ("POST", "/api/agent/suite/call", json.dumps({"tool": "get_project_history"}).encode("utf-8")),
                    ("GET", "/api/agent/suite/tools", None),
                    ("GET", "/api/agent/stack/status?probe_ai=1", None),
                ):
                    req = urllib.request.Request(
                        f"{d_base}{path}",
                        data=body,
                        headers={"Content-Type": "application/json"} if body else {},
                        method=method,
                    )
                    with self.assertRaises(urllib.error.HTTPError) as cm:
                        urllib.request.urlopen(req, timeout=5.0)
                    self.assertEqual(cm.exception.code, 403)
                    cm.exception.close()

                # Non-metered stack status & LSI tools work without UI key
                with urllib.request.urlopen(f"{d_base}/api/agent/stack/status", timeout=5.0) as resp:
                    self.assertEqual(resp.status, 200)
                    status_payload = json.loads(resp.read().decode("utf-8"))
                    self.assertIn("links", status_payload)
                with urllib.request.urlopen(f"{d_base}/api/agent/lsi/tools", timeout=5.0) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertTrue(json.loads(resp.read().decode("utf-8")).get("ok"))

                # With valid X-Luminara-UI-Key, stored/env suite call succeeds against mocked Suite URL
                auth_req = urllib.request.Request(
                    f"{d_base}/api/agent/suite/call",
                    data=json.dumps({"tool": "get_project_history", "arguments": {}}).encode("utf-8"),
                    headers={"Content-Type": "application/json", "X-Luminara-UI-Key": rt.local_ui_key},
                    method="POST",
                )
                with urllib.request.urlopen(auth_req, timeout=5.0) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertTrue(json.loads(resp.read().decode("utf-8")).get("ok"))

                # MCP tools/call suite_mcp_invoke without X-Luminara-UI-Key must fail closed
                mcp_denied = urllib.request.Request(
                    f"{d_base}/api/agent/mcp",
                    data=json.dumps({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "suite_mcp_invoke", "arguments": {"tool": "get_project_history"}}}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(mcp_denied, timeout=5.0) as resp:
                    rpc_err = json.loads(resp.read().decode("utf-8"))
                    self.assertIn("error", rpc_err)

                # Stored Suite key must never be sent to an untrusted custom suite_url or SSRF URL
                with self.assertRaises(PermissionError):
                    rt.dispatch_tool("suite_mcp_invoke", {"tool": "get_project_history", "suite_url": "https://evil.example"})
                with self.assertRaises((ValueError, CDPError)):
                    rt.dispatch_tool("suite_visibility_check", {"url": "https://example.com", "suite_url": "http://169.254.169.254"})
                untrusted_login_req = urllib.request.Request(
                    f"{d_base}/api/agent/suite/device-login/start",
                    data=json.dumps({"suite_url": "https://evil.example"}).encode("utf-8"),
                    headers={"Content-Type": "application/json", "X-Luminara-UI-Key": rt.local_ui_key},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as cm_untrusted:
                    urllib.request.urlopen(untrusted_login_req, timeout=5.0)
                self.assertEqual(cm_untrusted.exception.code, 403)
                cm_untrusted.exception.close()

                # MCP tools work with explicit base url
                vis = rt.dispatch_tool("suite_visibility_check", {"url": "https://example.com", "suite_url": self.base})
                self.assertTrue(vis["ok"])
                lsi = rt.dispatch_tool("lsi_mcp_invoke", {"tool": "calculate_cma", "arguments": {}, "lsi_url": self.base})
                self.assertTrue(lsi["ok"])
            finally:
                srv.shutdown()
                srv.server_close()
                t.join(timeout=2.0)
                rt.close()

    def test_stack_status(self) -> None:
        urls = {"hub_url": self.base, "suite_url": self.base, "lsi_url": self.base, "ollama_url": self.base}
        res = stack_status(api_key=KEY, **urls)
        self.assertTrue(res["ok"])
        self.assertEqual(res["links"]["local_ollama"]["luminara_models"], ["luminara-code:latest", "luminara-mini:v5"])

        unset = stack_status(api_key="", **urls)
        self.assertFalse(unset["ok"])
        self.assertEqual(unset["links"]["ai"]["state"], "not_configured")

        _Stack.chat_replies = [(401, {"error": "Invalid, expired, or revoked API key."})]
        revoked = stack_status(api_key=KEY, **{**urls, "lsi_url": "http://127.0.0.1:9"})
        self.assertIn("revoked", revoked["links"]["ai"]["detail"])
        self.assertEqual(revoked["links"]["lsi"]["state"], "down")
        self.assertTrue(revoked["links"]["suite"]["ok"])


if __name__ == "__main__":
    unittest.main()
