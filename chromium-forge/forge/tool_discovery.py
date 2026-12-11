"""Luminara Search & Protocol OS v5 Tool Discovery Engine (`forge/tool_discovery.py`).

Pure Python >= 3.11 stdlib: `FROZEN_ADAPTIVE_TOOLS`, `CapabilityRegistry`, offline
intent-manual verifier (8 random negatives), RE-Agent ID/schema entity normalizer,
identifier-split BM25 + dense cosine + RRF (`RRF_K=20`) w/ generic-verb collision guard,
Meta BoR adaptive-K Q-learning controller, prerequisite DAG closure, and 64-LRU cache.
"""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable, Iterable, Sequence
import copy, hashlib, json, math, random, re, threading
from dataclasses import dataclass, field
from typing import Any
import urllib.error, urllib.parse, urllib.request

FROZEN_ADAPTIVE_TOOLS = ("discover_tools", "web_search")
VALID_CAPABILITY_KINDS = frozenset({"mcp_tool", "skill", "webmcp", "openapi", "playbook"})
RRF_K = 20

_ENCODING = "utf-8"
_BM25_K1, _BM25_B = 1.2, 0.75
_DEFAULT_CACHE_SIZE, _FALLBACK_EMBED_DIM = 64, 256
_LOW_DENSE_THRESHOLD, _COLLISION_DAMPEN_FACTOR = 0.35, 0.10
_GENERIC_COLLISION_VERBS = frozenset({
    "search", "list", "get", "read", "find", "fetch", "open", "show", "run",
    "call", "check", "update", "create", "delete", "inspect", "view", "query", "load", "save", "set",
})
_SCHEMA_STOP_TOKENS = frozenset({"id", "str", "string", "type", "value", "data", "item"})
_SCHEMA_ID_SUFFIXES = ("_id", "_uuid", "_key", "_token", "_handle", "_code")
_PREREQ_EDGES: dict[str, tuple[str, ...]] = {
    "browser_act": ("browser_snapshot",), "browser_handoff_resume": ("browser_run_goal",),
    "webmcp_call_tool": ("webmcp_list_tools",), "browser_vault": ("browser_vault",), "browser_close_tab": ("browser_list_tabs",),
}
_CAMEL_BOUNDARY_RE = re.compile(r"([a-z0-9])([A-Z])")
_ACRONYM_BOUNDARY_RE = re.compile(r"([A-Z]+)([A-Z][a-z])")
_NON_ALNUM_RE = re.compile(r"[^A-Za-z0-9]+")


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Block HTTP 3xx redirects when calling local embedding endpoints."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        raise urllib.error.HTTPError(req.full_url, code, f"Blocked HTTP {code} redirect", headers, fp)


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def tokenize_identifiers(text: str) -> list[str]:
    """Split camelCase, PascalCase, snake_case, hyphens, dots, and punctuation into lowercase tokens."""
    if not text:
        return []
    spaced = _CAMEL_BOUNDARY_RE.sub(r"\1 \2", _ACRONYM_BOUNDARY_RE.sub(r"\1 \2", _NON_ALNUM_RE.sub(" ", text)))
    return [tok for tok in spaced.lower().split() if tok]


def _normalize_schema(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {"type": "object", "properties": {}}
    cloned = copy.deepcopy(raw)
    cloned.setdefault("type", "object")
    if not isinstance(cloned.get("properties"), dict):
        cloned["properties"] = {}
    return cloned


@dataclass
class CapabilityRecord:
    """Normalized capability record spanning MCP tools, skills, WebMCP, OpenAPI, and playbooks."""
    name: str
    kind: str = "mcp_tool"
    description: str = ""
    inputSchema: dict[str, Any] = field(default_factory=lambda: {"type": "object", "properties": {}})
    params: tuple[str, ...] = ()
    origin: str = "luminara"
    requires: tuple[str, ...] = ()
    intent_queries: tuple[str, ...] = ()
    usage_count: int = 0
    success_count: int = 0

    def __post_init__(self) -> None:
        self.name = str(self.name).strip()
        if not self.name:
            raise ValueError("Capability name must be non-empty")
        self.kind = str(self.kind).strip().lower()
        if self.kind not in VALID_CAPABILITY_KINDS:
            raise ValueError(f"Unsupported capability kind: {self.kind!r}")
        self.description = str(self.description or "").strip()
        self.inputSchema = _normalize_schema(self.inputSchema)
        props = self.inputSchema.get("properties")
        extracted = tuple(str(k).strip() for k in props if str(k).strip()) if isinstance(props, dict) else ()
        self.params = tuple(str(p).strip() for p in self.params if str(p).strip()) or extracted
        self.origin = str(self.origin or "luminara").strip() or "luminara"
        self.requires = tuple(dict.fromkeys(str(r).strip() for r in self.requires if str(r).strip()))
        self.intent_queries = tuple(dict.fromkeys(str(q).strip() for q in self.intent_queries if str(q).strip()))
        self.usage_count = max(0, int(self.usage_count))
        self.success_count = max(0, min(self.usage_count, int(self.success_count)))

    def authoritative_spec(self) -> dict[str, Any]:
        """Return compact authoritative MCP spec without leaking offline intent manuals."""
        return {"name": self.name, "description": self.description, "inputSchema": copy.deepcopy(self.inputSchema)}


def _coerce_record(
    item: CapabilityRecord | dict[str, Any], *, kind: str | None = None, origin: str | None = None,
    requires: Iterable[str] | None = None, intent_queries: Iterable[str] | None = None,
) -> CapabilityRecord:
    if isinstance(item, CapabilityRecord):
        return CapabilityRecord(
            item.name, kind or item.kind, item.description, item.inputSchema, item.params,
            origin or item.origin, tuple(requires) if requires is not None else item.requires,
            tuple(intent_queries) if intent_queries is not None else item.intent_queries,
            item.usage_count, item.success_count,
        )
    if not isinstance(item, dict):
        raise TypeError("Capability must be a CapabilityRecord or dict")
    schema = item.get("inputSchema") if "inputSchema" in item else item.get("input_schema")
    return CapabilityRecord(
        str(item.get("name") or ""), str(kind or item.get("kind") or "mcp_tool"),
        str(item.get("description") or ""), _normalize_schema(schema), tuple(item.get("params") or ()),
        str(origin or item.get("origin") or "luminara"),
        tuple(requires if requires is not None else (item.get("requires") or ())),
        tuple(intent_queries if intent_queries is not None else (item.get("intent_queries") or ())),
        int(item.get("usage_count") or 0), int(item.get("success_count") or 0),
    )


class CapabilityRegistry:
    """In-memory thread-safe registry for heterogeneous tools, skills, WebMCP actions, OpenAPI ops, and playbooks."""

    def __init__(self, initial: Iterable[CapabilityRecord | dict[str, Any]] = ()) -> None:
        self._lock = threading.RLock()
        self._records: dict[str, CapabilityRecord] = {}
        self._version = 0
        for item in initial:
            self.register(item)

    @property
    def version(self) -> int:
        with self._lock: return self._version

    def __len__(self) -> int:
        with self._lock: return len(self._records)

    def __contains__(self, name: object) -> bool:
        with self._lock: return isinstance(name, str) and name in self._records

    def get(self, name: str) -> CapabilityRecord | None:
        with self._lock: return self._records.get(name)

    def register(
        self, cap: CapabilityRecord | dict[str, Any], *, kind: str | None = None, origin: str | None = None,
        requires: Iterable[str] | None = None, intent_queries: Iterable[str] | None = None,
    ) -> CapabilityRecord:
        """Register or replace a capability and bump the registry version."""
        rec = _coerce_record(cap, kind=kind, origin=origin, requires=requires, intent_queries=intent_queries)
        with self._lock:
            self._records[rec.name] = rec
            self._version += 1
            return rec

    def register_many(self, items: Iterable[CapabilityRecord | dict[str, Any]], *, kind: str | None = None, origin: str | None = None) -> list[CapabilityRecord]:
        """Batch-register heterogeneous capabilities."""
        with self._lock:
            return [self.register(item, kind=kind, origin=origin) for item in items]

    def unregister(self, name: str) -> bool:
        """Remove a capability by name; returns True if removed."""
        with self._lock:
            if name not in self._records:
                return False
            del self._records[name]
            self._version += 1
            return True

    def set_intent_queries(self, name: str, queries: Sequence[str]) -> CapabilityRecord:
        """Attach verified offline intent-manual proxy queries without exposing them in spec."""
        with self._lock:
            if (rec := self._records.get(name)) is None:
                raise KeyError(f"Unknown capability: {name!r}")
            rec.intent_queries = tuple(dict.fromkeys(str(q).strip() for q in queries if str(q).strip()))
            self._version += 1
            return rec

    def record_usage(self, name: str, *, success: bool = True) -> None:
        """Increment usage and optional success counts for tie-breaking."""
        with self._lock:
            if (rec := self._records.get(name)) is None:
                raise KeyError(f"Unknown capability: {name!r}")
            rec.usage_count += 1
            rec.success_count += 1 if success else 0

    def list_capabilities(self, kind: str | None = None) -> list[CapabilityRecord]:
        with self._lock:
            if kind is None:
                return list(self._records.values())
            if (norm_kind := kind.strip().lower()) not in VALID_CAPABILITY_KINDS:
                raise ValueError(f"Unsupported capability kind: {kind!r}")
            return [r for r in self._records.values() if r.kind == norm_kind]


@dataclass(frozen=True)
class EntityNormalizationRule:
    """Regex-to-entity expansion rule for normalizing ID-only or under-specified queries."""
    rule_id: str; pattern: str; entity_type: str; expansion_terms: tuple[str, ...]
    target_tools: tuple[str, ...] = (); source: str = "builtin"


_BUILTIN_ENTITY_RULES: tuple[EntityNormalizationRule, ...] = (
    EntityNormalizationRule("builtin_lum_receipt", r"\bLUM-\d+-[0-9a-fA-F]+\b", "luminara_receipt", ("inspect", "verifiable", "action", "receipt", "ledger", "verify")),
    EntityNormalizationRule("builtin_casebundle", r"\bCASE-[a-zA-Z0-9_-]+\b", "casebundle", ("sequence", "guard", "forensic", "casebundle", "verify", "export")),
    EntityNormalizationRule("builtin_cve", r"\bCVE-\d{4}-\d+\b", "cve_id", ("cve", "vulnerability", "security", "advisory", "lookup")),
    EntityNormalizationRule("builtin_url", r"https?://[^\s<>\"']+", "url", ("open", "tab", "navigate", "fetch", "extract", "url", "page")),
    EntityNormalizationRule("builtin_doi", r"\b10\.\d{4,9}/[-._;()/:A-Za-z0-9]+\b", "doi", ("doi", "academic", "paper", "citation", "metadata")),
    EntityNormalizationRule("builtin_target_id", r"(?:\btarget_id\s*[:=]\s*\S+|\btab-[a-zA-Z0-9_-]+\b|\btarget_id\b)", "target_id", ("tab", "browser", "snapshot", "act", "close", "target_id")),
    EntityNormalizationRule("builtin_vault_id", r"(?:\bvault_id\s*[:=]\s*\S+|\bvault-[a-zA-Z0-9_-]+\b|\bvault_id\b)", "vault_id", ("vault", "credential", "fill", "totp", "origin", "vault_id")),
    EntityNormalizationRule("builtin_run_id", r"(?:\brun_id\s*[:=]\s*\S+|\brun-[a-zA-Z0-9_-]+\b|\brun_id\b)", "run_id", ("handoff", "resume", "goal", "run", "status", "run_id")),
    EntityNormalizationRule("builtin_playbook_id", r"(?:\bplaybook_id\s*[:=]\s*\S+|\bplaybook-[a-zA-Z0-9_-]+\b|\bplaybook_id\b)", "playbook_id", ("playbook", "replay", "match", "rollback", "revision", "playbook_id")),
    EntityNormalizationRule("builtin_monitor_id", r"(?:\bmonitor_id\s*[:=]\s*\S+|\bmonitor-[a-zA-Z0-9_-]+\b|\bmonitor_id\b)", "monitor_id", ("monitor", "watch", "diff", "schedule", "run", "monitor_id")),
)


def extract_entity_rules(capabilities: Iterable[CapabilityRecord | dict[str, Any]] = ()) -> list[EntityNormalizationRule]:
    """Build built-in Luminara ID rules plus RE-Agent rules extracted from capability schemas."""
    rules: list[EntityNormalizationRule] = list(_BUILTIN_ENTITY_RULES)
    seen_ids, builtin_types = {r.rule_id for r in rules}, {r.entity_type for r in rules}
    for raw in capabilities:
        rec = raw if isinstance(raw, CapabilityRecord) else _coerce_record(raw)
        props = rec.inputSchema.get("properties")
        if not isinstance(props, dict):
            continue
        name_toks = [t for t in tokenize_identifiers(rec.name) if t not in _GENERIC_COLLISION_VERBS and t not in _SCHEMA_STOP_TOKENS]
        for pname, pspec in props.items():
            if not isinstance(pname, str) or not (p_clean := pname.strip()):
                continue
            p_lower = p_clean.lower()
            p_toks = [t for t in tokenize_identifiers(p_clean) if t not in _SCHEMA_STOP_TOKENS]
            exp_terms = tuple(dict.fromkeys([*p_toks, *name_toks])) or (p_lower,)
            if isinstance(pspec, dict) and isinstance(pspec.get("pattern"), str) and (pat := pspec["pattern"].strip()):
                if len(pat) <= 160 and not re.search(r"(\+|\*|\{[0-9,]+\})[^()]{0,8}\)\s*(\+|\*|\{)", pat):
                    try:
                        re.compile(pat)
                    except re.error:
                        pat = ""
                else:
                    pat = ""
                if pat and (rid := f"schema_pat_{rec.name}_{p_clean}") not in seen_ids:
                    seen_ids.add(rid)
                    rules.append(EntityNormalizationRule(rid, pat, p_clean, exp_terms, (rec.name,), "schema"))
            if p_lower not in builtin_types and any(p_lower.endswith(sfx) for sfx in _SCHEMA_ID_SUFFIXES):
                if (rid := f"schema_param_{p_lower}") not in seen_ids:
                    seen_ids.add(rid)
                    pat = rf"(?:\b{re.escape(p_clean)}\s*[:=]\s*\S+|\b{re.escape(p_clean)}\b)"
                    rules.append(EntityNormalizationRule(rid, pat, p_clean, exp_terms, (rec.name,), "schema"))
    return rules


def normalize_query_with_rules(query: str, rules: Sequence[EntityNormalizationRule]) -> dict[str, Any]:
    """Normalize an ID-only or under-specified query using extracted regex-to-entity rules."""
    raw_query = str(query or "").strip()
    existing_lower = set(raw_query.lower().split()) | set(tokenize_identifiers(raw_query))
    matched_entities, added_terms, added_set, hinted_tools = [], [], set(), []
    for rule in rules:
        try:
            matches = list(re.finditer(rule.pattern, raw_query))
        except re.error:
            continue
        if not matches:
            continue
        for m in matches:
            matched_entities.append({"rule_id": rule.rule_id, "entity_type": rule.entity_type, "match": m.group(0),
                                     "expansion_terms": list(rule.expansion_terms), "target_tools": list(rule.target_tools)})
        for term in rule.expansion_terms:
            if (t_low := term.lower()) not in existing_lower and t_low not in added_set:
                added_set.add(t_low)
                added_terms.append(term)
        for tool_name in rule.target_tools:
            if tool_name not in hinted_tools:
                hinted_tools.append(tool_name)
    normalized_query = raw_query if not added_terms else f"{raw_query} {' '.join(added_terms)}".strip()
    return {"raw_query": raw_query, "normalized_query": normalized_query, "entities": matched_entities,
            "matched_entity_types": list(dict.fromkeys(e["entity_type"] for e in matched_entities)),
            "expansion_terms": added_terms, "hinted_tools": hinted_tools}


def _ollama_embed(text: str, *, ollama_url: str = "http://127.0.0.1:11434", model: str = "nomic-embed-text", timeout: float = 2.0) -> list[float] | None:
    """Request dense embedding vector from local Ollama `/api/embeddings` via stdlib HTTP."""
    base = (ollama_url or "").strip().rstrip("/")
    parsed = urllib.parse.urlparse(base)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    base = base[:-3] if base.endswith("/v1") else base
    req = urllib.request.Request(f"{base}/api/embeddings", data=json.dumps({"model": model, "prompt": text}, ensure_ascii=False).encode(_ENCODING), headers={"Content-Type": "application/json"}, method="POST")
    try:
        with _NO_REDIRECT_OPENER.open(req, timeout=max(0.2, float(timeout))) as resp:
            if getattr(resp, "status", 200) != 200:
                return None
            data = json.loads(resp.read().decode(_ENCODING))
        emb = data.get("embedding") if isinstance(data, dict) else None
        if isinstance(emb, list) and emb and all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) for x in emb):
            return [float(x) for x in emb]
    except Exception:  # noqa: BLE001
        return None
    return None


def _hash_feature_into(vec: list[float], feat: str, weight: float) -> None:
    val = int.from_bytes(hashlib.blake2b(feat.encode(_ENCODING), digest_size=8).digest(), "little")
    vec[val % len(vec)] += (1.0 if ((val >> 16) & 1) else -1.0) * weight


def _fallback_embed(text: str, idf: dict[str, float] | None = None, dim: int = _FALLBACK_EMBED_DIM) -> list[float]:
    """Deterministic offline char n-gram + identifier-token TF-IDF feature-hashed embedding."""
    vec, toks = [0.0] * dim, tokenize_identifiers(text)
    if not toks:
        return vec
    tf: dict[str, int] = {}
    for tok in toks:
        tf[tok] = tf.get(tok, 0) + 1
    for tok, count in tf.items():
        base_w = 0.35 if tok in _GENERIC_COLLISION_VERBS else 1.5
        idf_w = idf.get(tok, 1.0) if idf is not None else 1.0
        _hash_feature_into(vec, f"tok:{tok}", base_w * (1.0 + math.log(count)) * idf_w)
        if len(tok) >= 3 and tok not in _GENERIC_COLLISION_VERBS:
            padded = f"<{tok}>"
            for n in (3, 4):
                for i in range(max(0, len(padded) - n + 1)):
                    _hash_feature_into(vec, f"c{n}:{padded[i:i + n]}", 0.45 * idf_w)
    norm = math.sqrt(sum(v * v for v in vec))
    return [v / norm for v in vec] if norm > 0.0 else vec


def _cosine_similarity(a: Sequence[float], b: Sequence[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot, na, nb = sum(x * y for x, y in zip(a, b)), math.sqrt(sum(x * x for x in a)), math.sqrt(sum(y * y for y in b))
    return max(0.0, min(1.0, dot / (na * nb))) if (na > 0.0 and nb > 0.0) else 0.0


def _capability_index_text(rec: CapabilityRecord, *, include_manuals: bool = True) -> str:
    props = rec.inputSchema.get("properties")
    prop_descs = [
        f"{k} {v['description']}" for k, v in (props.items() if isinstance(props, dict) else ())
        if isinstance(v, dict) and isinstance(v.get("description"), str)
    ]
    parts = [rec.name, rec.name, rec.kind, rec.origin, rec.description, " ".join(rec.params), " ".join(prop_descs)]
    if include_manuals and rec.intent_queries:
        parts.append(" ".join(rec.intent_queries))
    return " ".join(p for p in parts if p)


def _compute_bm25_and_idf(docs_tokens: Sequence[list[str]]) -> tuple[dict[str, float], list[dict[str, int]], float]:
    n_docs, df, tf_list, total_len = len(docs_tokens), {}, [], 0
    for toks in docs_tokens:
        total_len += len(toks)
        tf = {}
        for t in toks:
            tf[t] = tf.get(t, 0) + 1
        tf_list.append(tf)
        for t in tf:
            df[t] = df.get(t, 0) + 1
    avgdl = max(1.0, (total_len / n_docs) if n_docs > 0 else 1.0)
    return {t: math.log(((n_docs - f + 0.5) / (f + 0.5)) + 1.0) for t, f in df.items()}, tf_list, avgdl


def _score_bm25_doc(q_tokens: Sequence[str], doc_tf: dict[str, int], doc_len: int, idf: dict[str, float], avgdl: float) -> float:
    score = 0.0
    for qt in dict.fromkeys(q_tokens):
        if (freq := doc_tf.get(qt, 0)) > 0:
            denom = freq + _BM25_K1 * (1.0 - _BM25_B + _BM25_B * (doc_len / avgdl))
            score += idf.get(qt, 0.0) * ((freq * (_BM25_K1 + 1.0)) / max(denom, 1e-9))
    return score


def _hybrid_rank_candidates(
    query: str, records: Sequence[CapabilityRecord], *, include_manuals: bool = True,
    embed_fn: Callable[[str], list[float]] | None = None, doc_vectors: Sequence[list[float]] | None = None,
    precomputed: tuple[list[list[str]], dict[str, float], list[dict[str, int]], float] | None = None,
    hinted_tools: Sequence[str] = (),
) -> list[dict[str, Any]]:
    if not records:
        return []
    if precomputed is None:
        docs_tokens = [tokenize_identifiers(_capability_index_text(r, include_manuals=include_manuals)) for r in records]
        idf, tf_list, avgdl = _compute_bm25_and_idf(docs_tokens)
    else:
        docs_tokens, idf, tf_list, avgdl = precomputed

    q_tokens = tokenize_identifiers(query)
    q_token_set, hinted_set = set(q_tokens), set(hinted_tools)
    q_vec = embed_fn(query) if embed_fn is not None else _fallback_embed(query, idf)
    d_vecs = list(doc_vectors) if doc_vectors is not None else [
        embed_fn(_capability_index_text(r, include_manuals=include_manuals))
        if embed_fn is not None else _fallback_embed(_capability_index_text(r, include_manuals=include_manuals), idf)
        for r in records
    ]
    raw_bm25, raw_dense, collision_flags, param_bonuses, usage_bonuses = [], [], [], [], []
    for idx, rec in enumerate(records):
        bm25_val = _score_bm25_doc(q_tokens, tf_list[idx], len(docs_tokens[idx]), idf, avgdl)
        dense_val = _cosine_similarity(q_vec, d_vecs[idx])
        overlap = q_token_set & tf_list[idx].keys()
        single_generic = len(overlap) == 1 and next(iter(overlap)) in _GENERIC_COLLISION_VERBS and dense_val < _LOW_DENSE_THRESHOLD
        if single_generic:
            bm25_val *= _COLLISION_DAMPEN_FACTOR
        param_toks = {pt for p in rec.params for pt in tokenize_identifiers(p)}
        param_hit = (len(q_token_set & param_toks) / max(1, len(param_toks))) if param_toks else 0.0
        raw_bm25.append(bm25_val)
        raw_dense.append(dense_val)
        collision_flags.append(single_generic)
        param_bonuses.append(0.03 * param_hit + (0.04 if rec.name in hinted_set else 0.0))
        usage_bonuses.append(1e-4 * math.log1p(rec.usage_count) * ((rec.success_count + 1.0) / (rec.usage_count + 2.0)))

    bm25_ranks = {idx: rank + 1 for rank, idx in enumerate(sorted(range(len(records)), key=lambda i: raw_bm25[i], reverse=True)) if raw_bm25[idx] > 0.0}
    dense_ranks = {idx: rank + 1 for rank, idx in enumerate(sorted(range(len(records)), key=lambda i: raw_dense[i], reverse=True)) if raw_dense[idx] > 0.0}
    max_rrf = 2.0 / (RRF_K + 1.0)
    scored: list[dict[str, Any]] = []
    for idx, rec in enumerate(records):
        rrf_bm25 = (1.0 / (RRF_K + bm25_ranks[idx])) * (_COLLISION_DAMPEN_FACTOR if collision_flags[idx] else 1.0) if idx in bm25_ranks else 0.0
        rrf_dense = (1.0 / (RRF_K + dense_ranks[idx])) if idx in dense_ranks else 0.0
        final_score = ((rrf_bm25 + rrf_dense) / max_rrf) + param_bonuses[idx] + usage_bonuses[idx]
        if raw_bm25[idx] <= 0.0 and raw_dense[idx] <= 0.05 and param_bonuses[idx] <= 0.0:
            final_score = 0.0
        scored.append({"record": rec, "name": rec.name, "score": round(final_score, 6), "bm25": round(raw_bm25[idx], 6),
                       "dense": round(raw_dense[idx], 6), "collision_dampened": collision_flags[idx]})
    scored.sort(key=lambda item: (item["score"], item["dense"], item["bm25"]), reverse=True)
    return scored


def verify_intent_manual_random_negatives(
    target_cap: CapabilityRecord | dict[str, Any], candidate_queries: Sequence[str],
    distractor_pool: Sequence[CapabilityRecord | dict[str, Any]], *, num_negatives: int = 8, rng_seed: int = 0,
) -> dict[str, Any]:
    """Verify proxy intent queries against N=8 randomly sampled distractors (Toollery Table 11)."""
    target = _coerce_record(target_cap)
    pool = [_coerce_record(d) for d in distractor_pool if _coerce_record(d).name != target.name]
    sampled = random.Random(rng_seed).sample(pool, min(max(0, int(num_negatives)), len(pool)))
    candidates = [target, *sampled]
    docs_tokens = [tokenize_identifiers(_capability_index_text(r, include_manuals=False)) for r in candidates]
    precomputed = (docs_tokens, *_compute_bm25_and_idf(docs_tokens))
    verified, rejected = [], []
    for raw_q in candidate_queries:
        q = str(raw_q or "").strip()
        q_toks = tokenize_identifiers(q)
        if not q or not q_toks:
            rejected.append({"query": q, "reason": "empty_query", "best_distractor": "", "margin": 0.0})
        elif len(q_toks) == 1 and q_toks[0] in _GENERIC_COLLISION_VERBS:
            rejected.append({"query": q, "reason": "generic_single_verb", "best_distractor": "", "margin": 0.0})
        else:
            ranked = _hybrid_rank_candidates(q, candidates, include_manuals=False, precomputed=precomputed)
            t_row = next(r for r in ranked if r["name"] == target.name)
            b_dist = next((r for r in ranked if r["name"] != target.name), None)
            margin = round(t_row["score"] - (b_dist["score"] if b_dist is not None else 0.0), 6)
            if ranked[0]["name"] == target.name and t_row["score"] > 0.0 and margin > 0.0:
                verified.append(q)
            else:
                rejected.append({"query": q, "reason": "insufficient_discrimination",
                                 "best_distractor": b_dist["name"] if b_dist else "", "margin": margin})
    return {"target_name": target.name, "verified_queries": verified, "rejected_queries": rejected,
            "num_negatives_used": len(sampled), "rng_seed": rng_seed}


def compute_bor_bits(p_obs: float, depth_k: int, pool_size_n: int) -> float:
    """Compute Meta Bits-over-Random (BoR) gain in bits: log2(p_obs / (K / N))."""
    return math.log2(max(1e-9, float(p_obs)) / min(1.0, max(1, int(depth_k)) / max(1, int(pool_size_n))))


class BorDepthController:
    """MDP stopping policy and score-curve adaptive-K selector (BoR 2605.24660v2)."""

    def __init__(self, *, alpha: float = 0.25) -> None:
        self._alpha = max(0.01, min(1.0, float(alpha)))
        self._q_table: dict[tuple[int, int, int, int], list[float]] = {}

    def state_features(self, scores: Sequence[float], depth_k: int, pool_size_n: int) -> dict[str, float]:
        """Compute MDP state vector `[top_score, score_gap_1_k, spread, depth_k, pool_n, bor_opt_ceiling]`."""
        pool_n = max(1, pool_size_n)
        ceiling = compute_bor_bits(1.0, max(1, depth_k), pool_n)
        if not scores:
            return {"top_score": 0.0, "score_gap_1_k": 0.0, "spread": 0.0, "depth_k": float(depth_k), "pool_n": float(pool_n), "bor_opt_ceiling": ceiling}
        top, denom = float(scores[0]), max(float(scores[0]), 1e-9)
        k_idx, tail_idx = min(len(scores) - 1, max(0, depth_k - 1)), min(len(scores) - 1, 11)
        return {"top_score": top, "score_gap_1_k": max(0.0, (top - float(scores[k_idx])) / denom), "spread": max(0.0, (top - float(scores[tail_idx])) / denom), "depth_k": float(depth_k), "pool_n": float(pool_n), "bor_opt_ceiling": ceiling}

    def _discretize(self, feats: dict[str, float]) -> tuple[int, int, int, int]:
        return (min(4, int(feats["top_score"] * 4.0)), min(4, int(feats["score_gap_1_k"] * 10.0)),
                min(4, int(feats["spread"] * 8.0)), min(6, max(1, int(feats["depth_k"]) // 2 + 1)))

    def _q_values(self, state: tuple[int, int, int, int]) -> list[float]:
        return self._q_table.setdefault(state, [0.0, 0.0])

    def train_episode(
        self, ranked_is_relevant: Sequence[bool], *, step_cost: float = 0.01, gamma: float = 0.95, scores: Sequence[float] | None = None
    ) -> dict[str, float]:
        """Run one tabular Q-learning MDP episode over ranked relevance outcomes (0=STOP, 1=CONTINUE)."""
        n = len(ranked_is_relevant)
        if n == 0:
            return {"td_updates": 0.0, "total_positives": 0.0}
        total_pos = max(1, sum(1 for r in ranked_is_relevant if r))
        synth_scores = list(scores) if scores is not None else [max(0.05, 1.0 - 0.06 * i) for i in range(n)]
        updates, cum_hits = 0, 0
        for idx, is_rel in enumerate(ranked_is_relevant):
            k = idx + 1
            cum_hits += 1 if is_rel else 0
            recall_k = cum_hits / total_pos
            q_cur = self._q_values(self._discretize(self.state_features(synth_scores, k, n)))
            q_cur[0] += self._alpha * (recall_k - q_cur[0])
            nxt_val = max(self._q_values(self._discretize(self.state_features(synth_scores, k + 1, n)))) if idx + 1 < n else recall_k
            cont_target = (-float(step_cost) + float(gamma) * nxt_val) if idx + 1 < n else (recall_k - float(step_cost))
            q_cur[1] += self._alpha * (cont_target - q_cur[1])
            updates += 2
        return {"td_updates": float(updates), "total_positives": float(total_pos)}

    def select_depth(self, scores: Sequence[float], *, min_k: int = 1, max_k: int = 12, pool_size: int | None = None) -> int:
        """Select adaptive K: K=1..2 on sharp margins, expanding to K=6..12 on score plateaus."""
        if not scores:
            return 0
        lo = max(1, int(min_k))
        hi = min(len(scores), max(lo, int(max_k)))
        if hi == 1 or float(scores[0]) <= 0.0:
            return min(lo, len(scores))
        top, pool_n = float(scores[0]), (pool_size if pool_size is not None else len(scores))
        if lo <= 1 and len(scores) > 1 and ((top - float(scores[1])) / top) >= 0.35:
            return 1
        if lo <= 2 and len(scores) > 2 and (float(scores[1]) / top) >= 0.60 and ((top - float(scores[2])) / top) >= 0.35:
            return 2
        for k in range(lo, hi):
            nxt, cur = float(scores[k]), float(scores[k - 1])
            cum_drop, step_drop = (top - nxt) / top, (cur - nxt) / max(cur, 1e-9)
            if nxt <= 0.0 or cum_drop >= 0.35 or step_drop >= 0.22 or (k >= 6 and cum_drop >= 0.20):
                return k
            s_disc = self._discretize(self.state_features(scores, k, pool_n))
            if s_disc in self._q_table and self._q_table[s_disc][0] > self._q_table[s_disc][1] + 0.05 and k >= 6:
                return k
        return hi


def _resolve_prereqs_topo(selected_names: Sequence[str], registry: CapabilityRegistry) -> list[str]:
    """Resolve transitive prerequisite tool names in topological order without cycles."""
    selected_set, ordered, visited, visiting = set(selected_names), [], set(), set()

    def _visit(name: str, is_root: bool) -> None:
        if name in visiting or name in visited:
            return
        visiting.add(name)
        rec = registry.get(name)
        for dep in [*(rec.requires if rec is not None else ()), *_PREREQ_EDGES.get(name, ())]:
            if dep != name and registry.get(dep) is not None:
                _visit(dep, False)
        visiting.remove(name)
        visited.add(name)
        if not is_root and name not in selected_set and name not in ordered:
            ordered.append(name)

    for root in selected_names:
        _visit(root, True)
    return ordered


class ToolDiscoveryEngine:
    """Facade combining RE-Agent normalizer, hybrid collision-guarded scorer, BoR depth, prereq DAG, and 64-LRU."""

    def __init__(
        self, registry: CapabilityRegistry | None = None, *, embed_fn: Callable[[str], list[float]] | None = None,
        ollama_url: str | None = None, ollama_model: str = "nomic-embed-text",
        depth_controller: BorDepthController | None = None, cache_size: int = _DEFAULT_CACHE_SIZE,
    ) -> None:
        self._lock = threading.RLock()
        self.registry = registry if registry is not None else CapabilityRegistry()
        self._embed_fn, self._ollama_url, self._ollama_model = embed_fn, ollama_url, ollama_model
        self.depth_controller = depth_controller if depth_controller is not None else BorDepthController()
        self._cache_size = max(1, int(cache_size))
        self._lru_cache: OrderedDict[tuple[str, int, int, bool], dict[str, Any]] = OrderedDict()
        self._cache_version, self._indexed_version = -1, -1
        self._records, self._docs_tokens, self._idf, self._tf_list = [], [], {}, []
        self._avgdl, self._doc_vectors = 1.0, []
        self._rules: list[EntityNormalizationRule] = list(_BUILTIN_ENTITY_RULES)

    def _active_embed(self, text: str) -> list[float]:
        if self._embed_fn is not None:
            return self._embed_fn(text)
        if self._ollama_url and (vec := _ollama_embed(text, ollama_url=self._ollama_url, model=self._ollama_model)) is not None:
            return vec
        return _fallback_embed(text, self._idf)

    def rebuild_index(self) -> None:
        """Rebuild BM25, dense vectors, and RE-Agent entity rules when registry version changes."""
        with self._lock:
            self._records = self.registry.list_capabilities()
            self._docs_tokens = [tokenize_identifiers(_capability_index_text(r, include_manuals=True)) for r in self._records]
            self._idf, self._tf_list, self._avgdl = _compute_bm25_and_idf(self._docs_tokens)
            self._doc_vectors = [self._active_embed(_capability_index_text(r, include_manuals=True)) for r in self._records]
            self._rules = extract_entity_rules(self._records)
            self._indexed_version = self.registry.version
            if self._cache_version != self.registry.version:
                self._lru_cache.clear()
                self._cache_version = self.registry.version

    def discover(self, query: str, *, min_k: int = 1, max_k: int = 12, include_prereqs: bool = True) -> dict[str, Any]:
        """Discover minimal relevant capabilities with adaptive-K BoR depth, prereq DAG closure, and 64-LRU."""
        with self._lock:
            if self._indexed_version != self.registry.version:
                self.rebuild_index()
            elif self._cache_version != self.registry.version:
                self._lru_cache.clear()
                self._cache_version = self.registry.version
            norm_info = normalize_query_with_rules(query, self._rules)
            norm_query = norm_info["normalized_query"]
            cache_key = (norm_query.lower(), int(min_k), int(max_k), bool(include_prereqs))
            if cache_key in self._lru_cache:
                self._lru_cache.move_to_end(cache_key)
                cached = copy.deepcopy(self._lru_cache[cache_key])
                cached["cache_hit"] = True
                return cached
            if not self._records:
                return {"tools": [], "selected_k": 0, "bor_opt_bits": 0.0, "cache_hit": False,
                        "normalized_query": norm_query, "prereq_added": [], "entities": norm_info["entities"], "scores": []}
            ranked = _hybrid_rank_candidates(
                norm_query, self._records, include_manuals=True, embed_fn=self._active_embed,
                doc_vectors=self._doc_vectors, precomputed=(self._docs_tokens, self._idf, self._tf_list, self._avgdl),
                hinted_tools=norm_info["hinted_tools"],
            )
            selected_k = self.depth_controller.select_depth(
                [row["score"] for row in ranked], min_k=min_k, max_k=max_k, pool_size=len(self._records)
            )
            primary_rows = ranked[:selected_k]
            prereq_added = _resolve_prereqs_topo([r["name"] for r in primary_rows], self.registry) if include_prereqs else []
            tools_out = [row["record"].authoritative_spec() for row in primary_rows]
            for pname in prereq_added:
                if (prec := self.registry.get(pname)) is not None:
                    tools_out.append(prec.authoritative_spec())
            result: dict[str, Any] = {
                "tools": tools_out, "selected_k": selected_k,
                "bor_opt_bits": round(compute_bor_bits(1.0, selected_k, len(self._records)), 6) if selected_k > 0 else 0.0,
                "cache_hit": False, "normalized_query": norm_query, "prereq_added": prereq_added,
                "entities": norm_info["entities"],
                "scores": [{"name": r["name"], "score": r["score"], "bm25": r["bm25"], "dense": r["dense"],
                            "collision_dampened": r["collision_dampened"]} for r in primary_rows],
            }
            self._lru_cache[cache_key] = copy.deepcopy(result)
            if len(self._lru_cache) > self._cache_size:
                self._lru_cache.popitem(last=False)
            return result
