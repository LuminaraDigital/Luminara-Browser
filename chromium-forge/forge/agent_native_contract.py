"""Wire schemas shared by agent-native discovery and request validation."""

from __future__ import annotations

import re


def _obj(properties, **keywords):
    return {"type": "object", "properties": properties, **keywords}


_TEXT = {"type": "string"}
_NONEMPTY = {"type": "string", "pattern": r"\S"}
_BOOLEAN = {"type": "boolean"}
_TARGET = {"target_id": {"type": ["string", "null"]}}
_ROWS = {"type": "array", "items": {"type": "object"}}
_URLS = {"type": "array", "items": _NONEMPTY, "minItems": 1}
RECIPE_OPTIONS = {"recipe": {"type": "object"}, "recipe_id": {"type": "string", "pattern": "^recipe_[a-f0-9]{64}$"},
                  "save_recipe": _BOOLEAN}
REPAIR_OPTIONS = {"mode": {"enum": ["repair", "cancel_repair"]}, "schema": {"type": "object"},
                  "evidence": _ROWS, "max_tokens": {"type": "integer", "minimum": 0, "maximum": 8192},
                  "cancel_id": {"type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$"}}
REPAIR_VARIANTS = [
    {"required": ["mode", "schema", "evidence"], "properties": {"mode": {"const": "repair"}}},
    {"required": ["mode", "cancel_id"], "properties": {"mode": {"const": "cancel_repair"}}},
]
BATCH_OPTIONS = {"mode": {"enum": ["start", "progress", "cancel", "resume"]},
                 "job_id": _NONEMPTY, "job_token": _NONEMPTY, "cursor": {"type": "integer", "minimum": 0, "maximum": 100},
                 "limit": {"type": "integer", "minimum": 1, "maximum": 100}, "recipe": {"type": "object"}}
_HAS_SCHEMA = {"required": ["schema"], "properties": {"schema": {"type": "object"}}}
EXTRACT_RULES = [
    {"not": {"required": ["recipe", "recipe_id"]}},
    {"if": _HAS_SCHEMA, "then": {"not": {"anyOf": [{"required": ["recipe"]}, {"required": ["recipe_id"]}]}}},
    {"if": {"required": ["save_recipe"], "properties": {"save_recipe": {"const": True}}}, "then": _HAS_SCHEMA},
    {"if": {"required": ["urls"]}, "then": {"properties": {"save_recipe": {"const": False}},
                                            "not": {"anyOf": [{"required": ["recipe"]}, {"required": ["recipe_id"]}]}}},
]
_GOAL_OPTIONS = {
    "start_url": _TEXT, "max_steps": {"type": "integer", "minimum": 1, "maximum": 15},
    "show_badges": _BOOLEAN,
}
_EXTRACT_OPTIONS = {
    "format": {"enum": ["json", "csv", "md", "markdown", "txt"]},
    "concurrency": {"type": "integer", "minimum": 1, "maximum": 10},
    "urls": _URLS, "workspace_id": _TEXT,
}
ACTIONS = ("click", "type", "select", "navigate", "scroll", "clear_hud")


def _request(properties, **constraints):
    return _obj({"agent_id": _NONEMPTY, **properties}, additionalProperties=False, **constraints)


_BATCH_URLS = {**_URLS, "maxItems": 1000, "items": {**_NONEMPTY, "maxLength": 4096},
               "description": "Up to 100 distinct normalized HTTP(S) sources; each URL is limited to 4096 UTF-8 bytes."}
BATCH_VARIANTS = [
    _request({"mode": {"const": "start"}, "urls": _BATCH_URLS,
              "concurrency": {"type": "integer", "minimum": 1, "maximum": 8}, "recipe": BATCH_OPTIONS["recipe"]},
             required=["mode", "urls"]),
    _request({"mode": {"enum": ["progress", "cancel", "resume"]},
              **{k: BATCH_OPTIONS[k] for k in ("job_id", "job_token", "cursor", "limit")}},
             required=["mode", "job_id", "job_token"]),
]
_SYNC_SCRAPE = _request({**_EXTRACT_OPTIONS, "url": _NONEMPTY}, oneOf=[{"required": ["url"]}, {"required": ["urls"]}])


REQUESTS = {
    "connect": _request({}),
    "observe": _request({**_TARGET, "query": _TEXT, "instruction": _TEXT, "interactive_only": _BOOLEAN}),
    "act": _request({
        **_TARGET, **_GOAL_OPTIONS, "instruction": _TEXT,
        "action": {"enum": ["", *ACTIONS]}, "ref": {"type": "string", "pattern": "^e[1-9][0-9]*$"},
        "selector": _NONEMPTY, "index": {"type": "integer", "minimum": 1},
        "frame_id": _TEXT, "url": _NONEMPTY, "text": _TEXT, "press_enter": _BOOLEAN,
    }, anyOf=[{"required": ["action"], "properties": {"action": {"enum": list(ACTIONS)}}},
              {"required": ["instruction"], "properties": {"instruction": _NONEMPTY}}]),
    "extract": _request({**_TARGET, **_EXTRACT_OPTIONS, **RECIPE_OPTIONS, "schema": {"type": ["object", "null"]}},
                        allOf=EXTRACT_RULES),
    "scrape": _request({**_EXTRACT_OPTIONS, **BATCH_OPTIONS, "url": _NONEMPTY},
                       oneOf=[_SYNC_SCRAPE, *BATCH_VARIANTS]),
    "assist": _request({**_TARGET, **_GOAL_OPTIONS, **REPAIR_OPTIONS, "goal": _NONEMPTY},
                       oneOf=[{"required": ["goal"], "not": {"required": ["mode"]}},
                              {"required": ["mode", "schema", "evidence", "target_id"],
                               "properties": {"mode": {"const": "repair"}, "target_id": _NONEMPTY}},
                              REPAIR_VARIANTS[1]]),
}

_GOAL_DATA = {"status": _TEXT, "run_id": _TEXT, "target_id": _TEXT, "receipt": {"type": "object"}}
_BULK_DATA = {"job_id": _TEXT, "job_token": _TEXT, "status": _TEXT, "items": _ROWS, "rows": _ROWS,
              **{k: {"type": "integer"} for k in ("row_count", "cursor", "next_cursor", "total", "completed", "failed")}}
_TABS = {"type": "array", "items": _obj({"target_id": _TEXT, "title": _TEXT, "url": _TEXT}, required=["target_id"])}
RESPONSE_DATA = {
    "connect": {"browser": _obj({"cdp_connected": _BOOLEAN, "tabs": _TABS}), "capabilities": {"type": "object"}},
    "observe": {"target_id": _TEXT, "outline": _TEXT, "hits": _TEXT, "hit_count": {"type": "integer"}},
    "act": {**_GOAL_DATA, "result": {"type": "object"}, "navigation": {"type": "object"}, "lines": _TEXT},
    "extract": {**_BULK_DATA, "target_id": _TEXT, "extracted": _obj({"rows": _ROWS}), "formatted": _TEXT},
    "scrape": _BULK_DATA,
    "assist": {**_GOAL_DATA, "repair": {"type": "object"}, "cancelled": _BOOLEAN,
               "parent_receipt_id": _TEXT, "child_receipt_id": _TEXT},
}
NEXT_ACTION = {
    "completed": "Use the returned data.",
    "disconnected": "Connect the browser host and call connect again.",
    "stale_ref": "Observe the target again and use a current ref.",
    "paused": "Wait for the human handoff before resuming.",
    "blocked": "Check the active tab lease or approval inbox before continuing.",
    "failed": "Inspect the operation details and failed source outcomes.",
    "invalid_request": "Correct the request using the operation's OpenAPI schema.",
}


def validate_request(operation, body, schema=None):
    """Validate the simple field types in REQUESTS before dispatching side effects."""
    schema = REQUESTS[operation] if schema is None else schema
    if operation == "scrape":
        mode = body.get("mode")
        if mode is None:
            if "mode" in schema.get("required", []) or ("url" in body) == ("urls" in body):
                raise ValueError("Choose batch mode or supply exactly one synchronous source field")
            schema = _SYNC_SCRAPE
        else:
            schema = BATCH_VARIANTS[0] if mode == "start" else BATCH_VARIANTS[1]
    fields = schema["properties"]
    unknown = body.keys() - fields.keys()
    if unknown:
        raise ValueError(f"Unknown field for {operation}: {min(unknown)}")
    for key in schema.get("required", []):
        if key not in body:
            raise ValueError(f"Missing required field: {key}")
    for key, value in body.items():
        rule = fields[key]
        types = rule.get("type", [])
        if types and isinstance(types, str):
            types = [types]
        json_type = {bool: "boolean", int: "integer", str: "string", list: "array",
                     dict: "object", type(None): "null"}.get(type(value))
        if types and json_type not in types:
            raise ValueError(f"{key} must be {' or '.join(types)}")
        if "enum" in rule and value not in rule["enum"]:
            if key == "action":
                raise ValueError("Unsupported external-agent action")
            raise ValueError(f"Unsupported value for {key}")
        if "const" in rule and value != rule["const"]:
            raise ValueError(f"Unsupported value for {key}")
        if "pattern" in rule and not re.search(rule["pattern"], value):
            raise ValueError(f"Invalid value for {key}")
        if ("minimum" in rule and value < rule["minimum"]) or ("maximum" in rule and value > rule["maximum"]):
            raise ValueError(f"{key} is outside its supported range")
        if key == "urls" and (not value or any(not isinstance(v, str) or not v.strip() for v in value)):
            raise ValueError("urls must contain one or more non-empty strings")
        if key == "urls" and "maxItems" in rule and (len(value) > rule["maxItems"] or
                any(len(v.encode("utf-8")) > 4096 for v in value)):
            raise ValueError("Batch source list or URL exceeds its input limit")
    if operation == "act" and not body.get("action") and not body.get("instruction", "").strip():
        raise ValueError("act needs an action or instruction")
    if operation == "extract":
        if sum(k in body and body[k] is not None for k in ("recipe", "recipe_id", "schema")) > 1:
            raise ValueError("Choose recipe, recipe_id or schema")
        if body.get("save_recipe") and body.get("schema") is None:
            raise ValueError("Teaching an extraction recipe requires a schema")
        if "urls" in body and (body.get("save_recipe") or "recipe" in body or "recipe_id" in body):
            raise ValueError("Teach or replay on a selected document")
    if operation == "assist":
        mode = body.get("mode")
        if mode is None and ("goal" not in body or body.keys() & REPAIR_OPTIONS.keys()):
            raise ValueError("Supply a goal or choose repair mode")
        if mode is not None and body.keys() & {"goal", "start_url", "show_badges"}:
            raise ValueError("Repair accepts read-only extraction options")
        if mode == "repair" and ("schema" not in body or "evidence" not in body or len(body["evidence"]) > 100 or
                                 not all(isinstance(e, dict) for e in body["evidence"])):
            raise ValueError("Repair requires a schema and up to 100 field errors")
        if mode == "cancel_repair" and ("cancel_id" not in body or body.keys() - {"mode", "cancel_id", "agent_id", "target_id"}):
            raise ValueError("Cancel using the repair's cancel_id")


def operation_spec(operation, request_schema):
    envelope = _obj({
        "ok": _BOOLEAN, "operation": {"const": operation}, "outcome": {"enum": list(NEXT_ACTION)},
        "next_action": _TEXT, "data": _obj(RESPONSE_DATA[operation]), "agent_id": _TEXT,
        **({"structured_data": _ROWS, "schema_validation": {"type": "object"},
            "recipe": {"type": "object"}, "recipe_id": _TEXT} if operation in {"extract", "assist"} else {}),
    }, required=["ok", "operation", "outcome", "data"])
    error = _obj({"error": _TEXT, "outcome": {"enum": list(NEXT_ACTION)}, "next_action": _TEXT}, required=["error"])
    def json_body(schema):
        return {"application/json": {"schema": schema}}

    return {"post": {
        "operationId": operation,
        "requestBody": {"required": True, "content": json_body(request_schema)},
        "responses": {
            "200": {"description": "Operation result, including incomplete jobs", "content": json_body(envelope)},
            **{str(code): {"description": reason, "content": json_body(error)} for code, reason in (
                (400, "Invalid request"), (401, "Authentication required"), (403, "Permission denied"),
                (409, "Target or ref unavailable"), (415, "JSON required"), (502, "Browser command failed"),
                (503, "Browser disconnected"),
            )},
        },
    }}
