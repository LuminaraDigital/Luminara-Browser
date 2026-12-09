"""Read one explicitly shared tab over authenticated loopback REST or MCP."""

from __future__ import annotations

import json
from collections.abc import Callable

from .agent_native import _envelope, build_agent_native_openapi, native_http_error
from .agent_native_contract import BATCH_OPTIONS, BATCH_VARIANTS, RECIPE_OPTIONS, REPAIR_OPTIONS, REPAIR_VARIANTS, REQUESTS, validate_request
from .http_base import LoopbackHTTPServer, LoopbackJSONHandler
from .luminara_security import DEFAULT_REDACTOR
from .mcp_specs import APP_VERSION, MCP_PROTOCOL_VERSION
from .repair_calls import RepairCalls


TOOL_OPERATIONS = {
    "browser_list_tabs": "connect", "browser_outline": "observe",
    "browser_extract_structured": "extract", "browser_act": "act", "browser_repair_extraction": "assist", "browser_batch": "scrape",
}


def create_scoped_server(resolve: Callable, dispatch: Callable, *,
                         operations=("connect", "observe", "extract"), port=0, interactive_observations=False):
    """resolve(token) -> current grant metadata or None; dispatch(token, op, args) -> native envelope."""
    allowed = frozenset(operations)
    repairs = RepairCalls()
    if allowed - set(TOOL_OPERATIONS.values()):
        raise ValueError("Unsupported scoped operation")
    # Use the same restricted schemas for authorization-bound inputs and MCP discovery.
    fields = {"connect": ("agent_id",), "observe": ("agent_id", "target_id", "query", "interactive_only"),
              "extract": ("agent_id", "target_id", "format", "schema", *RECIPE_OPTIONS),
              "assist": ("agent_id", "target_id", "max_steps", *REPAIR_OPTIONS),
              "scrape": ("agent_id", "urls", "concurrency", *BATCH_OPTIONS),
              "act": ("agent_id", "target_id", "action", "ref", "text", "press_enter")}
    schemas = {op: {"type": "object", "additionalProperties": False,
                    "properties": {k: REQUESTS[op]["properties"][k] for k in keys}} for op, keys in fields.items()}
    schemas["act"]["properties"]["action"] = {"enum": ["click", "type"]}
    schemas["act"]["required"] = ["action", "ref"]
    schemas["assist"].update(required=["mode"], oneOf=REPAIR_VARIANTS)
    schemas["scrape"].update(required=["mode"], oneOf=BATCH_VARIANTS)
    for key in ("urls", "concurrency"):
        schemas["scrape"]["properties"][key] = BATCH_VARIANTS[0]["properties"][key]
    schemas["extract"]["allOf"] = REQUESTS["extract"]["allOf"]
    if not interactive_observations:
        schemas["observe"]["properties"]["interactive_only"] = {"type": "boolean", "const": False}

    class Handler(LoopbackJSONHandler):
        allow_extension_origins = False
        bearer_token = "grant-required"  # Activates base handler's auth gate; verification below is dynamic.

        def token(self):
            auth = self.headers.get("Authorization", "")
            return auth[7:] if auth.startswith("Bearer ") else ""

        def _has_valid_bearer(self):
            token = self.token()
            return bool(token and resolve(token) is not None)

        def _matched_cors_origin(self):
            return None  # The intended clients are local processes; no web origin receives credentials.

        def do_GET(self):
            if not self.check_loopback_security():
                return
            grant = resolve(self.token())
            if grant is None:
                self.send_json({"error": "A valid shared-tab grant is required"}, 401)
            elif self.path == "/api/agent/openapi.json":
                operations = allowed.intersection(grant.get("operations", allowed))
                spec = build_agent_native_openapi("127.0.0.1", self.server.server_port,
                                                  schemas={op: schemas[op] for op in sorted(operations)})
                self.send_json(spec)
            else:
                self.send_json({"error": "Unknown endpoint"}, 404)

        def run_operation(self, op, args):
            token = self.token()
            grant = resolve(token)
            if not grant:
                raise PermissionError("Tab grant expired or revoked")
            scoped_ops = allowed.intersection(grant.get("operations", allowed))
            if op not in scoped_ops:
                raise PermissionError("Operation exceeds this tab grant")
            if op == "act" and args.get("instruction") == "":
                args = {k: v for k, v in args.items() if k != "instruction"}
            validate_request(op, args, schemas[op])
            if args.get("target_id") not in (None, grant["target_id"]):
                raise PermissionError("Target is outside this tab grant")
            if op == "connect":
                tab = {k: grant[k] for k in ("target_id", "title", "url")}
                payload = _envelope(op, {"browser": {"tabs": [tab], "connected": True},
                                         "capabilities": {"operations": sorted(scoped_ops)}})
            elif op == "assist" and args["mode"] == "cancel_repair":
                payload = _envelope(op, {"cancelled": repairs.cancel(token, args["cancel_id"])})
            elif op == "assist":
                with repairs.track(token, args.get("cancel_id")) as cancelled:
                    payload = dispatch(token, op, {**args, "target_id": grant["target_id"],
                                                   "_cancelled": lambda: cancelled() or resolve(token) is None})
            elif op == "scrape":
                payload = dispatch(token, op, {**args, "target_id": grant["target_id"],
                                               "_authorized": lambda: resolve(token) is not None})
            else:
                payload = dispatch(token, op, {**args, "target_id": grant["target_id"]})
            result = DEFAULT_REDACTOR.redact_payload(payload)
            current = resolve(token)
            if not current or (grant["document_id"], grant["target_id"]) != (current["document_id"], current["target_id"]):
                raise PermissionError("Shared document changed during request")
            return result

        def rpc_result(self, rpc):
            method, params = rpc.get("method"), rpc.get("params", {})
            if rpc.get("jsonrpc") != "2.0" or not isinstance(method, str) or not isinstance(params, dict):
                raise ValueError("Invalid JSON-RPC request")
            if method.startswith("notifications/") and "id" not in rpc:
                return None
            if method == "initialize":
                return {"protocolVersion": MCP_PROTOCOL_VERSION, "capabilities": {"tools": {}},
                        "serverInfo": {"name": "luminara-shared-tab", "version": APP_VERSION}}
            if method == "ping":
                return {}
            if method == "tools/list":
                metadata = resolve(self.token())
                if metadata is None:
                    raise PermissionError("Tab grant expired or revoked")
                scoped_ops = allowed.intersection(metadata.get("operations", allowed))
                specs = []
                for name, op in TOOL_OPERATIONS.items():
                    if op not in scoped_ops:
                        continue
                    schema = schemas[op]
                    if op == "observe":
                        schema = {**schema, "properties": {**schema["properties"], "action": {"const": "snapshot"}}}
                    specs.append({"name": name, "description": f"{op.capitalize()} the shared tab.",
                                  "inputSchema": schema})
                return {"tools": specs}
            if method != "tools/call":
                raise LookupError("Unknown MCP method")
            name = params.get("name")
            if not isinstance(name, str):
                raise ValueError("Tool name must be a string")
            op = TOOL_OPERATIONS.get(name)
            if not op:
                raise ValueError("Unknown shared tab tool")
            args = params.get("arguments", {})
            if not isinstance(args, dict):
                raise ValueError("Tool arguments must be an object")
            if op == "observe" and args.get("action", "snapshot") == "snapshot":
                args = {k: v for k, v in args.items() if k != "action"}
            try:
                payload = self.run_operation(op, args)
            except (ValueError, PermissionError, TimeoutError, RuntimeError, ConnectionError) as exc:
                error, _ = native_http_error(exc)
                return {"isError": True, "structuredContent": error,
                        "content": [{"type": "text", "text": json.dumps(error, ensure_ascii=False)}]}
            data = payload["data"]["browser"] if op == "connect" else payload["data"]
            output = {**data, **{key: payload[key] for key in
                                ("outcome", "next_action", "structured_data", "schema_validation", "recipe", "recipe_id") if key in payload}}
            return {"isError": not payload.get("ok", False), "structuredContent": output,
                    "content": [{"type": "text", "text": json.dumps(output, ensure_ascii=False)}]}

        def do_POST(self):
            if not self.check_loopback_security(is_post=True):
                return
            mcp = self.path == "/api/agent/mcp"
            req_id = None
            try:
                body = self.read_json_dict()
                if mcp:
                    req_id = body.get("id")
                    result = self.rpc_result(body)
                    if result is None:
                        self.send_response(202)
                        self.end_headers()
                        return
                    self.send_json({"jsonrpc": "2.0", "id": req_id, "result": result})
                elif self.path.startswith("/api/agent/v1/"):
                    self.send_json(self.run_operation(self.path[len("/api/agent/v1/"):], body))
                else:
                    self.send_json({"error": "Unknown endpoint"}, 404)
            except (ValueError, PermissionError, TimeoutError, RuntimeError, ConnectionError, LookupError) as exc:
                error, status = native_http_error(exc)
                if mcp:
                    code = -32601 if isinstance(exc, LookupError) else -32602
                    self.send_json({"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": error["error"], "data": error}})
                else:
                    self.send_json(error, status)

    return LoopbackHTTPServer(("127.0.0.1", port), Handler)
