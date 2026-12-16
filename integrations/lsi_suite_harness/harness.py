"""Cross-app check for LSI and Luminara Suite against a staging hosted API.

Reads LUMINARA_API_BASE and LUMINARA_API_KEY from the environment.
Refuses the production browser hosts. Prints a JSON report and no secrets.

Example:
  LUMINARA_API_BASE=https://luminara-browser-staging.<account>.workers.dev \\
  LUMINARA_API_KEY=lb_... \\
  python3 integrations/lsi_suite_harness/harness.py
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request

PROD_HOSTS = {
    "browser.luminarasuite.com",
    "luminara-browser.sparkling-fog-be2d.workers.dev",
}


def guard_base(base: str) -> str:
    """Return the base URL or raise if it points at production."""
    raw = (base or "").strip().rstrip("/")
    if not raw.startswith(("http://", "https://")):
        raise ValueError("LUMINARA_API_BASE must be an http(s) URL")
    host = urllib.request.urlparse(raw).hostname or ""
    if host in PROD_HOSTS:
        raise ValueError(f"refusing production host {host}")
    if host.endswith(".workers.dev") and "staging" not in host and os.environ.get("LUMINARA_ALLOW_NON_STAGING") != "1":
        raise ValueError("workers.dev host must include 'staging', or set LUMINARA_ALLOW_NON_STAGING=1 for a tunnel")
    return raw


def _request(base: str, key: str, method: str, path: str, payload: dict | None = None) -> tuple[int, dict]:
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        base + path,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "LuminaraHarness/5.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            body = res.read().decode("utf-8")
            return res.status, json.loads(body) if body else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            parsed = {"error": "non_json"}
        return exc.code, parsed


def run_checks(base: str, key: str) -> dict:
    """Exercise search, optional contents, SSRF rejection, and MCP search."""
    checks: dict[str, dict] = {}
    status, body = _request(base, key, "POST", "/v1/search", {"query": "luminara harness", "numResults": 2, "type": "auto"})
    checks["search"] = {"status": status, "results": len(body.get("results") or []) if isinstance(body, dict) else 0}
    contents_url = os.environ.get("LUMINARA_CONTENTS_URL", "").strip()
    if contents_url:
        c_status, c_body = _request(base, key, "POST", "/v1/contents", {"urls": [contents_url]})
        checks["contents"] = {"status": c_status, "results": len(c_body.get("results") or []) if isinstance(c_body, dict) else 0}
    s_status, s_body = _request(base, key, "POST", "/v1/contents", {"urls": ["http://127.0.0.1/"]})
    checks["ssrf"] = {"status": s_status, "code": s_body.get("status") if isinstance(s_body, dict) else ""}
    init_status, _init_body = _request(
        base,
        key,
        "POST",
        "/mcp?profile=adaptive",
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
    )
    call_status, call_body = _request(
        base,
        key,
        "POST",
        "/mcp?profile=adaptive",
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "search", "arguments": {"query": "luminara harness", "numResults": 1}},
        },
    )
    result = ((call_body.get("result") or {}).get("structuredContent") or {}) if isinstance(call_body, dict) else {}
    checks["mcp"] = {"status": call_status, "initialize": init_status, "results": len(result.get("results") or [])}
    ok = checks["search"]["status"] == 200 and checks["search"]["results"] >= 1 and checks["ssrf"]["status"] == 403 and checks["mcp"]["status"] == 200
    if contents_url:
        ok = ok and checks["contents"]["status"] == 200
    return {"ok": ok, "base_host": urllib.request.urlparse(base).hostname, "checks": checks}


def main() -> int:
    try:
        base = guard_base(os.environ.get("LUMINARA_API_BASE", ""))
        key = os.environ.get("LUMINARA_API_KEY", "").strip()
        if not key:
            raise ValueError("LUMINARA_API_KEY is required")
        report = run_checks(base, key)
    except Exception as exc:  # noqa: BLE001
        report = {"ok": False, "error": str(exc), "checks": {}}
    json.dump(report, sys.stdout)
    sys.stdout.write("\n")
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
