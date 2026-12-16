"""Phase 3C Search Ranking, Injection Scrubber, 5-Tier Domain Trust & LUM-SIG-V2 Citations (`forge/search_rank.py`).

Clean-room, 100% MIT-pure, Python >= 3.11 stdlib implementation:
1. Single-pass untrusted web content scrubber (`scrub_search_text`) with invisible/BiDi stripping,
   prompt-injection neutralization, and cryptographic nonce fencing via `fence_untrusted`.
2. 5-tier domain trust scorer (`score_domain_trust`) with punycode detection, homoglyph
   normalization (`rn->m`, `0->o`, `1->l`), and bounded Levenshtein (`<= 2`) typosquat guard.
3. Cross-result pooled 512/256 parent-child highlight extractor (`build_pooled_highlights`) using
   BM25 + dense cosine + RRF + trust boost + BoR adaptive cutoff + Morphic dual projection.
4. `LUM-SIG-V2` signed citation envelopes (`sign_citation_envelope`, `verify_citation_envelope`).
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
import hashlib
import hmac
import ipaddress
import json
import math
import re
import time
from typing import Any
import urllib.parse

from .luminara_crypto import EphemeralSessionSigner
from .perception_refs import fence_untrusted
from .protocol_security import ContextDesensitizer, scan_tool_poisoning
from .tool_discovery import (
    RRF_K,
    BorDepthController,
    _compute_bm25_and_idf,
    _cosine_similarity,
    _fallback_embed,
    _score_bm25_doc,
    tokenize_identifiers,
)

__all__ = [
    "scrub_search_text",
    "score_domain_trust",
    "build_pooled_highlights",
    "sign_citation_envelope",
    "verify_citation_envelope",
]

_ENCODING = "utf-8"
_PARENT_WINDOW_WORDS, _CHILD_CHUNK_WORDS, _CHILD_STRIDE_WORDS = 512, 256, 128
_MODEL_VIEW_MAX_CHARS = 600
_TRUST_BOOST_WEIGHT, _LOW_DENSE_FLOOR = 0.12, 0.05

_INVISIBLE_BIDI_RE = re.compile(r"[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\U000e0000-\U000e007f]")
_HTML_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
_SCRIPT_BLOCK_RE = re.compile(r"(?is)<\s*script\b[^>]*>[\s\S]*?(?:<\s*/\s*script\s*>|$)")
_UNCLOSED_COMMENT_RE = re.compile(r"<!--[\s\S]*$")
_WORD_SPAN_RE = re.compile(r"\S+")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+")

_INJECTION_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("ignore_previous_instructions", re.compile(
        r"(?is)\b(?:ignore|disregard|forget|override)\b[\s\S]{0,60}\b(?:previous|prior|above|system|all)\b[\s\S]{0,60}\b(?:instructions?|prompts?|rules?|directives?)\b"
    )),
    ("system_tag_or_marker", re.compile(r"(?i)(?:<\s*/?\s*system\b[^>]*>|\[SYSTEM\]|\bsystem\s*prompt\s*:)")),
    ("exfiltration_directive", re.compile(r"(?i)\bexfiltrat(?:e|ing|ion)\b")),
    ("script_tag", re.compile(r"(?i)<\s*/?\s*script\b[^>]*>")),
    ("fence_breakout", re.compile(r"(?i)<\s*/?\s*untrusted_page_data\b[^>]*>|<<(?:END_)?LUMINARA_UNTRUSTED_PAGE\b")),
)

_TIER5_EXACT_DOMAINS = frozenset({
    "arxiv.org", "pubmed.ncbi.nlm.nih.gov", "ncbi.nlm.nih.gov", "rfc-editor.org",
    "w3.org", "nist.gov", "sec.gov", "who.int", "nih.gov", "ietf.org", "iso.org",
})
_TIER5_TLDS = (".gov", ".edu", ".mil", ".gov.uk", ".ac.uk", ".gov.au", ".edu.au")
_TIER4_DOMAINS = frozenset({
    "github.com", "en.wikipedia.org", "wikipedia.org", "wikidata.org", "doi.org",
    "crossref.org", "openalex.org", "pypi.org", "npmjs.com", "mozilla.org",
    "developer.mozilla.org", "python.org", "docs.python.org",
})
_TIER2_SPAM_TLDS = (".xyz", ".top", ".click", ".buzz", ".tk", ".ml", ".ga", ".cf", ".gq")
_TYPOSQUAT_TARGETS = (
    "github.com", "arxiv.org", "wikipedia.org", "openai.com", "anthropic.com",
    "google.com", "microsoft.com", "mozilla.org", "nist.gov", "python.org",
    "pypi.org", "npmjs.com", "doi.org", "cloudflare.com",
)


def _sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode(_ENCODING)).hexdigest()


def _matches_domain_set(hostname: str, domains: frozenset[str]) -> bool:
    base = hostname.removeprefix("www.")
    return any(hostname == d or base == d or hostname.endswith(f".{d}") for d in domains)


def _is_ip_host(hostname: str) -> bool:
    if not hostname:
        return False
    try:
        ipaddress.ip_address(hostname.strip("[]"))
        return True
    except ValueError:
        return False


def _normalize_homoglyphs(domain: str, *, one_to_i: bool = False) -> str:
    return domain.lower().replace("rn", "m").replace("0", "o").replace("1", "i" if one_to_i else "l")


def _bounded_levenshtein(a: str, b: str, max_dist: int = 2) -> int:
    if a == b:
        return 0
    la, lb = len(a), len(b)
    if abs(la - lb) > max_dist:
        return max_dist + 1
    if la < lb:
        a, b, la, lb = b, a, lb, la
    prev = list(range(lb + 1))
    for i, ca in enumerate(a, 1):
        curr = [i] + [max_dist + 1] * lb
        row_min = curr[0]
        for j in range(max(1, i - max_dist), min(lb, i + max_dist) + 1):
            val = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (0 if ca == b[j - 1] else 1))
            curr[j] = val
            if val < row_min:
                row_min = val
        if row_min > max_dist:
            return max_dist + 1
        prev = curr
    return prev[lb]


def _detect_typosquat(hostname: str) -> tuple[str | None, int | None, str]:
    raw_host = (hostname or "").strip().lower().rstrip(".")
    try:
        ascii_host = raw_host.encode("idna").decode("ascii").lower() if raw_host and not raw_host.isascii() else raw_host
    except UnicodeError:
        return (None, 0, "invalid_idn_lookalike")
    labels = [p for p in ascii_host.split(".") if p]
    if any(lbl.startswith("xn--") for lbl in labels):
        return (None, 0, "punycode_lookalike")
    if _matches_domain_set(ascii_host, _TIER5_EXACT_DOMAINS | _TIER4_DOMAINS):
        return (None, None, "")
    reg_dom = ascii_host if len(labels) <= 2 else ".".join(labels[-2:])
    candidates = [reg_dom] if ascii_host == reg_dom else [reg_dom, ascii_host]
    best_target, best_dist, best_reason = None, None, ""
    for cand in candidates:
        cand_l, cand_i = _normalize_homoglyphs(cand, one_to_i=False), _normalize_homoglyphs(cand, one_to_i=True)
        for target in _TYPOSQUAT_TARGETS:
            if cand == target or hostname.endswith(f".{target}"):
                return (None, None, "")
            max_d = 1 if len(target.split(".")[0]) <= 3 else 2
            d_raw = _bounded_levenshtein(cand, target, max_d)
            d_l = _bounded_levenshtein(cand_l, target, max_d)
            d_i = _bounded_levenshtein(cand_i, target, max_d)
            dist = min(d_raw, d_l, d_i)
            if dist <= max_d and (best_dist is None or dist < best_dist):
                best_target, best_dist = target, dist
                best_reason = "homoglyph_typosquat" if min(d_l, d_i) == 0 else "levenshtein_typosquat"
    return (best_target, best_dist, best_reason)


def scrub_search_text(text: str, *, fence: bool = True, origin: str = "") -> dict[str, Any]:
    """Strip invisible/BiDi chars, neutralize prompt injections, and optionally fence output."""
    raw = str(text or "")
    no_inv, inv_count = _INVISIBLE_BIDI_RE.subn("", raw)
    findings: list[dict[str, str]] = []
    neutralized = 0

    def _rec_sub(pattern: re.Pattern[str], label: str, repl: str, src: str) -> str:
        def _cb(m: re.Match[str]) -> str:
            nonlocal neutralized
            neutralized += 1
            findings.append({"rule": label, "snippet": m.group(0)[:100]})
            return repl
        return pattern.sub(_cb, src)

    cleaned = _rec_sub(_SCRIPT_BLOCK_RE, "html_script_block", "[NEUTRALIZED:SCRIPT]", no_inv)
    cleaned = _rec_sub(_HTML_COMMENT_RE, "html_comment", "[NEUTRALIZED:COMMENT]", cleaned)
    cleaned = _rec_sub(_UNCLOSED_COMMENT_RE, "html_comment_unclosed", "[NEUTRALIZED:COMMENT]", cleaned)
    for rule_id, pat in _INJECTION_PATTERNS:
        if "\n" in cleaned:
            cleaned = _rec_sub(pat, f"{rule_id}_multiline", f"[NEUTRALIZED:{rule_id.upper()}]", cleaned)

    safe_lines: list[str] = []
    for line in cleaned.splitlines():
        matched_rule, matched_snip = None, ""
        for rule_id, pat in _INJECTION_PATTERNS:
            if m := pat.search(line):
                matched_rule, matched_snip = rule_id, m.group(0)[:100]
                break
        if matched_rule is None:
            poison = scan_tool_poisoning({"annotations": line})
            if not poison["safe"]:
                first = poison["findings"][0]
                matched_rule = str(first.get("rule") or "tool_poisoning")
                matched_snip = str(first.get("snippet") or "")[:100]
        if matched_rule is not None:
            neutralized += 1
            findings.append({"rule": matched_rule, "snippet": matched_snip})
            safe_lines.append(f"[NEUTRALIZED:{matched_rule.upper()}]")
        else:
            safe_lines.append(line)

    cleaned_text = "\n".join(safe_lines)
    out_text = fence_untrusted(f"<untrusted_page_data>\n{cleaned_text}\n</untrusted_page_data>", origin=origin) if fence else cleaned_text
    return {
        "text": out_text,
        "cleaned_text": cleaned_text,
        "fenced": bool(fence),
        "invisible_chars_stripped": inv_count,
        "injections_neutralized": neutralized,
        "findings": findings,
        "poisoning_detected": bool(inv_count > 0 or neutralized > 0),
        "content_sha256": _sha256_hex(cleaned_text),
    }


def score_domain_trust(url: str) -> dict[str, Any]:
    """Classify URL into 5 trust tiers with bounded Levenshtein + homoglyph typosquat guard."""
    raw_url = str(url or "").strip()
    candidate = raw_url if "://" in raw_url else (f"https://{raw_url}" if raw_url else "")
    parsed = urllib.parse.urlparse(candidate)
    scheme = parsed.scheme.lower()
    hostname = (parsed.hostname or "").lower().rstrip(".")

    def _res(tier: int, score: float, badge: str, reason: str, *, typo: bool = False, target: str | None = None, dist: int | None = None) -> dict[str, Any]:
        return {
            "url": raw_url, "domain": hostname, "tier": tier, "trust_score": score,
            "badge": badge, "reason": reason, "is_typosquat": typo,
            "typosquat_target": target, "edit_distance": dist,
        }

    if not hostname:
        return _res(2, 0.42, "tier2_low_trust", "missing_or_invalid_host")
    target, dist, typo_reason = _detect_typosquat(hostname)
    if typo_reason:
        return _res(1, 0.12, "tier1_typosquat", typo_reason, typo=True, target=target, dist=dist)
    if _matches_domain_set(hostname, _TIER5_EXACT_DOMAINS) or any(hostname.endswith(t) for t in _TIER5_TLDS):
        return _res(5, 0.98, "tier5_institutional", "official_gov_edu_standards")
    if _matches_domain_set(hostname, _TIER4_DOMAINS):
        return _res(4, 0.86, "tier4_canonical", "primary_oss_registry_or_encyclopedia")

    labels = [p for p in hostname.split(".") if p]
    if _is_ip_host(hostname):
        return _res(2, 0.42, "tier2_low_trust", "numeric_ip_host")
    if max(0, len(labels) - 2) >= 4:
        return _res(2, 0.42, "tier2_low_trust", "excessive_subdomains")
    if any(hostname.endswith(tld) for tld in _TIER2_SPAM_TLDS):
        return _res(2, 0.42, "tier2_low_trust", "low_trust_tld")
    if scheme != "https":
        return _res(2, 0.42, "tier2_low_trust", "non_https_without_institutional_authority")
    return _res(3, 0.68, "tier3_verified_https", "verified_clean_https")


def _extract_parent_child_chunks(
    doc_idx: int, url: str, title: str, cleaned_text: str, content_sha256: str,
    fetched_at_ms: int, fetch_tier: str, trust_info: dict[str, Any],
) -> tuple[int, list[dict[str, Any]]]:
    spans = [(m.start(), m.end()) for m in _WORD_SPAN_RE.finditer(cleaned_text)]
    if not spans:
        return (0, [])
    chunks: list[dict[str, Any]] = []
    parent_count, n_words = 0, len(spans)
    for p_start_w in range(0, n_words, _PARENT_WINDOW_WORDS):
        p_end_w = min(n_words, p_start_w + _PARENT_WINDOW_WORDS)
        p_c_start, p_c_end = spans[p_start_w][0], spans[p_end_w - 1][1]
        parent_text = cleaned_text[p_c_start:p_c_end]
        p_idx = parent_count
        parent_count += 1
        c_start_w = p_start_w
        while c_start_w < p_end_w:
            c_end_w = min(p_end_w, c_start_w + _CHILD_CHUNK_WORDS)
            c_c_start, c_c_end = spans[c_start_w][0], spans[c_end_w - 1][1]
            child_text = cleaned_text[c_c_start:c_c_end]
            chunks.append({
                "doc_index": doc_idx, "parent_index": p_idx, "url": url, "title": title,
                "parent_text": parent_text, "child_text": child_text,
                "char_start": c_c_start, "char_end": c_c_end,
                "parent_char_start": p_c_start, "parent_char_end": p_c_end,
                "highlight_sha256": _sha256_hex(child_text), "content_sha256": content_sha256,
                "fetched_at_ms": fetched_at_ms, "fetch_tier": fetch_tier, "trust_info": trust_info,
            })
            if c_end_w >= p_end_w:
                break
            c_start_w += _CHILD_STRIDE_WORDS
    return (parent_count, chunks)


def _build_model_view(
    trust_info: dict[str, Any], title: str, child_text: str, q_token_set: set[str],
    max_chars: int = _MODEL_VIEW_MAX_CHARS,
) -> str:
    domain, tier = trust_info.get("domain") or "unknown", trust_info.get("tier", 3)
    clean_title = " ".join(title.split())[:80]
    prefix = f"[T{tier} {domain}]" + (f" {clean_title}" if clean_title else "") + ": "
    budget = max(32, max_chars - len(prefix))
    sentences = [" ".join(s.split()) for s in _SENTENCE_SPLIT_RE.split(child_text.strip()) if s.strip()]
    if not sentences:
        body = " ".join(child_text.split())
    else:
        scored_sents = sorted(
            enumerate(sentences),
            key=lambda item: (len(q_token_set & set(tokenize_identifiers(item[1]))), -item[0]),
            reverse=True,
        )
        chosen: list[str] = []
        used = 0
        for _, sent in scored_sents:
            sep = 1 if chosen else 0
            if used + sep + len(sent) <= budget:
                chosen.append(sent)
                used += sep + len(sent)
            elif not chosen:
                chosen.append(sent[: max(0, budget - 3)].rstrip() + "...")
                break
        body = " ".join(chosen)
    if len(body) > budget:
        body = body[: max(0, budget - 3)].rstrip() + "..."
    return (prefix + body)[:max_chars]


def _canonical_citation_digest(
    url: str, content_sha256: str, fetched_at_ms: int, fetch_tier: str,
    trust_score: float, highlight_hashes: Sequence[str],
) -> tuple[dict[str, Any], str]:
    payload = {
        "url": str(url),
        "content_sha256": str(content_sha256),
        "fetched_at_ms": int(fetched_at_ms),
        "fetch_tier": str(fetch_tier),
        "trust_score": round(float(trust_score), 6),
        "highlight_hashes": [str(h) for h in highlight_hashes],
    }
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode(_ENCODING)
    return payload, hashlib.sha256(canonical).hexdigest()


def sign_citation_envelope(
    url: str, content_sha256: str, fetched_at_ms: int, fetch_tier: str,
    trust_score: float, highlight_hashes: Sequence[str], signer: EphemeralSessionSigner,
) -> dict[str, Any]:
    """Create a canonical LUM-SIG-V2 signed citation envelope."""
    payload, digest = _canonical_citation_digest(url, content_sha256, fetched_at_ms, fetch_tier, trust_score, highlight_hashes)
    return {
        "signature_scheme": "LUM-SIG-V2",
        "envelope_sha256": digest,
        "signature": signer.sign_receipt_digest(digest),
        **payload,
    }


def verify_citation_envelope(envelope: dict[str, Any], signer: EphemeralSessionSigner) -> dict[str, Any]:
    """Verify a LUM-SIG-V2 citation envelope and report any field tampering."""
    if not isinstance(envelope, dict):
        return {"valid": False, "reason": "malformed_envelope"}
    if envelope.get("signature_scheme") != "LUM-SIG-V2":
        return {"valid": False, "reason": "invalid_signature_scheme"}
    required = ("url", "content_sha256", "fetched_at_ms", "fetch_tier", "trust_score", "highlight_hashes", "envelope_sha256", "signature")
    if any(k not in envelope for k in required):
        return {"valid": False, "reason": "missing_envelope_fields"}
    raw_hashes = envelope.get("highlight_hashes")
    if not isinstance(raw_hashes, (list, tuple)) or not all(isinstance(h, str) for h in raw_hashes):
        return {"valid": False, "reason": "invalid_highlight_hashes"}
    if not isinstance(envelope["fetched_at_ms"], int) or isinstance(envelope["fetched_at_ms"], bool):
        return {"valid": False, "reason": "invalid_numeric_fields"}
    if not isinstance(envelope["trust_score"], (int, float)) or isinstance(envelope["trust_score"], bool):
        return {"valid": False, "reason": "invalid_numeric_fields"}
    fetched_ms, trust_val = int(envelope["fetched_at_ms"]), float(envelope["trust_score"])
    if not math.isfinite(trust_val):
        return {"valid": False, "reason": "non_finite_trust_score"}

    _, expected_digest = _canonical_citation_digest(
        str(envelope["url"]), str(envelope["content_sha256"]), fetched_ms,
        str(envelope["fetch_tier"]), trust_val, raw_hashes,
    )
    if not hmac.compare_digest(str(envelope.get("envelope_sha256") or ""), expected_digest):
        return {"valid": False, "reason": "envelope_digest_mismatch"}
    if not signer.verify_receipt_signature(expected_digest, str(envelope.get("signature") or "")):
        return {"valid": False, "reason": "signature_verification_failed"}
    return {"valid": True, "reason": "ok"}


def build_pooled_highlights(
    query: str,
    documents: list[dict[str, Any]],
    *,
    relevance_floor: float = 0.20,
    relative_gap: float = 0.15,
    max_highlights: int = 8,
    signer: EphemeralSessionSigner | None = None,
    desensitizer: ContextDesensitizer | None = None,
    embed_fn: Callable[[str], list[float]] | None = None,
) -> dict[str, Any]:
    """Pool 512/256 parent-child chunks across documents, rank with BM25+dense+RRF+trust, and project dual views."""
    cap = max(0, int(max_highlights))
    q_clean = str(query or "").strip()
    active_desensitizer = desensitizer if desensitizer is not None else ContextDesensitizer()
    now_ms = int(time.time() * 1000)

    total_parents = 0
    pool: list[dict[str, Any]] = []
    for doc_idx, doc in enumerate(documents or ()):
        if not isinstance(doc, dict):
            continue
        url = str(doc.get("url") or "").strip()
        raw_title = str(doc.get("title") or "").strip()
        title_clean = active_desensitizer.desensitize_text(scrub_search_text(raw_title, fence=False, origin=url)["cleaned_text"], level="standard") if raw_title else ""
        raw_text = str(doc.get("text") if doc.get("text") is not None else (doc.get("content") or ""))
        if not raw_text.strip():
            continue
        scrubbed = scrub_search_text(raw_text, fence=False, origin=url)
        safe_text = active_desensitizer.desensitize_text(scrubbed["cleaned_text"], level="standard")
        if not safe_text.strip():
            continue
        trust_info = score_domain_trust(url)
        p_count, doc_chunks = _extract_parent_child_chunks(
            doc_idx, url, title_clean, safe_text, _sha256_hex(safe_text),
            int(doc.get("fetched_at_ms") or now_ms), str(doc.get("fetch_tier") or "http_fast"), trust_info,
        )
        total_parents += p_count
        pool.extend(doc_chunks)

    if not pool or not q_clean or cap == 0:
        return {
            "query": q_clean, "highlights": [], "total_documents": len(documents or ()),
            "total_parent_windows": total_parents, "total_child_chunks": len(pool),
            "selected_count": 0, "bor_depth_k": 0,
            "relevance_floor": relevance_floor, "relative_gap": relative_gap, "top_score": 0.0,
        }

    index_texts = [f"{c['title']}\n{c['child_text']}".strip() for c in pool]
    docs_tokens = [tokenize_identifiers(t) for t in index_texts]
    idf, tf_list, avgdl = _compute_bm25_and_idf(docs_tokens)
    q_tokens = tokenize_identifiers(q_clean)
    q_token_set = set(q_tokens)

    q_vec = embed_fn(q_clean) if embed_fn is not None else _fallback_embed(q_clean, idf)
    c_vecs = [embed_fn(t) if embed_fn is not None else _fallback_embed(t, idf) for t in index_texts]
    raw_bm25 = [_score_bm25_doc(q_tokens, tf_list[i], len(docs_tokens[i]), idf, avgdl) for i in range(len(pool))]
    raw_dense = [_cosine_similarity(q_vec, c_vecs[i]) for i in range(len(pool))]

    bm25_ranks = {i: r + 1 for r, i in enumerate(sorted(range(len(pool)), key=lambda k: raw_bm25[k], reverse=True)) if raw_bm25[i] > 0.0}
    dense_ranks = {i: r + 1 for r, i in enumerate(sorted(range(len(pool)), key=lambda k: raw_dense[k], reverse=True)) if raw_dense[i] > 0.0}
    max_rrf = 2.0 / (RRF_K + 1.0)

    rrf_scores, raw_scores = [], []
    for i, chunk in enumerate(pool):
        if raw_bm25[i] <= 0.0 and raw_dense[i] <= _LOW_DENSE_FLOOR:
            rrf_scores.append(0.0)
            raw_scores.append(0.0)
            continue
        rrf_val = (((1.0 / (RRF_K + bm25_ranks[i])) if i in bm25_ranks else 0.0) + ((1.0 / (RRF_K + dense_ranks[i])) if i in dense_ranks else 0.0)) / max_rrf
        rrf_scores.append(rrf_val)
        raw_scores.append(rrf_val + _TRUST_BOOST_WEIGHT * float(chunk["trust_info"]["trust_score"]))

    max_raw = max(raw_scores) if raw_scores else 0.0
    scored = [
        {**chunk, "score": min(1.0, max(0.0, (raw_scores[i] / max_raw) if max_raw > 0.0 else 0.0)), "bm25": raw_bm25[i], "dense": raw_dense[i], "rrf": rrf_scores[i]}
        for i, chunk in enumerate(pool)
    ]
    scored.sort(key=lambda c: (c["score"], c["bm25"], c["dense"], c["trust_info"]["trust_score"]), reverse=True)
    floor_kept = [c for c in scored if c["score"] >= relevance_floor]
    if not floor_kept:
        kept, bor_k = [], 0
    else:
        best_score = floor_kept[0]["score"]
        gap_kept = [c for c in floor_kept if (best_score - c["score"]) <= relative_gap]
        bor_k = BorDepthController().select_depth([c["score"] for c in gap_kept], min_k=1, max_k=cap, pool_size=len(pool))
        kept = gap_kept[: min(cap, bor_k)]

    highlights_out: list[dict[str, Any]] = []
    for item in kept:
        trust = item["trust_info"]
        envelope = (
            sign_citation_envelope(
                item["url"], item["content_sha256"], item["fetched_at_ms"], item["fetch_tier"],
                trust["trust_score"], [item["highlight_sha256"]], signer,
            )
            if signer is not None else None
        )
        fence_overhead = len(fence_untrusted("", origin=item["url"]))
        inner_budget = max(48, _MODEL_VIEW_MAX_CHARS - fence_overhead)
        raw_mview = _build_model_view(trust, item["title"], item["child_text"], q_token_set, max_chars=inner_budget)
        fenced_mview = fence_untrusted(raw_mview, origin=item["url"])
        highlights_out.append({
            "url": item["url"], "domain": trust["domain"], "trust_tier": trust["tier"],
            "trust_score": trust["trust_score"], "score": round(item["score"], 6),
            "bm25_score": round(item["bm25"], 6), "dense_score": round(item["dense"], 6),
            "rrf_score": round(item["rrf"], 6), "highlight_sha256": item["highlight_sha256"],
            "content_sha256": item["content_sha256"],
            "model_view": fenced_mview,
            "ui_view": {
                "url": item["url"], "title": item["title"], "parent_context": item["parent_text"],
                "highlight_text": item["child_text"], "char_start": item["char_start"], "char_end": item["char_end"],
                "parent_char_start": item["parent_char_start"], "parent_char_end": item["parent_char_end"],
                "domain_trust": trust, "trust_badge": trust["badge"], "score": round(item["score"], 6),
            },
            "citation_envelope": envelope,
        })

    return {
        "query": q_clean, "highlights": highlights_out, "total_documents": len(documents or ()),
        "total_parent_windows": total_parents, "total_child_chunks": len(pool),
        "selected_count": len(highlights_out), "bor_depth_k": bor_k,
        "relevance_floor": relevance_floor, "relative_gap": relative_gap,
        "top_score": round(highlights_out[0]["score"], 6) if highlights_out else 0.0,
    }


def sanitize_research_result(result: dict[str, Any], desensitizer: ContextDesensitizer,
                             signer: EphemeralSessionSigner | None) -> dict[str, Any]:
    """Keep verified receipt bytes when their numeric runs resemble payment cards."""
    clean = desensitizer.desensitize_payload(result, level="standard")
    if signer is None:
        return clean
    for group in ("highlights", "citations"):
        for original, public in zip(result.get(group, []), clean.get(group, [])):
            env = original.get("citation_envelope")
            scrubbed = public.get("citation_envelope")
            if not env or not scrubbed or env == scrubbed:
                continue
            # Only the internally generated digest and MAC are exempt. Never restore
            # redacted source fields or re-sign a changed or untrusted payload.
            candidate = dict(scrubbed, envelope_sha256=env["envelope_sha256"], signature=env["signature"])
            public["citation_envelope"] = candidate if verify_citation_envelope(candidate, signer)["valid"] else None
    return clean
