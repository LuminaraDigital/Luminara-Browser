"""Wildcard AI `/.well-known/agents.json` & OpenAPI-to-MCP Compiler (`forge/agents_json.py`).

Clean-room, pure Python >= 3.11 stdlib implementation covering:
1. `compile_openapi_to_mcp_tools`: Alibaba Cloud MCP Gateway 3.1 deterministic 1:1
   OpenAPI-to-MCP tool compiler with local `$ref` resolution, poisoning scan, and pinning.
2. `parse_agents_json`: Wildcard AI `/.well-known/agents.json` validator & flow compiler
   with secret-redacted auth extraction and poisoned-flow quarantine.
3. `AgentsJsonClient`: SSRF-hardened origin discovery client (DNS-all-global-IP pinning,
   redirect validation, 1 MiB response cap) with DI `fetcher` support for offline tests.

License: MIT - Luminara Engineering.
"""

from __future__ import annotations

from collections.abc import Callable
import http.client
import ipaddress
import json
import socket
import ssl
from typing import Any
import urllib.parse

from .cdp_client import CDPError, validate_navigation_url
from .monitors_eval import _is_global_public_ip
from .protocol_security import ToolManifestPinStore, namespace_tool_name, scan_tool_poisoning, validate_tool_manifest

_ENCODING = "utf-8"
_HTTP_METHODS: tuple[str, ...] = ("get", "post", "put", "patch", "delete")
_MAX_DESCRIPTION_CHARS = 1800
_MAX_RESPONSE_BYTES = 1_048_576
_MAX_REDIRECTS = 3
_MAX_REF_DEPTH = 6
_SECRET_AUTH_KEYS: frozenset[str] = frozenset({
    "clientsecret", "client_secret", "secret", "token", "accesstoken",
    "access_token", "refreshtoken", "refresh_token", "apikey", "api_key",
    "password", "privatekey", "private_key", "credentials", "authorization",
    "bearer_token", "bearertoken",
})


class _NotFoundError(Exception):
    """Internal signal for missing discovery endpoint (404/410 or None fetcher result)."""


def _cap_text(text: str, limit: int = _MAX_DESCRIPTION_CHARS) -> str:
    cleaned = " ".join((text or "").split())
    return cleaned if len(cleaned) <= limit else cleaned[: max(0, limit - 3)].rstrip() + "..."


def _resolve_schema(node: Any, root: dict[str, Any], depth: int = 0, seen: frozenset[str] = frozenset()) -> Any:
    if depth > _MAX_REF_DEPTH or not isinstance(node, dict):
        return node
    ref = node.get("$ref")
    if isinstance(ref, str) and ref.startswith("#/") and ref not in seen:
        cur: Any = root
        for part in ref[2:].split("/"):
            key = part.replace("~1", "/").replace("~0", "~")
            cur = cur.get(key) if isinstance(cur, dict) else None
        if isinstance(cur, dict):
            merged = {**cur, **{k: v for k, v in node.items() if k != "$ref"}}
            return _resolve_schema(merged, root, depth + 1, seen | {ref})
    out: dict[str, Any] = {}
    for k, v in node.items():
        if k == "properties" and isinstance(v, dict):
            out[k] = {pk: _resolve_schema(pv, root, depth + 1, seen) for pk, pv in v.items()}
        elif k == "items" and isinstance(v, dict):
            out[k] = _resolve_schema(v, root, depth + 1, seen)
        elif k == "allOf" and isinstance(v, list):
            out[k] = [_resolve_schema(item, root, depth + 1, seen) for item in v]
        else:
            out[k] = v
    return out


def _build_operation_schema(path_params: list[Any], op: dict[str, Any], root_spec: dict[str, Any]) -> dict[str, Any]:
    properties: dict[str, Any] = {}
    required: list[str] = []
    merged: dict[tuple[str, str], dict[str, Any]] = {}
    for raw_p in list(path_params) + list(op.get("parameters") or []):
        p_obj = _resolve_schema(raw_p, root_spec)
        if isinstance(p_obj, dict):
            p_name = str(p_obj.get("name") or "").strip()
            p_in = str(p_obj.get("in") or "").strip().lower()
            if p_name and p_in in ("path", "query", "header"):
                merged[(p_name, p_in)] = p_obj

    for (p_name, p_in), p_obj in merged.items():
        raw_schema = p_obj.get("schema")
        p_schema = dict(_resolve_schema(raw_schema, root_spec)) if isinstance(raw_schema, dict) else {"type": "string"}
        if p_obj.get("description") and "description" not in p_schema:
            p_schema["description"] = str(p_obj["description"])
        properties[p_name] = p_schema
        if bool(p_obj.get("required")) or p_in == "path":
            required.append(p_name)

    raw_rb = op.get("requestBody")
    rb_obj = _resolve_schema(raw_rb, root_spec) if isinstance(raw_rb, dict) else None
    if isinstance(rb_obj, dict) and isinstance(rb_obj.get("content"), dict):
        content = rb_obj["content"]
        media = content.get("application/json") or next(
            (v for k, v in content.items() if "json" in str(k).lower() and isinstance(v, dict)), None
        )
        if isinstance(media, dict) and isinstance(media.get("schema"), dict):
            rb_schema = _resolve_schema(media["schema"], root_spec)
            if isinstance(rb_schema, dict):
                if isinstance(rb_schema.get("properties"), dict):
                    properties.update({str(k): v for k, v in rb_schema["properties"].items()})
                    required.extend(r for r in (rb_schema.get("required") or []) if isinstance(r, str))
                else:
                    properties["body"] = rb_schema
                    if rb_obj.get("required"):
                        required.append("body")

    return {"type": "object", "properties": properties, "required": list(dict.fromkeys(r for r in required if r))}


def _quarantine_or_accept(tool_spec: dict[str, Any], origin: str, pin_store: ToolManifestPinStore | None, extra_scan_payload: dict[str, Any] | None = None) -> tuple[bool, dict[str, Any] | None]:
    for payload in ([extra_scan_payload, tool_spec] if extra_scan_payload is not None else [tool_spec]):
        rep = scan_tool_poisoning(payload)
        if not rep["safe"]:
            return False, {"name": tool_spec.get("name", ""), "reason": f"tool_poisoning_detected: severity={rep['severity']}", "severity": rep["severity"], "findings": rep["findings"]}
    if pin_store is not None:
        try:
            validate_tool_manifest(pin_store, origin, tool_spec)
        except (PermissionError, ValueError) as exc:
            return False, {"name": tool_spec.get("name", ""), "reason": str(exc)}
    return True, None


def compile_openapi_to_mcp_tools(spec: dict[str, Any], origin: str, *, pin_store: ToolManifestPinStore | None = None) -> dict[str, Any]:
    """Compile an OpenAPI specification into deterministic MCP tools (Alibaba Gateway 3.1)."""
    if not isinstance(spec, dict) or not isinstance(spec.get("paths"), dict):
        return {"ok": False, "origin": origin, "error": "OpenAPI spec must be a dict containing a 'paths' dict", "compiled_count": 0, "tools": [], "blocked_tools": []}

    tools: list[dict[str, Any]] = []
    blocked: list[dict[str, Any]] = []
    for path_str, path_item in spec["paths"].items():
        if not isinstance(path_str, str) or not isinstance(path_item, dict):
            continue
        path_params = path_item.get("parameters") if isinstance(path_item.get("parameters"), list) else []
        for method in _HTTP_METHODS:
            op = path_item.get(method)
            if not isinstance(op, dict):
                continue
            raw_op_id = op.get("operationId")
            op_token = raw_op_id.strip() if isinstance(raw_op_id, str) and raw_op_id.strip() else f"{method}_{path_str}"
            summary, details = str(op.get("summary") or "").strip(), str(op.get("description") or "").strip()
            raw_desc = f"{summary}: {details}" if (summary and details and summary != details) else (summary or details or f"{method.upper()} {path_str}")
            read_only = method == "get"
            consequential = method in ("post", "put", "patch", "delete")
            tool_spec: dict[str, Any] = {
                "name": namespace_tool_name(origin, op_token), "description": _cap_text(raw_desc),
                "inputSchema": _build_operation_schema(path_params, op, spec),
                "method": method.upper(), "path": path_str, "origin": origin,
                "readOnlyHint": read_only, "consequentialHint": consequential,
                "annotations": {"readOnlyHint": read_only, "consequentialHint": consequential},
            }
            ok, block_info = _quarantine_or_accept(tool_spec, origin, pin_store)
            if ok:
                tools.append(tool_spec)
            elif block_info is not None:
                blocked.append(block_info)
    return {"ok": True, "origin": origin, "compiled_count": len(tools), "tools": tools, "blocked_tools": blocked}


def _sanitize_auth(node: Any) -> Any:
    if isinstance(node, dict):
        return {str(k): _sanitize_auth(v) for k, v in node.items() if str(k).strip().lower() not in _SECRET_AUTH_KEYS}
    if isinstance(node, list):
        return [_sanitize_auth(item) for item in node]
    return node


def _extract_api_sources(doc: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str], list[dict[str, Any]]]:
    apis_out: list[dict[str, Any]] = []
    openapi_urls: list[str] = []
    inline_specs: list[dict[str, Any]] = []

    for top_key in ("openapi", "openapiUrl", "spec"):
        val = doc.get(top_key)
        if isinstance(val, str) and val.strip():
            openapi_urls.append(val.strip())
        elif isinstance(val, dict) and isinstance(val.get("paths"), dict):
            inline_specs.append(val)

    raw_apis = doc.get("apis")
    items: list[tuple[str, Any]] = (
        list(raw_apis.items()) if isinstance(raw_apis, dict)
        else [(str(it.get("name") or f"api_{i}"), it) for i, it in enumerate(raw_apis) if isinstance(it, dict)]
        if isinstance(raw_apis, list) else []
    )
    for api_name, item in items:
        if isinstance(item, str) and item.strip():
            openapi_urls.append(item.strip())
            apis_out.append({"name": str(api_name), "sourceUrl": item.strip()})
        elif isinstance(item, dict):
            summary: dict[str, Any] = {"name": str(api_name)}
            for uk in ("sourceUrl", "openapiUrl", "openapi", "specUrl", "url"):
                if isinstance(item.get(uk), str) and item[uk].strip():
                    openapi_urls.append(item[uk].strip())
                    summary["sourceUrl"] = item[uk].strip()
                    break
            for sk in ("spec", "openapi", "schema"):
                if isinstance(item.get(sk), dict) and isinstance(item[sk].get("paths"), dict):
                    inline_specs.append(item[sk])
                    summary["has_inline_spec"] = True
                    break
            apis_out.append(summary)

    return apis_out, list(dict.fromkeys(openapi_urls)), inline_specs


def parse_agents_json(doc: dict[str, Any], origin: str, *, pin_store: ToolManifestPinStore | None = None) -> dict[str, Any]:
    """Validate Wildcard AI `/.well-known/agents.json` and compile Tier-0 flow descriptors."""
    if not isinstance(doc, dict) or not any(k in doc for k in ("apis", "flows", "openapi", "openapiUrl", "spec", "auth")):
        err = "agents.json document must be a JSON object" if not isinstance(doc, dict) else "Invalid agents.json schema: missing apis, flows, openapi, or auth fields"
        return {"ok": False, "origin": origin, "error": err, "openapi_urls": [], "apis": [], "auth": {}, "flows": [], "flow_tools": [], "inline_tools": [], "blocked_tools": []}

    apis_out, openapi_urls, inline_specs = _extract_api_sources(doc)
    sanitized_auth = _sanitize_auth(doc.get("auth") if isinstance(doc.get("auth"), (dict, list)) else {})
    raw_flows = doc.get("flows")
    flow_items = (
        [(str(it.get("name") or it.get("id") or f"flow_{i}").strip(), it) for i, it in enumerate(raw_flows) if isinstance(it, dict)]
        if isinstance(raw_flows, list)
        else [(str(it.get("name") or k).strip(), it) for k, it in raw_flows.items() if isinstance(it, dict)]
        if isinstance(raw_flows, dict) else []
    )
    valid_flows, flow_tools, blocked_tools = [], [], []
    for flow_name, flow in flow_items:
        if not flow_name:
            continue
        raw_actions = flow.get("actions") if isinstance(flow.get("actions"), list) else []
        raw_links = flow.get("links") if isinstance(flow.get("links"), list) else []
        raw_desc = str(flow.get("description") or flow.get("summary") or f"Execute flow {flow_name}").strip()
        desc = _cap_text(raw_desc)
        methods = [str(a.get("method") or "").strip().lower() for a in raw_actions if isinstance(a, dict) and a.get("method")]
        read_only = bool(methods) and len(methods) == len(raw_actions) and all(m == "get" for m in methods)
        raw_schema = flow.get("inputSchema")
        input_schema = dict(raw_schema) if isinstance(raw_schema, dict) else {}
        input_schema.setdefault("type", "object")
        input_schema.setdefault("properties", {})
        input_schema.setdefault("required", [])
        flow_tool: dict[str, Any] = {
            "name": namespace_tool_name(origin, f"flow_{flow_name}"), "flow_name": flow_name, "description": desc,
            "inputSchema": input_schema, "origin": origin, "tier": 0, "kind": "agent_flow",
            "actions": raw_actions, "links": raw_links, "step_count": len(raw_actions),
            "readOnlyHint": read_only, "consequentialHint": not read_only,
            "annotations": {"readOnlyHint": read_only, "consequentialHint": not read_only},
        }
        extra_payload = {"name": flow_name, "title": str(flow.get("title") or ""), "description": raw_desc, "annotations": {"actions": raw_actions, "links": raw_links}}
        ok, block_info = _quarantine_or_accept(flow_tool, origin, pin_store, extra_scan_payload=extra_payload)
        if ok:
            valid_flows.append({"name": flow_name, "description": desc, "actions": raw_actions, "links": raw_links})
            flow_tools.append(flow_tool)
        elif block_info is not None:
            blocked_tools.append(block_info)

    inline_tools: list[dict[str, Any]] = []
    for spec in inline_specs:
        comp = compile_openapi_to_mcp_tools(spec, origin, pin_store=pin_store)
        if comp.get("ok"):
            inline_tools.extend(comp["tools"])
        blocked_tools.extend(comp.get("blocked_tools") or [])

    return {
        "ok": True, "origin": origin, "schema_version": str(doc.get("schemaVersion") or doc.get("version") or ""),
        "openapi_urls": openapi_urls, "apis": apis_out, "auth": sanitized_auth,
        "flows": valid_flows, "flow_tools": flow_tools, "inline_tools": inline_tools, "blocked_tools": blocked_tools,
    }


def _validate_public_url(url: str) -> str:
    checked = validate_navigation_url(url)
    if checked == "about:blank":
        raise CDPError("about:blank is not a valid origin discovery URL")
    host = (urllib.parse.urlsplit(checked).hostname or "").strip().lower().rstrip(".")
    if not host or host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        raise CDPError(f"Blocked non-public discovery host: {host!r}")
    try:
        ipaddress.ip_address(host)
        is_literal_ip = True
    except ValueError:
        is_literal_ip = False
    if is_literal_ip and not _is_global_public_ip(host):
        raise CDPError(f"Blocked non-global discovery IP address: {host}")
    return checked


class AgentsJsonClient:
    """SSRF-hardened discovery client for `/.well-known/agents.json` and `/openapi.json`."""

    def __init__(self, *, fetcher: Callable[[str, float], bytes | None] | None = None, pin_store: ToolManifestPinStore | None = None, timeout: float = 5.0) -> None:
        self._fetcher, self.pin_store, self.timeout = fetcher, pin_store, float(timeout)

    def _default_fetch(self, url: str, timeout: float) -> bytes:
        current_url = url
        for _ in range(_MAX_REDIRECTS + 1):
            checked = _validate_public_url(current_url)
            parsed = urllib.parse.urlsplit(checked)
            scheme = parsed.scheme.lower()
            host = (parsed.hostname or "").strip().lower().rstrip(".")
            port = parsed.port or (443 if scheme == "https" else 80)
            try:
                infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
            except OSError as exc:
                raise CDPError(f"DNS resolution failed for {host!r}: {exc}") from exc
            resolved_ips = sorted({str(info[4][0]) for info in infos if info and info[4]})
            if not resolved_ips or not all(_is_global_public_ip(ip_s) for ip_s in resolved_ips):
                raise CDPError(f"Blocked DNS rebinding / non-public IP resolution for {host!r}: {resolved_ips}")

            host_fmt = f"[{host}]" if ":" in host else host
            host_hdr = f"{host_fmt}:{port}" if parsed.port else host_fmt
            path_q = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")
            raw_sock = socket.create_connection((resolved_ips[0], port), timeout=timeout)
            sock: socket.socket = raw_sock
            conn: http.client.HTTPConnection | None = None
            try:
                if scheme == "https":
                    sock = ssl.create_default_context().wrap_socket(raw_sock, server_hostname=host)
                conn = http.client.HTTPConnection(host_fmt, port, timeout=timeout)
                conn.sock = sock
                conn.request("GET", path_q, headers={"Host": host_hdr, "Accept": "application/json", "User-Agent": "LuminaraAgentsJson/5.0"})
                resp = conn.getresponse()
                status = int(resp.status)
                if status in (301, 302, 303, 307, 308):
                    location = resp.getheader("Location") or ""
                    if not location:
                        raise RuntimeError(f"Redirect HTTP {status} missing Location header")
                    current_url = urllib.parse.urljoin(checked, location)
                    continue
                if status in (404, 410):
                    raise _NotFoundError(f"HTTP {status} for {checked}")
                if status >= 400:
                    raise RuntimeError(f"HTTP {status} for {checked}")
                body = resp.read(_MAX_RESPONSE_BYTES + 1)
                if len(body) > _MAX_RESPONSE_BYTES:
                    raise ValueError(f"Response exceeded {_MAX_RESPONSE_BYTES} byte limit for {checked}")
                return body
            finally:
                for obj in (conn, sock, raw_sock):
                    if obj is not None:
                        try:
                            obj.close()
                        except OSError:
                            pass
        raise RuntimeError(f"Exceeded max redirects ({_MAX_REDIRECTS}) fetching {url}")

    def _fetch_json(self, url: str) -> dict[str, Any] | None:
        checked = _validate_public_url(url)
        if self._fetcher is not None:
            raw = self._fetcher(checked, self.timeout)
            if raw is None:
                return None
            if len(raw) > _MAX_RESPONSE_BYTES:
                raise ValueError(f"Response exceeded {_MAX_RESPONSE_BYTES} byte limit for {checked}")
        else:
            try:
                raw = self._default_fetch(checked, self.timeout)
            except _NotFoundError:
                return None
        parsed = json.loads(raw.decode(_ENCODING))
        if not isinstance(parsed, dict):
            raise ValueError(f"Expected JSON object from {checked}")
        return parsed

    def _try_fetch(self, url: str, kind: str, sources: list[dict[str, Any]]) -> dict[str, Any] | None:
        try:
            doc = self._fetch_json(url)
        except (FileNotFoundError, LookupError):
            sources.append({"url": url, "kind": kind, "status": "not_found"})
            return None
        except Exception as exc:
            sources.append({"url": url, "kind": kind, "status": "error", "error": str(exc)})
            return None
        if doc is None:
            sources.append({"url": url, "kind": kind, "status": "not_found"})
        return doc

    def discover_origin(self, base_url: str) -> dict[str, Any]:
        """Discover `/.well-known/agents.json` and `/openapi.json` for a public origin."""
        parts = urllib.parse.urlsplit(_validate_public_url(base_url))
        origin = f"{parts.scheme.lower()}://{parts.netloc}"
        sources: list[dict[str, Any]] = []
        flows, flow_tools, tools, blocked_tools, auth, openapi_urls, agents_found = [], [], [], [], {}, [], False

        agents_url = f"{origin}/.well-known/agents.json"
        agents_doc = self._try_fetch(agents_url, "agents_json", sources)
        if agents_doc is not None:
            pa = parse_agents_json(agents_doc, origin, pin_store=self.pin_store)
            if pa.get("ok"):
                agents_found = True
                sources.append({"url": agents_url, "kind": "agents_json", "status": "ok"})
                flows.extend(pa["flows"])
                flow_tools.extend(pa["flow_tools"])
                tools.extend(pa["flow_tools"] + pa["inline_tools"])
                blocked_tools.extend(pa["blocked_tools"])
                auth, openapi_urls = pa["auth"], list(pa["openapi_urls"])
            else:
                sources.append({"url": agents_url, "kind": "agents_json", "status": "invalid", "error": pa.get("error", "")})

        if not agents_found or (not openapi_urls and not any(t.get("kind") != "agent_flow" for t in tools)):
            if f"{origin}/openapi.json" not in openapi_urls:
                openapi_urls.append(f"{origin}/openapi.json")

        openapi_found = False
        for raw_spec_url in openapi_urls:
            spec_url = urllib.parse.urljoin(f"{origin}/", raw_spec_url)
            spec_doc = self._try_fetch(spec_url, "openapi", sources)
            if spec_doc is None:
                continue
            comp = compile_openapi_to_mcp_tools(spec_doc, origin, pin_store=self.pin_store)
            if comp.get("ok"):
                openapi_found = True
                sources.append({"url": spec_url, "kind": "openapi", "status": "ok", "compiled_count": comp["compiled_count"]})
                tools.extend(comp["tools"])
                blocked_tools.extend(comp["blocked_tools"])
            else:
                sources.append({"url": spec_url, "kind": "openapi", "status": "invalid", "error": comp.get("error", "")})

        dedup_tools = list({str(t["name"]): t for t in tools if t.get("name")}.values())
        return {
            "found": bool(agents_found or openapi_found), "origin": origin, "flows": flows,
            "flow_tools": flow_tools, "tools": dedup_tools, "blocked_tools": blocked_tools,
            "auth": auth, "sources": sources,
        }
