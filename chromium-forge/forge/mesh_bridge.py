"""Outbound Cloudflare Durable Object Reverse-WebSocket Mesh Bridge (`forge/mesh_bridge.py`).

Pure Python stdlib RFC 6455 TLS WebSocket client + node dispatcher connecting a local
Luminara-Browser host (no public IP, no AWS/Azure/Orgo) outbound to `browser.luminarasuite.com`
so `luminarasuite.com` and all Luminara Suite apps share a live, watchable Chromium VM fabric.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket
import ssl
import struct
import threading
import time
from typing import Any
import urllib.parse

from .luminara_security import LuminaraRedactor, atomic_write_private
from .suite_bridge import http_json_no_redirect

ENCODING = "utf-8"
_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
SPILL_THRESHOLD_BYTES = 64 * 1024
RENDERED_AUDIT_INLINE_BYTES = 256 * 1024
_SPILL_ID_RE = re.compile(r"^spill_[0-9a-f]{12}$")
DEFAULT_MESH_HUB_URL = "https://browser.luminarasuite.com"

BOT_SCREEN_ROSTER: tuple[dict[str, str], ...] = (
    {"id": "oracle", "name": "Oracle", "role": "Live Research & Verified Answers"},
    {"id": "audit", "name": "Instant Audit", "role": "Rendered DOM, Schema & CWV Inspector"},
    {"id": "research", "name": "Remy Research", "role": "Cross-Tab Competitor & Citation Scout"},
    {"id": "vision", "name": "Vision Auditor", "role": "Viewport Screenshot & UI Teardown"},
    {"id": "data-analyst", "name": "Dana Analyst", "role": "Structured Table & Batch Extractor"},
    {"id": "enquiry", "name": "Enquiry Desk", "role": "Booking & Outcomes Verification"},
)


def passport_path_for(forge_root: Path) -> Path:
    return forge_root / "outputs" / "mesh_node_passport.json"


class StdlibWebSocketClient:
    """Minimal pure-stdlib RFC 6455 WebSocket client supporting ws:// and wss://."""

    def __init__(self, url: str, *, headers: dict[str, str] | None = None, timeout: float = 15.0) -> None:
        self.url = url
        self.headers = dict(headers or {})
        self.timeout = timeout
        self._sock: socket.socket | None = None
        self._buf = bytearray()
        self._send_lock = threading.Lock()
        self.closed = False

    def connect(self) -> None:
        parsed = urllib.parse.urlparse(self.url)
        scheme = parsed.scheme.lower()
        if scheme not in ("ws", "wss"):
            raise ValueError(f"Unsupported WebSocket scheme: {parsed.scheme}")
        host = parsed.hostname or ""
        if not host:
            raise ValueError("Missing WebSocket hostname")
        port = parsed.port or (443 if scheme == "wss" else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        raw_sock = socket.create_connection((host, port), timeout=self.timeout)
        if scheme == "wss":
            ctx = ssl.create_default_context()
            sock: socket.socket = ctx.wrap_socket(raw_sock, server_hostname=host)
        else:
            sock = raw_sock
        sock.settimeout(self.timeout)
        self._sock = sock

        ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
        host_hdr = f"{host}:{port}" if parsed.port else host
        req_lines = [
            f"GET {path} HTTP/1.1",
            f"Host: {host_hdr}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {ws_key}",
            "Sec-WebSocket-Version: 13",
            "User-Agent: LuminaraBrowserMesh/4.1",
        ]
        for k, v in self.headers.items():
            req_lines.append(f"{k}: {v}")
        req_lines.extend(["", ""])
        sock.sendall("\r\n".join(req_lines).encode("ascii"))

        buf = bytearray()
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                raise ConnectionError("WebSocket handshake closed before response headers")
            buf.extend(chunk)
            if len(buf) > 65536:
                raise ConnectionError("WebSocket handshake response headers too large")
        head_end = buf.index(b"\r\n\r\n") + 4
        head_raw = bytes(buf[:head_end]).decode("latin-1")
        self._buf = bytearray(buf[head_end:])

        lines = head_raw.split("\r\n")
        if not lines or " 101 " not in lines[0]:
            raise ConnectionError(f"WebSocket upgrade rejected: {lines[0] if lines else 'empty'}")
        hdrs: dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                hdrs[k.strip().lower()] = v.strip()
        expected_accept = base64.b64encode(hashlib.sha1((ws_key + _WS_GUID).encode("ascii")).digest()).decode("ascii")
        if hdrs.get("sec-websocket-accept") != expected_accept:
            raise ConnectionError("Invalid Sec-WebSocket-Accept header")
        self.closed = False

    def _read_exact(self, n: int) -> bytes:
        assert self._sock is not None
        while len(self._buf) < n:
            chunk = self._sock.recv(max(4096, n - len(self._buf)))
            if not chunk:
                raise ConnectionError("WebSocket EOF")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        if self.closed or self._sock is None:
            raise ConnectionError("WebSocket is closed")
        mask_key = os.urandom(4)
        length = len(payload)
        header = bytearray([0x80 | (opcode & 0x0F)])
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask_key)
        masked = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))
        with self._send_lock:
            self._sock.sendall(bytes(header) + masked)

    def send_text(self, text: str) -> None:
        self._send_frame(0x1, text.encode(ENCODING))

    def send_json(self, obj: dict[str, Any]) -> None:
        self.send_text(json.dumps(obj, ensure_ascii=False))

    def send_pong(self, payload: bytes = b"") -> None:
        self._send_frame(0xA, payload)

    def recv_frame(self, *, timeout: float | None = None) -> tuple[str, Any] | None:
        if self.closed or self._sock is None:
            return ("close", 1000)
        if timeout is not None:
            self._sock.settimeout(timeout)
        fragments: list[bytes] = []
        frame_opcode: int | None = None
        try:
            while True:
                b1, b2 = self._read_exact(2)
                fin = bool(b1 & 0x80)
                opcode = b1 & 0x0F
                masked = bool(b2 & 0x80)
                length = b2 & 0x7F
                if length == 126:
                    (length,) = struct.unpack("!H", self._read_exact(2))
                elif length == 127:
                    (length,) = struct.unpack("!Q", self._read_exact(8))
                mask_key = self._read_exact(4) if masked else b""
                payload = self._read_exact(length) if length else b""
                if masked:
                    payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

                if opcode == 0x8:  # Close
                    code = struct.unpack("!H", payload[:2])[0] if len(payload) >= 2 else 1000
                    self.closed = True
                    return ("close", code)
                if opcode == 0x9:  # Ping
                    self.send_pong(payload)
                    continue
                if opcode == 0xA:  # Pong
                    continue

                if opcode != 0x0:
                    frame_opcode = opcode
                    fragments = [payload]
                else:
                    fragments.append(payload)
                if fin:
                    joined = b"".join(fragments)
                    if frame_opcode == 0x1:
                        return ("text", joined.decode(ENCODING, errors="replace"))
                    return ("binary", joined)
        except TimeoutError:
            return None
        except socket.timeout:
            return None

    def close(self) -> None:
        if self._sock is not None:
            try:
                if not self.closed:
                    self._send_frame(0x8, struct.pack("!H", 1000))
            except Exception:
                pass
            try:
                self._sock.close()
            except Exception:
                pass
            self._sock = None
        self.closed = True


def encode_ws_server_frame(payload: bytes, *, opcode: int = 0x1) -> bytes:
    """Build an unmasked server-to-client RFC 6455 frame (for tests and local loopback relays)."""
    length = len(payload)
    out = bytearray([0x80 | (opcode & 0x0F)])
    if length < 126:
        out.append(length)
    elif length < 65536:
        out.append(126)
        out.extend(struct.pack("!H", length))
    else:
        out.append(127)
        out.extend(struct.pack("!Q", length))
    out.extend(payload)
    return bytes(out)


def pair_mesh_node(
    forge_root: Path,
    *,
    code: str,
    hub_url: str = DEFAULT_MESH_HUB_URL,
    node_name: str = "Luminara Desktop",
) -> dict[str, Any]:
    """Claim a 6-digit Luminara Suite pairing code and store the redacted node passport."""
    clean_code = str(code or "").strip()
    if not clean_code.isdigit() or len(clean_code) != 6:
        raise ValueError("Pairing code must be a 6-digit number")
    base = hub_url.rstrip("/")
    status, data = http_json_no_redirect(
        f"{base}/mesh/pair/claim",
        method="POST",
        payload={
            "code": clean_code,
            "nodeName": node_name,
            "version": "5.0.0",
            "capabilities": [
                "session_open",
                "session_observe",
                "session_act",
                "session_close",
                "rendered_audit",
                "fetch_spill",
                "extract",
                "repair",
                "batch",
                "screenshot",
                "takeover",
            ],
        },
    )
    if status >= 400 or not data.get("ok"):
        raise RuntimeError(str(data.get("error") or f"Pairing failed (HTTP {status})"))

    passport = {
        "node_id": data["nodeId"],
        "account_id": data["accountId"],
        "node_token": data["nodeToken"],
        "ws_url": data["wsUrl"],
        "hub_url": base,
        "suite_url": data.get("suiteUrl", "https://luminarasuite.com"),
        "node_name": node_name,
        "paired_at": int(time.time()),
    }
    p_path = passport_path_for(forge_root)
    atomic_write_private(p_path, json.dumps(passport, indent=2) + "\n")
    redactor = LuminaraRedactor()
    redactor.register_secret(passport["node_token"])
    return redactor.redact_payload(
        {
            "ok": True,
            "node_id": passport["node_id"],
            "account_id": passport["account_id"],
            "ws_url": passport["ws_url"],
            "suite_url": passport["suite_url"],
            "passport_path": str(p_path),
        }
    )


def load_mesh_passport(forge_root: Path) -> dict[str, Any] | None:
    p_path = passport_path_for(forge_root)
    if not p_path.is_file():
        return None
    try:
        raw = json.loads(p_path.read_text(encoding=ENCODING))
        return raw if isinstance(raw, dict) and raw.get("node_id") and raw.get("node_token") else None
    except Exception:
        return None


def get_mesh_status(forge_root: Path, *, hub_url: str | None = None) -> dict[str, Any]:
    passport = load_mesh_passport(forge_root)
    if not passport:
        return {"ok": True, "paired": False, "online": False, "hub_url": hub_url or DEFAULT_MESH_HUB_URL}
    base = (hub_url or passport.get("hub_url") or DEFAULT_MESH_HUB_URL).rstrip("/")
    node_id = str(passport["node_id"])
    status, remote = http_json_no_redirect(
        f"{base}/mesh/node/{urllib.parse.quote(node_id)}/status",
        headers={"Authorization": f"Bearer {passport['node_token']}"},
        timeout=10.0,
    )
    return {
        "ok": status < 400 and bool(remote.get("ok", True)),
        "paired": True,
        "node_id": node_id,
        "hub_url": base,
        "suite_url": passport.get("suite_url", "https://luminarasuite.com"),
        "online": bool(remote.get("online", False)),
        "active_viewers": int(remote.get("activeViewers", 0) or 0),
        "bots": remote.get("bots") or list(BOT_SCREEN_ROSTER),
    }


class MeshNodeDispatcher:
    """Routes Luminara Suite mesh RPCs to the local Forge daemon with Hob report & spill contracts."""

    def __init__(
        self,
        forge_root: Path,
        *,
        agent_url: str = "http://127.0.0.1:8796",
        agent_token: str = "",
        ui_key: str = "",
    ) -> None:
        self.forge_root = forge_root
        self.agent_url = agent_url.rstrip("/")
        self.agent_token = agent_token
        self.ui_key = ui_key
        self.sessions: dict[str, dict[str, Any]] = {}
        self.takeover_active = False
        self.active_bot_id = "oracle"

    def _agent_call(self, method: str, path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        hdrs: dict[str, str] = {}
        if self.agent_token:
            hdrs["Authorization"] = f"Bearer {self.agent_token}"
        if self.ui_key:
            hdrs["X-Luminara-UI-Key"] = self.ui_key
        status, data = http_json_no_redirect(f"{self.agent_url}{path}", method=method, payload=payload, headers=hdrs, timeout=30.0)
        if status >= 400:
            raise RuntimeError(str(data.get("error") or f"Local agent HTTP {status}"))
        return data

    def _spill_if_large(self, payload: dict[str, Any], *, max_inline_bytes: int = SPILL_THRESHOLD_BYTES) -> dict[str, Any]:
        raw = json.dumps(payload, ensure_ascii=False).encode(ENCODING)
        if len(raw) <= max_inline_bytes:
            return payload
        spill_dir = self.forge_root / "outputs" / "mesh_spill"
        spill_dir.mkdir(parents=True, exist_ok=True)
        spill_id = f"spill_{secrets.token_hex(6)}"
        spill_file = spill_dir / f"{spill_id}.json"
        atomic_write_private(spill_file, raw.decode(ENCODING))
        summary = {
            "ok": payload.get("ok", True),
            "spilled": True,
            "spill_id": spill_id,
            "byte_length": len(raw),
            "report": payload.get("report"),
            "receipt_id": payload.get("receipt_id"),
            "preview": {k: v for k, v in payload.items() if k in ("url", "title", "sessionId", "target_id", "measurementStatus")},
        }
        return summary

    def _with_report(
        self,
        payload: dict[str, Any],
        *,
        outcome: str = "completed",
        summary: str = "",
        receipt_id: str | None = None,
        max_inline_bytes: int = SPILL_THRESHOLD_BYTES,
    ) -> dict[str, Any]:
        out = dict(payload)
        out["report"] = {
            "outcome": outcome,
            "summary": summary or ("Completed" if outcome == "completed" else outcome),
            "receipt_id": receipt_id or out.get("receipt_id"),
        }
        return self._spill_if_large(out, max_inline_bytes=max_inline_bytes)

    @staticmethod
    def _build_observe_payload(obs: dict[str, Any], snap: dict[str, Any] | None = None) -> dict[str, Any]:
        data = obs.get("data") if isinstance(obs.get("data"), dict) else obs
        snap_data = (snap or {}).get("snapshot") if isinstance((snap or {}).get("snapshot"), dict) else (snap or {})
        url = str(data.get("url") or snap_data.get("url") or "")
        title = str(data.get("title") or snap_data.get("title") or "")
        text = str(data.get("text") or snap_data.get("text") or data.get("outline") or "")[:12000]
        raw_elements = data.get("nodes") or data.get("elements") or data.get("interactive") or snap_data.get("elements") or []
        actions: list[dict[str, Any]] = []
        for idx, el in enumerate(raw_elements[:80]):
            if not isinstance(el, dict):
                continue
            aid = str(el.get("ref") or el.get("id") or f"e{idx + 1}")
            actions.append(
                {
                    "id": aid,
                    "tag": str(el.get("tag") or el.get("role") or "el"),
                    "role": str(el.get("role") or ""),
                    "name": str(el.get("name") or el.get("text") or el.get("label") or "")[:140],
                    "label": str(el.get("label") or el.get("text") or el.get("name") or "")[:140],
                    "href": str(el.get("href") or "")[:300],
                }
            )
        fp_src = json.dumps({"url": url, "actions": [a["id"] for a in actions]}, sort_keys=True)
        fingerprint = hashlib.sha256(fp_src.encode(ENCODING)).hexdigest()[:16]
        return {"url": url, "title": title, "text": text, "actions": actions, "fingerprint": fingerprint}

    @staticmethod
    def _extract_target_and_receipt(opened: dict[str, Any]) -> tuple[str, str | None]:
        tab = opened.get("tab") if isinstance(opened.get("tab"), dict) else {}
        rec = opened.get("receipt") if isinstance(opened.get("receipt"), dict) else {}
        target_id = str(opened.get("target_id") or tab.get("target_id") or "")
        receipt_id = opened.get("receipt_id") or rec.get("receipt_id")
        return target_id, (str(receipt_id) if receipt_id else None)

    def _open_and_navigate(self, url: str) -> tuple[str, str | None]:
        opened = self._agent_call("POST", "/api/agent/open", {"url": "about:blank"})
        target_id, receipt_id = self._extract_target_and_receipt(opened)
        if not target_id:
            raise RuntimeError("Failed to open tab on Luminara Browser")
        if url and url != "about:blank":
            nav = self._agent_call("POST", "/api/agent/act", {"target_id": target_id, "action": "navigate", "url": url})
            _, nav_receipt = self._extract_target_and_receipt(nav)
            if nav_receipt:
                receipt_id = nav_receipt
        return target_id, receipt_id

    def _observe_target(self, target_id: str, *, include_text: bool = False) -> dict[str, Any]:
        obs = self._agent_call("POST", "/api/agent/v1/observe", {"target_id": target_id, "interactive_only": not include_text})
        snap = None
        if include_text or not ((obs.get("data") or {}).get("url")):
            try:
                snap = self._agent_call("POST", "/api/agent/snapshot", {"target_id": target_id, "show_badges": False})
            except Exception:
                snap = None
        return self._build_observe_payload(obs, snap)

    def capture_active_frame(self, target_id: str | None = None, *, quality: int = 55) -> dict[str, Any] | None:
        q = max(25, min(85, int(quality)))
        qs = f"?format=jpeg&quality={q}" + (f"&target_id={urllib.parse.quote(target_id)}" if target_id else "")
        shot = self._agent_call("GET", f"/api/agent/screenshot{qs}")
        b64 = shot.get("data_base64")
        if not b64:
            return None
        return {
            "type": "frame",
            "target_id": shot.get("target_id"),
            "mime": shot.get("mime", "image/jpeg"),
            "data_base64": b64,
            "ts": int(time.time() * 1000),
        }

    def dispatch(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if self.takeover_active and method in ("session_act", "act"):
            return self._with_report(
                {"ok": False, "success": False, "code": "PAUSED_HUMAN_HANDOFF", "error": "Human takeover is active"},
                outcome="needs_approval",
                summary="Paused for human takeover",
            )

        if method == "session_open":
            url = str(params.get("url") or "about:blank")
            bot_id = str(params.get("botId") or "oracle")
            target_id, receipt_id = self._open_and_navigate(url)
            observe_obj = self._observe_target(target_id)
            session_id = f"lbm_{secrets.token_hex(6)}"
            self.sessions[session_id] = {
                "target_id": target_id,
                "bot_id": bot_id,
                "fingerprint": observe_obj["fingerprint"],
                "created_at": int(time.time()),
            }
            return self._with_report(
                {"ok": True, "success": True, "sessionId": session_id, "target_id": target_id, "observe": observe_obj},
                summary=f"Opened {observe_obj['url']}",
                receipt_id=receipt_id,
            )

        if method == "session_observe":
            sid = str(params.get("sessionId") or "")
            sess = self.sessions.get(sid)
            if not sess:
                return self._with_report({"ok": False, "success": False, "error": f"Unknown session {sid}"}, outcome="stuck")
            observe_obj = self._observe_target(sess["target_id"])
            sess["fingerprint"] = observe_obj["fingerprint"]
            return self._with_report({"ok": True, "success": True, "sessionId": sid, "observe": observe_obj}, summary=f"Observed {observe_obj['url']}")

        if method == "session_act":
            sid = str(params.get("sessionId") or "")
            sess = self.sessions.get(sid)
            if not sess:
                return self._with_report({"ok": False, "success": False, "error": f"Unknown session {sid}"}, outcome="stuck")
            fp = str(params.get("fingerprint") or "")
            if fp and sess.get("fingerprint") and fp != sess["fingerprint"]:
                return self._with_report(
                    {"ok": False, "success": False, "code": "STALE_FINGERPRINT", "error": "Page changed; re-observe first"},
                    outcome="stuck",
                )
            action_id = str(params.get("actionId") or "")
            text = params.get("text")
            act_body: dict[str, Any] = {"target_id": sess["target_id"], "ref": action_id}
            if isinstance(text, str) and text != "":
                act_body["action"] = "type"
                act_body["text"] = text
            else:
                act_body["action"] = "click"
            acted = self._agent_call("POST", "/api/agent/v1/act", act_body)
            observe_obj = self._observe_target(sess["target_id"])
            sess["fingerprint"] = observe_obj["fingerprint"]
            _, act_receipt = self._extract_target_and_receipt(acted)
            return self._with_report(
                {"ok": True, "success": True, "sessionId": sid, "observe": observe_obj, "receipt_id": act_receipt},
                summary=f"Executed {act_body['action']} on {action_id}",
                receipt_id=act_receipt,
            )

        if method == "session_close":
            sid = str(params.get("sessionId") or "")
            sess = self.sessions.pop(sid, None)
            if sess:
                self._agent_call("POST", "/api/agent/close", {"target_id": sess["target_id"]})
            return self._with_report({"ok": True, "success": True, "sessionId": sid}, summary=f"Closed session {sid}")

        if method == "rendered_audit":
            url = str(params.get("url") or "").strip()
            if not url.startswith(("http://", "https://")):
                raise ValueError("rendered_audit requires an http(s) URL")
            include_shot = params.get("include_screenshot", True) is not False
            target_id, receipt_id = self._open_and_navigate(url)
            try:
                observe_obj = self._observe_target(target_id, include_text=True)
                shot = self.capture_active_frame(target_id, quality=45) if include_shot else None
                return self._with_report(
                    {
                        "ok": True,
                        "measurementStatus": "measured",
                        "url": observe_obj["url"] or url,
                        "title": observe_obj["title"],
                        "text_excerpt": observe_obj["text"][:4000],
                        "element_count": len(observe_obj["actions"]),
                        "actions": observe_obj["actions"][:30],
                        "screenshot_base64": (shot or {}).get("data_base64"),
                        "receipt_id": receipt_id,
                    },
                    summary=f"Rendered audit measured {url}",
                    receipt_id=receipt_id,
                    max_inline_bytes=RENDERED_AUDIT_INLINE_BYTES,
                )
            finally:
                if target_id and not params.get("keep_open"):
                    try:
                        self._agent_call("POST", "/api/agent/close", {"target_id": target_id})
                    except Exception:
                        pass

        if method == "fetch_spill":
            spill_id = str(params.get("spill_id") or "").strip()
            if not _SPILL_ID_RE.match(spill_id):
                raise ValueError("Invalid spill_id")
            spill_file = self.forge_root / "outputs" / "mesh_spill" / f"{spill_id}.json"
            if not spill_file.is_file():
                return {"ok": False, "error": f"Spill artifact not found: {spill_id}", "code": "SPILL_NOT_FOUND"}
            return json.loads(spill_file.read_text(encoding=ENCODING))

        if method == "bot_screens":
            tabs = self._agent_call("GET", "/api/agent/tabs")
            return self._with_report({"ok": True, "bots": list(BOT_SCREEN_ROSTER), "active_bot_id": self.active_bot_id, "sessions": self.sessions, "tabs": tabs})

        if method == "takeover":
            res = self._agent_call("POST", "/api/agent/desktop/takeover", {})
            self.takeover_active = True
            return self._with_report({"ok": True, "takeover": True, "detail": res}, outcome="needs_approval", summary="Human takeover activated")

        if method == "resume_from_takeover":
            self.takeover_active = False
            return self._with_report({"ok": True, "takeover": False}, summary="Returned control to mesh bots")

        if method == "screenshot":
            frame = self.capture_active_frame(params.get("target_id"))
            return self._with_report({"ok": frame is not None, **(frame or {"error": "No active tab"})})

        if method == "repair":
            cleaned = {k: v for k, v in params.items() if k not in ("projectId", "repair")}
            cleaned["mode"] = "repair"
            res = self._agent_call("POST", "/api/agent/v1/assist", cleaned)
            return self._with_report({"ok": bool(res.get("ok", True)), **res}, receipt_id=res.get("receipt_id"))

        if method == "extract":
            cleaned = {k: v for k, v in params.items() if k not in ("projectId", "repair")}
            res = self._agent_call("POST", "/api/agent/v1/extract", cleaned)
            return self._with_report({"ok": bool(res.get("ok", True)), **res}, receipt_id=res.get("receipt_id"))

        if method == "scrape":
            if "schema" in params and "mode" not in params:
                cleaned = {k: v for k, v in params.items() if k != "projectId"}
                res = self._agent_call("POST", "/api/agent/v1/extract", cleaned)
            else:
                drop = {"projectId"} if "mode" in params else {"projectId", "schema", "recipe"}
                cleaned = {k: v for k, v in params.items() if k not in drop}
                res = self._agent_call("POST", "/api/agent/v1/scrape", cleaned)
            return self._with_report({"ok": bool(res.get("ok", True)), **res}, receipt_id=res.get("receipt_id"))

        if method == "select_bot":
            bot_id = str(params.get("botId") or params.get("bot_id") or "").strip()
            if bot_id not in {b["id"] for b in BOT_SCREEN_ROSTER}:
                raise ValueError(f"Unknown botId: {bot_id!r}")
            self.active_bot_id = bot_id
            return self._with_report({"ok": True, "botId": bot_id, "bots": list(BOT_SCREEN_ROSTER)})

        direct_post = {
            "connect": "/api/agent/v1/connect",
            "observe": "/api/agent/v1/observe",
            "act": "/api/agent/v1/act",
            "assist": "/api/agent/v1/assist",
            "approve_mutation": "/api/agent/mutations",
        }
        if method in direct_post:
            res = self._agent_call("POST", direct_post[method], params)
            return self._with_report({"ok": bool(res.get("ok", True)), **res}, receipt_id=res.get("receipt_id"))

        raise ValueError(f"Unsupported mesh RPC method: {method}")


def _handle_viewer_message(dispatcher: MeshNodeDispatcher, ws: Any, msg: dict[str, Any]) -> None:
    """Dispatch viewer WebSocket control messages cleanly onto the local Forge dispatcher."""
    mtype = str(msg.get("type") or "")
    try:
        if mtype == "takeover":
            dispatcher.dispatch("takeover", {})
            ws.send_json({"type": "bot_event", "event": "takeover", "takeover": True})
        elif mtype == "resume_from_takeover":
            dispatcher.dispatch("resume_from_takeover", {})
            ws.send_json({"type": "bot_event", "event": "resume_from_takeover", "takeover": False})
        elif mtype == "approve_mutation":
            raw_payload = msg.get("params") if isinstance(msg.get("params"), dict) else {k: v for k, v in msg.items() if k != "type"}
            payload = {**raw_payload, "action": str(raw_payload.get("action") or "approve")}
            res = dispatcher.dispatch("approve_mutation", payload)
            ws.send_json({"type": "bot_event", "event": "approve_mutation", "ok": bool(res.get("ok", True)), "result": res})
        elif mtype == "select_bot":
            bot_id = str(msg.get("botId") or msg.get("bot_id") or "").strip()
            valid = {b["id"] for b in BOT_SCREEN_ROSTER}
            if bot_id in valid:
                dispatcher.active_bot_id = bot_id
                ws.send_json({"type": "bot_event", "event": "select_bot", "botId": bot_id})
        elif mtype == "input" and not dispatcher.takeover_active:
            act_params = {k: msg[k] for k in ("target_id", "action", "ref", "selector", "text", "url") if k in msg}
            if act_params.get("action"):
                res = dispatcher.dispatch("act", act_params)
                ws.send_json({"type": "bot_event", "event": "input", "ok": bool(res.get("ok", True))})
    except Exception as exc:  # noqa: BLE001
        ws.send_json({"type": "bot_event", "event": mtype, "ok": False, "error": str(exc)[:200]})


def run_mesh_node(
    forge_root: Path,
    *,
    agent_url: str = "http://127.0.0.1:8796",
    agent_token: str = "",
    ui_key: str = "",
    stop_event: threading.Event | None = None,
    max_reconnects: int | None = None,
) -> None:
    """Keep a persistent outbound TLS WebSocket connection open to the Cloudflare Browser Mesh."""
    passport = load_mesh_passport(forge_root)
    if not passport:
        raise RuntimeError("Mesh node is not paired yet. Run `forge mesh-pair --code <6-digit>` first.")

    dispatcher = MeshNodeDispatcher(forge_root, agent_url=agent_url, agent_token=agent_token, ui_key=ui_key)
    backoff = 1.0
    attempts = 0
    ev = stop_event or threading.Event()

    while not ev.is_set():
        if max_reconnects is not None and attempts > max_reconnects:
            break
        attempts += 1
        ws = StdlibWebSocketClient(
            str(passport["ws_url"]),
            headers={"Authorization": f"Bearer {passport['node_token']}"},
            timeout=2.0,
        )
        viewers = 0
        last_ping = time.monotonic()
        last_frame = 0.0
        try:
            ws.connect()
            backoff = 1.0
            ws.send_json({"type": "hello", "node_id": passport["node_id"], "bots": list(BOT_SCREEN_ROSTER)})
            while not ev.is_set() and not ws.closed:
                frame = ws.recv_frame(timeout=0.4)
                if frame is not None:
                    kind, data = frame
                    if kind == "close":
                        break
                    if kind == "text":
                        if data == "pong":
                            continue
                        try:
                            msg = json.loads(data)
                        except json.JSONDecodeError:
                            continue
                        mtype = msg.get("type")
                        if mtype == "viewer_state":
                            viewers = int(msg.get("viewers", 0) or 0)
                        elif mtype in ("takeover", "resume_from_takeover", "approve_mutation", "select_bot", "input"):
                            _handle_viewer_message(dispatcher, ws, msg)
                        elif mtype == "rpc_request":
                            req_id = msg.get("reqId")
                            try:
                                out = dispatcher.dispatch(str(msg.get("method") or ""), msg.get("params") or {})
                            except Exception as exc:  # noqa: BLE001
                                out = {"ok": False, "error": str(exc), "report": {"outcome": "stuck", "summary": str(exc)}}
                            ws.send_json({"type": "rpc_response", "reqId": req_id, "payload": out})

                now = time.monotonic()
                if now - last_ping >= 25.0:
                    ws.send_text("ping")
                    last_ping = now
                if viewers > 0 and (now - last_frame) >= 0.5:
                    last_frame = now
                    try:
                        snap = dispatcher.capture_active_frame()
                        if snap:
                            ws.send_json(snap)
                    except Exception:
                        pass
        except Exception:
            if max_reconnects is not None and attempts > max_reconnects:
                break
        finally:
            ws.close()
        if not ev.is_set():
            ev.wait(min(30.0, backoff))
            backoff = min(30.0, backoff * 2.0)
