"""Client from Luminara Browser to the rest of the Luminara stack.

Zero-dependency Python stdlib bridge for the CLI and local agent daemon:
- Luminara Suite (`https://luminarasuite.com`): health, `/api/visibility/probe-crawl`, MCP tools, hosted AI.
- LSI (`https://luminarasi.app`): health and MCP tools (CMA, lead scoring, compliance checks). LSI's workspace
  tools take their own short-lived `capabilityToken` argument; the Suite key is never sent to LSI.
- `stack_status` checks every link, including a real completion through the code-distill Edge Gateway.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

from .llm_client import CLIENT_USER_AGENT, NO_REDIRECT_OPENER, PROVIDER_DEFAULTS, call_llm_completion, probe_ollama, validate_llm_base_url

ENCODING = "utf-8"
DEFAULT_SUITE_URL = "https://luminarasuite.com"
DEFAULT_LSI_URL = "https://luminarasi.app"
_DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"


def _validate_endpoint(url: str, fallback: str) -> str:
    candidate = (url or fallback).strip()
    validated = validate_llm_base_url(candidate).rstrip("/")
    if not validated:
        raise ValueError(f"Invalid endpoint URL: {url!r}")
    return validated


def _suite_base(suite_url: str) -> str:
    return _validate_endpoint(suite_url, os.environ.get("LUMINARA_SUITE_URL") or DEFAULT_SUITE_URL)


def _lsi_base(lsi_url: str) -> str:
    return _validate_endpoint(lsi_url, os.environ.get("LUMINARA_LSI_URL") or DEFAULT_LSI_URL)


def is_trusted_suite_url(suite_url: str) -> bool:
    """Return True only when `suite_url` matches the configured Suite origin (scheme, host, port)."""
    trusted = urllib.parse.urlparse(_suite_base(""))
    cand = urllib.parse.urlparse(_suite_base(suite_url))
    return (cand.scheme, (cand.hostname or "").lower(), cand.port) == (trusted.scheme, (trusted.hostname or "").lower(), trusted.port)


def http_json_no_redirect(
    url: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    api_key: str = "",
    timeout: float = 20.0,
) -> tuple[int, dict[str, Any]]:
    """Send a non-redirecting JSON HTTP request and return `(status_code, decoded_dict)` cleanly."""
    body = json.dumps(payload).encode(ENCODING) if payload is not None else None
    req_headers = {"Accept": "application/json", "User-Agent": CLIENT_USER_AGENT}
    if body is not None:
        req_headers["Content-Type"] = "application/json"
    if headers:
        req_headers.update(headers)
    if api_key.strip():
        req_headers["Authorization"] = f"Bearer {api_key.strip()}"
    req = urllib.request.Request(url, data=body, method=method, headers=req_headers)
    try:
        with NO_REDIRECT_OPENER.open(req, timeout=timeout) as resp:
            raw = resp.read().decode(ENCODING, errors="replace")
            return resp.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read().decode(ENCODING, errors="replace")
        finally:
            exc.close()
        try:
            parsed = json.loads(raw) if raw.strip() else {"error": raw}
        except json.JSONDecodeError:
            parsed = {"error": raw or str(exc)}
        return exc.code, parsed
    except (OSError, ValueError, http.client.HTTPException) as exc:
        return 502, {"error": f"Could not reach {urllib.parse.urlparse(url).hostname}: {exc}"}


def _mcp_rpc(
    base_url: str,
    method: str,
    params: dict[str, Any],
    *,
    path: str = "/mcp",
    api_key: str = "",
    timeout: float = 30.0,
) -> dict[str, Any]:
    rpc = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    status, data = http_json_no_redirect(
        f"{base_url.rstrip('/')}{path}",
        method="POST",
        payload=rpc,
        api_key=api_key,
        timeout=timeout,
    )
    out: dict[str, Any] = {"ok": status < 400 and "error" not in data, "status": status, "data": data}
    res_node = data.get("result") if isinstance(data, dict) else None
    if isinstance(res_node, dict) and res_node.get("status") == "input_required":
        out["approval_required"] = True
        out["approval_card"] = res_node.get("structuredContent")
    return out


def suite_health(suite_url: str = "") -> dict[str, Any]:
    """Query Luminara Suite `/api/health`."""
    base = _suite_base(suite_url)
    status, data = http_json_no_redirect(f"{base}/api/health", timeout=15.0)
    return {"ok": status < 400, "status": status, "suite_url": base, "data": data}


def suite_probe_crawl(target_url: str, *, suite_url: str = "") -> dict[str, Any]:
    """Run Luminara Suite's live `/api/visibility/probe-crawl` check on a public domain or URL."""
    base = _suite_base(suite_url)
    qs = urllib.parse.urlencode({"url": target_url})
    status, data = http_json_no_redirect(f"{base}/api/visibility/probe-crawl?{qs}", timeout=20.0)
    return {"ok": status < 400 and bool(data.get("ok", True)), "status": status, "data": data}


def suite_mcp_call(
    tool_name: str,
    arguments: dict[str, Any] | None = None,
    *,
    api_key: str,
    suite_url: str = "",
) -> dict[str, Any]:
    """Invoke a Luminara Suite MCP tool via JSON-RPC 2.0 (`POST /api/mcp`)."""
    if not api_key.strip():
        raise ValueError("Luminara Suite MCP API key is required")
    return _mcp_rpc(
        _suite_base(suite_url),
        "tools/call",
        {"name": tool_name, "arguments": dict(arguments or {})},
        path="/api/mcp",
        api_key=api_key,
    )


def suite_mcp_list_tools(*, api_key: str, suite_url: str = "") -> dict[str, Any]:
    """List tools exposed by Luminara Suite's MCP endpoint (`POST /api/mcp`)."""
    if not api_key.strip():
        raise ValueError("Luminara Suite MCP API key is required")
    return _mcp_rpc(_suite_base(suite_url), "tools/list", {}, path="/api/mcp", api_key=api_key, timeout=20.0)


def lsi_mcp_call(tool_name: str, arguments: dict[str, Any] | None = None, *, lsi_url: str = "") -> dict[str, Any]:
    """Invoke an LSI MCP tool (`POST /mcp`). LSI answers writes with `input_required`; nothing changes without a person."""
    return _mcp_rpc(_lsi_base(lsi_url), "tools/call", {"name": tool_name, "arguments": dict(arguments or {})}, path="/mcp")


def lsi_mcp_list_tools(*, lsi_url: str = "") -> dict[str, Any]:
    """List tools exposed by LSI's MCP endpoint (`POST /mcp`)."""
    return _mcp_rpc(_lsi_base(lsi_url), "tools/list", {}, path="/mcp", timeout=20.0)


def suite_device_login_start(
    *,
    suite_url: str = "",
    client_name: str = "Luminara Browser",
    scope: str = "mcp:free inference:free",
) -> dict[str, Any]:
    """Start RFC 8628 Device Authorization Grant against Luminara Suite (`/api/oauth/device/code`)."""
    base = _suite_base(suite_url)
    status, data = http_json_no_redirect(
        f"{base}/api/oauth/device/code",
        method="POST",
        payload={"client_name": client_name, "scope": scope},
        timeout=15.0,
    )
    ok = status < 400 and bool(data.get("device_code")) and bool(data.get("user_code"))
    return {"ok": ok, "status": status, "suite_url": base, **data}


def suite_device_login_poll(device_code: str, *, suite_url: str = "") -> dict[str, Any]:
    """Poll RFC 8628 token endpoint (`/api/oauth/device/token`) for an issued `lm_live_*` key."""
    clean = str(device_code or "").strip()
    if not clean:
        raise ValueError("device_code is required")
    base = _suite_base(suite_url)
    status, data = http_json_no_redirect(
        f"{base}/api/oauth/device/token",
        method="POST",
        payload={"device_code": clean, "grant_type": _DEVICE_GRANT_TYPE},
        timeout=15.0,
    )
    if status < 400 and isinstance(data.get("access_token"), str) and data["access_token"].strip():
        return {
            "ok": True,
            "state": "approved",
            "status": status,
            "access_token": data["access_token"].strip(),
            "token_type": data.get("token_type", "Bearer"),
            "scope": data.get("scope", ""),
            "key_meta": data.get("key_meta"),
        }
    err_code = str(data.get("error") or "").strip().lower()
    if err_code in ("authorization_pending", "slow_down"):
        return {
            "ok": False,
            "state": err_code,
            "status": status,
            "interval": int(data.get("interval") or (10 if err_code == "slow_down" else 5)),
        }
    if err_code in ("access_denied", "expired_token"):
        return {
            "ok": False,
            "state": "denied" if err_code == "access_denied" else "expired",
            "status": status,
            "detail": str(data.get("error_description") or err_code)[:200],
        }
    return {
        "ok": False,
        "state": "error",
        "status": status,
        "detail": str(data.get("error_description") or data.get("error") or f"HTTP {status}")[:200],
    }


def _check_ai(api_key: str, suite_url: str, *, probe_ai: bool = True) -> dict[str, Any]:
    """Check Suite AI key readiness; probes one small completion unless `probe_ai=False`."""
    if not api_key.strip():
        return {"ok": False, "state": "not_configured", "detail": "Set LUMINARA_SUITE_API_KEY or sign in via Luminara Suite."}
    model = PROVIDER_DEFAULTS["luminara"][1]
    if not probe_ai:
        return {"ok": True, "state": "configured", "model": model}
    call_llm_completion(
        "luminara", api_key=api_key, model=model, base_url=f"{suite_url}/api/providers/luminara/v1",
        user_prompt="Reply with the word ready.", temperature=0.0, max_tokens=16, timeout=45.0,
    )
    return {"ok": True, "state": "ready", "model": model}


def _check_health(url: str) -> dict[str, Any]:
    status, data = http_json_no_redirect(url, timeout=15.0)
    ok = status < 400
    return {"ok": ok, "state": "ready" if ok else "down", "status": status, **({} if ok else {"detail": str(data.get("error") or "")[:200]})}


def _check_local_ollama(ollama_url: str) -> dict[str, Any]:
    res = probe_ollama(ollama_url, timeout=1.0)
    models = list(res.get("models") or [])
    lum_models = [m for m in models if m.lower().startswith(("luminara-code", "luminara-mini", "luminara-pro"))]
    return {
        "ok": bool(res.get("running")),
        "state": "ready" if res.get("running") else "offline",
        "models": models,
        "luminara_models": lum_models,
    }


def stack_status(
    *,
    api_key: str,
    hub_url: str,
    suite_url: str = "",
    lsi_url: str = "",
    distill_url: str = "",
    ollama_url: str = "http://127.0.0.1:11434",
    probe_ai: bool = True,
) -> dict[str, Any]:
    """Check Suite, hosted AI, Browser Mesh, LSI, local Ollama, and optional code-distill gateway in parallel."""
    suite = _suite_base(suite_url)
    lsi = _lsi_base(lsi_url)
    hub = _validate_endpoint(hub_url, hub_url)
    clean_distill = _validate_endpoint(distill_url, "") if distill_url.strip() else ""
    checks: dict[str, Callable[[], dict[str, Any]]] = {
        "suite": lambda: _check_health(f"{suite}/api/health"),
        "ai": lambda: _check_ai(api_key, suite, probe_ai=probe_ai),
        "browser_mesh": lambda: _check_health(f"{hub}/api/health"),
        "lsi": lambda: _check_health(f"{lsi}/api/v1/health"),
        "local_ollama": lambda: _check_local_ollama(ollama_url),
    }
    if clean_distill:
        checks["distill"] = lambda: _check_health(f"{clean_distill}/api/health")

    def run(check: Callable[[], dict[str, Any]]) -> dict[str, Any]:
        t0 = time.monotonic()
        try:
            out = check()
        except (OSError, ValueError, RuntimeError) as exc:
            out = {"ok": False, "state": "down", "detail": str(exc)[:200]}
        return {**out, "ms": round((time.monotonic() - t0) * 1000)}

    with ThreadPoolExecutor(max_workers=len(checks)) as pool:
        links = dict(zip(checks, pool.map(run, checks.values())))
    required_keys = ["suite", "ai", "browser_mesh", "lsi"] + (["distill"] if clean_distill else [])
    return {"ok": all(links[k]["ok"] for k in required_keys), "links": links}
