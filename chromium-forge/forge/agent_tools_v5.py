"""Luminara v5 Search & Protocol OS MCP Tool Specs & Dispatcher (`forge/agent_tools_v5.py`).

Isolates the 6 frontier v5 capabilities (`discover_tools`, `web_search`, `web_fetch`,
`deep_research`, `verify_claim`, `cognitive_memory`) so `mcp_specs.py` and `agent_server.py`
remain modular and compact (< 750 lines).
"""

from __future__ import annotations

import re
import time
from typing import Any

from .cognitive_memory import CognitiveMemoryStore
from .compat_api import SearchMonitorStore
from .perception_refs import fence_untrusted
from .rl_router import FETCH_TIERS, RLRouter
from .search_discovery import SearchCandidate, SearchDiscoveryEngine, canonicalize_url, classify_query
from .search_fetch import EscalatingFetcher, SearchCacheStore
from .search_rank import (
    build_pooled_highlights,
    score_domain_trust,
    scrub_search_text,
    sign_citation_envelope,
    verify_citation_envelope,
)
from .swarm_research import SwarmResearchEngine, build_local_webset, evaluate_typed_decisions, verify_claim_bridge
from .wap_replay import WAPReplayEngine, compile_teach_trace, resolve_wap_step
from .llm_client import luminara_env_config
from .suite_bridge import (
    DEFAULT_LSI_URL,
    DEFAULT_SUITE_URL,
    is_trusted_suite_url,
    lsi_mcp_call,
    lsi_mcp_list_tools,
    suite_mcp_call,
    suite_mcp_list_tools,
    suite_probe_crawl,
)

MCP_RESOURCES_V5_SPEC: list[dict[str, str]] = [
    {"uri": "luminara://memory/stats", "name": "Cognitive Temporal Memory & WAP Replay Stats", "mimeType": "application/json"},
]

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
        "description": "Zero-API-key multi-source web search and discovery across vertical APIs (arXiv, PubMed, GitHub, Wikipedia), open tabs, local FTS5 workspace, and CDP SERP with pooled highlights and signed citations.",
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
                "action": {"type": "string", "enum": ["store_snippet", "recall", "clean_memory", "summarize_trace", "stats"], "default": "recall"},
                "workspace_id": {"type": "string", "default": "default"},
                "query": {"type": "string"},
                "content": {"type": "string"},
                "subject": {"type": "string"},
                "predicate": {"type": "string"},
                "source_url": {"type": "string"},
                "as_of_ms": {"type": "integer"},
                "now_ms": {"type": "integer"},
                "limit": {"type": "integer", "default": 8},
                "reinforce": {"type": "boolean"},
                "min_retention": {"type": "number", "default": 0.15},
                "steps": {"type": "array"},
                "store": {"type": "boolean", "default": True},
                "observed_at_ms": {"type": "integer"},
                "agent_id": {"type": "string", "default": "mcp-agent"},
            },
            "required": ["action"],
        },
    },
    {
        "name": "suite_visibility_check",
        "description": "Run Luminara Suite live visibility probe-crawl (/api/visibility/probe-crawl) for a public URL.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string"},
                "suite_url": {"type": "string", "default": DEFAULT_SUITE_URL},
                "agent_id": {"type": "string", "default": "mcp-agent"},
            },
            "required": ["url"],
        },
    },
    {
        "name": "suite_mcp_invoke",
        "description": "Invoke or list Luminara Suite MCP tools via POST /api/mcp using the operator's saved Suite API key.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tool": {"type": "string"},
                "arguments": {"type": "object"},
                "list_only": {"type": "boolean", "default": False},
                "suite_url": {"type": "string", "default": DEFAULT_SUITE_URL},
                "agent_id": {"type": "string", "default": "mcp-agent"},
            },
        },
    },
    {
        "name": "lsi_mcp_invoke",
        "description": "Invoke or list LSI real-estate MCP tools via POST /mcp (writes return input_required Approval Cards; Suite keys never sent).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tool": {"type": "string"},
                "arguments": {"type": "object"},
                "list_only": {"type": "boolean", "default": False},
                "lsi_url": {"type": "string", "default": DEFAULT_LSI_URL},
                "agent_id": {"type": "string", "default": "mcp-agent"},
            },
        },
    },
]


def _clamp_int(val: Any, default: int, lo: int, hi: int) -> int:
    try:
        parsed = int(val if val is not None else default)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, parsed))


def _live_tab_candidates(runtime: Any, query: str, limit: int) -> list[dict[str, Any]]:
    if not runtime.cdp.is_alive():
        return []
    try:
        tabs = runtime.cdp.list_tabs()
    except Exception:  # noqa: BLE001
        return []
    return [
        {"url": t.get("url", ""), "title": t.get("title", ""), "target_id": t.get("target_id", "")}
        for t in (tabs or [])[:limit]
        if isinstance(t, dict)
    ]


def _run_web_search(runtime: Any, query: str, args: dict[str, Any], *, agent_id: str) -> dict[str, Any]:
    num_results = _clamp_int(args.get("num_results"), 8, 1, 20)
    search_type = str(args.get("search_type") or "auto").strip().lower()
    if search_type not in ("lite", "auto", "deep", "deep-reasoning"):
        search_type = "auto"
    inc_domains = [str(d) for d in (args.get("include_domains") or ()) if str(d).strip()]
    exc_domains = [str(d) for d in (args.get("exclude_domains") or ()) if str(d).strip()]
    max_age = float(args["max_age_hours"]) if args.get("max_age_hours") is not None else None
    snap_as_of = str(args.get("snapshot_as_of") or "").strip() or None

    classification = classify_query(query)
    disc_res = runtime.search_discovery.search(
        query,
        max_results=num_results,
        include_domains=inc_domains or None,
        exclude_domains=exc_domains or None,
        start_published_date=args.get("start_published_date"),
        end_published_date=args.get("end_published_date"),
    )
    raw_cands: list[SearchCandidate] = list(disc_res.get("results") or [])
    fetched_by_url: dict[str, dict[str, Any]] = {}
    if search_type != "lite" and raw_cands:
        fetch_cap = num_results if search_type in ("deep", "deep-reasoning") else min(num_results, 5)
        batch = runtime.search_fetcher.fetch_batch(
            [c.canonical_url for c in raw_cands[:fetch_cap]],
            content_kind="paper" if classification["category"] in ("academic", "biomedical") else "general",
            max_age_hours=max_age,
            snapshot_as_of=snap_as_of,
        )
        for item in batch.get("results") or ():
            if isinstance(item, dict) and (item.get("requested_url") or item.get("url")):
                key_u = canonicalize_url(str(item.get("requested_url") or item["url"]))
                fetched_by_url[key_u] = item

    docs_for_rank: list[dict[str, Any]] = []
    results_out: list[dict[str, Any]] = []
    now_ms = int(time.time() * 1000)
    for cand in raw_cands:
        fdoc = fetched_by_url.get(cand.canonical_url, {})
        final_u = str(fdoc.get("url") or cand.canonical_url)
        trust = score_domain_trust(final_u)
        raw_title = str(fdoc.get("title") or cand.title or "")
        safe_title = runtime.desensitizer.desensitize_text(scrub_search_text(raw_title, fence=False, origin=final_u)["cleaned_text"], level="standard") if raw_title else ""
        raw_text = str(fdoc.get("text") or cand.snippet or "")
        scrubbed = scrub_search_text(raw_text, fence=False, origin=final_u)
        safe_body = runtime.desensitizer.desensitize_text(scrubbed["cleaned_text"], level="standard")
        results_out.append({
            **cand.to_dict(),
            "url": final_u,
            "title": safe_title,
            "snippet": fence_untrusted(safe_body[:400], origin=final_u),
            "fetch_status": fdoc.get("status") or ("METADATA_ONLY" if search_type == "lite" else "NOT_FETCHED"),
            "fetch_tier": fdoc.get("tier"),
            "trust_tier": trust["tier"],
            "trust_score": trust["trust_score"],
            "trust_badge": trust["badge"],
        })
        if safe_body.strip():
            docs_for_rank.append({
                "url": final_u,
                "title": safe_title,
                "text": safe_body,
                "fetched_at_ms": now_ms,
                "fetch_tier": str(fdoc.get("tier") or "discovery"),
            })

    pooled = build_pooled_highlights(
        query,
        docs_for_rank,
        max_highlights=min(10, max(4, num_results)),
        signer=runtime.signer,
        desensitizer=runtime.desensitizer,
    )
    receipt = runtime.ledger.record(
        agent_id,
        "web_search",
        "",
        {"query": query, "result_count": len(results_out), "highlight_count": pooled["selected_count"]},
        summary=f"web_search ({search_type}): {len(results_out)} results, {pooled['selected_count']} highlights",
    )
    return {
        "ok": True,
        "query": query,
        "search_type": search_type,
        "category": disc_res.get("category", classification["category"]),
        "engines_queried": disc_res.get("engines_queried", []),
        "circuit_breakers": disc_res.get("circuit_breakers", {}),
        "results": results_out,
        "highlights": pooled["highlights"],
        "highlight_stats": {
            "total_parent_windows": pooled["total_parent_windows"],
            "total_child_chunks": pooled["total_child_chunks"],
            "selected_count": pooled["selected_count"],
            "bor_depth_k": pooled["bor_depth_k"],
        },
        "receipt": receipt,
    }


def _run_web_fetch(runtime: Any, args: dict[str, Any], *, agent_id: str) -> dict[str, Any]:
    urls_raw = args.get("urls")
    url_list = [str(u).strip() for u in urls_raw if str(u).strip()] if isinstance(urls_raw, list) and urls_raw else []
    single = str(args.get("url") or "").strip()
    if single and single not in url_list:
        url_list.insert(0, single)
    if not url_list:
        raise ValueError("web_fetch requires 'url' or non-empty 'urls'")
    if len(url_list) > 20:
        raise ValueError("web_fetch accepts at most 20 urls per batch")
    mode = str(args.get("mode") or "auto").strip().lower()
    if mode not in ("auto", "fast_http", "cdp", "webmcp"):
        raise ValueError(f"Unsupported web_fetch mode: {mode!r}")
    max_age = float(args["max_age_hours"]) if args.get("max_age_hours") is not None else None
    snap_as_of = str(args.get("snapshot_as_of") or "").strip() or None

    batch = runtime.search_fetcher.fetch_batch(
        url_list,
        max_age_hours=max_age,
        snapshot_as_of=snap_as_of,
        mode=mode,
    )
    pages_out: list[dict[str, Any]] = []
    now_ms = int(time.time() * 1000)
    for item in batch.get("results") or ():
        furl = str(item.get("url") or "")
        trust = score_domain_trust(furl) if furl else {"tier": 1, "trust_score": 0.0, "badge": "invalid"}
        raw_title = str(item.get("title") or "")
        safe_title = runtime.desensitizer.desensitize_text(scrub_search_text(raw_title, fence=False, origin=furl)["cleaned_text"], level="standard") if raw_title else ""
        raw_text = str(item.get("text") or "")
        scrubbed = scrub_search_text(raw_text, fence=False, origin=furl) if raw_text else {"cleaned_text": "", "text": "", "poisoning_detected": False, "findings": []}
        safe_clean = runtime.desensitizer.desensitize_text(scrubbed["cleaned_text"], level="standard")
        fenced_clean = fence_untrusted(f"<untrusted_page_data>\n{safe_clean}\n</untrusted_page_data>", origin=furl) if safe_clean else ""
        env = None
        if item.get("ok") and safe_clean:
            import hashlib

            chash = hashlib.sha256(safe_clean.encode("utf-8")).hexdigest()
            env = sign_citation_envelope(
                furl,
                chash,
                now_ms,
                str(item.get("tier") or "T1"),
                float(trust["trust_score"]),
                [chash],
                runtime.signer,
            )
            if not verify_citation_envelope(env, runtime.signer)["valid"]:
                raise RuntimeError("citation_envelope_self_verify_failed")
        pages_out.append({
            **{k: v for k, v in item.items() if k not in ("text", "title")},
            "url": furl,
            "title": safe_title,
            "text": safe_clean,
            "fenced_text": fenced_clean,
            "injection_flagged": scrubbed["poisoning_detected"],
            "trust_tier": trust["tier"],
            "trust_score": trust["trust_score"],
            "citation_envelope": env,
        })
    receipt = runtime.ledger.record(
        agent_id,
        "web_fetch",
        pages_out[0]["url"] if pages_out else "",
        {"count": len(pages_out), "succeeded": batch.get("succeeded", 0)},
        summary=f"web_fetch ({mode}): {batch.get('succeeded', 0)}/{len(pages_out)} succeeded",
    )
    return {
        "ok": batch.get("succeeded", 0) > 0,
        "mode": mode,
        "tiers_supported": list(FETCH_TIERS),
        "results": pages_out,
        "receipt": receipt,
    }


_FENCE_LINE_RE = re.compile(r"^<<(?:END_)?LUMINARA_UNTRUSTED_PAGE\b[^>]*>>\s*$", re.MULTILINE)


def _run_deep_research(runtime: Any, topic: str, args: dict[str, Any], *, agent_id: str) -> dict[str, Any]:
    mode = str(args.get("mode") or "balanced").strip().lower()
    strategy = str(args.get("strategy") or "auto").strip().lower()
    max_steps = _clamp_int(args.get("max_steps"), 6, 1, 20)
    dec_arg = args.get("decisions")
    if isinstance(dec_arg, dict) and set(dec_arg.keys()) == {"questions"} and isinstance(dec_arg.get("questions"), dict):
        dec_spec = dec_arg["questions"]
    else:
        dec_spec = dec_arg if isinstance(dec_arg, dict) else None
    raw_wf = args.get("webset_fields")
    if isinstance(raw_wf, str):
        webset_fields = [raw_wf.strip()] if raw_wf.strip() else None
    elif isinstance(raw_wf, (list, tuple, set)):
        webset_fields = [str(f).strip() for f in raw_wf if str(f).strip()] or None
    else:
        webset_fields = None
    res = runtime.swarm_research.research(
        topic,
        mode=mode,
        strategy=strategy,
        max_steps=max_steps,
        decisions=dec_spec,
        webset_fields=webset_fields,
        verify_claim=args.get("verify_claim"),
        pxp_action=args.get("pxp_action"),
        revised_queries=args.get("revised_queries"),
    )
    if dec_spec and not isinstance(res.get("decisions"), dict):
        res["decisions"] = evaluate_typed_decisions(dec_spec, res.get("highlights") or (), desensitizer=runtime.desensitizer)
    if webset_fields and "webset" not in res:
        res["webset"] = build_local_webset(topic, webset_fields, (), signer=runtime.signer, desensitizer=runtime.desensitizer)
    synth = str(res.get("synthesis") or "")
    receipt = runtime.ledger.record(
        agent_id,
        "deep_research",
        "",
        {"topic": topic, "mode": mode, "citations": len(res.get("citations") or ())},
        summary=f"deep_research ({mode}): {len(res.get('citations') or ())} citation(s)",
    )
    return {**res, "answer": synth, "receipt": receipt}


def _run_verify_claim(runtime: Any, claim: str, args: dict[str, Any], *, agent_id: str) -> dict[str, Any]:
    raw_ev = args.get("evidence")
    docs: list[dict[str, Any]] = []
    if isinstance(raw_ev, list) and raw_ev:
        for idx, item in enumerate(raw_ev):
            if isinstance(item, dict) and str(item.get("text") or item.get("content") or "").strip():
                docs.append({
                    "url": str(item.get("url") or f"https://evidence.local/doc/{idx}"),
                    "title": str(item.get("title") or ""),
                    "text": str(item.get("text") or item.get("content") or ""),
                })
    else:
        num_sources = _clamp_int(args.get("num_sources"), 5, 1, 12)
        ws = _run_web_search(runtime, claim, {"num_results": num_sources, "search_type": "auto"}, agent_id=agent_id)
        hl_by_url: dict[str, list[str]] = {}
        for h in ws.get("highlights") or ():
            if not isinstance(h, dict):
                continue
            ui = h.get("ui_view") if isinstance(h.get("ui_view"), dict) else {}
            htxt = str(ui.get("highlight_text") or "").strip() or _FENCE_LINE_RE.sub("", str(h.get("model_view") or "")).strip()
            if h.get("url") and htxt:
                hl_by_url.setdefault(str(h["url"]), []).append(htxt)
        for r in ws.get("results") or ():
            if not isinstance(r, dict):
                continue
            rurl = str(r.get("url") or "")
            raw_txt = " ".join(hl_by_url.get(rurl, ())) or _FENCE_LINE_RE.sub("", str(r.get("snippet") or r.get("title") or "")).strip()
            if raw_txt:
                docs.append({"url": rurl, "title": str(r.get("title") or ""), "text": raw_txt})
    res = verify_claim_bridge(claim, docs, signer=runtime.signer, desensitizer=runtime.desensitizer)
    cits = list(res.get("supporting_citations") or ()) + list(res.get("contradicting_citations") or ())
    receipt = runtime.ledger.record(
        agent_id,
        "verify_claim",
        "",
        {"claim": claim[:120], "verdict": res.get("verdict"), "citations": len(cits)},
        summary=f"verify_claim: {res.get('verdict')} ({len(cits)} citations)",
    )
    return {"ok": True, **res, "citations": cits, "receipt": receipt}


def mount_v5_services(runtime: Any) -> None:
    """Mount Phase 3-5 search, RL, cognitive memory, WAP replay, and swarm/compat services on runtime."""
    runtime.rl_router = RLRouter(runtime.outputs_dir / "rl_router.sqlite3")
    runtime.search_cache = SearchCacheStore(runtime.outputs_dir / "search_cache.sqlite3")
    runtime.cognitive_memory = CognitiveMemoryStore(runtime.outputs_dir / "cognitive_memory.sqlite3", desensitizer=runtime.desensitizer)
    runtime.wap_replay = WAPReplayEngine(runtime.outputs_dir / "wap_playbooks.sqlite3")
    runtime.search_monitors = SearchMonitorStore(runtime.outputs_dir / "search_monitors.sqlite3")
    runtime.search_discovery = SearchDiscoveryEngine(
        search_tabs_fn=lambda q, limit=8: _live_tab_candidates(runtime, q, limit),
        search_knowledge_fn=lambda q, limit=8: runtime.knowledge.search_knowledge(q, limit=limit),
    )
    runtime.search_fetcher = EscalatingFetcher(
        cache=runtime.search_cache,
        router=runtime.rl_router,
        cdp=runtime.cdp,
        webmcp_bridge=runtime.webmcp,
        agents_json_client=runtime.agents_json,
        enforce_robots=True,
    )
    runtime.swarm_research = SwarmResearchEngine(runtime)
    runtime.search_service = lambda q, a, agent_id="mcp-agent": _run_web_search(runtime, q, a, agent_id=agent_id)
    runtime.fetch_service = lambda a, agent_id="mcp-agent": _run_web_fetch(runtime, a, agent_id=agent_id)
    runtime.research_service = lambda topic, a, agent_id="mcp-agent": _run_deep_research(runtime, topic, a, agent_id=agent_id)
    runtime.verify_claim_service = lambda claim, a, agent_id="mcp-agent": _run_verify_claim(runtime, claim, a, agent_id=agent_id)
    runtime.wap_service = lambda a: _run_wap_playbook_action(runtime, a)


def _run_wap_playbook_action(runtime: Any, args: dict[str, Any]) -> dict[str, Any]:
    """Compile Teach traces, save CAS-versioned WAP playbooks, or resolve/replay steps."""
    engine: WAPReplayEngine = runtime.wap_replay
    act = str(args.get("action") or "stats").strip().lower()
    min_conf = float(args["min_confidence"]) if args.get("min_confidence") is not None else 0.60
    if act == "compile":
        pb = compile_teach_trace(
            str(args.get("name") or "wap-playbook"),
            str(args.get("origin") or ""),
            list(args.get("steps") or ()),
            playbook_id=args.get("playbook_id"),
        )
        return {"ok": True, **engine.save_playbook(pb, expected_revision=args.get("expected_revision"))}
    if act == "resolve_step":
        return resolve_wap_step(
            dict(args.get("step") or {}),
            list(args.get("candidates") or ()),
            str(args.get("current_origin") or ""),
            min_confidence=min_conf,
        )
    if act == "replay":
        return engine.replay_playbook(
            str(args.get("playbook_id") or ""),
            list(args.get("page_candidates_by_step") or ()),
            str(args.get("current_origin") or ""),
            min_confidence=min_conf,
        )
    return {"ok": True, **engine.stats()}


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

    if name == "suite_visibility_check":
        target = str(args.get("url") or "").strip()
        if not target:
            raise ValueError("suite_visibility_check requires a non-empty 'url'")
        surl = str(args.get("suite_url") or "").strip()
        res = suite_probe_crawl(target, suite_url=surl)
        rec = runtime.ledger.record(agent_id, "suite_visibility_check", target, {"ok": res.get("ok")}, summary=f"suite_visibility_check: {target}")
        return {**res, "receipt": rec}

    if name == "suite_mcp_invoke":
        surl = str(args.get("suite_url") or "").strip()
        explicit_key = str(args.get("api_key") or "").strip()
        if surl and not explicit_key and not is_trusted_suite_url(surl):
            raise PermissionError("Stored Suite API key cannot be sent to an untrusted suite_url")
        api_key = resolve_suite_api_key(runtime, explicit_key)
        if args.get("list_only") or not str(args.get("tool") or "").strip():
            res = suite_mcp_list_tools(api_key=api_key, suite_url=surl)
        else:
            tname = str(args["tool"]).strip()
            targs = args.get("arguments") if isinstance(args.get("arguments"), dict) else {}
            res = suite_mcp_call(tname, targs, api_key=api_key, suite_url=surl)
        rec = runtime.ledger.record(agent_id, "suite_mcp_invoke", str(args.get("tool") or "list"), {"ok": res.get("ok")}, summary=f"suite_mcp_invoke: {args.get('tool') or 'tools/list'}")
        return {**res, "receipt": rec}

    if name == "lsi_mcp_invoke":
        lurl = str(args.get("lsi_url") or "").strip()
        if args.get("list_only") or not str(args.get("tool") or "").strip():
            res = lsi_mcp_list_tools(lsi_url=lurl)
        else:
            tname = str(args["tool"]).strip()
            targs = args.get("arguments") if isinstance(args.get("arguments"), dict) else {}
            res = lsi_mcp_call(tname, targs, lsi_url=lurl)
        rec = runtime.ledger.record(agent_id, "lsi_mcp_invoke", str(args.get("tool") or "list"), {"ok": res.get("ok"), "approval_required": bool(res.get("approval_required"))}, summary=f"lsi_mcp_invoke: {args.get('tool') or 'tools/list'}")
        return {**res, "receipt": rec}

    return None


def resolve_suite_api_key(runtime: Any, explicit: str = "") -> str:
    if explicit.strip():
        return explicit.strip()
    llm_cfg = getattr(getattr(runtime, "team_hub", None), "llm_config", None)
    if callable(getattr(llm_cfg, "get_runtime_config", None)):
        cfg = llm_cfg.get_runtime_config()
        if isinstance(cfg, dict) and cfg.get("provider") == "luminara" and str(cfg.get("api_key") or "").strip():
            return str(cfg["api_key"]).strip()
    env_cfg = luminara_env_config()
    return str(env_cfg["api_key"]).strip() if env_cfg else ""
