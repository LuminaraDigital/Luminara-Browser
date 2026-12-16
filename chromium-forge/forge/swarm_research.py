"""Phase 5A: Local-SLM Swarm Research, BRIDGE Verifier, Typed Decisions, Local Websets & PXP Steering.

Pure Python >= 3.11 stdlib (`forge/swarm_research.py`):
1. DAG planner (`parallel`, `sequential`, `backtracking`, `auto`) with dual-axis TTS budgets.
2. Local-SLM worker swarm + pooled-highlights judge (`llm_fn`/`sampling_fn` -> local/provider LLM -> extractive fallback).
3. BRIDGE fact-conflict verifier (`verify_claim_bridge`) with negation/numeric-mismatch checks.
4. Typed `decisions` evaluator (`evaluate_typed_decisions`) and Local Websets (`build_local_webset`).
5. PXP (Plan-Execute-Pause) steering state machine (`RATIFY`, `REFUTE`, `REVISE`, `REJECT`).
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from concurrent.futures import Future, ThreadPoolExecutor, wait
import hashlib, inspect, math, re, time
from typing import Any

from .llm_client import call_llm_completion, luminara_env_config
from .protocol_security import ContextDesensitizer
from .search_rank import sanitize_research_result, build_pooled_highlights, score_domain_trust, scrub_search_text, sign_citation_envelope, verify_citation_envelope
from .tool_discovery import tokenize_identifiers

__all__ = ["SwarmResearchEngine", "verify_claim_bridge", "evaluate_typed_decisions", "build_local_webset"]

_MAX_WORKERS_CAP, _BRIDGE_TRUST_FLOOR = 4, 0.40
_TTS_PRESETS: dict[str, dict[str, Any]] = {
    "speed": {"max_workers": 2, "max_depth": 1, "max_tokens": 2000, "max_wall_sec": 6.0},
    "balanced": {"max_workers": 3, "max_depth": 2, "max_tokens": 6000, "max_wall_sec": 12.0},
    "quality": {"max_workers": 4, "max_depth": 3, "max_tokens": 12000, "max_wall_sec": 20.0},
}
_VALID_STRATEGIES = frozenset({"auto", "parallel", "sequential", "backtracking"})
_VALID_PXP_ACTIONS = frozenset({"RATIFY", "REFUTE", "REVISE", "REJECT"})
_STOPWORDS = frozenset({"a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "could", "did", "do", "does", "for", "from", "had", "has", "have", "how", "in", "into", "is", "it", "its", "may", "might", "must", "of", "on", "or", "should", "that", "the", "their", "them", "there", "these", "they", "this", "to", "was", "were", "what", "when", "where", "which", "who", "will", "with", "would"})
_NEGATION_RE = re.compile(r"\b(?:not|never|no\s+longer|false|denied|cannot|can't|won't|doesn't|don't|didn't|isn't|aren't|wasn't|weren't|refuted|deprecated|incorrect|untrue|debunked|disproved|disproven|unsupported|prohibited|banned|fails|failed|no\s+evidence)\b", re.I)
_REFUTE_ONLY_RE = re.compile(r"\b(?:false|denied|refuted|deprecated|incorrect|untrue|debunked|disproved|disproven|contrary)\b", re.I)
_POS_CUES = frozenset({"yes", "true", "supported", "support", "supports", "confirmed", "verified", "enabled", "active", "approved", "passed", "stable", "recommended", "safe", "fast", "strong", "high", "reliable", "effective", "available", "production", "ready", "valid"})
_NEG_CUES = frozenset({"no", "false", "not", "never", "unsupported", "disabled", "deprecated", "refuted", "denied", "failed", "fails", "broken", "slow", "weak", "low", "unsafe", "risk", "vulnerable", "unavailable", "unreliable", "invalid", "blocked", "removed"})
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+")
_BRACKET_CITE_RE = re.compile(r"\[\d+\]")
_NUMBER_RE = re.compile(r"(?<![A-Za-z0-9_])-?\d+(?:\.\d+)?%?")
_EXPLICIT_SCORE_RE = re.compile(r"(?i)(?:score|rating|grade)\s*[:=]?\s*(-?\d+(?:\.\d+)?)|(-?\d+(?:\.\d+)?)\s*/\s*\d+(?:\.\d+)?")
_VERSION_RE = re.compile(r"\bv?\d+\.\d+(?:\.\d+)?\b", re.I)
_DATE_RE = re.compile(r"\b(?:20\d{2}-\d{2}-\d{2}|20\d{2}-\d{2}|(?:19|20)\d{2})\b")
_LICENSE_RE = re.compile(r"\b(MIT|Apache[- ]?2\.0|BSD(?:-\d-Clause)?|GPL(?:v[23])?|MPL[- ]?2\.0|ISC|Proprietary)\b", re.I)
_PRICE_RE = re.compile(r"(?:\$\s?\d+(?:,\d{3})*(?:\.\d+)?|\b(?:USD|EUR|GBP)\s?\d+(?:\.\d+)?|\bfree\b|\bopen[- ]source\b)", re.I)
_CLAUSE_SPLIT_RE = re.compile(r"\s*(?:;|\bvs\.?\b|\bversus\b|\band\b(?=\s+(?:how|what|why|compare)))\s*", re.I)


def _content_tokens(text: str) -> set[str]:
    return {t for t in tokenize_identifiers(text) if (len(t) >= 2 or t.isdigit()) and t not in _STOPWORDS}


def _extract_numbers(text: str) -> list[float]:
    return [float(raw.rstrip("%")) for raw in _NUMBER_RE.findall(_BRACKET_CITE_RE.sub(" ", text or "")) if re.fullmatch(r"-?\d+(?:\.\d+)?%?", raw)]


def _numbers_match(a: float, b: float) -> bool:
    return abs(a - b) <= 1e-6 or (abs(a) > 1e-6 and abs(a - b) / max(abs(a), abs(b)) <= 1e-4)


def _h_text(h: dict[str, Any]) -> str:
    ui = h.get("ui_view") if isinstance(h.get("ui_view"), dict) else {}
    return str(ui.get("highlight_text") or h.get("highlight_text") or h.get("text") or h.get("snippet") or "").strip()


def _h_score(h: dict[str, Any]) -> float:
    return float(h["score"]) if isinstance(h.get("score"), (int, float)) else 0.5


def _h_trust(h: dict[str, Any]) -> tuple[int, float]:
    if h.get("trust_score") is not None and h.get("trust_tier") is not None:
        return int(h["trust_tier"]), float(h["trust_score"])
    info = score_domain_trust(str(h.get("url") or "")) if h.get("url") else {"tier": 3, "trust_score": 0.68}
    return int(info["tier"]), float(info["trust_score"])


def _make_citation(h: dict[str, Any], reason: str) -> dict[str, Any]:
    tier, t_score = _h_trust(h)
    return {"url": str(h.get("url") or ""), "domain": str(h.get("domain") or ""), "trust_tier": tier, "trust_score": round(t_score, 4), "relevance_score": round(_h_score(h), 4), "excerpt": _h_text(h)[:280], "reason": reason, "citation_envelope": h.get("citation_envelope")}


def _relevant_highlights(query_text: str, highlights: Sequence[dict[str, Any]]) -> tuple[list[tuple[dict[str, Any], float, float]], int]:
    q_toks, matched, low_trust = _content_tokens(query_text), [], 0
    req = 1 if len(q_toks) <= 3 else 2
    for h in highlights or ():
        if not isinstance(h, dict):
            continue
        _, t_score = _h_trust(h)
        if t_score < _BRIDGE_TRUST_FLOOR:
            low_trust += 1
            continue
        if not (txt := _h_text(h)):
            continue
        overlap = len(q_toks & _content_tokens(txt)) if q_toks else 1
        if q_toks and overlap < req:
            continue
        matched.append((h, t_score * max(0.25, 0.6 * _h_score(h) + 0.4 * ((overlap / max(1, len(q_toks))) if q_toks else 0.5)), t_score))
    return matched, low_trust


def _polarity_signal(text: str) -> tuple[bool, int, int]:
    toks = tokenize_identifiers(text)
    return bool(_NEGATION_RE.search(text)), sum(1 for t in toks if t in _POS_CUES), sum(1 for t in toks if t in _NEG_CUES)


def verify_claim_bridge(
    claim: str, evidence_docs: Sequence[dict[str, Any]], *, signer: Any = None, desensitizer: ContextDesensitizer | None = None,
) -> dict[str, Any]:
    """BRIDGE fact-conflict verifier analyzing polarity, negations, and numeric mismatches."""
    clean_claim = str(claim or "").strip()
    desens = desensitizer if desensitizer is not None else ContextDesensitizer()
    if not clean_claim or not evidence_docs:
        return {"claim": desens.desensitize_text(clean_claim, level="standard"), "verdict": "INSUFFICIENT", "confidence": 0.0, "supporting_citations": [], "contradicting_citations": [], "conflict_summary": "Insufficient evidence documents provided to verify claim.", "trust_threshold": _BRIDGE_TRUST_FLOOR, "filtered_low_trust_count": 0}

    pooled = build_pooled_highlights(clean_claim, list(evidence_docs), relevance_floor=0.12, relative_gap=0.80, max_highlights=12, signer=signer, desensitizer=desens)
    c_toks, c_neg, c_nums = _content_tokens(clean_claim), bool(_NEGATION_RE.search(clean_claim)), _extract_numbers(clean_claim)
    matched, low_trust_cnt = _relevant_highlights(clean_claim, pooled.get("highlights") or ())
    sup_cits, con_cits, sup_w, con_w = [], [], 0.0, 0.0

    for h, weight, _ in matched:
        txt = _h_text(h)
        sents = [s.strip() for s in _SENTENCE_SPLIT_RE.split(txt) if s.strip()]
        rel = [s for s in sents if len(c_toks & _content_tokens(s)) >= (1 if len(c_toks) <= 2 else 2)]
        probe = " ".join(rel) if rel else txt
        ev_nums = _extract_numbers(probe)
        if c_nums and ev_nums and any(not any(_numbers_match(cn, en) for en in ev_nums) for cn in c_nums):
            con_w += weight
            con_cits.append(_make_citation(h, "numeric_mismatch"))
        elif (bool(_NEGATION_RE.search(probe)) != c_neg) or (not c_neg and bool(_REFUTE_ONLY_RE.search(probe))):
            con_w += weight
            con_cits.append(_make_citation(h, "negation_conflict"))
        else:
            sup_w += weight
            sup_cits.append(_make_citation(h, "supporting_match"))

    tot = sup_w + con_w
    if tot <= 0.0:
        verdict, conf, summary = "INSUFFICIENT", 0.0, "No trust-eligible (>= 0.40) evidence matched the claim."
    elif sup_w > 0.0 and con_w > 0.0 and min(sup_w, con_w) / tot >= 0.25:
        verdict, conf = "CONFLICTING", round(min(1.0, max(0.25, 0.5 + 0.5 * abs(sup_w - con_w) / tot)), 4)
        summary = f"Conflicting evidence: {len(sup_cits)} supporting vs {len(con_cits)} contradicting sources."
    elif sup_w >= con_w and sup_w > 0.0:
        avg_t = sum(c["trust_score"] for c in sup_cits) / len(sup_cits)
        verdict, conf = "SUPPORTED", round(min(1.0, (sup_w / tot) * min(1.0, 0.55 + 0.22 * len(sup_cits)) * avg_t), 4)
        summary = f"Supported across {len(sup_cits)} trust-verified source(s)."
    else:
        avg_t = sum(c["trust_score"] for c in con_cits) / len(con_cits)
        verdict, conf = "REFUTED", round(min(1.0, (con_w / tot) * min(1.0, 0.55 + 0.22 * len(con_cits)) * avg_t), 4)
        summary = f"Refuted across {len(con_cits)} trust-verified source(s) ({', '.join(sorted({c['reason'] for c in con_cits}))})."

    return desens.desensitize_payload({"claim": clean_claim, "verdict": verdict, "confidence": conf, "supporting_citations": sup_cits, "contradicting_citations": con_cits, "conflict_summary": summary, "trust_threshold": _BRIDGE_TRUST_FLOOR, "filtered_low_trust_count": low_trust_cnt}, level="standard")


def _eval_noul(matched: list[tuple[dict[str, Any], float, float]], cits: list[dict[str, Any]]) -> dict[str, Any]:
    if not matched:
        return {"type": "noul", "value": None, "confidence": 0.0, "citations": [], "rationale": "Insufficient trust-eligible evidence."}
    pos_w = sum(w for h, w, _ in matched if not (_polarity_signal(_h_text(h))[0] or _polarity_signal(_h_text(h))[2] > _polarity_signal(_h_text(h))[1]))
    neg_w = sum(w for h, w, _ in matched) - pos_w
    tot = pos_w + neg_w
    if tot <= 0.0 or (pos_w > 0.0 and neg_w > 0.0 and min(pos_w, neg_w) / tot >= 0.40):
        return {"type": "noul", "value": None, "confidence": 0.25 if tot > 0 else 0.0, "citations": cits, "rationale": "Evidence is balanced or inconclusive."}
    val = pos_w > neg_w
    return {"type": "noul", "value": val, "confidence": round(min(1.0, (pos_w if val else neg_w) / tot), 4), "citations": cits, "rationale": f"{'Affirmative' if val else 'Negative'} consensus across {len(cits)} source(s)."}


def _eval_choice(spec: dict[str, Any], matched: list[tuple[dict[str, Any], float, float]], cits: list[dict[str, Any]]) -> dict[str, Any]:
    options = [str(o) for o in (spec.get("options") or ()) if str(o).strip()]
    if not matched or not options:
        return {"type": "choice", "value": None, "options": options, "confidence": 0.0, "citations": [], "rationale": "No supported option found."}
    scores = {opt: 0.0 for opt in options}
    for h, w, _ in matched:
        txt = _h_text(h)
        low, t_toks = txt.lower(), set(tokenize_identifiers(txt))
        for opt in options:
            o_low, o_toks = opt.lower(), (_content_tokens(opt) or set(tokenize_identifiers(opt)))
            exact = 1.5 if re.search(rf"(?i)(?<!\w){re.escape(o_low)}(?!\w)", low) else 0.0
            hit = (len(o_toks & t_toks) / max(1, len(o_toks))) if o_toks else 0.0
            if exact > 0.0 or hit > 0.0:
                neg = bool(re.search(rf"(?i)\b(?:not|never|avoid|deprecated)\s+{re.escape(o_low)}\b", low))
                scores[opt] += w * (exact + hit) * (-0.5 if neg else 1.0)
    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
    best_opt, best_sc = ranked[0]
    if best_sc <= 0.0:
        return {"type": "choice", "value": None, "options": options, "confidence": 0.0, "citations": cits, "rationale": "No candidate option received positive evidence."}
    pos_sum = sum(max(0.0, s) for _, s in ranked)
    return {"type": "choice", "value": best_opt, "options": options, "confidence": round(min(1.0, best_sc / pos_sum), 4) if pos_sum > 0 else 0.5, "citations": cits, "rationale": f"Selected {best_opt!r} from {len(cits)} source(s)."}


def _eval_score(spec: dict[str, Any], matched: list[tuple[dict[str, Any], float, float]], cits: list[dict[str, Any]]) -> dict[str, Any]:
    lo = 0.0 if (rl := spec.get("min")) is None or not math.isfinite(float(rl)) else float(rl)
    hi = 10.0 if (rh := spec.get("max")) is None or not math.isfinite(float(rh)) else float(rh)
    if hi < lo:
        lo, hi = hi, lo
    if not matched:
        return {"type": "score", "value": None, "min": lo, "max": hi, "confidence": 0.0, "citations": [], "rationale": "Insufficient evidence for bounded score."}
    pos_t = neg_t = w_sum = 0.0
    explicit: list[float] = []
    for h, w, _ in matched:
        txt = _h_text(h)
        has_neg, pos_c, neg_c = _polarity_signal(txt)
        pos_t += w * (pos_c + (0.0 if has_neg else 1.0))
        neg_t += w * (neg_c + (1.0 if has_neg else 0.0))
        w_sum += w
        explicit.extend(vf for g1, g2 in _EXPLICIT_SCORE_RE.findall(txt) if lo <= (vf := float(g1 or g2)) <= hi)
    pol = pos_t / max(1e-6, pos_t + neg_t)
    avg_ev = min(1.0, sum(_h_score(h) * t for h, _, t in matched) / max(1, len(matched)))
    cal = lo + (hi - lo) * min(1.0, max(0.0, 0.75 * pol + 0.25 * avg_ev))
    if explicit:
        cal = 0.5 * (sum(explicit) / len(explicit)) + 0.5 * cal
    return {"type": "score", "value": round(max(lo, min(hi, cal)), 3), "min": lo, "max": hi, "confidence": round(min(1.0, w_sum / max(1, len(matched))), 4), "citations": cits, "rationale": f"Calibrated in [{lo}, {hi}] from {len(cits)} source(s)."}


def evaluate_typed_decisions(
    decisions_spec: dict[str, dict[str, Any]], highlights: Sequence[dict[str, Any]], *, desensitizer: ContextDesensitizer | None = None,
) -> dict[str, dict[str, Any]]:
    """Evaluate Exa-style typed decisions (`noul`, `choice`, `score`) grounded in highlights."""
    desens = desensitizer if desensitizer is not None else ContextDesensitizer()
    results: dict[str, dict[str, Any]] = {}
    for fname, spec in (decisions_spec or {}).items():
        if not isinstance(spec, dict):
            continue
        dtype = str(spec.get("type") or "noul").strip().lower()
        ctx = " ".join(p for p in (fname, str(spec.get("question") or ""), str(spec.get("description") or "")) if p)
        if dtype == "choice" and isinstance(spec.get("options"), (list, tuple)):
            ctx += " " + " ".join(str(o) for o in spec["options"])
        matched, _ = _relevant_highlights(ctx, highlights)
        if not matched and highlights and not _content_tokens(ctx):
            matched = [(h, _h_score(h) * _h_trust(h)[1], _h_trust(h)[1]) for h in highlights if isinstance(h, dict) and _h_trust(h)[1] >= _BRIDGE_TRUST_FLOOR and _h_text(h)]
        cits = [_make_citation(h, f"decision_{dtype}") for h, _, _ in matched[:4]]
        if dtype == "noul":
            results[fname] = _eval_noul(matched, cits)
        elif dtype == "choice":
            results[fname] = _eval_choice(spec, matched, cits)
        elif dtype == "score":
            results[fname] = _eval_score(spec, matched, cits)
        else:
            results[fname] = {"type": dtype, "value": None, "confidence": 0.0, "citations": [], "rationale": f"Unsupported decision type {dtype!r}."}
    return desens.desensitize_payload(results, level="standard")


def _extract_field_value(field: str, block: str, url: str, title: str, trust: dict[str, Any], q_toks: set[str]) -> str | None:
    norm_f = field.strip().lower().replace(" ", "_")
    pat_f = re.escape(field.strip()).replace(r"\_", r"[\s_-]+").replace(r"\ ", r"[\s_-]+")
    if (m := re.compile(rf"(?im)(?:^|[\n|;])\s*(?:[-*]|\d+\.)?\s*(?:\*\*)?{pat_f}(?:\*\*)?\s*[:=]\s*([^\n|;]+)").search(block)) and (val := m.group(1).strip().strip("*` ")):
        return val[:200]
    if norm_f in ("url", "source_url", "link"):
        return url or None
    if norm_f in ("domain", "host"):
        return str(trust.get("domain") or "") or None
    if norm_f in ("title", "name", "entity", "project", "company"):
        if m := re.match(r"^\s*(?:[-*]\s+|\d+\.\s+|#+\s+)?\*\*([^*]{2,80})\*\*", block):
            return m.group(1).strip()
        if m := re.match(r"^\s*(?:[-*]|\d+\.)\s+([A-Za-z0-9][A-Za-z0-9 ._/-]{1,60})\s*:", block):
            return m.group(1).strip()
        if title:
            return title.split("|")[0].split(" - ")[0].strip()[:120] or None
        first = block.splitlines()[0].strip(" -*#") if block.splitlines() else ""
        return first[:80] if first and len(first.split()) <= 8 else None
    for keys, rx, grp in ((("version", "release"), _VERSION_RE, 0), (("date", "published_date", "year", "release_date"), _DATE_RE, 0), (("license",), _LICENSE_RE, 1), (("price", "pricing", "cost"), _PRICE_RE, 0)):
        if norm_f in keys:
            return m.group(grp) if (m := rx.search(block)) else None
    if norm_f in ("summary", "description") and (sents := [s.strip() for s in _SENTENCE_SPLIT_RE.split(block) if s.strip()]):
        return max(sents, key=lambda s: len(q_toks & _content_tokens(s)))[:240]
    if m := re.compile(rf"(?i)\b{pat_f}\b\s+(?:is|are|uses|supports)\s+([^.;\n]+)").search(block):
        return m.group(1).strip()[:160]
    return None


def build_local_webset(
    query: str, fields: Sequence[str], docs: Sequence[dict[str, Any]], *, signer: Any = None, desensitizer: ContextDesensitizer | None = None,
) -> dict[str, Any]:
    """Extract deduplicated entity rows with per-cell provenance (`url`, `trust_tier`, `citation_envelope`)."""
    desens = desensitizer if desensitizer is not None else ContextDesensitizer()
    clean_fields = [str(f).strip() for f in (fields or ()) if str(f).strip()]
    q_toks, rows_by_key, raw_rows, now_ms = _content_tokens(query), {}, 0, int(time.time() * 1000)

    for doc in docs or ():
        if not isinstance(doc, dict):
            continue
        url, raw_title = str(doc.get("url") or "").strip(), str(doc.get("title") or "").strip()
        raw_text = str(doc.get("text") if doc.get("text") is not None else (doc.get("content") or doc.get("snippet") or ""))
        if not raw_text.strip() and not raw_title:
            continue
        safe_title = desens.desensitize_text(scrub_search_text(raw_title, fence=False, origin=url)["cleaned_text"], level="standard") if raw_title else ""
        scrubbed = scrub_search_text(raw_text, fence=False, origin=url)
        safe_text = desens.desensitize_text(scrubbed["cleaned_text"], level="standard")
        safe_sha = hashlib.sha256(safe_text.encode("utf-8")).hexdigest()
        trust = score_domain_trust(url)
        env = sign_citation_envelope(url, safe_sha, int(doc.get("fetched_at_ms") or now_ms), str(doc.get("fetch_tier") or "webset"), float(trust["trust_score"]), [safe_sha], signer) if signer is not None and url else None
        prov = {"url": url, "trust_tier": int(trust["tier"]), "trust_score": float(trust["trust_score"]), "citation_envelope": env}
        lines = [ln.rstrip() for ln in safe_text.splitlines() if ln.strip()]
        kv_lines = [ln for ln in lines if re.search(r"[:=].+[|;]", ln) or re.match(r"^\s*(?:[-*]|\d+\.)\s+\S.+?:", ln)]
        for block in (kv_lines if len(kv_lines) >= 2 else [safe_text]):
            cells = {f: {"value": _extract_field_value(f, block, url, safe_title, trust, q_toks), "provenance": dict(prov)} for f in clean_fields}
            if not any(c["value"] is not None for c in cells.values()):
                continue
            raw_rows += 1
            id_val = next((cells[f]["value"] for f in clean_fields if f.lower() in ("name", "entity", "title", "project", "company") and cells[f]["value"]), None) or (cells[clean_fields[0]]["value"] if clean_fields else None)
            dkey = re.sub(r"[^a-z0-9]+", "_", str(id_val or url).lower()).strip("_") or f"row_{raw_rows}"
            if dkey not in rows_by_key:
                rows_by_key[dkey] = {"entity_key": dkey, "cells": cells, "source_urls": [url] if url else []}
            else:
                ex = rows_by_key[dkey]
                if url and url not in ex["source_urls"]:
                    ex["source_urls"].append(url)
                for f in clean_fields:
                    nc = cells[f]
                    if nc["value"] is not None and (ex["cells"][f]["value"] is None or nc["provenance"]["trust_score"] > ex["cells"][f]["provenance"]["trust_score"]):
                        ex["cells"][f] = nc

    rows = list(rows_by_key.values())
    return desens.desensitize_payload({"query": str(query or "").strip(), "fields": clean_fields, "rows": rows, "row_count": len(rows), "deduplicated_count": max(0, raw_rows - len(rows))}, level="standard")


def _decompose_topic(topic: str, max_branches: int) -> list[str]:
    clean = " ".join(str(topic or "").split())
    if not clean:
        return []
    parts = [p.strip(" ,.;:") for p in _CLAUSE_SPLIT_RE.split(clean) if len(p.strip()) >= 4]
    cands = [clean] + (parts if len(parts) > 1 else [f"{clean} technical specification evidence", f"{clean} benchmark limitations comparison", f"{clean} primary documentation verification"])
    out, seen = [], set()
    for q in cands:
        if q.lower() not in seen:
            seen.add(q.lower())
            out.append(q)
        if len(out) >= max_branches:
            break
    return out


def _refine_hop_queries(topic: str, highlights: Sequence[dict[str, Any]], seen: set[str], max_branches: int) -> list[str]:
    t_toks, counts = _content_tokens(topic), {}
    for h in highlights:
        for tok in _content_tokens(_h_text(h)):
            if tok not in t_toks and not tok.isdigit() and len(tok) >= 4:
                counts[tok] = counts.get(tok, 0) + 1
    top = [t for t, _ in sorted(counts.items(), key=lambda kv: kv[1], reverse=True)]
    refined: list[str] = []
    for i in range(0, min(len(top), max_branches * 2), 2):
        q = f"{topic} {' '.join(top[i : i + 2])}".strip()
        if q.lower() not in seen:
            seen.add(q.lower())
            refined.append(q)
        if len(refined) >= max_branches:
            break
    return refined


def _backtrack_query(query: str, topic: str, seen: set[str]) -> str | None:
    core = [t for t in tokenize_identifiers(query) if t not in _STOPWORDS and len(t) >= 3][:4]
    cand = " ".join(core) if core else topic
    if cand and cand.lower() not in seen:
        seen.add(cand.lower())
        return cand
    return None


def _invoke_search(runtime: Any, search_fn: Callable[..., Any] | None, query: str, max_results: int, *, remaining_wall: float | None = None) -> list[dict[str, Any]]:
    docs, now_ms = [], int(time.time() * 1000)
    if search_fn is not None:
        try:
            raw = search_fn(query, max_results=max_results) if "max_results" in inspect.signature(search_fn).parameters else search_fn(query)
        except Exception:  # noqa: BLE001
            return []
        for item in (raw.get("results") if isinstance(raw, dict) else raw) or ():
            it = item.to_dict() if hasattr(item, "to_dict") else item
            if isinstance(it, dict):
                txt = str(it.get("text") if it.get("text") is not None else (it.get("content") or it.get("snippet") or ""))
                docs.append({"url": str(it.get("url") or it.get("canonical_url") or ""), "title": str(it.get("title") or ""), "text": txt, "fetched_at_ms": int(it.get("fetched_at_ms") or now_ms), "fetch_tier": str(it.get("fetch_tier") or it.get("source") or "search_fn")})
        return docs
    disc = getattr(runtime, "search_discovery", None)
    if disc is None:
        return []
    try:
        cands = list((disc.search(query, max_results=max_results) or {}).get("results") or ())
    except Exception:  # noqa: BLE001
        return []
    fetched: dict[str, dict[str, Any]] = {}
    if (fetcher := getattr(runtime, "search_fetcher", None)) is not None and cands:
        try:
            b_kw = {"batch_timeout_s": max(0.2, min(15.0, float(remaining_wall)))} if remaining_wall is not None else {}
            for it in (fetcher.fetch_batch([c.canonical_url for c in cands[:max_results]], **b_kw) or {}).get("results") or ():
                if isinstance(it, dict) and (it.get("requested_url") or it.get("url")):
                    fetched[str(it.get("requested_url") or it["url"])] = it
        except Exception:  # noqa: BLE001
            pass
    for c in cands:
        fd = fetched.get(c.canonical_url, {})
        docs.append({"url": str(fd.get("url") or c.canonical_url), "title": str(fd.get("title") or c.title or ""), "text": str(fd.get("text") or c.snippet or ""), "fetched_at_ms": now_ms, "fetch_tier": str(fd.get("tier") or c.source or "discovery")})
    return docs


def _extract_reply(res: Any) -> str:
    if isinstance(res, dict):
        c = res.get("content")
        return str(c.get("text") or "").strip() if isinstance(c, dict) else str(res.get("text") or c or "").strip()
    return str(res or "").strip()


def _extractive_fallback(topic: str, highlights: Sequence[dict[str, Any]]) -> str:
    if not highlights:
        return f"No verifiable highlights were retrieved for topic: {topic}."
    t_toks, lines, seen = _content_tokens(topic), [], set()
    for idx, h in enumerate(highlights[:5], 1):
        txt = _h_text(h)
        sents = [s.strip() for s in _SENTENCE_SPLIT_RE.split(txt) if len(s.strip()) >= 15]
        best = max(sents, key=lambda s: len(t_toks & _content_tokens(s))) if sents else txt[:220]
        if best.lower() not in seen:
            seen.add(best.lower())
            lines.append(f"- {best} [{idx}] ({h.get('domain') or h.get('url') or 'source'}, T{h.get('trust_tier', 3)})")
    return f"Grounded summary for '{topic}':\n" + "\n".join(lines)


def _pruned_node(nid: str, query: str, depth: int, status: str, dur: float = 0.0) -> dict[str, Any]:
    return {"node_id": nid, "query": query, "depth": depth, "status": status, "pruned": True, "top_score": 0.0, "kept_count": 0, "docs": [], "highlights": [], "tokens_used": 0, "duration_sec": dur}


class SwarmResearchEngine:
    """DAG-planned local-SLM swarm research engine with TTS budgets, BRIDGE, typed decisions, Websets & PXP."""

    def __init__(self, runtime: Any = None, *, search_fn: Callable[..., Any] | None = None, llm_fn: Callable[..., Any] | None = None, sampling_fn: Callable[[dict[str, Any]], Any] | None = None, signer: Any = None, desensitizer: ContextDesensitizer | None = None) -> None:
        self.runtime = runtime
        self._search_fn, self._llm_fn, self._sampling_fn = search_fn, llm_fn, sampling_fn
        self.signer = signer if signer is not None else getattr(runtime, "signer", None)
        self.desensitizer = desensitizer if desensitizer is not None else (getattr(runtime, "desensitizer", None) or ContextDesensitizer())

    def _run_worker(self, node_id: str, query: str, depth: int, search_fn: Callable[..., Any] | None, min_branch_score: float, *, remaining_wall: float | None = None) -> dict[str, Any]:
        t0 = time.monotonic()
        docs = _invoke_search(self.runtime, search_fn, query, 5, remaining_wall=remaining_wall)
        pooled = build_pooled_highlights(query, docs, relevance_floor=0.15, relative_gap=0.45, max_highlights=4, signer=self.signer, desensitizer=self.desensitizer)
        hl = list(pooled.get("highlights") or ())
        kept, top_s = int(pooled.get("selected_count") or 0), float(pooled.get("top_score") or 0.0)
        if hl and float(hl[0].get("bm25_score") or 0.0) <= 0.0 and float(hl[0].get("dense_score") or 0.0) < 0.25:
            top_s = round(min(top_s, float(hl[0].get("dense_score") or 0.0)), 6)
        pruned = (kept == 0) or (top_s < min_branch_score)
        est_tok = max(16, (len(query) + sum(len(str(h.get("model_view") or "")) for h in hl)) // 4)
        return {"node_id": node_id, "query": query, "depth": depth, "status": "PRUNED" if pruned else "COMPLETED", "pruned": pruned, "top_score": top_s, "kept_count": kept, "docs": [] if pruned else docs, "highlights": [] if pruned else hl, "tokens_used": est_tok, "duration_sec": round(time.monotonic() - t0, 4)}

    def _evaluate_pxp(self, phase: str, depth: int, topic: str, sub_queries: list[str], pxp_callback: Callable[[dict[str, Any]], Any] | None, pxp_action: str | None, revised_queries: Sequence[str] | None, pxp_history: list[dict[str, Any]], pruned_branches: list[dict[str, Any]], nodes_completed: int, tokens_used: int, t_start: float) -> tuple[str, list[str]]:
        ckpt = {"phase": phase, "depth": depth, "topic": topic, "sub_queries": list(sub_queries), "nodes_completed": nodes_completed, "tokens_used": tokens_used, "elapsed_sec": round(time.monotonic() - t_start, 4)}
        raw = pxp_callback(ckpt) if pxp_callback is not None else ({"action": pxp_action, "sub_queries": list(revised_queries or ())} if (pxp_action is not None and phase == "plan") else None)
        if raw is None:
            return "RATIFY", sub_queries
        act = str(raw.get("action") if isinstance(raw, dict) else raw).strip().upper() or "RATIFY"
        new_qs = [str(q).strip() for q in ((raw.get("sub_queries") if isinstance(raw, dict) else revised_queries) or ()) if str(q).strip()]
        if act not in _VALID_PXP_ACTIONS:
            raise ValueError(f"Unsupported PXP action: {act!r}")
        pxp_history.append({"phase": phase, "depth": depth, "action": act, "sub_queries": list(sub_queries)})
        if act == "REVISE" and new_qs:
            return act, new_qs
        if act == "REFUTE" and sub_queries:
            pruned_branches.append(_pruned_node(f"{phase}_{depth}_pxp0", sub_queries[0], depth, "PRUNED_PXP_REFUTED"))
            return act, sub_queries[1:]
        return act, sub_queries

    def _synthesize(self, topic: str, highlights: Sequence[dict[str, Any]], *, remaining_tokens: int, remaining_wall: float, llm_fn: Callable[..., Any] | None, sampling_fn: Callable[[dict[str, Any]], Any] | None) -> tuple[str, str, int]:
        if remaining_tokens >= 64 and remaining_wall >= 0.05 and highlights:
            safe_topic = self.desensitizer.desensitize_text(topic, level="standard")
            ctx = "\n".join(f"[{i}] ({h.get('domain') or h.get('url') or 'source'}) {scrub_search_text(_h_text(h), fence=False, origin=str(h.get('url') or ''))['cleaned_text']}" for i, h in enumerate(highlights[:6], 1) if _h_text(h))
            sys_p = "Synthesize a concise, factual answer using ONLY the fenced evidence snippets. Cite sources as [1], [2]."
            usr_p = f"Topic: {safe_topic}\n\n{scrub_search_text(ctx, fence=True, origin='swarm_judge')['text']}"
            max_tok = min(600, remaining_tokens)
            if llm_fn is not None:
                try:
                    sig = inspect.signature(llm_fn)
                    if "system_prompt" in sig.parameters and "user_prompt" in sig.parameters:
                        raw = llm_fn(system_prompt=sys_p, user_prompt=usr_p)
                    elif len(sig.parameters) >= 2:
                        raw = llm_fn(sys_p, usr_p)
                    elif "system_prompt" in sig.parameters:
                        raw = llm_fn(usr_p, system_prompt=sys_p)
                    else:
                        raw = llm_fn(f"{sys_p}\n\n{usr_p}")
                    if reply := _extract_reply(raw):
                        return reply, "injectable_llm", max(16, len(reply) // 4)
                except Exception:  # noqa: BLE001
                    pass
            if sampling_fn is not None:
                try:
                    raw = sampling_fn({"messages": [{"role": "user", "content": {"type": "text", "text": usr_p}}], "systemPrompt": sys_p, "maxTokens": max_tok, "temperature": 0.2})
                    if reply := _extract_reply(raw):
                        return reply, "mcp_sampling", max(16, len(reply) // 4)
                except Exception:  # noqa: BLE001
                    pass
            llm_cfg = getattr(getattr(self.runtime, "team_hub", None), "llm_config", None)
            cfg = llm_cfg.get_runtime_config() if callable(getattr(llm_cfg, "get_runtime_config", None)) else {}
            if not (isinstance(cfg, dict) and cfg.get("configured")):
                cfg = luminara_env_config() or {}
            if isinstance(cfg, dict) and cfg.get("configured"):
                try:
                    if reply := call_llm_completion(str(cfg["provider"]), api_key=str(cfg.get("api_key") or ""), model=str(cfg.get("model") or ""), base_url=str(cfg.get("base_url") or ""), user_prompt=usr_p, system_prompt=sys_p, max_tokens=max_tok, timeout=min(20.0, max(0.5, remaining_wall))):
                        return reply, "local_llm", max(16, len(reply) // 4)
                except Exception:  # noqa: BLE001
                    pass
        fb = _extractive_fallback(topic, highlights)
        return fb, "extractive_fallback", max(8, len(fb) // 4)

    def _run_batch(self, batch: list[str], depth: int, norm_strat: str, eff_w: int, eff_tok: int, tokens_used: int, deadline: float, act_search: Callable[..., Any] | None, min_branch_score: float) -> tuple[list[dict[str, Any]], bool]:
        lvl_res: list[dict[str, Any]] = []
        if norm_strat == "sequential" or len(batch) == 1 or eff_w == 1:
            for idx, q in enumerate(batch):
                rem_w = deadline - time.monotonic()
                if rem_w <= 0.0 or tokens_used >= eff_tok:
                    return lvl_res, rem_w <= 0.0
                r = self._run_worker(f"d{depth}_n{idx}", q, depth, act_search, min_branch_score, remaining_wall=rem_w)
                lvl_res.append(r)
                tokens_used += r["tokens_used"]
            return lvl_res, time.monotonic() >= deadline
        pool = ThreadPoolExecutor(max_workers=min(eff_w, len(batch)))
        timed_out = False
        try:
            rem = max(0.01, deadline - time.monotonic())
            fmap: dict[Future[dict[str, Any]], tuple[str, str]] = {pool.submit(self._run_worker, f"d{depth}_n{idx}", q, depth, act_search, min_branch_score, remaining_wall=rem): (f"d{depth}_n{idx}", q) for idx, q in enumerate(batch)}
            done, not_done = wait(fmap.keys(), timeout=rem)
            for fut in done:
                nid, nq = fmap[fut]
                try:
                    lvl_res.append(fut.result())
                except Exception:  # noqa: BLE001
                    lvl_res.append(_pruned_node(nid, nq, depth, "PRUNED"))
            if not_done:
                timed_out = True
                for fut in not_done:
                    fut.cancel()
                    lvl_res.append(_pruned_node(*fmap[fut], depth, "TIMEOUT", round(rem, 4)))
        finally:
            pool.shutdown(wait=False, cancel_futures=True)
        return lvl_res, timed_out

    def research(
        self, topic: str, *, mode: str = "balanced", strategy: str = "auto", max_steps: int = 6,
        max_workers: int | None = None, max_depth: int | None = None, max_tokens: int | None = None, max_wall_sec: float | None = None,
        min_branch_score: float = 0.20, decisions: dict[str, dict[str, Any]] | None = None, webset_fields: Sequence[str] | None = None,
        verify_claim: str | None = None, pxp_callback: Callable[[dict[str, Any]], Any] | None = None, pxp_action: str | None = None,
        revised_queries: Sequence[str] | None = None, search_fn: Callable[..., Any] | None = None, llm_fn: Callable[..., Any] | None = None, sampling_fn: Callable[[dict[str, Any]], Any] | None = None,
    ) -> dict[str, Any]:
        """Run DAG-planned swarm research with TTS budget, pooled judge, BRIDGE, decisions, Websets, and PXP."""
        clean_topic = str(topic or "").strip()
        if not clean_topic:
            raise ValueError("research requires a non-empty 'topic'")
        norm_mode, norm_strat = (mode or "balanced").strip().lower(), (strategy or "auto").strip().lower()
        if norm_mode not in _TTS_PRESETS:
            raise ValueError(f"Unsupported TTS mode {mode!r}")
        if norm_strat not in _VALID_STRATEGIES:
            raise ValueError(f"Unsupported DAG strategy {strategy!r}")

        preset = _TTS_PRESETS[norm_mode]
        eff_w = max(1, min(_MAX_WORKERS_CAP, int(preset["max_workers"] if max_workers is None else max_workers)))
        eff_d = max(1, int(preset["max_depth"] if max_depth is None else max_depth))
        eff_tok = max(128, int(preset["max_tokens"] if max_tokens is None else max_tokens))
        eff_wall = max(0.05, float(preset["max_wall_sec"] if max_wall_sec is None else max_wall_sec))
        eff_steps, t_start = max(1, int(max_steps)), time.monotonic()
        deadline = t_start + eff_wall
        act_search, act_llm, act_sampling = (search_fn or self._search_fn), (llm_fn or self._llm_fn), (sampling_fn or self._sampling_fn)
        sub_queries = _decompose_topic(clean_topic, 1 if norm_strat == "sequential" else eff_w)
        pxp_history, pruned_branches, dag_nodes, pooled_docs, seen_urls, tokens_used, timed_out = [], [], [], [], set(), 0, False

        def _budget_meta() -> dict[str, Any]:
            return {"max_workers": eff_w, "max_depth": eff_d, "max_tokens": eff_tok, "max_wall_sec": eff_wall, "max_steps": eff_steps, "tokens_used": tokens_used, "elapsed_sec": round(time.monotonic() - t_start, 4), "timed_out": timed_out}

        def _paused() -> dict[str, Any]:
            return self.desensitizer.desensitize_payload({"ok": False, "status": "PAUSED_PXP_REJECTED", "topic": clean_topic, "mode": norm_mode, "strategy": norm_strat, "pxp_history": pxp_history, "dag_nodes": dag_nodes, "pruned_branches": pruned_branches, "synthesis": "", "highlights": [], "citations": [], "budget": _budget_meta()}, level="standard")

        act, sub_queries = self._evaluate_pxp("plan", 0, clean_topic, sub_queries, pxp_callback, pxp_action, revised_queries, pxp_history, pruned_branches, 0, 0, t_start)
        if act == "REJECT":
            return _paused()

        seen_q = {q.lower() for q in sub_queries}
        for depth in range(eff_d):
            if not sub_queries or len(dag_nodes) >= eff_steps or tokens_used >= eff_tok or time.monotonic() >= deadline:
                timed_out = timed_out or (time.monotonic() >= deadline)
                break
            batch = sub_queries[: max(1, eff_steps - len(dag_nodes))]
            lvl_res, batch_to = self._run_batch(batch, depth, norm_strat, eff_w, eff_tok, tokens_used, deadline, act_search, min_branch_score)
            timed_out = timed_out or batch_to
            bt_cands, lvl_hl = [], []
            for r in lvl_res:
                tokens_used += r["tokens_used"]
                meta = {k: r[k] for k in ("node_id", "query", "depth", "status", "top_score", "kept_count", "tokens_used", "duration_sec")}
                dag_nodes.append(meta)
                if r["pruned"]:
                    pruned_branches.append(meta)
                    if norm_strat in ("backtracking", "auto") and (bt := _backtrack_query(r["query"], clean_topic, seen_q)):
                        bt_cands.append(bt)
                else:
                    lvl_hl.extend(r["highlights"])
                    for d in r["docs"]:
                        du = str(d.get("url") or f"doc:{len(pooled_docs)}:{d.get('title', '')}")
                        if du not in seen_urls:
                            seen_urls.add(du)
                            pooled_docs.append(d)
            if depth + 1 >= eff_d or timed_out or len(dag_nodes) >= eff_steps or tokens_used >= eff_tok:
                break
            hop_cap = 1 if norm_strat == "sequential" else eff_w
            next_qs = _refine_hop_queries(clean_topic, lvl_hl, seen_q, hop_cap)
            for bt_q in bt_cands:
                if len(next_qs) < hop_cap:
                    next_qs.append(bt_q)
            if not next_qs:
                break
            if pxp_callback is not None:
                act, next_qs = self._evaluate_pxp("depth_hop", depth + 1, clean_topic, next_qs, pxp_callback, None, None, pxp_history, pruned_branches, len(dag_nodes), tokens_used, t_start)
                if act == "REJECT":
                    return _paused()
            sub_queries = next_qs

        pooled = build_pooled_highlights(clean_topic, pooled_docs, relevance_floor=0.12, relative_gap=0.55, max_highlights=8, signer=self.signer, desensitizer=self.desensitizer)
        highlights = list(pooled.get("highlights") or ())
        if self.signer is not None:
            for h in highlights:
                if (env := h.get("citation_envelope")) is not None and not verify_citation_envelope(env, self.signer).get("valid"):
                    raise RuntimeError("citation_envelope_verification_failed")

        synthesis, synth_mode, synth_tok = self._synthesize(clean_topic, highlights, remaining_tokens=max(0, eff_tok - tokens_used), remaining_wall=max(0.0, deadline - time.monotonic()), llm_fn=act_llm, sampling_fn=act_sampling)
        tokens_used = min(eff_tok, tokens_used + synth_tok)
        out: dict[str, Any] = {
            "ok": True, "status": "COMPLETED_TIMEOUT_PARTIAL" if timed_out else "COMPLETED", "topic": clean_topic, "mode": norm_mode, "strategy": norm_strat,
            "synthesis": self.desensitizer.desensitize_text(synthesis, level="standard"), "synthesis_mode": synth_mode, "highlights": highlights,
            "citations": [{"url": h["url"], "domain": h["domain"], "trust_tier": h["trust_tier"], "trust_score": h["trust_score"], "score": h["score"], "citation_envelope": h.get("citation_envelope")} for h in highlights],
            "dag_nodes": dag_nodes, "pruned_branches": pruned_branches, "pxp_history": pxp_history,
            "budget": _budget_meta(),
        }
        if decisions:
            out["decisions"] = evaluate_typed_decisions(decisions, highlights, desensitizer=self.desensitizer)
        if webset_fields:
            out["webset"] = build_local_webset(clean_topic, webset_fields, pooled_docs, signer=self.signer, desensitizer=self.desensitizer)
        if verify_claim:
            out["bridge_verification"] = verify_claim_bridge(verify_claim, pooled_docs, signer=self.signer, desensitizer=self.desensitizer)
        return sanitize_research_result(out, self.desensitizer, self.signer)
