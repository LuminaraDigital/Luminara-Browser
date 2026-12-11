"""Integration tests for Phase 2C 4-Primitive MCP Gateway (`mcp_gateway.py` & `cli.py`)."""

from __future__ import annotations

import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

FORGE_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = FORGE_ROOT.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.agent_server import LuminaraAgentRuntime, create_agent_http_server
from forge.mcp_specs import MCP_TOOLS_SPEC
from forge.protocol_security import IdentityToolACL


def _http_json(
    method: str,
    url: str,
    payload: dict | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], dict | str]:
    body = json.dumps(payload).encode("utf-8") if payload is not None else None
    req_headers = dict(headers or {})
    if payload is not None:
        req_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10.0) as resp:
            raw = resp.read().decode("utf-8")
            hdrs = {k.lower(): v for k, v in resp.headers.items()}
            if resp.status == 204 or not raw.strip():
                return resp.status, hdrs, ""
            ctype = hdrs.get("content-type", "")
            return resp.status, hdrs, json.loads(raw) if "json" in ctype else raw
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8")
        hdrs = {k.lower(): v for k, v in exc.headers.items()}
        try:
            parsed: dict | str = json.loads(raw)
        except json.JSONDecodeError:
            parsed = raw
        return exc.code, hdrs, parsed


class TestMCPGateway(unittest.TestCase):
    def test_stdio_subprocess_adaptive_profile_and_security(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            frames = [
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "discover_tools", "arguments": {"query": "extract clean data from arxiv paper"}}},
                {"jsonrpc": "2.0", "id": 4, "method": "prompts/list"},
                {"jsonrpc": "2.0", "id": 5, "method": "prompts/get", "params": {"name": "deep_research_brief", "arguments": {"topic": "webmcp spec"}}},
                {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "browser_mutation_guard", "arguments": {"action": "disable"}}},
            ]
            stdin_data = "\n".join(json.dumps(f) for f in frames) + "\n{bad_json}\n"
            env = {**os.environ, "LUMINARA_FORGE_ROOT": tmp}
            proc = subprocess.run(
                [sys.executable, "-m", "forge", "mcp-stdio", "--forge-root", tmp, "--profile", "adaptive"],
                input=stdin_data,
                capture_output=True,
                text=True,
                cwd=str(FORGE_ROOT),
                env=env,
                timeout=30,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out_lines = [line for line in proc.stdout.splitlines() if line.strip()]
            self.assertEqual(len(out_lines), 7)
            parsed = [json.loads(line) for line in out_lines]

            init_res = parsed[0]["result"]
            self.assertEqual(set(init_res["capabilities"].keys()), {"tools", "resources", "prompts", "sampling"})

            tool_names = [t["name"] for t in parsed[1]["result"]["tools"]]
            self.assertEqual(tool_names, ["discover_tools", "web_search"])

            disc_res = parsed[2]["result"]["structuredContent"]
            self.assertTrue(disc_res["ok"])
            self.assertGreaterEqual(len(disc_res["tools"]), 1)

            prompts = parsed[3]["result"]["prompts"]
            self.assertGreaterEqual(len(prompts), 3)
            self.assertIn("webmcp spec", parsed[4]["result"]["messages"][0]["content"]["text"])

            denied_guard = parsed[5]
            self.assertIn("error", denied_guard)
            self.assertIn("X-Luminara-UI-Key", denied_guard["error"]["message"])

            self.assertEqual(parsed[6]["error"]["code"], -32700)

    def test_stdio_rejects_non_loopback_daemon_url(self) -> None:
        from forge.mcp_gateway import run_mcp_stdio

        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                run_mcp_stdio(Path(tmp), daemon_url="https://169.254.169.254/api/agent/mcp")

    def test_validate_plugins_cli(self) -> None:
        proc = subprocess.run(
            [sys.executable, "-m", "forge", "validate-plugins", "--repo-root", str(REPO_ROOT)],
            capture_output=True,
            text=True,
            cwd=str(FORGE_ROOT),
            timeout=20,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        report = json.loads(proc.stdout)
        self.assertTrue(report["ok"])
        self.assertGreaterEqual(len(report["checked"]), 7)

    def test_http_profiles_kv_prefix_and_legacy_sse_and_discovery(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runtime = LuminaraAgentRuntime(forge_root=Path(tmp))
            runtime.mcp_gateway._sampling_callback = lambda p: {
                "role": "assistant",
                "content": {"type": "text", "text": f"sampled:{len(p.get('messages', []))}"},
                "model": "mock-slm",
                "stopReason": "endTurn",
            }
            server = create_agent_http_server(runtime, host="127.0.0.1", port=0)
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            base = f"http://127.0.0.1:{server.server_port}"
            try:
                # 1. Bare POST /api/agent/mcp preserves full v4 tool schema count
                st, hdrs, bare_list = _http_json("POST", f"{base}/api/agent/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
                self.assertEqual(st, 200)
                self.assertEqual(len(bare_list["result"]["tools"]), len(MCP_TOOLS_SPEC))

                # 2. Adaptive profile prompt-prefix byte identity across 10 consecutive turns
                st, hdrs, init_resp = _http_json(
                    "POST", f"{base}/api/agent/mcp?profile=adaptive", {"jsonrpc": "2.0", "id": 10, "method": "initialize"}
                )
                self.assertEqual(st, 200)
                sid = hdrs.get("mcp-session-id", "")
                self.assertTrue(sid)

                st_notif, _, _ = _http_json(
                    "POST",
                    f"{base}/api/agent/mcp?profile=adaptive",
                    {"jsonrpc": "2.0", "method": "notifications/initialized"},
                    headers={"Mcp-Session-Id": sid},
                )
                self.assertEqual(st_notif, 204)

                baseline_prefix: bytes | None = None
                for turn in range(10):
                    st_l, _, list_resp = _http_json(
                        "POST",
                        f"{base}/api/agent/mcp?profile=adaptive",
                        {"jsonrpc": "2.0", "id": 100 + turn, "method": "tools/list"},
                        headers={"Mcp-Session-Id": sid},
                    )
                    self.assertEqual(st_l, 200)
                    raw_prefix = json.dumps(list_resp["result"]["tools"], sort_keys=True).encode("utf-8")
                    if baseline_prefix is None:
                        baseline_prefix = raw_prefix
                    else:
                        self.assertEqual(raw_prefix, baseline_prefix)
                    self.assertEqual([item["name"] for item in list_resp["result"]["tools"]], ["discover_tools", "web_search"])

                    st_c, _, disc_resp = _http_json(
                        "POST",
                        f"{base}/api/agent/mcp?profile=adaptive",
                        {
                            "jsonrpc": "2.0",
                            "id": 200 + turn,
                            "method": "tools/call",
                            "params": {"name": "discover_tools", "arguments": {"query": f"inspect dom snapshot turn {turn}"}},
                        },
                        headers={"Mcp-Session-Id": sid},
                    )
                    self.assertEqual(st_c, 200)
                    self.assertTrue(disc_resp["result"]["structuredContent"]["ok"])

                # Search & explicit tools filters
                _, _, search_list = _http_json("POST", f"{base}/api/agent/mcp?profile=search", {"jsonrpc": "2.0", "id": 11, "method": "tools/list"})
                self.assertIn("verify_claim", [x["name"] for x in search_list["result"]["tools"]])
                _, _, explicit_list = _http_json("POST", f"{base}/api/agent/mcp?tools=web_search,browser_snapshot", {"jsonrpc": "2.0", "id": 12, "method": "tools/list"})
                self.assertEqual([x["name"] for x in explicit_list["result"]["tools"]], ["web_search", "browser_snapshot"])

                # Session DELETE teardown
                st_del, _, del_body = _http_json("DELETE", f"{base}/api/agent/mcp", headers={"Mcp-Session-Id": sid})
                self.assertEqual(st_del, 200)
                self.assertTrue(del_body["closed"])

                # 3. Legacy SSE /api/agent/mcp/sse + /messages
                sse_events: queue.Queue[str] = queue.Queue()
                sse_err: list[Exception] = []

                def _read_sse() -> None:
                    try:
                        with urllib.request.urlopen(f"{base}/api/agent/mcp/sse?max_events=1", timeout=5.0) as resp:
                            sse_events.put(resp.headers.get("Mcp-Session-Id") or "")
                            chunks: list[str] = []
                            for raw_line in resp:
                                chunks.append(raw_line.decode("utf-8"))
                            sse_events.put("".join(chunks))
                    except Exception as exc:  # noqa: BLE001
                        sse_err.append(exc)

                sse_thread = threading.Thread(target=_read_sse, daemon=True)
                sse_thread.start()
                sse_sid = sse_events.get(timeout=4.0)
                self.assertTrue(sse_sid)

                st_msg, _, msg_ack = _http_json(
                    "POST",
                    f"{base}/api/agent/mcp/messages?session_id={sse_sid}",
                    {"jsonrpc": "2.0", "id": 77, "method": "ping"},
                )
                self.assertEqual(st_msg, 202)
                self.assertTrue(msg_ack["accepted"])
                sse_body = sse_events.get(timeout=4.0)
                self.assertFalse(sse_err, str(sse_err))
                self.assertIn("event: endpoint", sse_body)
                self.assertIn('"id": 77', sse_body)

                st_404, _, _ = _http_json("POST", f"{base}/api/agent/mcp/messages?session_id=nonexistent", {"jsonrpc": "2.0", "id": 78, "method": "ping"})
                self.assertEqual(st_404, 404)
                st_400, _, _ = _http_json("GET", f"{base}/api/agent/mcp/sse?max_events=abc")
                self.assertEqual(st_400, 400)

                # 4. Sampling + notifications/cancelled
                st_samp, _, samp_resp = _http_json(
                    "POST",
                    f"{base}/api/agent/mcp",
                    {"jsonrpc": "2.0", "id": 88, "method": "sampling/createMessage", "params": {"messages": [{"role": "user", "content": {"type": "text", "text": "hi"}}]}},
                )
                self.assertEqual(st_samp, 200)
                self.assertEqual(samp_resp["result"]["content"]["text"], "sampled:1")

                runtime.mcp_gateway._sampling_callback = None
                st_samp_err, _, samp_err = _http_json(
                    "POST",
                    f"{base}/api/agent/mcp",
                    {"jsonrpc": "2.0", "id": 89, "method": "sampling/createMessage", "params": {"messages": [{"role": "user", "content": {"type": "text", "text": "hi"}}]}},
                )
                self.assertEqual(st_samp_err, 200)
                self.assertIn("sampling_provider_not_configured", samp_err["error"]["message"])

                st_cancel, _, _ = _http_json(
                    "POST",
                    f"{base}/api/agent/mcp",
                    {"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 999}},
                    headers={"Mcp-Session-Id": "sess-cancel-a"},
                )
                self.assertEqual(st_cancel, 204)
                self.assertTrue(runtime.mcp_gateway.is_cancelled(999, session_id="sess-cancel-a"))
                self.assertFalse(runtime.mcp_gateway.is_cancelled(999, session_id="sess-cancel-b"))

                # Session B with id=999 succeeds, and second id=999 on session A succeeds after cancellation consumed
                _, _, ok_b = _http_json(
                    "POST", f"{base}/api/agent/mcp",
                    {"jsonrpc": "2.0", "id": 999, "method": "tools/call", "params": {"name": "discover_tools", "arguments": {"query": "tabs"}}},
                    headers={"Mcp-Session-Id": "sess-cancel-b"},
                )
                self.assertIn("result", ok_b)
                _, _, cancelled_a = _http_json(
                    "POST", f"{base}/api/agent/mcp",
                    {"jsonrpc": "2.0", "id": 999, "method": "tools/call", "params": {"name": "discover_tools", "arguments": {"query": "tabs"}}},
                    headers={"Mcp-Session-Id": "sess-cancel-a"},
                )
                self.assertIn("cancelled", cancelled_a["error"]["message"])
                _, _, after_consume_a = _http_json(
                    "POST", f"{base}/api/agent/mcp",
                    {"jsonrpc": "2.0", "id": 999, "method": "tools/call", "params": {"name": "discover_tools", "arguments": {"query": "tabs"}}},
                    headers={"Mcp-Session-Id": "sess-cancel-a"},
                )
                self.assertIn("result", after_consume_a)

                # Session fixation & SSE hijack immunity: attacker-supplied session_id is replaced
                st_fix, hdrs_fix, _ = _http_json(
                    "POST",
                    f"{base}/api/agent/mcp?profile=adaptive",
                    {"jsonrpc": "2.0", "id": 310, "method": "initialize"},
                    headers={"Mcp-Session-Id": "attacker-fixed-sid"},
                )
                self.assertEqual(st_fix, 200)
                self.assertNotEqual(hdrs_fix.get("mcp-session-id"), "attacker-fixed-sid")

                # resources/read honors ACL (readonly denied luminara://vault/entries)
                res_denied, _ = runtime.mcp_gateway.handle_rpc(
                    {"jsonrpc": "2.0", "id": 311, "method": "resources/read", "params": {"uri": "luminara://vault/entries"}},
                    role="readonly",
                )
                self.assertIn("acl_denied", res_denied["error"]["message"])

                # 5. A2A & ACP agent discovery endpoints
                st_yml, hdrs_yml, yml_body = _http_json("GET", f"{base}/.well-known/agent.yml")
                self.assertEqual(st_yml, 200)
                self.assertIn("yaml", hdrs_yml.get("content-type", ""))
                self.assertIn("protocol: acp-1.0", yml_body)
                self.assertIn("mcp_stdio: python -m forge mcp-stdio", yml_body)

                st_a2a, _, a2a_body = _http_json("GET", f"{base}/.well-known/agent.json")
                self.assertEqual(st_a2a, 200)
                self.assertIn("capabilities", a2a_body)
                self.assertIn("mcp_transports", a2a_body)
                self.assertGreaterEqual(len(a2a_body["skills"]), 6)

                # Bare /api/agent/mcp preserves legacy MCP_RESOURCES_SPEC count (9 items, excludes v5 extras)
                st_bare_res, _, r_bare = _http_json("POST", f"{base}/api/agent/mcp", {"jsonrpc": "2.0", "id": 311, "method": "resources/list"})
                self.assertEqual(st_bare_res, 200)
                self.assertEqual(len(r_bare["result"]["resources"]), 9)
                self.assertNotIn("luminara://memory/stats", [r["uri"] for r in r_bare["result"]["resources"]])

                # 6. Cognitive memory + WAP stats MCP resource & tool
                st_res, _, r_adapt = _http_json("POST", f"{base}/api/agent/mcp?profile=adaptive", {"jsonrpc": "2.0", "id": 312, "method": "resources/list"})
                self.assertEqual(st_res, 200)
                self.assertIn("luminara://memory/stats", [r["uri"] for r in r_adapt["result"]["resources"]])
                _, _, mem_stat = _http_json(
                    "POST", f"{base}/api/agent/mcp?profile=adaptive",
                    {"jsonrpc": "2.0", "id": 313, "method": "resources/read", "params": {"uri": "luminara://memory/stats"}},
                )
                stat_payload = json.loads(mem_stat["result"]["contents"][0]["text"])
                self.assertTrue(stat_payload["ok"])
                self.assertIn("memory", stat_payload)
                self.assertIn("wap_replay", stat_payload)

                # resources/read refuses cognitive_memory when denied by ACL
                mem_denied, _ = runtime.mcp_gateway.handle_rpc(
                    {"jsonrpc": "2.0", "id": 314, "method": "resources/read", "params": {"uri": "luminara://memory/stats"}},
                    role="readonly",
                )
                self.assertIn("acl_denied", mem_denied["error"]["message"])

                # 7. ACL tool restriction blocks both tools/list and tools/call
                runtime.mcp_gateway.acl = IdentityToolACL({"agent": {"allow": ("discover_tools",), "deny": ()}})
                _, _, acl_list = _http_json("POST", f"{base}/api/agent/mcp?profile=adaptive", {"jsonrpc": "2.0", "id": 91, "method": "tools/list"})
                self.assertEqual([t["name"] for t in acl_list["result"]["tools"]], ["discover_tools"])
                _, _, acl_call = _http_json(
                    "POST",
                    f"{base}/api/agent/mcp",
                    {"jsonrpc": "2.0", "id": 92, "method": "tools/call", "params": {"name": "web_search", "arguments": {"query": "test"}}},
                )
                self.assertIn("acl_denied", acl_call["error"]["message"])
            finally:
                server.shutdown()
                server.server_close()
                runtime.close()


if __name__ == "__main__":
    unittest.main()
