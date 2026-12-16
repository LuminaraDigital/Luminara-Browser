"""Tests for Cloudflare Browser Mesh bridge & bidirectional Luminara Suite bridge."""

from __future__ import annotations

import base64
import hashlib
import http.server
import json
from pathlib import Path
import socket
import struct
import sys
import tempfile
import threading
import unittest

FORGE_ROOT = Path(__file__).resolve().parent.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.mesh_bridge import (  # noqa: E402
    MeshNodeDispatcher,
    StdlibWebSocketClient,
    encode_ws_server_frame,
    get_mesh_status,
    pair_mesh_node,
)
from forge.suite_bridge import suite_health, suite_mcp_call, suite_mcp_list_tools, suite_probe_crawl  # noqa: E402

_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


class _MockRelayHTTP(http.server.BaseHTTPRequestHandler):
    routes_log: list[tuple[str, str, dict]] = []

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def _read_json(self) -> dict:
        ln = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(ln) if ln else b"{}"
        return json.loads(raw.decode("utf-8"))

    def _send(self, code: int, payload: dict) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/api/health":
            self._send(200, {"ok": True, "service": "luminara-suite-mock"})
            return
        if self.path.startswith("/api/visibility/probe-crawl"):
            self._send(200, {"ok": True, "host": "example.com", "crawl": {"status": "measured"}})
            return
        if self.path.startswith("/mesh/node/") and self.path.endswith("/status"):
            self._send(200, {"ok": True, "online": True, "activeViewers": 1, "bots": [{"id": "oracle"}]})
            return
        if self.path == "/api/agent/tabs":
            self._send(200, {"tabs": [{"target_id": "tab_1", "url": "https://example.com"}]})
            return
        if self.path.startswith("/api/agent/screenshot"):
            self._send(200, {"target_id": "tab_1", "mime": "image/jpeg", "data_base64": "ZmFrZQ=="})
            return
        self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        body = self._read_json()
        self.routes_log.append(("POST", self.path, body))
        if self.path == "/mesh/pair/claim":
            self._send(
                200,
                {
                    "ok": True,
                    "nodeId": "lbn_test01",
                    "accountId": "acct_1",
                    "nodeToken": "secret_node_token_123456",
                    "wsUrl": "wss://browser.luminarasuite.com/mesh/node/lbn_test01/ws",
                    "suiteUrl": "https://luminarasuite.com",
                },
            )
            return
        if self.path == "/api/mcp":
            method = body.get("method")
            if method == "tools/list":
                self._send(200, {"jsonrpc": "2.0", "id": 1, "result": {"tools": [{"name": "browse_observe"}]}})
            else:
                self._send(200, {"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": "ok"}]}})
            return
        if self.path == "/api/agent/open":
            self._send(200, {"tab": {"target_id": "tab_9", "url": "https://example.com"}, "receipt": {"receipt_id": "LUM-1-abc"}})
            return
        if self.path == "/api/agent/snapshot":
            self._send(200, {"snapshot": {"url": "https://example.com", "title": "Example", "text": "Example Domain", "elements": []}})
            return
        if self.path == "/api/agent/v1/observe":
            self._send(
                200,
                {
                    "ok": True,
                    "data": {
                        "url": "https://example.com",
                        "title": "Example",
                        "text": "Example Domain " * 3,
                        "elements": [{"ref": "e1", "tag": "a", "name": "More info", "href": "https://iana.org"}],
                    },
                },
            )
            return
        if self.path == "/api/agent/v1/act":
            self._send(200, {"ok": True, "receipt_id": "LUM-2-def"})
            return
        if self.path == "/api/agent/act":
            self._send(200, {"ok": True, "receipt": {"receipt_id": "LUM-1B-nav"}})
            return
        if self.path in ("/api/agent/v1/extract", "/api/agent/v1/assist", "/api/agent/v1/scrape"):
            self._send(200, {"ok": True, "path": self.path, "received": body, "receipt_id": "LUM-3-xyz"})
            return
        if self.path in ("/api/agent/close", "/api/agent/desktop/takeover"):
            self._send(200, {"ok": True})
            return
        self._send(404, {"error": "unknown"})


class MeshAndSuiteBridgeTests(unittest.TestCase):
    def test_stdlib_websocket_roundtrip(self) -> None:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        received: list[str] = []

        def server_fn() -> None:
            conn, _ = srv.accept()
            with conn:
                req = conn.recv(4096).decode("latin-1")
                key = ""
                for line in req.split("\r\n"):
                    if line.lower().startswith("sec-websocket-key:"):
                        key = line.split(":", 1)[1].strip()
                accept = base64.b64encode(hashlib.sha1((key + _GUID).encode("ascii")).digest()).decode("ascii")
                conn.sendall(
                    (
                        "HTTP/1.1 101 Switching Protocols\r\n"
                        "Upgrade: websocket\r\n"
                        "Connection: Upgrade\r\n"
                        f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                    ).encode("ascii")
                )
                b1, b2 = conn.recv(2)
                ln = b2 & 0x7F
                mask = conn.recv(4)
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(conn.recv(ln)))
                received.append(payload.decode("utf-8"))
                conn.sendall(encode_ws_server_frame(b'{"type":"pong_test"}'))

        t = threading.Thread(target=server_fn, daemon=True)
        t.start()
        try:
            ws = StdlibWebSocketClient(f"ws://127.0.0.1:{port}/mesh/node/test/ws", headers={"Authorization": "Bearer abc"})
            ws.connect()
            ws.send_text("hello-mesh")
            kind, msg = ws.recv_frame(timeout=2.0) or ("none", "")
            ws.close()
            self.assertEqual(received, ["hello-mesh"])
            self.assertEqual(kind, "text")
            self.assertEqual(json.loads(msg)["type"], "pong_test")
        finally:
            srv.close()
            t.join(timeout=2.0)

    def test_pair_status_dispatcher_spill_and_suite_bridge(self) -> None:
        _MockRelayHTTP.routes_log.clear()
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockRelayHTTP)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        base = f"http://127.0.0.1:{port}"
        try:
            with tempfile.TemporaryDirectory() as td:
                root = Path(td)
                paired = pair_mesh_node(root, code="123456", hub_url=base, node_name="TestWin")
                self.assertTrue(paired["ok"])
                self.assertEqual(paired["node_id"], "lbn_test01")
                self.assertNotIn("secret_node_token_123456", json.dumps(paired))

                status = get_mesh_status(root, hub_url=base)
                self.assertTrue(status["paired"])
                self.assertTrue(status["online"])
                self.assertEqual(status["active_viewers"], 1)

                disp = MeshNodeDispatcher(root, agent_url=base, ui_key="uikey")
                opened = disp.dispatch("session_open", {"url": "https://example.com"})
                self.assertTrue(opened["success"])
                self.assertEqual(opened["report"]["outcome"], "completed")
                sid = opened["sessionId"]
                fp = opened["observe"]["fingerprint"]

                acted = disp.dispatch("session_act", {"sessionId": sid, "fingerprint": fp, "actionId": "e1"})
                self.assertTrue(acted["success"])
                self.assertEqual(acted["receipt_id"], "LUM-2-def")

                audit = disp.dispatch("rendered_audit", {"url": "https://example.com"})
                self.assertEqual(audit["measurementStatus"], "measured")
                self.assertEqual(audit["screenshot_base64"], "ZmFrZQ==")

                no_shot = disp.dispatch("rendered_audit", {"url": "https://example.com", "include_screenshot": False})
                self.assertEqual(no_shot["measurementStatus"], "measured")
                self.assertIsNone(no_shot["screenshot_base64"])

                # Repair routes to /api/agent/v1/assist with mode="repair" and strips projectId/repair
                rep = disp.dispatch("repair", {"target_id": "tab_1", "schema": {"type": "object"}, "evidence": [], "projectId": "p1", "repair": True})
                self.assertTrue(rep["ok"])
                self.assertEqual(rep["path"], "/api/agent/v1/assist")
                self.assertEqual(rep["received"]["mode"], "repair")
                self.assertNotIn("projectId", rep["received"])

                # Scrape with schema strips projectId and routes to /api/agent/v1/extract
                scr = disp.dispatch("scrape", {"urls": ["https://example.com"], "schema": {"type": "object"}, "projectId": "p1"})
                self.assertTrue(scr["ok"])
                self.assertEqual(scr["path"], "/api/agent/v1/extract")
                self.assertNotIn("projectId", scr["received"])

                # HTTP RPC select_bot switches active bot cleanly and rejects unknown bot IDs
                sb = disp.dispatch("select_bot", {"bot_id": "vision"})
                self.assertEqual(sb["botId"], "vision")
                self.assertEqual(disp.active_bot_id, "vision")
                with self.assertRaises(ValueError):
                    disp.dispatch("select_bot", {"bot_id": "nonexistent-bot"})

                # Verify Hob Inline & Spill (> 64 KiB) + fetch_spill recovery
                large = disp._with_report({"ok": True, "blob": "X" * 70000}, summary="Large payload")
                self.assertTrue(large["spilled"])
                self.assertTrue((root / "outputs" / "mesh_spill" / f"{large['spill_id']}.json").is_file())
                fetched_spill = disp.dispatch("fetch_spill", {"spill_id": large["spill_id"]})
                self.assertEqual(len(fetched_spill["blob"]), 70000)

                # Verify takeover blocks session_act
                tk = disp.dispatch("takeover", {})
                self.assertTrue(tk["takeover"])
                blocked = disp.dispatch("session_act", {"sessionId": sid, "fingerprint": fp, "actionId": "e1"})
                self.assertFalse(blocked["success"])
                self.assertEqual(blocked["code"], "PAUSED_HUMAN_HANDOFF")

                closed = disp.dispatch("session_close", {"sessionId": sid})
                self.assertTrue(closed["success"])

            # Bidirectional Suite bridge checks
            self.assertTrue(suite_health(base)["ok"])
            self.assertTrue(suite_probe_crawl("https://example.com", suite_url=base)["ok"])
            self.assertTrue(suite_mcp_list_tools(api_key="lum_test", suite_url=base)["ok"])
            self.assertTrue(suite_mcp_call("browse_observe", {"url": "https://example.com"}, api_key="lum_test", suite_url=base)["ok"])
        finally:
            srv.shutdown()
            srv.server_close()
            th.join(timeout=2.0)


if __name__ == "__main__":
    unittest.main()
