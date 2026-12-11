"""Luminara v5 Search & Protocol OS MCP Tool Specs & Dispatcher (`forge/agent_tools_v5.py`).

Isolates the 6 frontier v5 capabilities (`discover_tools`, `web_search`, `web_fetch`,
`deep_research`, `verify_claim`, `cognitive_memory`) so `mcp_specs.py` and `agent_server.py`
remain modular and compact (< 750 lines).
"""

from __future__ import annotations

from typing import Any

MCP_TOOLS_V5_SPEC: list[dict[str, Any]] = [
    {
        "name": "discover_tools",
        "description": "Retrieve minimal task-relevant capabilities (MCP tools, skills, WebMCP, OpenAPI ops, playbooks) using BoR adaptive depth and prerequisite DAG completion.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Natural language intent or ID to match capabilities against."},
                "min_k": {"type": "integer", "default": 1},
                "max_k": {"type": "integer", "default": 12},
                "include_prereqs": {"type": "boolean", "default": True},
            },
            "required": ["query"],
        },
    },
    {
        "name": "web_search",
        "description": "Zero-API-key multi-source web discovery (vertical APIs, open tabs, local FTS5 workspace, CDP SERP) with pooled highlights and signed citations.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "num_results": {"type": "integer", "default": 8},
                "search_type": {"type": "string", "enum": ["lite", "auto", "deep", "deep-reasoning"], "default": "auto"},
                "include_domains": {"type": "array", "items": {"type": "string"}},
                "exclude_domains": {"type": "array", "items": {"type": "string"}},
                "max_age_hours": {"type": "number"},
                "snapshot_as_of": {"type": "string"},
                "agent_id": {"type": "string", "default": "mcp-agent"},
            },
            "required": ["query"],
        },
    },
    {
        "name": "web_fetch",
        "description": "Escalating 6-tier fetch (cache/snapshot -> WebMCP -> agents.json/OpenAPI -> fast HTTP -> CDP -> Wayback) returning sanitized structured text and highlights.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string"},
                "urls": {"type": "array", "items": {"type": "string"}},
                "mode": {"type": "string", "enum": ["auto", "fast_http", "cdp", "webmcp"], "default": "auto"},
                "max_age_hours": {"type": "number"},
                "snapshot_as_of": {"type": "string"},
                "agent_id": {"type": "string", "default": "mcp-agent"},
            },
        },
    },
    {
        "name": "deep_research",
        "description": "Run multi-step DAG/parallel research using local SLM workers, pooled highlights judge, BRIDGE conflict verification, and typed decisions.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "topic": {"type": "string"},
                "mode": {"type": "string", "enum": ["speed", "balanced", "quality"], "default": "balanced"},
                "max_steps": {"type": "integer", "default": 6},
                "decisions": {"type": "object"},
                "agent_id": {"type": "string", "default": "mcp-agent"},
            },
            "required": ["topic"],
        },
    },
    {
        "name": "verify_claim",
        "description": "Fact-check a statement against multiple fetched sources with domain-trust scoring, conflict detection, and LUM-SIG-V2 signed citations.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "claim": {"type": "string"},
                "num_sources": {"type": "integer", "default": 5},
                "agent_id": {"type": "string", "default": "mcp-agent"},
            },
            "required": ["claim"],
        },
    },
    {
        "name": "cognitive_memory",
        "description": "Store, temporally query (as_of_ms), consolidate, decay, or clean episodic and semantic workspace memory.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["store_snippet", "recall", "clean_memory", "summarize_trace"], "default": "recall"},
                "workspace_id": {"type": "string", "default": "default"},
                "query": {"type": "string"},
                "content": {"type": "string"},
                "subject": {"type": "string"},
                "predicate": {"type": "string"},
                "as_of_ms": {"type": "integer"},
                "agent_id": {"type": "string", "default": "mcp-agent"},
            },
            "required": ["action"],
        },
    },
]


def _clamp_int(val: Any, default: int, lo: int, hi: int) -> int:
    try:
        parsed = int(val if val is not None else default)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, parsed))


def dispatch_v5_tool(runtime: Any, name: str, args: dict[str, Any], agent_id: str) -> dict[str, Any] | None:
    """Dispatch Phase 2-5 v5 frontier tools; delegates to engine modules when mounted on runtime."""
    if name == "discover_tools":
        query = str(args.get("query") or "").strip()
        if not query:
            raise ValueError("discover_tools requires a non-empty 'query'")
        gateway = getattr(runtime, "mcp_gateway", None)
        if gateway is None:
            raise RuntimeError("MCPGateway is not initialized on runtime")
        min_k = _clamp_int(args.get("min_k"), 1, 1, 12)
        max_k = _clamp_int(args.get("max_k"), 12, min_k, 25)
        include_prereqs = bool(args.get("include_prereqs", True))
        return {"ok": True, **gateway.discovery.discover(query, min_k=min_k, max_k=max_k, include_prereqs=include_prereqs)}

    if name == "web_search":
        query = str(args.get("query") or "").strip()
        if not query:
            raise ValueError("web_search requires a non-empty 'query'")
        search_svc = getattr(runtime, "search_service", None)
        if callable(search_svc):
            return search_svc(query, args, agent_id=agent_id)
        local_hits = runtime.knowledge.search_knowledge(query, limit=_clamp_int(args.get("num_results"), 8, 1, 25))
        return {
            "ok": True,
            "query": query,
            "search_type": str(args.get("search_type") or "auto"),
            "results": local_hits,
            "local_only": True,
        }

    if name == "web_fetch":
        fetch_svc = getattr(runtime, "fetch_service", None)
        if callable(fetch_svc):
            return fetch_svc(args, agent_id=agent_id)
        url = str(args.get("url") or "").strip()
        if not url and not (isinstance(args.get("urls"), list) and args["urls"]):
            raise ValueError("web_fetch requires 'url' or non-empty 'urls'")
        return {"ok": False, "status": "FETCH_PIPELINE_UNMOUNTED", "url": url}

    if name == "deep_research":
        topic = str(args.get("topic") or "").strip()
        if not topic:
            raise ValueError("deep_research requires a non-empty 'topic'")
        research_svc = getattr(runtime, "research_service", None)
        if callable(research_svc):
            return research_svc(topic, args, agent_id=agent_id)
        return {"ok": False, "status": "SWARM_RESEARCH_UNMOUNTED", "topic": topic}

    if name == "verify_claim":
        claim = str(args.get("claim") or "").strip()
        if not claim:
            raise ValueError("verify_claim requires a non-empty 'claim'")
        verify_svc = getattr(runtime, "verify_claim_service", None)
        if callable(verify_svc):
            return verify_svc(claim, args, agent_id=agent_id)
        return {"ok": False, "status": "CLAIM_VERIFIER_UNMOUNTED", "claim": claim}

    if name == "cognitive_memory":
        mem = getattr(runtime, "cognitive_memory", None)
        if callable(getattr(mem, "dispatch_action", None)):
            return mem.dispatch_action(args, agent_id=agent_id)
        act = str(args.get("action") or "recall").strip().lower()
        if act == "recall":
            hits = runtime.knowledge.search_knowledge(
                str(args.get("query") or ""),
                workspace_id=args.get("workspace_id"),
                limit=10,
            )
            return {"ok": True, "action": "recall", "hits": hits, "backend": "knowledge_fts"}
        return {"ok": False, "action": act, "status": "COGNITIVE_MEMORY_UNMOUNTED"}

    return None
