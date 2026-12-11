"""Zero-API-Key Multi-Vertical Search Discovery Engine (`forge/search_discovery.py`).

Pure Python >= 3.11 stdlib discovery, classification, and Reciprocal Rank Fusion:
1. `classify_query`: Routes queries across academic, biomedical, code, encyclopedic,
   institution, local, entity, and general vertical source priorities.
2. Zero-key HTTPS vertical connectors (arXiv Atom XML, PubMed E-utilities, GitHub
   repositories, Wikipedia search, OpenAlex, CrossRef) with SSRF/redirect defense.
3. Local co-browsing tabs + FTS5 knowledge callbacks, optional SearXNG JSON adapter,
   and injectable CDP SERP adapter (zero CAPTCHA bypass).
4. Per-engine `_EngineCircuitBreaker`, `canonicalize_url`, domain/date filters,
   primary institution provenance boosting, and weighted RRF deduplication.
"""

from __future__ import annotations

from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict, dataclass, field
import html, inspect, ipaddress, json, os, re, socket, ssl, threading, time
from typing import Any
import http.client
import urllib.parse
import xml.etree.ElementTree as ET

from .cdp_client import CDPError, validate_navigation_url
from .monitors_eval import _is_global_public_ip

__all__ = ["SearchCandidate", "SearchDiscoveryEngine", "canonicalize_url", "classify_query"]

_ENCODING, _USER_AGENT = "utf-8", "LuminaraBrowser/1.0 (+https://luminara.local)"
_ATOM_NS = "{http://www.w3.org/2005/Atom}"
_MAX_REDIRECTS = 3
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_TRACKING_PARAMS = frozenset({"fbclid", "gclid", "ref", "mc_cid", "mc_eid", "igshid", "yclid", "msclkid", "si", "spm"})
_XML_UNSAFE_DECL_RE = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
_HTML_TAG_RE, _WS_RE, _TOKEN_RE = re.compile(r"<[^>]+>"), re.compile(r"\s+"), re.compile(r"[a-z0-9]{2,}")
_MONTH_MAP = {"jan": "01", "feb": "02", "mar": "03", "apr": "04", "may": "05", "jun": "06",
              "jul": "07", "aug": "08", "sep": "09", "oct": "10", "nov": "11", "dec": "12"}
_GATE_KEYWORDS = ("captcha", "turnstile", "verify you are human", "challenge", "bot check", "http 429", "http 503")
_PRIMARY_INSTITUTION_SUFFIXES = (".gov", ".edu", ".gov.uk", ".gov.au", ".mil")
_PRIMARY_INSTITUTION_DOMAINS = (
    "arxiv.org", "pubmed.ncbi.nlm.nih.gov", "ncbi.nlm.nih.gov", "nih.gov",
    "rfc-editor.org", "ietf.org", "w3.org", "nist.gov", "sec.gov", "github.com", "docs.python.org",
)
_DEFAULT_ENGINE_WEIGHTS: dict[str, float] = {
    "tabs": 1.25, "knowledge": 1.20, "arxiv": 1.15, "pubmed": 1.15, "github": 1.10,
    "openalex": 1.05, "crossref": 1.00, "wikipedia": 0.95, "searxng": 1.05, "cdp_serp": 1.00,
}
_CATEGORY_PRIORITIES: dict[str, tuple[str, ...]] = {
    "academic": ("arxiv", "openalex", "crossref", "wikipedia", "searxng", "cdp_serp"),
    "biomedical": ("pubmed", "openalex", "crossref", "wikipedia", "searxng", "cdp_serp"),
    "code": ("github", "wikipedia", "searxng", "cdp_serp"),
    "encyclopedic": ("wikipedia", "openalex", "searxng", "cdp_serp"),
    "institution": ("searxng", "cdp_serp", "crossref", "wikipedia", "arxiv"),
    "local": ("tabs", "knowledge", "wikipedia", "searxng"),
    "entity": ("wikipedia", "github", "openalex", "searxng", "cdp_serp"),
    "general": ("searxng", "cdp_serp", "wikipedia", "arxiv", "github", "openalex"),
}
_CATEGORY_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("local", ("my tabs", "open tabs", "open tab", "workspace", "saved tab", "knowledge graph", "tab:", "local:")),
    ("biomedical", ("pubmed", "pmid", "clinical trial", "ncbi", "medline", "meta-analysis", "oncology", "pharmacology",
                    "pathology", "biomarker", "vaccine", "mrna", "crispr", "nih", "fda", "disease", "syndrome", "therapy", "gene", "protein")),
    ("academic", ("arxiv", "doi", "preprint", "paper", "theorem", "citation", "journal", "neurips", "icml", "iclr", "cvpr", "acl", "emnlp", "ieee", "acm", "crossref", "openalex", "et al")),
    ("institution", (".gov", ".edu", "rfc ", "ietf", "w3c", "nist", "sec.gov", "10-k", "10-q", "edgar", "federal register", "supreme court", "statute", "regulation", "sp 800", "fips")),
    ("code", ("github", "repo", "repository", "sdk", "cli", "api", "python", "rust", "typescript", "javascript", "golang", "pip ", "npm ", "cargo", "docker", "kubernetes", "traceback", "cve-", "library", "framework", "docs")),
    ("encyclopedic", ("who is", "what is", "when was", "where is", "history of", "biography", "definition", "wikipedia", "wiki", "capital of", "overview of", "explain ")),
)


@dataclass
class SearchCandidate:
    """Normalized search candidate returned by vertical engines and fused via RRF."""

    url: str
    canonical_url: str
    title: str
    snippet: str = ""
    source: str = ""
    sources: list[str] = field(default_factory=list)
    score: float = 0.0
    published_date: str = ""
    institution: str = ""
    is_primary_institution: bool = False
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        """Serialize candidate to a plain JSON-safe dictionary."""
        return asdict(self)


def _extract_host(url: str) -> str:
    try:
        return (urllib.parse.urlsplit(url).hostname or "").strip().lower().rstrip(".")
    except ValueError:
        return ""


def _matches_domain_rule(host: str, rule: str) -> bool:
    clean = (_extract_host(rule) if "://" in (rule or "") else (rule or "").strip().lower()).lstrip(".").rstrip(".")
    return bool(clean and host) and (host == clean or host.endswith("." + clean))


def _identify_institution(url: str) -> str:
    host = _extract_host(url)
    for dom in _PRIMARY_INSTITUTION_DOMAINS:
        if host and (host == dom or host.endswith("." + dom)):
            return dom
    return host if host and any(host.endswith(s) for s in _PRIMARY_INSTITUTION_SUFFIXES) else ""


def _normalize_date(raw: str) -> str:
    text = (raw or "").strip()
    if m := re.search(r"\b(\d{4})-(\d{2})-(\d{2})\b", text):
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    if m := re.search(r"\b(\d{4})-(\d{2})\b", text):
        return f"{m.group(1)}-{m.group(2)}"
    if (m := re.search(r"\b(19\d{2}|20\d{2})\s+([A-Za-z]{3})(?:\s+(\d{1,2}))?\b", text)) and (mon := _MONTH_MAP.get(m.group(2).lower())):
        return f"{m.group(1)}-{mon}" + (f"-{int(m.group(3)):02d}" if m.group(3) else "")
    return m.group(1) if (m := re.search(r"\b(19\d{2}|20\d{2})\b", text)) else ""


def _pad_date(norm: str, *, end: bool) -> str:
    if len(norm) == 4:
        return f"{norm}-12-31" if end else f"{norm}-01-01"
    return (f"{norm}-31" if end else f"{norm}-01") if len(norm) == 7 else norm[:10]


def _date_in_range(pub_date: str, start: str | None, end: str | None) -> bool:
    norm = _normalize_date(pub_date)
    if not norm:
        return True
    if start and (sn := _normalize_date(start)) and _pad_date(norm, end=True) < _pad_date(sn, end=False):
        return False
    return not (end and (en := _normalize_date(end)) and _pad_date(norm, end=False) > _pad_date(en, end=True))


def canonicalize_url(url: str) -> str:
    """Normalize scheme/host case, drop fragment, strip tracking params, and normalize trailing slash."""
    cleaned = (url or "").strip()
    parsed = urllib.parse.urlsplit(cleaned) if cleaned else None
    if not parsed:
        return ""
    scheme, host = (parsed.scheme or "").lower(), (parsed.hostname or "").strip().lower().rstrip(".")
    if scheme not in ("http", "https") or not host:
        return ""
    port = parsed.port
    netloc = f"[{host}]" if ":" in host else host
    if port and not ((scheme == "http" and port == 80) or (scheme == "https" and port == 443)):
        netloc = f"{netloc}:{port}"
    path = (parsed.path or "/").rstrip("/") or "/" if parsed.path not in ("", "/") else "/"
    kept = [(k, v) for k, v in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
            if not (k.lower() in _TRACKING_PARAMS or k.lower().startswith("utm_"))]
    return urllib.parse.urlunsplit((scheme, netloc, path, urllib.parse.urlencode(kept, doseq=True), ""))


def classify_query(query: str) -> dict[str, Any]:
    """Classify a query into a primary vertical category and ordered source priorities."""
    clean = _WS_RE.sub(" ", (query or "").strip())
    low = clean.lower()
    scores: dict[str, int] = {}
    signals: list[str] = []
    for cat, cues in _CATEGORY_RULES:
        for cue in cues:
            c = cue.strip()
            matched = (c in low) if (c.endswith((":", "-")) or "." in c or " " in c) else bool(re.search(rf"\b{re.escape(c)}\b", low))
            if matched:
                scores[cat] = scores.get(cat, 0) + 1
                signals.append(f"{cat}:{c}")
    if re.search(r"\brfc[- ]?\d{3,5}\b", low):
        scores["institution"] = scores.get("institution", 0) + 2
        signals.append("institution:rfc_number")
    if re.search(r"\b10\.\d{4,9}/\S+", low):
        scores["academic"] = scores.get("academic", 0) + 2
        signals.append("academic:doi_pattern")
    if scores:
        category = max(scores, key=lambda c: scores[c])
        confidence = min(0.95, 0.60 + 0.10 * scores[category])
    else:
        words = clean.split()
        is_entity = bool(1 <= len(words) <= 4 and all(w[0].isupper() for w in words if w and w[0].isalpha())
                         and any(w[0].isupper() for w in words))
        category, confidence = ("entity", 0.65) if is_entity else ("general", 0.50)
        if is_entity:
            signals.append("entity:capitalized_phrase")
    return {
        "query": clean, "category": category, "sources": list(_CATEGORY_PRIORITIES[category]),
        "confidence": round(confidence, 2), "signals": signals,
        "is_institution_query": category == "institution" or "institution" in scores,
    }


class _EngineCircuitBreaker:
    """Thread-safe per-engine circuit breaker tripping on consecutive errors or HTTP 429/503."""

    def __init__(self, *, failure_threshold: int = 3, cooldown_sec: float = 60.0, clock: Callable[[], float] = time.monotonic) -> None:
        self._failure_threshold, self._cooldown_sec, self._clock = max(1, int(failure_threshold)), max(1.0, float(cooldown_sec)), clock
        self._lock = threading.Lock()
        self._consecutive_failures, self._opened_at, self._last_error, self._total_failures, self._total_successes = 0, None, "", 0, 0

    def allow_request(self) -> bool:
        with self._lock:
            return self._opened_at is None or (self._clock() - self._opened_at) >= self._cooldown_sec

    def record_success(self) -> None:
        with self._lock:
            self._consecutive_failures, self._opened_at, self._last_error = 0, None, ""
            self._total_successes += 1

    def record_failure(self, reason: str = "", *, immediate_trip: bool = False) -> None:
        with self._lock:
            self._consecutive_failures += 1
            self._total_failures += 1
            self._last_error = (reason or "")[:200]
            if immediate_trip or self._consecutive_failures >= self._failure_threshold:
                self._opened_at = self._clock()

    def status(self) -> dict[str, Any]:
        with self._lock:
            elapsed = (self._clock() - self._opened_at) if self._opened_at is not None else 0.0
            state = "closed" if self._opened_at is None else ("half_open" if elapsed >= self._cooldown_sec else "open")
            rem = 0.0 if state != "open" else round(self._cooldown_sec - elapsed, 2)
            return {"state": state, "consecutive_failures": self._consecutive_failures, "total_failures": self._total_failures,
                    "total_successes": self._total_successes, "cooldown_remaining_sec": rem, "last_error": self._last_error}

def _is_loopback_host(host: str) -> bool:
    return host in _LOOPBACK_HOSTS or host.endswith(".localhost")

def _assert_public_target(url: str, *, resolve_dns: bool = True, allow_loopback: bool = False) -> tuple[str, list[str]]:
    checked = validate_navigation_url(url)
    parsed = urllib.parse.urlsplit(checked)
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    scheme = parsed.scheme.lower()
    is_loop = _is_loopback_host(host)
    if not (allow_loopback and is_loop):
        if scheme != "https":
            raise CDPError(f"External search connector requires HTTPS: {checked!r}")
        if not host or is_loop or host.endswith((".local", ".internal")):
            raise CDPError(f"Blocked non-public search host: {host!r}")
    port = parsed.port or (443 if scheme == "https" else 80)
    ips: list[str] = []
    try:
        ipaddress.ip_address(host.strip("[]"))
        if not (allow_loopback and is_loop) and not _is_global_public_ip(host.strip("[]")):
            raise CDPError(f"Blocked non-global literal IP in search URL: {host}")
        ips = [host.strip("[]")]
    except ValueError:
        pass
    if resolve_dns and not ips:
        try:
            ips = sorted({str(i[4][0]) for i in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM) if i and i[4]})
        except OSError as exc:
            raise CDPError(f"DNS resolution failed for {host!r}: {exc}") from exc
        if not ips or (not (allow_loopback and is_loop) and not all(_is_global_public_ip(ip_s) for ip_s in ips)):
            raise CDPError(f"Blocked search DNS resolution to non-public IP for {host!r}: {ips}")
    return checked, ips

def _validate_searxng_url(url: str) -> str:
    cleaned = (url or "").strip().rstrip("/")
    if not cleaned:
        return ""
    checked, _ = _assert_public_target(cleaned, resolve_dns=False, allow_loopback=True)
    return checked

def _default_http_get(url: str, headers: dict[str, str], timeout: float) -> tuple[int, dict[str, str], bytes]:
    current_url = url
    eff_timeout = max(0.5, float(timeout))
    for _ in range(_MAX_REDIRECTS + 1):
        allow_loop = _is_loopback_host(_extract_host(current_url))
        checked, ips = _assert_public_target(current_url, resolve_dns=True, allow_loopback=allow_loop)
        parsed = urllib.parse.urlsplit(checked)
        scheme, host = parsed.scheme.lower(), (parsed.hostname or "").strip().lower().rstrip(".")
        port = parsed.port or (443 if scheme == "https" else 80)
        host_fmt = f"[{host}]" if ":" in host else host
        host_hdr = f"{host_fmt}:{port}" if parsed.port else host_fmt
        path_q = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")
        raw_sock = socket.create_connection((ips[0], port), timeout=eff_timeout)
        sock, conn, resp = raw_sock, None, None
        try:
            if scheme == "https":
                sock = ssl.create_default_context().wrap_socket(raw_sock, server_hostname=host)
            conn = http.client.HTTPConnection(host_fmt, port, timeout=eff_timeout)
            conn.sock = sock
            conn.request("GET", path_q, headers={"Host": host_hdr, "User-Agent": _USER_AGENT, **headers})
            resp = conn.getresponse()
            status = int(resp.status)
            if status in (301, 302, 303, 307, 308):
                loc = resp.getheader("Location") or ""
                if not loc:
                    raise RuntimeError(f"Redirect HTTP {status} missing Location header")
                current_url = urllib.parse.urljoin(checked, loc)
                continue
            body = resp.read(2 * 1024 * 1024)
            return status, {k.lower(): v for k, v in resp.getheaders()}, body
        finally:
            for obj in (resp, conn, sock, raw_sock):
                if obj is not None:
                    try:
                        obj.close()
                    except OSError:
                        pass
    raise RuntimeError(f"Exceeded max redirects ({_MAX_REDIRECTS}) fetching {url}")

def _coerce_http_response(raw: Any) -> tuple[int, bytes]:
    if isinstance(raw, tuple) and len(raw) in (2, 3):
        status, body = raw[0], raw[-1]
    elif isinstance(raw, (bytes, bytearray, str, dict)):
        status, body = 200, json.dumps(raw) if isinstance(raw, dict) else raw
    else:
        raise ValueError(f"Unsupported http_get response type: {type(raw).__name__}")
    return int(status), body.encode(_ENCODING) if isinstance(body, str) else bytes(body)

class _HTTPStatusError(RuntimeError):
    def __init__(self, status: int, url: str) -> None:
        super().__init__(f"HTTP {status} from {url}")
        self.status = status

def _safe_text(text: str, limit: int = 320) -> str:
    return _WS_RE.sub(" ", html.unescape(_HTML_TAG_RE.sub(" ", text or ""))).strip()[:limit]

def _make_candidate(url: str, title: str, snippet: str, source: str, published_date: str = "",
                    metadata: dict[str, Any] | None = None) -> SearchCandidate | None:
    canon = canonicalize_url(url)
    if not canon:
        return None
    inst = _identify_institution(canon)
    return SearchCandidate(url=url.strip(), canonical_url=canon, title=_safe_text(title, 220) or canon,
                           snippet=_safe_text(snippet, 360), source=source, sources=[source],
                           published_date=_normalize_date(published_date), institution=inst,
                           is_primary_institution=bool(inst), metadata=metadata or {})

def _fetch_json(http_get: Callable[..., Any], url: str, *, headers: dict[str, str] | None = None,
                timeout: float = 8.0, allow_localhost: bool = False) -> Any:
    _validate_searxng_url(url) if allow_localhost else _assert_public_target(url, resolve_dns=False)
    status, body = _coerce_http_response(http_get(url, headers or {"Accept": "application/json"}, timeout))
    if status >= 400:
        raise _HTTPStatusError(status, url)
    return json.loads(body.decode(_ENCODING, errors="replace"))


def _search_arxiv(query: str, max_results: int, http_get: Callable[..., Any], timeout: float) -> list[SearchCandidate]:
    url = f"https://export.arxiv.org/api/query?search_query=all:{urllib.parse.quote_plus(query)}&start=0&max_results={max(1, min(max_results, 25))}"
    _assert_public_target(url, resolve_dns=False)
    status, body = _coerce_http_response(http_get(url, {"Accept": "application/atom+xml"}, timeout))
    if status >= 400:
        raise _HTTPStatusError(status, url)
    xml_text = body.decode(_ENCODING, errors="replace")
    if _XML_UNSAFE_DECL_RE.search(xml_text):
        raise ValueError("Rejected unsafe XML DOCTYPE/ENTITY declaration in arXiv response")
    out: list[SearchCandidate] = []
    for entry in ET.fromstring(xml_text).findall(f"{_ATOM_NS}entry")[:max_results]:
        raw_id = (entry.findtext(f"{_ATOM_NS}id") or "").strip()
        if raw_id.startswith("http://arxiv.org/"):
            raw_id = "https://" + raw_id[7:]
        pub = entry.findtext(f"{_ATOM_NS}published") or entry.findtext(f"{_ATOM_NS}updated") or ""
        if c := _make_candidate(raw_id, entry.findtext(f"{_ATOM_NS}title") or "", entry.findtext(f"{_ATOM_NS}summary") or "", "arxiv", pub):
            out.append(c)
    return out


def _search_pubmed(query: str, max_results: int, http_get: Callable[..., Any], timeout: float) -> list[SearchCandidate]:
    n = max(1, min(max_results, 25))
    es = _fetch_json(http_get, f"https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term={urllib.parse.quote_plus(query)}&retmax={n}&retmode=json", timeout=timeout)
    pmids = [str(p).strip() for p in (es.get("esearchresult") or {}).get("idlist") or [] if str(p).strip()][:n]
    if not pmids:
        return []
    rmap = _fetch_json(http_get, f"https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id={urllib.parse.quote(','.join(pmids))}&retmode=json", timeout=timeout).get("result") or {}
    out: list[SearchCandidate] = []
    for pmid in pmids:
        if isinstance(item := rmap.get(pmid), dict):
            pub = str(item.get("pubdate") or item.get("epubdate") or "")
            authors = ", ".join(str(a.get("name", "")) for a in (item.get("authors") or [])[:3] if isinstance(a, dict))
            snip = " - ".join(p for p in (str(item.get("fulljournalname") or item.get("source") or ""), pub, authors) if p)
            if c := _make_candidate(f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/", str(item.get("title") or f"PMID {pmid}"), snip, "pubmed", pub, {"pmid": pmid}):
                out.append(c)
    return out


def _search_github(query: str, max_results: int, http_get: Callable[..., Any], timeout: float) -> list[SearchCandidate]:
    n = max(1, min(max_results, 25))
    data = _fetch_json(http_get, f"https://api.github.com/search/repositories?q={urllib.parse.quote_plus(query)}&per_page={n}&sort=stars&order=desc", headers={"Accept": "application/vnd.github+json"}, timeout=timeout)
    out: list[SearchCandidate] = []
    for item in (data.get("items") or [])[:n]:
        if isinstance(item, dict):
            stars, lang = item.get("stargazers_count"), item.get("language") or ""
            extra = f"[{lang}, {stars} stars]" if lang and stars is not None else ""
            if c := _make_candidate(str(item.get("html_url") or ""), str(item.get("full_name") or ""), f"{item.get('description') or ''} {extra}".strip(), "github", str(item.get("pushed_at") or item.get("updated_at") or ""), {"stars": stars, "language": lang}):
                out.append(c)
    return out


def _search_wikipedia(query: str, max_results: int, http_get: Callable[..., Any], timeout: float) -> list[SearchCandidate]:
    n = max(1, min(max_results, 20))
    data = _fetch_json(http_get, f"https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch={urllib.parse.quote_plus(query)}&srlimit={n}&format=json&utf8=1", timeout=timeout)
    out: list[SearchCandidate] = []
    for item in ((data.get("query") or {}).get("search") or [])[:n]:
        if isinstance(item, dict):
            title = str(item.get("title") or "").strip()
            slug = urllib.parse.quote(title.replace(" ", "_"), safe="/():")
            url = f"https://en.wikipedia.org/wiki/{slug}" if slug else f"https://en.wikipedia.org/?curid={item.get('pageid', '')}"
            if c := _make_candidate(url, title, str(item.get("snippet") or ""), "wikipedia", str(item.get("timestamp") or "")):
                out.append(c)
    return out


def _search_openalex(query: str, max_results: int, http_get: Callable[..., Any], timeout: float) -> list[SearchCandidate]:
    n = max(1, min(max_results, 25))
    data = _fetch_json(http_get, f"https://api.openalex.org/works?search={urllib.parse.quote_plus(query)}&per-page={n}", timeout=timeout)
    out: list[SearchCandidate] = []
    for item in (data.get("results") or [])[:n]:
        if isinstance(item, dict):
            loc = item.get("primary_location") or {}
            src_name = ((loc.get("source") or {}).get("display_name") or "") if isinstance(loc, dict) else ""
            target = (loc.get("landing_page_url") if isinstance(loc, dict) else "") or item.get("doi") or item.get("id") or ""
            pub, cites = str(item.get("publication_date") or item.get("publication_year") or ""), item.get("cited_by_count")
            snip = f"{src_name} ({pub}) cited_by={cites}".strip() if src_name or cites is not None else pub
            if c := _make_candidate(str(target), str(item.get("title") or item.get("display_name") or ""), snip, "openalex", pub):
                out.append(c)
    return out


def _search_crossref(query: str, max_results: int, http_get: Callable[..., Any], timeout: float) -> list[SearchCandidate]:
    n = max(1, min(max_results, 25))
    data = _fetch_json(http_get, f"https://api.crossref.org/works?query={urllib.parse.quote_plus(query)}&rows={n}", timeout=timeout)
    out: list[SearchCandidate] = []
    for item in ((data.get("message") or {}).get("items") or [])[:n]:
        if isinstance(item, dict):
            titles, containers = item.get("title") or [], item.get("container-title") or []
            title = str(titles[0]) if isinstance(titles, list) and titles else str(titles or "")
            target = str(item.get("URL") or (f"https://doi.org/{item['DOI']}" if item.get("DOI") else ""))
            parts = ((item.get("published") or item.get("issued") or {}).get("date-parts") or [[]])[0]
            pub = "-".join(f"{int(p):02d}" if idx > 0 else str(int(p)) for idx, p in enumerate(parts[:3])) if parts else ""
            snip = str(item.get("abstract") or (containers[0] if isinstance(containers, list) and containers else ""))
            if c := _make_candidate(target, title, snip, "crossref", pub):
                out.append(c)
    return out


def _search_searxng(searxng_url: str, query: str, max_results: int, http_get: Callable[..., Any], timeout: float) -> list[SearchCandidate]:
    base = _validate_searxng_url(searxng_url)
    if not base:
        return []
    data = _fetch_json(http_get, f"{base.rstrip('/')}/search?q={urllib.parse.quote_plus(query)}&format=json", timeout=timeout, allow_localhost=True)
    return [c for item in (data.get("results") or [])[:max_results] if isinstance(item, dict) and (
        c := _make_candidate(str(item.get("url") or ""), str(item.get("title") or ""),
                             str(item.get("content") or item.get("snippet") or ""), "searxng",
                             str(item.get("publishedDate") or item.get("published_date") or "")))]


def _invoke_callback(fn: Callable[..., Any], query: str, limit: int) -> Any:
    try:
        params = list(inspect.signature(fn).parameters.values())
        pos = [p for p in params if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]
        if any(p.kind == p.VAR_POSITIONAL for p in params) or len(pos) >= 2:
            return fn(query, limit)
        return fn(query) if len(pos) == 1 else fn()
    except (TypeError, ValueError):
        return fn(query, limit)


def _search_local_tabs(fn: Callable[..., Any], query: str, max_results: int) -> list[SearchCandidate]:
    q_tokens = set(_TOKEN_RE.findall(query.lower()))
    scored: list[tuple[int, SearchCandidate]] = []
    for tab in (_invoke_callback(fn, query, max_results) or []):
        if not isinstance(tab, dict):
            continue
        url, title = str(tab.get("url") or ""), str(tab.get("title") or "")
        overlap = len(q_tokens & set(_TOKEN_RE.findall(f"{title} {url}".lower()))) if q_tokens else 1
        if q_tokens and overlap == 0:
            continue
        if c := _make_candidate(url, title or url, str(tab.get("snippet") or f"Open tab ({overlap} token match)"),
                                "tabs", metadata={"tab_id": tab.get("target_id") or tab.get("id") or ""}):
            scored.append((overlap, c))
    scored.sort(key=lambda pair: (-pair[0], pair[1].title))
    return [c for _, c in scored[:max_results]]


def _search_local_knowledge(fn: Callable[..., Any], query: str, max_results: int) -> list[SearchCandidate]:
    return [c for row in (_invoke_callback(fn, query, max_results) or [])[:max_results] if isinstance(row, dict) and (
        c := _make_candidate(str(row.get("url") or ""), str(row.get("title") or row.get("entity_name") or ""),
                             str(row.get("entity_text") or row.get("snippet") or ""), "knowledge",
                             metadata={"workspace_id": row.get("workspace_id", "default"), "receipt_id": row.get("receipt_id", "")}))]


class SearchDiscoveryEngine:
    """Zero-API-key multi-vertical search orchestrator with circuit breakers and RRF fusion."""

    def __init__(
        self, *, http_get: Callable[[str, dict[str, str], float], Any] | None = None,
        search_tabs_fn: Callable[..., list[dict[str, Any]]] | None = None,
        search_knowledge_fn: Callable[..., list[dict[str, Any]]] | None = None,
        cdp_serp_fn: Callable[..., Any] | None = None, searxng_url: str | None = None,
        timeout_sec: float = 8.0, rrf_k: int = 60, cooldown_sec: float = 60.0,
        failure_threshold: int = 3, clock: Callable[[], float] = time.monotonic,
        engine_weights: dict[str, float] | None = None,
    ) -> None:
        self._http_get = http_get or _default_http_get
        self._search_tabs_fn, self._search_knowledge_fn, self._cdp_serp_fn = search_tabs_fn, search_knowledge_fn, cdp_serp_fn
        raw_sx = searxng_url if searxng_url is not None else os.environ.get("LUMINARA_SEARXNG_URL", "")
        self._searxng_url = _validate_searxng_url(raw_sx) if raw_sx.strip() else ""
        self._timeout_sec, self._rrf_k = max(0.5, float(timeout_sec)), max(1, int(rrf_k))
        self._weights = {**_DEFAULT_ENGINE_WEIGHTS, **(engine_weights or {})}
        self._breakers = {n: _EngineCircuitBreaker(failure_threshold=failure_threshold, cooldown_sec=cooldown_sec, clock=clock) for n in _DEFAULT_ENGINE_WEIGHTS}

    def circuit_breaker_status(self) -> dict[str, dict[str, Any]]:
        """Return live state snapshots for every configured search engine circuit breaker."""
        return {name: br.status() for name, br in sorted(self._breakers.items())}

    def _run_cdp_serp(self, query: str, limit: int) -> list[SearchCandidate]:
        raw = _invoke_callback(self._cdp_serp_fn, query, limit) if self._cdp_serp_fn else []
        if isinstance(raw, dict):
            if raw.get("blocked") or raw.get("captcha"):
                raise _HTTPStatusError(429, f"cdp_serp:{raw.get('reason', 'captcha_gate')}")
            items = raw.get("results") or []
        else:
            items = raw or []
        out: list[SearchCandidate] = []
        for item in items[:limit]:
            if isinstance(item, dict):
                if any(gk in f"{item.get('title', '')} {item.get('snippet', '')}".lower() for gk in ("verify you are human", "cloudflare turnstile", "recaptcha")):
                    raise _HTTPStatusError(429, "cdp_serp:captcha_gate")
                if c := _make_candidate(str(item.get("url") or ""), str(item.get("title") or ""), str(item.get("snippet") or item.get("content") or ""), "cdp_serp", str(item.get("published_date") or "")):
                    out.append(c)
        return out

    def _run_engine(self, engine: str, query: str, limit: int) -> list[SearchCandidate]:
        breaker = self._breakers[engine]
        if not breaker.allow_request():
            return []
        http_map = {"arxiv": _search_arxiv, "pubmed": _search_pubmed, "github": _search_github, "wikipedia": _search_wikipedia, "openalex": _search_openalex, "crossref": _search_crossref}
        try:
            if fn := http_map.get(engine):
                res = fn(query, limit, self._http_get, self._timeout_sec)
            elif engine == "searxng":
                res = _search_searxng(self._searxng_url, query, limit, self._http_get, self._timeout_sec)
            elif engine == "tabs" and self._search_tabs_fn is not None:
                res = _search_local_tabs(self._search_tabs_fn, query, limit)
            elif engine == "knowledge" and self._search_knowledge_fn is not None:
                res = _search_local_knowledge(self._search_knowledge_fn, query, limit)
            elif engine == "cdp_serp":
                res = self._run_cdp_serp(query, limit)
            else:
                return []
            breaker.record_success()
            return res
        except _HTTPStatusError as exc:
            breaker.record_failure(str(exc), immediate_trip=(exc.status in (429, 503)))
            return []
        except Exception as exc:  # noqa: BLE001
            breaker.record_failure(str(exc), immediate_trip=any(k in str(exc).lower() for k in _GATE_KEYWORDS))
            return []

    def _select_engines(self, classification: dict[str, Any], explicit: list[str] | tuple[str, ...] | None, include_local: bool) -> list[str]:
        ordered = list(explicit) if explicit is not None else list(classification["sources"])
        if include_local and explicit is None:
            ordered = [n for n in ("tabs", "knowledge") if n not in ordered] + ordered
        avail = {"searxng": bool(self._searxng_url), "cdp_serp": self._cdp_serp_fn is not None, "tabs": self._search_tabs_fn is not None, "knowledge": self._search_knowledge_fn is not None}
        return [e for e in dict.fromkeys(ordered) if e in self._breakers and avail.get(e, True) and self._breakers[e].allow_request()]

    def search(
        self, query: str, *, max_results: int = 10, per_engine_limit: int = 8,
        engines: list[str] | tuple[str, ...] | None = None, include_domains: list[str] | tuple[str, ...] | None = None,
        exclude_domains: list[str] | tuple[str, ...] | None = None, start_published_date: str | None = None,
        end_published_date: str | None = None, include_local: bool = True,
    ) -> dict[str, Any]:
        """Run classified multi-vertical discovery and merge results with weighted RRF."""
        classification = classify_query(query)
        clean_query = classification["query"]
        if not clean_query:
            return {"query": "", "category": classification["category"], "classification": classification, "engines_queried": [], "results": [], "circuit_breakers": self.circuit_breaker_status()}
        active = self._select_engines(classification, engines, include_local)
        per_limit = max(1, min(25, int(per_engine_limit)))
        per_engine_results: dict[str, list[SearchCandidate]] = {}
        if active:
            with ThreadPoolExecutor(max_workers=min(len(active), 6)) as pool:
                futs = {pool.submit(self._run_engine, eng, clean_query, per_limit): eng for eng in active}
                for fut in as_completed(futs):
                    per_engine_results[futs[fut]] = fut.result()

        merged: dict[str, SearchCandidate] = {}
        for eng in active:
            weight = float(self._weights.get(eng, 1.0))
            for rank, cand in enumerate(per_engine_results.get(eng, []), start=1):
                host = _extract_host(cand.canonical_url)
                if (include_domains and not any(_matches_domain_rule(host, r) for r in include_domains)) or (exclude_domains and any(_matches_domain_rule(host, r) for r in exclude_domains)) or not _date_in_range(cand.published_date, start_published_date, end_published_date):
                    continue
                rrf_delta = weight / (self._rrf_k + rank)
                if (ex := merged.get(cand.canonical_url)) is None:
                    cand.score = rrf_delta
                    merged[cand.canonical_url] = cand
                else:
                    ex.score += rrf_delta
                    if eng not in ex.sources:
                        ex.sources.append(eng)
                    ex.snippet = cand.snippet if len(cand.snippet) > len(ex.snippet) else ex.snippet
                    ex.published_date = ex.published_date or cand.published_date

        inst_boost = 1.40 if classification["is_institution_query"] else 1.25
        for cand in merged.values():
            cand.score = round(cand.score * (inst_boost if cand.is_primary_institution else 1.0), 6)
        ranked = sorted(merged.values(), key=lambda c: (-c.score, c.title, c.canonical_url))[: max(1, int(max_results))]
        return {"query": clean_query, "category": classification["category"], "classification": classification, "engines_queried": active, "results": ranked, "circuit_breakers": self.circuit_breaker_status()}
