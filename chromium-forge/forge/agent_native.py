"""High-level, agent-native facade over Luminara's MCP/CDP tool surface.

The facade deliberately stays thin: outside agents get a small Stagehand-shaped
API while every operation still travels through ``runtime.dispatch_tool`` and
therefore keeps Luminara's leases, mutation firewall, redaction, sequence guard,
human handoff, and signed receipts.
"""

from __future__ import annotations

import re
from typing import Any

from .agent_native_contract import NEXT_ACTION, REQUESTS, SYNC_SCRAPE, operation_spec, validate_request
from .cdp_client import CDPError, PersonControlError, _INTERNAL_CONTROL_PORTS, validate_navigation_url
from .extraction_recipe import project_rows as _apply_json_schema
from .luminara_security import DEFAULT_REDACTOR
from .read_extraction import prepare_repair, project_extraction, project_sources

AGENT_NATIVE_API_VERSION = "2026-12-09"
AGENT_NATIVE_OPERATIONS = ("connect", "observe", "act", "extract", "scrape", "assist")


def _require_text(body: dict[str, Any], key: str) -> str:
    value = body.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{key!r} must be a non-empty string")
    return value.strip()


def _args(body: dict[str, Any]) -> dict[str, Any]:
    out = dict(body)
    out["agent_id"] = str(body.get("agent_id") or "external-agent").strip() or "external-agent"
    return out


def _envelope(operation: str, data: dict[str, Any], **extra: Any) -> dict[str, Any]:
    statuses = {item.get("status") for item in data.get("items", [])}
    statuses.add(data.get("status"))
    if data.get("browser", {}).get("cdp_connected") is False:
        outcome = "disconnected"
    elif data.get("blocked") or "PAUSED_SEQUENCE_BLOCK" in statuses:
        outcome = "blocked"
    elif "PAUSED_HUMAN_HANDOFF" in statuses:
        outcome = "paused"
    elif (statuses - {None, "COMPLETED"} or data.get("ok") is False or
          (data.get("result") or {}).get("ok") is False or extra.get("schema_validation", {}).get("valid") is False):
        outcome = "failed"
    else:
        outcome = "completed"
    return {
        "ok": outcome == "completed",
        "outcome": outcome,
        "next_action": NEXT_ACTION[outcome],
        "api": "luminara-agent-native",
        "api_version": AGENT_NATIVE_API_VERSION,
        "operation": operation,
        "data": data,
        **extra,
    }


def build_agent_native_capabilities(host: str, port: int, cdp_port: int = 9229) -> dict[str, Any]:
    base = f"http://{host}:{port}/api/agent/v1"
    return {
        "name": "Luminara Agent-Native Browser API",
        "version": AGENT_NATIVE_API_VERSION,
        "base_url": base,
        "operations": {name: f"{base}/{name}" for name in AGENT_NATIVE_OPERATIONS},
        "openapi": f"http://{host}:{port}/api/agent/openapi.json",
        "mcp": f"http://{host}:{port}/api/agent/mcp",
        "cdp": f"http://127.0.0.1:{cdp_port}",
        "interface_patterns": {
            "stagehand": ["observe", "act", "extract"],
            "scrapegraph": ["scrape", "extract"],
            "browser_use": ["cdp", "assist", "mcp"],
        },
        "co_browsing": {
            "agent_identity_field": "agent_id",
            "stable_element_refs": True,
            "human_preemption": True,
            "human_handoff_state": "PAUSED_HUMAN_HANDOFF",
            "signed_receipts": True,
        },
    }


def build_agent_native_openapi(host: str, port: int, *, schemas=None, bearer_required: bool = True) -> dict[str, Any]:
    fields = REQUESTS if schemas is None else schemas
    if schemas is None and not bearer_required:
        fields = {**fields, "scrape": SYNC_SCRAPE}
    paths = {f"/api/agent/v1/{op}": operation_spec(op, schema) for op, schema in fields.items()}
    return {
        "openapi": "3.1.0",
        "info": {"title": "Luminara Agent-Native Browser API", "version": AGENT_NATIVE_API_VERSION},
        "servers": [{"url": f"http://{host}:{port}"}],
        "components": {"securitySchemes": {"bearerAuth": {"type": "http", "scheme": "bearer"}}},
        "security": [{"bearerAuth": []}] if bearer_required else [],
        "paths": paths,
    }


def dispatch_agent_native(runtime: Any, operation: str, body: dict[str, Any], *,
                          cancelled=None, allow_model=True) -> dict[str, Any]:
    """Translate a high-level outside-agent operation into guarded MCP tools."""
    op = operation.strip().lower()
    if op not in REQUESTS:
        raise ValueError("Unknown agent-native operation")
    validate_request(op, body)
    urls = [*body.get("urls", []), body.get("url"), body.get("start_url")]
    for url in filter(None, urls):
        try:
            validate_navigation_url(url, blocked_ports=_INTERNAL_CONTROL_PORTS | {
                runtime.cdp.port, getattr(runtime, "server_port", 8796),
            })
        except (CDPError, ValueError) as exc:
            raise ValueError(f"Invalid navigation URL: {exc}") from exc
    args = _args(body)

    if op == "connect":
        status = {
            "browser": runtime.dispatch_tool("browser_list_tabs", {"agent_id": args["agent_id"]}),
            "capabilities": build_agent_native_capabilities(
                "127.0.0.1",
                int(getattr(runtime, "server_port", 8796)),
                int(getattr(runtime.cdp, "port", 9229)),
            ),
        }
        return _envelope(op, status, agent_id=args["agent_id"])

    if op == "observe":
        query = str(body.get("query") or body.get("instruction") or "").strip()
        tool_args = {
            "action": "grep" if query else "snapshot",
            "target_id": body.get("target_id"),
            "interactive_only": bool(body.get("interactive_only", False)),
            "agent_id": args["agent_id"],
        }
        if query:
            tool_args["pattern"] = re.escape(query)
        result = runtime.dispatch_tool("browser_outline", tool_args)
        return _envelope(op, result, agent_id=args["agent_id"], hint="Use returned [ref=eN] handles with act")

    if op == "act":
        instruction = str(body.get("instruction") or "").strip()
        if instruction:
            result = runtime.dispatch_tool(
                "browser_run_goal",
                {
                    "goal": instruction,
                    "target_id": body.get("target_id"),
                    "start_url": body.get("start_url"),
                    "max_steps": int(body.get("max_steps") or 8),
                    "show_badges": bool(body.get("show_badges", False)),
                    "agent_id": args["agent_id"],
                },
            )
        else:
            action = _require_text(body, "action").lower()
            if action not in {"click", "type", "select", "scroll", "navigate", "clear_hud"}:
                raise ValueError("Unsupported external-agent action")
            if body.get("ref") and action in ("click", "type"):
                result = runtime.dispatch_tool(
                    "browser_outline",
                    {
                        "action": action,
                        "target_id": body.get("target_id"),
                        "ref": body.get("ref"),
                        "text": str(body.get("text") or ""),
                        "press_enter": bool(body.get("press_enter", False)),
                        "agent_id": args["agent_id"],
                    },
                )
            else:
                result = runtime.dispatch_tool("browser_act", args)
        return _envelope(op, result, agent_id=args["agent_id"])

    if op == "extract":
        schema = body.get("schema")
        if schema is not None:
            _apply_json_schema([], schema)
        urls = body.get("urls")
        if isinstance(urls, list):
            result = runtime.dispatch_tool(
                "browser_bulk_extract",
                {
                    "urls": urls,
                    "concurrency": int(body.get("concurrency") or 4),
                    "format": str(body.get("format") or "json"),
                    "workspace_id": body.get("workspace_id"),
                    "agent_id": args["agent_id"],
                },
            )
            rows = result.get("rows") or []
        else:
            result = runtime.dispatch_tool(
                "browser_extract_structured",
                {
                    "target_id": body.get("target_id"),
                    "format": str(body.get("format") or "json"),
                    "workspace_id": body.get("workspace_id"),
                    "agent_id": args["agent_id"],
                },
            )
            extracted = result.get("extracted") or {}
            rows = extracted.get("rows") or []
        source = "" if isinstance(urls, list) else str(extracted.get("url") or result.get("url") or "")
        if result.get("blocked"):
            extra = {}
        elif isinstance(urls, list) and schema is not None and "items" in result:
            extra = project_sources(result["items"], body)
        else:
            extra = project_extraction(rows, source, body, getattr(runtime, "playbooks", None),
                                       capture_incomplete=False if isinstance(urls, list) else extracted.get("capture_incomplete", False))
        return _envelope(op, result, agent_id=args["agent_id"], **extra)

    if op == "scrape":
        if "mode" in body:
            if not runtime.passport_token:
                raise PermissionError("Configure a daemon passport before starting durable jobs")
            if body["mode"] in {"start", "resume"} and runtime.sequence_guard.active_daemon_block() is not None:
                raise PermissionError("The operator must clear the active sequence block")
            generation = runtime.batch_takeover
            def process(source, stop):
                if runtime.sequence_refusal("browser_bulk_extract", {"urls": [source], "agent_id": args["agent_id"]}):
                    return {"url": source, "status": "PAUSED_SEQUENCE_BLOCK", "rows": []}
                item = runtime.bulk._process_single_url(source, 0.5, False, stop)
                return runtime.redactor.redact_payload(item)
            job = {k: v for k, v in body.items() if k != "agent_id"}
            data = runtime.batch_jobs.handle(job, owner="operator", process=process,
                                             authorize=lambda: not generation.is_set(), recipe=body.get("recipe"))
            return _batch_envelope(data)
        raw_urls = body.get("urls")
        urls = raw_urls if isinstance(raw_urls, list) else [body.get("url")]
        if not urls or not all(isinstance(url, str) and url.strip() for url in urls):
            raise ValueError("scrape requires 'url' or a non-empty 'urls' array")
        result = runtime.dispatch_tool(
            "browser_bulk_extract",
            {
                "urls": urls,
                "concurrency": int(body.get("concurrency") or min(4, len(urls))),
                "format": str(body.get("format") or "json"),
                "workspace_id": body.get("workspace_id"),
                "agent_id": args["agent_id"],
            },
        )
        return _envelope(op, result, agent_id=args["agent_id"])

    if op == "assist":
        if body.get("mode") == "cancel_repair":
            return _envelope(op, {"cancelled": runtime.repairs.cancel("operator", body["cancel_id"])})
        if body.get("mode") == "repair":
            target = _require_text(body, "target_id")
            if cancelled is None:
                with runtime.repairs.track("operator", body.get("cancel_id"), target) as is_cancelled:
                    return dispatch_agent_native(runtime, op, body, cancelled=is_cancelled, allow_model=allow_model)
            original = runtime.shared_tabs._document(target)
            capture = runtime.dispatch_tool("browser_extract_structured",
                                            {"target_id": target, "agent_id": args["agent_id"], "format": "json"})
            if capture.get("blocked") or capture.get("ok") is False:
                return _envelope(op, capture)
            parent = capture["receipt"]["receipt_id"]
            extracted = capture["extracted"]
            def stopped():
                return cancelled() or runtime.shared_tabs._document(target) != original
            router = runtime.team_hub.llm_config if allow_model else None
            repair = prepare_repair(extracted["rows"], original[1], body, cancelled=stopped, router=router,
                                    capture_incomplete=extracted.get("capture_incomplete", False))
            if runtime.shared_tabs._document(target) != original:
                raise PermissionError("Document changed during repair")
            if cancelled() and repair["status"] != "cancelled":
                repair = {**{key: repair[key] for key in ("provider", "steps", "model_calls", "tokens")},
                          "status": "cancelled", "errors": [{"code": "cancelled"}]}
            child = runtime.ledger.record("luminara-pi", "repair_extraction", target,
                                          {"parent_receipt_id": parent, "provider": repair["provider"],
                                           "steps": repair["steps"], "model_calls": repair["model_calls"]},
                                          status=repair["status"].upper(), summary="Read-only extraction repair")
            data = {"ok": repair["status"] == "repaired", "repair": repair, "target_id": target,
                    "parent_receipt_id": parent, "child_receipt_id": child["receipt_id"]}
            extra = {k: repair[k] for k in ("recipe", "structured_data", "schema_validation") if repair.get(k) is not None}
            return _envelope(op, data, delegated_to="luminara-pi", **extra)
        result = runtime.dispatch_tool(
            "browser_run_goal",
            {
                "goal": _require_text(body, "goal"),
                "target_id": body.get("target_id"),
                "start_url": body.get("start_url"),
                "max_steps": int(body.get("max_steps") or 8),
                "show_badges": bool(body.get("show_badges", False)),
                "agent_id": args["agent_id"],
            },
        )
        return _envelope(op, result, agent_id=args["agent_id"], delegated_to="luminara-agent")

    raise ValueError(f"Unknown agent-native operation: {operation!r}")


def _batch_envelope(data):
    # A status poll succeeds even when the job is running or a source failed.
    result = _envelope("scrape", {})
    result["data"] = data
    if data.get("status") == "RUNNING":
        result["next_action"] = "Poll progress with the job credentials and the last consumed cursor."
    elif data.get("status") in ("PAUSED", "CANCELLED"):
        result["next_action"] = "Read committed results or resume this job with its credentials."
    return result


def native_http_error(exc, runtime=None):
    message = (runtime.redactor if runtime else DEFAULT_REDACTOR).redact_text(str(exc))
    if isinstance(exc, PersonControlError):
        status, outcome = 409, "paused"
    elif isinstance(exc, ValueError) and message.startswith(("Unknown or stale ref ", "No outline for this tab yet")):
        status, outcome = 409, "stale_ref"
    elif isinstance(exc, CDPError):
        if " leased by " in message or message.startswith("Blocked "):
            status, outcome = 409, "blocked"
        elif (runtime and not runtime.cdp.is_alive()) or "unreachable" in message:
            status, outcome = 503, "disconnected"
        else:
            status, outcome = 502, "failed"
    elif isinstance(exc, PermissionError):
        status, outcome = 403, "blocked"
    elif isinstance(exc, (TimeoutError, ConnectionError)):
        status, outcome = 503, "disconnected"
    elif isinstance(exc, RuntimeError):
        status, outcome = 502, "failed"
    else:
        status, outcome = 400, "invalid_request"
    if runtime is None and isinstance(exc, CDPError):
        # Shared clients may see their alias only. A CDP message may embed the real
        # browser target ID, URL, or another operator's lease identity.
        message = {"paused": "A person took control of the shared tab", "blocked": "Shared tab is busy",
                   "disconnected": "Browser connection unavailable", "failed": "Browser command failed"}[outcome]
    return {"error": message, "outcome": outcome, "next_action": NEXT_ACTION[outcome]}, status


__all__ = [
    "AGENT_NATIVE_API_VERSION",
    "AGENT_NATIVE_OPERATIONS",
    "build_agent_native_capabilities",
    "build_agent_native_openapi",
    "dispatch_agent_native",
    "native_http_error",
]
