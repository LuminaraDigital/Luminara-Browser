"""Bidirectional client from Luminara Browser -> Luminara Suite (`https://luminarasuite.com`).

Zero-dependency Python stdlib bridge allowing Luminara Browser's CLI, local agent daemon,
and Pi/Remy/Dana bots to query Luminara Suite health, run `/api/visibility/probe-crawl`,
and invoke any Luminara Suite MCP tool (`POST /mcp`).
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

ENCODING = "utf-8"
DEFAULT_SUITE_URL = "https://luminarasuite.com"


def _suite_request(
    url: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    api_key: str = "",
    timeout: float = 20.0,
) -> tuple[int, dict[str, Any]]:
    body = json.dumps(payload).encode(ENCODING) if payload is not None else None
    headers = {"Accept": "application/json", "User-Agent": "LuminaraBrowserSuiteBridge/4.1"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    if api_key.strip():
        headers["Authorization"] = f"Bearer {api_key.strip()}"
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode(ENCODING, errors="replace")
            return resp.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode(ENCODING, errors="replace")
        try:
            parsed = json.loads(raw) if raw.strip() else {"error": raw}
        except json.JSONDecodeError:
            parsed = {"error": raw or str(exc)}
        return exc.code, parsed


def suite_health(suite_url: str = DEFAULT_SUITE_URL) -> dict[str, Any]:
    """Query Luminara Suite `/api/health`."""
    base = suite_url.rstrip("/")
    status, data = _suite_request(f"{base}/api/health", timeout=15.0)
    return {"ok": status < 400, "status": status, "suite_url": base, "data": data}


def suite_probe_crawl(target_url: str, *, suite_url: str = DEFAULT_SUITE_URL) -> dict[str, Any]:
    """Run Luminara Suite's live `/api/visibility/probe-crawl` check on a public domain or URL."""
    base = suite_url.rstrip("/")
    qs = urllib.parse.urlencode({"url": target_url})
    status, data = _suite_request(f"{base}/api/visibility/probe-crawl?{qs}", timeout=20.0)
    return {"ok": status < 400 and bool(data.get("ok", True)), "status": status, "data": data}


def suite_mcp_call(
    tool_name: str,
    arguments: dict[str, Any] | None = None,
    *,
    api_key: str,
    suite_url: str = DEFAULT_SUITE_URL,
) -> dict[str, Any]:
    """Invoke a Luminara Suite MCP tool via JSON-RPC 2.0 (`POST /mcp`)."""
    if not api_key.strip():
        raise ValueError("Luminara Suite MCP API key is required")
    base = suite_url.rstrip("/")
    rpc = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": tool_name, "arguments": dict(arguments or {})},
    }
    status, data = _suite_request(f"{base}/mcp", method="POST", payload=rpc, api_key=api_key, timeout=30.0)
    return {"ok": status < 400 and "error" not in data, "status": status, "data": data}


def suite_mcp_list_tools(*, api_key: str, suite_url: str = DEFAULT_SUITE_URL) -> dict[str, Any]:
    """List tools exposed by Luminara Suite's MCP endpoint (`POST /mcp`)."""
    if not api_key.strip():
        raise ValueError("Luminara Suite MCP API key is required")
    base = suite_url.rstrip("/")
    rpc = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
    status, data = _suite_request(f"{base}/mcp", method="POST", payload=rpc, api_key=api_key, timeout=20.0)
    return {"ok": status < 400 and "error" not in data, "status": status, "data": data}
