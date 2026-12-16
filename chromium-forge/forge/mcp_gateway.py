"""Transport-Agnostic 4-Primitive MCP Gateway (`forge/mcp_gateway.py`).

Unifies stdio (`python -m forge mcp-stdio`), Streamable HTTP (`2025-06-18` with
`Mcp-Session-Id`), and legacy HTTP+SSE (`/api/agent/mcp/sse` + `/messages`) behind one
dispatcher supporting `tools`, `resources`, `prompts`, `sampling`, and
`notifications/cancelled`, with KV-cache-safe `?profile=adaptive` 2-tool discovery.
"""

from __future__ import annotations

from collections.abc import Callable
import json
from pathlib import Path
import queue
import secrets
import sys
import threading
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

from .agent_tools_v31 import requires_human_ui_key_v31
from .agent_tools_v5 import MCP_RESOURCES_V5_SPEC
from .llm_client import call_llm_completion, luminara_env_config
from .mcp_specs import (
    APP_VERSION,
    MCP_PROMPTS_SPEC,
    MCP_PROTOCOL_VERSION,
    MCP_RESOURCES_SPEC,
    MCP_TOOLS_SPEC,
    render_mcp_prompt,
)
from .protocol_security import IdentityToolACL
from .tool_discovery import FROZEN_ADAPTIVE_TOOLS, CapabilityRegistry, ToolDiscoveryEngine

ENCODING = "utf-8"
_SEARCH_PROFILE_TOOLS = frozenset({"discover_tools", "web_search", "web_fetch", "deep_research", "verify_claim", "cognitive_memory"})
_BROWSE_PROFILE_TOOLS = frozenset({
    "discover_tools", "browser_list_tabs", "browser_open_tab", "browser_close_tab",
    "browser_snapshot", "browser_act", "browser_extract_structured", "browser_outline",
    "webmcp_list_tools", "webmcp_call_tool", "browser_wait", "browser_handoff_resume",
})
_DEFAULT_SSE_TTL_SEC = 1800.0
_DEFAULT_TIMEOUT_SEC = 20.0


def _error_payload(req_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


_DEFAULT_GATEWAY_ROLES: dict[str, dict[str, tuple[str, ...]]] = {
    "admin": {"allow": ("*",), "deny": ()},
    "agent": {"allow": ("*",), "deny": ()},
    "operator": {
        "allow": ("browser_*", "web_*", "discover_*", "deep_*", "verify_*", "cognitive_*", "webmcp_*", "suite_visibility_check", "lsi_mcp_invoke", "*__*"),
        "deny": ("browser_vault", "*_delete*", "suite_mcp_invoke"),
    },
    "readonly": {
        "allow": ("browser_list_*", "browser_read_*", "browser_screenshot", "web_search", "web_fetch", "discover_tools"),
        "deny": ("browser_vault", "browser_act", "browser_mutation_guard", "browser_eval_js"),
    },
}


class MCPGateway:
    """Unified 4-primitive MCP gateway with KV-cache-safe BoR discovery and SSE session bridge."""

    def __init__(
        self,
        runtime: Any,
        *,
        acl: IdentityToolACL | None = None,
        discovery: ToolDiscoveryEngine | None = None,
        sampling_callback: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
    ) -> None:
        self.runtime = runtime
        self.acl = acl if acl is not None else IdentityToolACL(role_policies=_DEFAULT_GATEWAY_ROLES)
        self._sampling_callback = sampling_callback
        self._lock = threading.Lock()
        self._closing = threading.Event()
        self._sessions: dict[str, dict[str, Any]] = {}
        self._inflight: dict[tuple[str, str], threading.Event] = {}
        self._recent_cancelled: list[tuple[str, str]] = []

        if discovery is not None:
            self.discovery = discovery
        else:
            reg = CapabilityRegistry()
            for spec in MCP_TOOLS_SPEC:
                reg.register(spec, kind="mcp_tool", origin="luminara")
            self.discovery = ToolDiscoveryEngine(reg)

    def _prune_sessions_unlocked(self, now: float) -> None:
        expired = [sid for sid, meta in self._sessions.items() if meta.get("expires_at", 0.0) <= now]
        for sid in expired:
            self._sessions.pop(sid, None)

    def create_session(self, *, with_sse: bool = False) -> tuple[str, queue.Queue[dict[str, Any]]]:
        """Mint a fresh server-generated CSPRNG MCP session (immune to session fixation)."""
        now = time.monotonic()
        with self._lock:
            self._prune_sessions_unlocked(now)
            sid = secrets.token_urlsafe(18)
            q_obj: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=128)
            self._sessions[sid] = {"expires_at": now + _DEFAULT_SSE_TTL_SEC, "sse_queue": q_obj, "sse_attached": bool(with_sse)}
            return sid, q_obj

    def touch_session(self, session_id: str | None = None, *, with_sse: bool = False) -> tuple[str, queue.Queue[dict[str, Any]]]:
        """Refresh an existing valid session or mint a new server CSPRNG session."""
        now = time.monotonic()
        with self._lock:
            self._prune_sessions_unlocked(now)
            if session_id and session_id in self._sessions:
                entry = self._sessions[session_id]
                entry["expires_at"] = now + _DEFAULT_SSE_TTL_SEC
                if with_sse and entry.get("sse_attached"):
                    raise PermissionError("sse_stream_already_attached")
                if with_sse:
                    entry["sse_attached"] = True
                if with_sse and entry.get("sse_queue") is None:
                    entry["sse_queue"] = queue.Queue(maxsize=128)
                return session_id, entry["sse_queue"]
            sid = secrets.token_urlsafe(18)
            q_obj: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=128)
            self._sessions[sid] = {"expires_at": now + _DEFAULT_SSE_TTL_SEC, "sse_queue": q_obj, "sse_attached": bool(with_sse)}
            return sid, q_obj

    def get_sse_queue(self, session_id: str) -> queue.Queue[dict[str, Any]] | None:
        now = time.monotonic()
        with self._lock:
            self._prune_sessions_unlocked(now)
            entry = self._sessions.get(session_id)
            return entry["sse_queue"] if entry else None

    def close_session(self, session_id: str) -> bool:
        with self._lock:
            return self._sessions.pop(session_id, None) is not None

    @property
    def is_closing(self) -> bool:
        return self._closing.is_set()

    def shutdown(self) -> None:
        self._closing.set()
        with self._lock:
            self._sessions.clear()

    def push_sse_event(self, session_id: str, payload: dict[str, Any]) -> bool:
        q_obj = self.get_sse_queue(session_id)
        if q_obj is None:
            return False
        try:
            q_obj.put_nowait(payload)
            return True
        except queue.Full:
            return False

    def is_cancelled(self, req_id: Any, *, session_id: str = "") -> bool:
        if req_id is None:
            return False
        key = (session_id or "", str(req_id))
        with self._lock:
            if key in self._recent_cancelled:
                return True
            ev = self._inflight.get(key)
            return ev.is_set() if ev is not None else False

    def select_tools(
        self,
        *,
        profile: str = "full",
        tools_param: str = "",
        identity: str = "local-agent",
        role: str = "agent",
    ) -> list[dict[str, Any]]:
        """Filter exposed `tools/list` schemas by `?tools=` or `?profile=` without losing KV cache."""
        spec_by_name = {t["name"]: t for t in MCP_TOOLS_SPEC}
        explicit = [tok.strip() for tok in (tools_param or "").split(",") if tok.strip()]
        if explicit:
            chosen = [spec_by_name[n] for n in explicit if n in spec_by_name]
        else:
            norm_p = (profile or "full").strip().lower()
            if norm_p == "adaptive":
                chosen = [spec_by_name[n] for n in FROZEN_ADAPTIVE_TOOLS if n in spec_by_name]
            elif norm_p == "search":
                chosen = [t for t in MCP_TOOLS_SPEC if t["name"] in _SEARCH_PROFILE_TOOLS]
            elif norm_p == "browse":
                chosen = [t for t in MCP_TOOLS_SPEC if t["name"] in _BROWSE_PROFILE_TOOLS]
            else:
                chosen = list(MCP_TOOLS_SPEC)
        return self.acl.filter_tools(identity, role, chosen)

    def _read_resource(self, uri: str, *, identity: str = "local-agent", role: str = "agent") -> dict[str, Any]:
        rt = self.runtime
        handlers: dict[str, tuple[str, Callable[[], Any]]] = {
            "luminara://tabs/live": ("browser_list_tabs", lambda: rt.dispatch_tool("browser_list_tabs", {})),
            "luminara://ledger/recent": ("browser_outline", lambda: rt.redactor.redact_payload({"receipts": rt.ledger.recent(25)})),
            "luminara://ledger/verify": ("browser_outline", lambda: rt.redactor.redact_payload(rt.ledger.verify_ledger())),
            "luminara://vault/entries": ("browser_vault", lambda: rt.dispatch_tool("browser_vault", {"action": "list"})),
            "luminara://playbooks/list": ("browser_playbooks", lambda: rt.dispatch_tool("browser_playbooks", {"action": "list"})),
            "luminara://workspaces/list": ("browser_workspace", lambda: rt.dispatch_tool("browser_workspace", {"action": "list"})),
            "luminara://mutations/status": ("browser_mutation_guard", lambda: rt.dispatch_tool("browser_mutation_guard", {"action": "status"})),
            "luminara://security/sequences": ("browser_sequence_guard", lambda: rt.dispatch_tool("browser_sequence_guard", {"action": "status"})),
            "luminara://monitors/runs": ("browser_monitors", lambda: rt.dispatch_tool("browser_monitors", {"action": "runs"})),
            "luminara://memory/stats": (
                "cognitive_memory",
                lambda: {
                    "ok": True,
                    "memory": rt.cognitive_memory.stats() if getattr(rt, "cognitive_memory", None) is not None else {},
                    "wap_replay": rt.wap_replay.stats() if getattr(rt, "wap_replay", None) is not None else {},
                },
            ),
        }
        if uri not in handlers:
            raise ValueError(f"Unknown MCP resource URI: {uri}")
        perm_tool, fn = handlers[uri]
        if not self.acl.is_allowed(identity, role, perm_tool):
            raise PermissionError(f"acl_denied: identity {identity!r} role {role!r} cannot read {uri!r}")
        data = fn()
        return {"contents": [{"uri": uri, "mimeType": "application/json", "text": json.dumps(data, ensure_ascii=False, allow_nan=False)}]}

    def _handle_sampling(self, params: dict[str, Any]) -> dict[str, Any]:
        if self._sampling_callback is not None:
            return self.runtime.redactor.redact_payload(self._sampling_callback(params))
        msgs = params.get("messages")
        if not isinstance(msgs, list) or not msgs:
            raise ValueError("sampling/createMessage requires non-empty 'messages' list")
        cfg = self.runtime.team_hub.llm_config.get_runtime_config()
        if not cfg.get("configured"):
            cfg = luminara_env_config() or cfg
        if not cfg.get("configured"):
            raise ValueError("sampling_provider_not_configured: configure Ollama or an LLM provider, or attach a host sampling bridge")
        sys_prompt = str(params.get("systemPrompt") or "You are a concise, factual research assistant.")
        user_parts: list[str] = []
        for m in msgs:
            if not isinstance(m, dict):
                continue
            content = m.get("content")
            if isinstance(content, dict):
                user_parts.append(str(content.get("text") or ""))
            elif isinstance(content, str):
                user_parts.append(content)
        reply = call_llm_completion(
            str(cfg["provider"]),
            api_key=str(cfg.get("api_key") or ""),
            model=str(cfg.get("model") or ""),
            base_url=str(cfg.get("base_url") or ""),
            system_prompt=sys_prompt,
            user_prompt="\n\n".join(p for p in user_parts if p),
            temperature=float(params.get("temperature") or 0.2),
            max_tokens=int(params.get("maxTokens") or 600),
            timeout=_DEFAULT_TIMEOUT_SEC,
        )
        return self.runtime.redactor.redact_payload({
            "role": "assistant",
            "content": {"type": "text", "text": reply},
            "model": str(cfg.get("model") or cfg["provider"]),
            "stopReason": "endTurn",
        })

    def handle_rpc(
        self,
        rpc: dict[str, Any],
        *,
        profile: str = "full",
        tools_param: str = "",
        identity: str = "local-agent",
        role: str = "agent",
        has_ui_key: bool = False,
        session_id: str = "",
    ) -> tuple[dict[str, Any] | None, str]:
        """Dispatch a JSON-RPC 2.0 MCP request; returns `(response_or_None_for_204, session_id)`."""
        if not isinstance(rpc, dict):
            return _error_payload(None, -32600, "Invalid JSON-RPC 2.0 Request"), session_id
        req_id = rpc.get("id")
        method = rpc.get("method")
        if rpc.get("jsonrpc") not in (None, "2.0") or not isinstance(method, str) or not method.strip():
            return _error_payload(req_id, -32600, "Invalid JSON-RPC 2.0 Request"), session_id

        if method == "notifications/cancelled":
            params = rpc.get("params") if isinstance(rpc.get("params"), dict) else {}
            target_req = params.get("requestId")
            if target_req is not None:
                key = (session_id or "", str(target_req))
                with self._lock:
                    if key not in self._recent_cancelled:
                        self._recent_cancelled.append(key)
                        if len(self._recent_cancelled) > 256:
                            del self._recent_cancelled[0]
                    if (ev := self._inflight.get(key)) is not None:
                        ev.set()
            return None, session_id

        if method.startswith("notifications/") or "id" not in rpc:
            return None, session_id

        params = rpc.get("params") if rpc.get("params") is not None else {}
        if not isinstance(params, dict):
            return _error_payload(req_id, -32602, "params must be an object"), session_id

        sid = session_id or ""
        req_key = (sid, str(req_id))
        cancel_ev = threading.Event()
        with self._lock:
            if req_key in self._recent_cancelled:
                cancel_ev.set()
                self._recent_cancelled.remove(req_key)
            self._inflight[req_key] = cancel_ev
        try:
            if method == "initialize":
                sid, _ = self.touch_session(session_id or None)
                result: dict[str, Any] = {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {"tools": {}, "resources": {}, "prompts": {}, "sampling": {}},
                    "serverInfo": {"name": "luminara-browser-mcp", "version": APP_VERSION},
                }
            elif method == "ping":
                result = {}
            elif method == "tools/list":
                result = {"tools": self.select_tools(profile=profile, tools_param=tools_param, identity=identity, role=role)}
            elif method == "tools/call":
                t_name = str(params.get("name") or "").strip()
                t_args = params.get("arguments") if params.get("arguments") is not None else {}
                if not isinstance(t_args, dict):
                    raise ValueError("tool arguments must be an object")
                if not self.acl.is_allowed(identity, role, t_name):
                    raise PermissionError(f"acl_denied: identity {identity!r} role {role!r} cannot call {t_name!r}")
                if requires_human_ui_key_v31(t_name, t_args) and not has_ui_key:
                    raise PermissionError(f"{t_name} {t_args.get('action')} requires human UI authorization (X-Luminara-UI-Key)")
                if cancel_ev.is_set():
                    raise ValueError(f"Request {req_id!r} cancelled")
                payload = self.runtime.dispatch_tool(t_name, t_args)
                if t_name in self.discovery.registry:
                    self.discovery.registry.record_usage(t_name, success=bool(payload.get("ok", True)))
                result = {
                    "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False, allow_nan=False)}],
                    "structuredContent": payload,
                    "isError": False,
                }
            elif method == "resources/list":
                norm_p = (profile or "full").strip().lower()
                # v4 backward compat: bare 'full' preserves exact 9 MCP_RESOURCES_SPEC; v5 profiles include V5 extras
                result = {"resources": MCP_RESOURCES_SPEC if norm_p == "full" else (MCP_RESOURCES_SPEC + MCP_RESOURCES_V5_SPEC)}
            elif method == "resources/read":
                result = self._read_resource(str(params.get("uri") or ""), identity=identity, role=role)
            elif method == "prompts/list":
                result = {"prompts": MCP_PROMPTS_SPEC}
            elif method == "prompts/get":
                result = render_mcp_prompt(str(params.get("name") or ""), params.get("arguments") if isinstance(params.get("arguments"), dict) else None)
            elif method == "sampling/createMessage":
                result = self._handle_sampling(params)
            else:
                return _error_payload(req_id, -32601, f"Method not found: {method}"), sid

            return {"jsonrpc": "2.0", "id": req_id, "result": result}, sid
        except (ValueError, TypeError) as exc:
            return _error_payload(req_id, -32602, self.runtime.redactor.redact_text(str(exc))), sid
        except Exception as exc:  # noqa: BLE001
            return _error_payload(req_id, -32000, self.runtime.redactor.redact_text(str(exc))), sid
        finally:
            with self._lock:
                self._inflight.pop(req_key, None)


def _validate_loopback_daemon_url(daemon_url: str) -> str:
    target = (daemon_url or "").strip()
    if not target:
        return ""
    parsed = urllib.parse.urlparse(target)
    host = (parsed.hostname or "").lower().rstrip(".")
    if parsed.scheme.lower() not in ("http", "https") or host not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError(f"daemon_url must target loopback http(s) host, got: {target!r}")
    return target


def _forward_stdio_http(daemon_url: str, rpc: dict[str, Any], *, session_id: str) -> tuple[dict[str, Any] | None, str]:
    body = json.dumps(rpc, ensure_ascii=False).encode(ENCODING)
    headers = {"Content-Type": "application/json"}
    if session_id:
        headers["Mcp-Session-Id"] = session_id
    req = urllib.request.Request(daemon_url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=30.0) as resp:
        new_sid = resp.headers.get("Mcp-Session-Id") or session_id
        raw = resp.read()
        if resp.status == 204 or not raw.strip():
            return None, new_sid
        return json.loads(raw.decode(ENCODING)), new_sid


def run_mcp_stdio(
    forge_root: Path,
    *,
    profile: str = "adaptive",
    daemon_url: str = "",
    allow_ui_key: bool = False,
    stdin: Any = None,
    stdout: Any = None,
) -> int:
    """Run newline-delimited MCP JSON-RPC 2.0 over stdin/stdout (logs to stderr only)."""
    in_stream = stdin if stdin is not None else sys.stdin
    out_stream = stdout if stdout is not None else sys.stdout
    local_runtime: Any = None
    session_id = ""
    target_url = _validate_loopback_daemon_url(daemon_url)
    if target_url and ("?" not in target_url):
        target_url = f"{target_url}?profile={profile}"

    try:
        for line in in_stream:
            text = line.strip()
            if not text:
                continue
            try:
                rpc = json.loads(text)
            except json.JSONDecodeError as exc:
                resp = _error_payload(None, -32700, f"Parse error: {exc}")
                out_stream.write(json.dumps(resp, ensure_ascii=False) + "\n")
                out_stream.flush()
                continue

            resp_obj: dict[str, Any] | None = None
            if target_url:
                try:
                    resp_obj, session_id = _forward_stdio_http(target_url, rpc, session_id=session_id)
                except urllib.error.HTTPError as exc:
                    req_id = rpc.get("id") if isinstance(rpc, dict) else None
                    resp_obj = _error_payload(req_id, -32000, f"daemon HTTP {exc.code}: {exc.reason}")
                except (urllib.error.URLError, OSError) as exc:
                    sys.stderr.write(f"[luminara mcp-stdio] daemon unreachable ({exc}); falling back to local runtime\n")
                    sys.stderr.flush()
                    target_url = ""
            if not target_url:
                if local_runtime is None:
                    from .agent_server import LuminaraAgentRuntime

                    local_runtime = LuminaraAgentRuntime(forge_root=forge_root)
                resp_obj, session_id = local_runtime.mcp_gateway.handle_rpc(
                    rpc, profile=profile, has_ui_key=bool(allow_ui_key), session_id=session_id
                )
            if resp_obj is not None:
                out_stream.write(json.dumps(resp_obj, ensure_ascii=False, allow_nan=False) + "\n")
                out_stream.flush()
    finally:
        if local_runtime is not None:
            local_runtime.close()
    return 0
