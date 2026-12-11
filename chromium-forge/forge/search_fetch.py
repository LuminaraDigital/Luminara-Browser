"""6-Tier Escalating Fetch Ladder, Multi-TTL Snapshot Cache & Safe HTML Extractor (`forge/search_fetch.py`).

Pure Python >= 3.11 stdlib implementation:
- `SearchCacheStore`: Thread-safe SQLite WAL multi-TTL cache (`news`, `docs`, `paper`, `general`)
  with historical `snapshot_as_of` selection and `max_age_hours=0` bypass.
- `extract_main_text_from_html`: Streaming `HTMLParser` stripping boilerplate tags and
  detecting JS/hydration SPA shells.
- `EscalatingFetcher`: SSRF-hardened (DNS-all-global-IP pinning, redirect validation, 100 KB cap)
  6-tier ladder (`T0a` cache -> `T0b` WebMCP -> `T0c` agents.json -> `T1` fast HTTP ->
  `T2` live CDP with `PAUSED_HUMAN_HANDOFF` gate -> `T3` Wayback CDX) driven by `RLRouter`.

License: MIT - Luminara Engineering.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Sequence
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
import contextlib, hashlib, http.client, ipaddress, json, math, os, re, socket, sqlite3, ssl, threading, time, urllib.parse
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

from .agents_json import AgentsJsonClient
from .cdp_client import CDPError, validate_navigation_url
from .monitors_eval import _is_global_public_ip
from .rl_router import RLRouter
from .webmcp import WebMCPBridge

__all__ = ["SearchCacheStore", "EscalatingFetcher", "extract_main_text_from_html"]

_ENCODING = "utf-8"
_MAX_HTML_BYTES = 102_400
_MAX_REDIRECTS = 3
_DEFAULT_TTLS: dict[str, int] = {"news": 900, "docs": 21600, "paper": 604800, "general": 21600}
_SKIP_TAGS: frozenset[str] = frozenset({"script", "style", "noscript", "template", "nav", "footer", "aside"})
_BLOCK_TAGS: frozenset[str] = frozenset({"p", "div", "li", "tr", "br", "hr", "section", "article", "main", "blockquote", "pre"})
_HEADING_LEVELS: dict[str, int] = {f"h{i}": i for i in range(1, 7)}
_SPA_TEXT_THRESHOLD = 250
_SPA_HTML_MARKERS: tuple[str, ...] = ('id="__next"', "id='__next'", 'id="root"', "id='root'", 'id="app"', "id='app'", "data-reactroot", "ng-version")
_GATE_HTML_RE = re.compile(r"(?:recaptcha|hcaptcha|turnstile|cf-challenge-running|cf-turnstile|g-recaptcha|h-captcha|data-sitekey|/cdn-cgi/challenge-platform)", re.I)
_GATE_TEXT_RE = re.compile(r"(?:verify you are human|checking your browser|enable javascript and cookies to continue|are you a robot|please complete the security check)", re.I)
_PASSWORD_INPUT_RE = re.compile(r"<input[^>]+type\s*=\s*['\"]?password['\"]?", re.I)
_LOGIN_TEXT_RE = re.compile(r"(?:sign in|log in|two-factor|verification code|2fa)", re.I)


def _domain_of(url: str) -> str:
    return (urllib.parse.urlsplit(url).hostname or "").strip().lower().rstrip(".") or "_global"


def _origin_of(url: str) -> str:
    p = urllib.parse.urlsplit(url)
    return f"{p.scheme.lower()}://{p.netloc.lower()}" if p.scheme and p.netloc else ""


def _epoch_or_now(value: str | float | int | None, *, end_of_day: bool = False) -> float:
    if value is None:
        return time.time()
    if not isinstance(value, str):
        return float(value)
    raw = value.strip()
    if not raw:
        raise ValueError("Timestamp string must be non-empty")
    dt = datetime.fromisoformat(raw[:-1] + "+00:00" if raw.endswith("Z") else raw)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    if len(raw) == 10 and "T" not in raw and " " not in raw and end_of_day:
        dt = dt.replace(hour=23, minute=59, second=59, microsecond=999999)
    return dt.timestamp()


def _validate_public_url(url: str) -> str:
    checked = validate_navigation_url(url)
    host = (urllib.parse.urlsplit(checked).hostname or "").strip().lower().rstrip(".")
    if checked == "about:blank" or not host or host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        raise CDPError(f"Blocked non-public fetch host: {host!r}")
    try:
        is_ip = bool(ipaddress.ip_address(host))
    except ValueError:
        is_ip = False
    if is_ip and not _is_global_public_ip(host):
        raise CDPError(f"Blocked non-global fetch IP address: {host}")
    return checked


def _ssrf_refusal(url: str, exc: Exception, *, tier: str | None = None, tried: list[str] | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {"ok": False, "url": url, "tier": tier, "status": "SSRF_BLOCKED", "http_status": 403, "ssrf_blocked": True, "error": str(exc)}
    return {**out, "tiers_tried": tried} if tried is not None else out


def _handoff_result(url: str, gate: str, *, tier: str | None = None, http_status: int | None = None, error: str | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {"ok": False, "url": url, "status": "PAUSED_HUMAN_HANDOFF", "gate_type": gate, "error": error or f"Detected {gate}; paused for direct human completion"}
    if tier is not None:
        out["tier"] = tier
    if http_status is not None:
        out["http_status"] = http_status
    return out


def _detect_human_gate(html_text: str, visible_text: str = "") -> str | None:
    if _GATE_HTML_RE.search(html_text or "") or (len(visible_text or "") < 1500 and _GATE_TEXT_RE.search(visible_text or "")):
        return "human_verification_gate"
    if _PASSWORD_INPUT_RE.search(html_text or "") and _LOGIN_TEXT_RE.search(visible_text or html_text or ""):
        return "login_or_mfa_wall"
    return None


def _assert_all_global_ips(url: str) -> str:
    checked = _validate_public_url(url)
    parsed = urllib.parse.urlsplit(checked)
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
    try:
        ipaddress.ip_address(host.strip("[]"))
        return checked
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise OSError(f"DNS resolution failed for {host!r}: {exc}") from exc
    resolved_ips = sorted({str(info[4][0]) for info in infos if info and info[4]})
    if not resolved_ips or not all(_is_global_public_ip(ip_s) for ip_s in resolved_ips):
        raise CDPError(f"Blocked DNS resolution to non-public IP for {host!r}: {resolved_ips}")
    return checked


def _pinned_http_get(
    url: str, timeout_s: float, *, max_bytes: int = _MAX_HTML_BYTES,
    accept: str = "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.5",
) -> dict[str, Any]:
    current_url = url
    for _ in range(_MAX_REDIRECTS + 1):
        checked = _validate_public_url(current_url)
        parsed = urllib.parse.urlsplit(checked)
        scheme, host = parsed.scheme.lower(), (parsed.hostname or "").strip().lower().rstrip(".")
        port = parsed.port or (443 if scheme == "https" else 80)
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise OSError(f"DNS resolution failed for {host!r}: {exc}") from exc
        resolved_ips = sorted({str(info[4][0]) for info in infos if info and info[4]})
        if not resolved_ips or not all(_is_global_public_ip(ip_s) for ip_s in resolved_ips):
            raise CDPError(f"Blocked DNS rebinding / non-public IP resolution for {host!r}: {resolved_ips}")
        host_fmt = f"[{host}]" if ":" in host else host
        host_hdr = f"{host_fmt}:{port}" if parsed.port else host_fmt
        path_q = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")
        raw_sock = socket.create_connection((resolved_ips[0], port), timeout=max(0.5, float(timeout_s)))
        sock, conn, resp = raw_sock, None, None
        try:
            if scheme == "https":
                sock = ssl.create_default_context().wrap_socket(raw_sock, server_hostname=host)
            conn = http.client.HTTPConnection(host_fmt, port, timeout=max(0.5, float(timeout_s)))
            conn.sock = sock
            conn.request("GET", path_q, headers={"Host": host_hdr, "Accept": accept, "Accept-Encoding": "identity", "User-Agent": "LuminaraSearchFetch/5.0"})
            resp = conn.getresponse()
            status = int(resp.status)
            if status in (301, 302, 303, 307, 308):
                loc = resp.getheader("Location") or ""
                if not loc:
                    raise RuntimeError(f"Redirect HTTP {status} missing Location header")
                current_url = urllib.parse.urljoin(checked, loc)
                continue
            body = resp.read(max_bytes + 1)
            return {"url": checked, "http_status": status, "content_type": str(resp.getheader("Content-Type") or ""),
                    "raw_bytes": body[:max_bytes], "truncated": len(body) > max_bytes, "pinned_ip": resolved_ips[0]}
        finally:
            for obj in (resp, conn, sock, raw_sock):
                if obj is not None:
                    with contextlib.suppress(OSError):
                        obj.close()
    raise RuntimeError(f"Exceeded max redirects ({_MAX_REDIRECTS}) fetching {url}")


class _MainContentHTMLParser(HTMLParser):
    """Streaming HTMLParser extracting title, headings, visible text, and SPA signals."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._skip: list[str] = []
        self._in_title = self._in_script = False
        self._h_lvl: int | None = None
        self._h_buf, self._t_buf, self._parts, self.headings, self.spa_signals = [], [], [], [], []
        self.script_count = self.script_bytes = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t, amap = tag.lower(), {k.lower(): (v or "") for k, v in attrs}
        if amap.get("id", "").strip() in ("__next", "root", "app"):
            self.spa_signals.append(f"id={amap['id'].strip()}")
        self.spa_signals.extend(a for a in ("data-reactroot", "ng-version") if a in amap)
        if t == "script":
            self.script_count, self._in_script = self.script_count + 1, True
        if t in _SKIP_TAGS:
            self._skip.append(t)
        elif not self._skip:
            if t == "title":
                self._in_title = True
            elif t in _HEADING_LEVELS:
                self._h_lvl, self._h_buf = _HEADING_LEVELS[t], []
                self._parts.append("\n")
            elif t in _BLOCK_TAGS:
                self._parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "script":
            self._in_script = False
        if t in _SKIP_TAGS and self._skip:
            if self._skip[-1] == t:
                self._skip.pop()
            elif t in self._skip:
                del self._skip[len(self._skip) - 1 - self._skip[::-1].index(t) :]
        elif not self._skip:
            if t == "title":
                self._in_title = False
            elif t in _HEADING_LEVELS and self._h_lvl is not None:
                if htxt := " ".join("".join(self._h_buf).split()):
                    md = f"{'#' * self._h_lvl} {htxt}"
                    self.headings.append(md)
                    self._parts.append(f"\n{md}\n")
                self._h_lvl, self._h_buf = None, []
            elif t in _BLOCK_TAGS:
                self._parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self._in_script:
            self.script_bytes += len(data)
        if self._in_title:
            self._t_buf.append(data)
        elif not self._skip:
            (self._h_buf if self._h_lvl is not None else self._parts).append(data)


def extract_main_text_from_html(html: str) -> dict[str, Any]:
    """Extract `<title>`, headings, and visible main text while stripping boilerplate and flagging SPA shells."""
    raw_html = html or ""
    p = _MainContentHTMLParser()
    p.feed(raw_html)
    p.close()
    title = " ".join("".join(p._t_buf).split())
    text = "\n".join(ln for line in "".join(p._parts).splitlines() if (ln := " ".join(line.split())))
    low_html = raw_html.lower()
    signals = list(dict.fromkeys(p.spa_signals + [m for m in _SPA_HTML_MARKERS if m in low_html]))
    heavy = p.script_count >= 3 or p.script_bytes >= 500
    is_spa = len(text) < _SPA_TEXT_THRESHOLD and (bool(signals) or heavy)
    if is_spa and heavy and "heavy_scripts" not in signals:
        signals.append("heavy_scripts")
    return {"title": title, "text": text, "headings": p.headings, "text_length": len(text),
            "is_spa_shell": is_spa, "spa_signals": signals, "script_count": p.script_count}


class SearchCacheStore:
    """Thread-safe SQLite WAL multi-TTL page cache with historical snapshot selection."""

    def __init__(self, db_path: str | Path = Path("outputs/search_cache.sqlite3")) -> None:
        self._lock, self._is_memory = threading.Lock(), str(db_path) == ":memory:"
        self.db_path: str | Path = ":memory:" if self._is_memory else Path(db_path).resolve()
        if self._is_memory:
            self._mem_conn: sqlite3.Connection | None = sqlite3.connect(":memory:", timeout=10.0, check_same_thread=False)
            self._mem_conn.row_factory = sqlite3.Row
        else:
            self._mem_conn = None
            Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
        with self._lock, self._connect() as conn:
            if not self._is_memory:
                conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(
                "CREATE TABLE IF NOT EXISTS page_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, domain TEXT NOT NULL, "
                "content_kind TEXT NOT NULL DEFAULT 'general', ttl_s INTEGER NOT NULL, captured_at_s REAL NOT NULL, captured_at_iso TEXT NOT NULL, "
                "title TEXT NOT NULL DEFAULT '', text_content TEXT NOT NULL DEFAULT '', headings_json TEXT NOT NULL DEFAULT '[]', "
                "content_sha256 TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT '{}') STRICT;"
                "CREATE INDEX IF NOT EXISTS idx_page_snapshots_url_ts ON page_snapshots(url, captured_at_s DESC, id DESC);"
            )
        if not self._is_memory:
            with contextlib.suppress(OSError):
                os.chmod(self.db_path, 0o600)

    @contextlib.contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = self._mem_conn or sqlite3.connect(str(self.db_path), timeout=10.0, check_same_thread=False)
        if self._mem_conn is None:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA busy_timeout=10000")
            conn.execute("PRAGMA synchronous=NORMAL")
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            if self._mem_conn is None:
                conn.close()

    def close(self) -> None:
        """Close persistent in-memory SQLite connection if open."""
        with self._lock:
            if self._mem_conn is not None:
                self._mem_conn.close()
                self._mem_conn = None

    @staticmethod
    def ttl_for_kind(content_kind: str) -> int:
        """Return default cache TTL in seconds for a content kind (`news`, `docs`, `paper`, `general`)."""
        return _DEFAULT_TTLS.get((content_kind or "general").strip().lower(), _DEFAULT_TTLS["general"])

    def put(
        self, url: str, *, title: str = "", text: str = "", headings: Sequence[str] | None = None,
        content_kind: str = "general", ttl_s: int | None = None, captured_at: str | float | int | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Store a timestamped page snapshot without overwriting historical snapshots."""
        kind = (content_kind or "general").strip().lower()
        eff_ttl = max(1, int(ttl_s)) if ttl_s is not None else self.ttl_for_kind(kind)
        cap_s = _epoch_or_now(captured_at)
        cap_iso = datetime.fromtimestamp(cap_s, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        sha = hashlib.sha256((text or "").encode(_ENCODING)).hexdigest()
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO page_snapshots (url, domain, content_kind, ttl_s, captured_at_s, captured_at_iso, "
                "title, text_content, headings_json, content_sha256, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (url, _domain_of(url), kind, eff_ttl, cap_s, cap_iso, str(title or ""), str(text or ""),
                 json.dumps([str(h) for h in (headings or ())], ensure_ascii=False), sha, json.dumps(dict(metadata or {}), ensure_ascii=False)),
            )
        return {"url": url, "content_kind": kind, "ttl_s": eff_ttl, "captured_at_s": cap_s, "captured_at_iso": cap_iso, "content_sha256": sha}

    def get(
        self, url: str, *, content_kind: str = "general", max_age_hours: float | None = None,
        snapshot_as_of: str | None = None, now_s: float | None = None,
    ) -> dict[str, Any] | None:
        """Fetch latest valid snapshot honoring `max_age_hours` (0 bypasses) and `snapshot_as_of`."""
        if max_age_hours is not None:
            if isinstance(max_age_hours, bool) or not math.isfinite(float(max_age_hours)):
                raise ValueError("max_age_hours must be a finite number")
            if float(max_age_hours) <= 0.0:
                return None
        current_s, as_of_s = (time.time() if now_s is None else float(now_s)), (_epoch_or_now(snapshot_as_of, end_of_day=True) if snapshot_as_of else None)
        sql = ("SELECT * FROM page_snapshots WHERE url = ? AND captured_at_s <= ? ORDER BY captured_at_s DESC, id DESC LIMIT 1"
               if as_of_s is not None else "SELECT * FROM page_snapshots WHERE url = ? ORDER BY captured_at_s DESC, id DESC LIMIT 1")
        with self._lock, self._connect() as conn:
            row = conn.execute(sql, (url, as_of_s) if as_of_s is not None else (url,)).fetchone()
        if row is None:
            return None
        cap_s = float(row["captured_at_s"])
        age_s = max(0.0, (as_of_s if as_of_s is not None else current_s) - cap_s)
        max_s = float(max_age_hours) * 3600.0 if max_age_hours is not None else float(row["ttl_s"] or self.ttl_for_kind(content_kind))
        if (as_of_s is None or max_age_hours is not None) and age_s > max_s:
            return None
        return {"cache_hit": True, "url": str(row["url"]), "domain": str(row["domain"]), "content_kind": str(row["content_kind"]),
                "ttl_s": int(row["ttl_s"]), "captured_at_s": cap_s, "captured_at_iso": str(row["captured_at_iso"]),
                "age_s": round(age_s, 3), "title": str(row["title"]), "text": str(row["text_content"]),
                "headings": json.loads(str(row["headings_json"])), "content_sha256": str(row["content_sha256"]), "metadata": json.loads(str(row["metadata_json"]))}


class EscalatingFetcher:
    """6-tier escalating fetcher (`T0a`..`T3`) driven by `RLRouter` with strict SSRF & HITL guards."""

    def __init__(
        self, *, router: RLRouter | None = None, cache: SearchCacheStore | None = None,
        cdp: Any | None = None, webmcp_bridge: WebMCPBridge | None = None,
        agents_json_client: AgentsJsonClient | None = None, http_get: Callable[[str, float], Any] | None = None,
        cdp_fetch_fn: Callable[[str, float], dict[str, Any] | None] | None = None,
        wayback_fetch_fn: Callable[[str, float], dict[str, Any] | None] | None = None,
        per_url_timeout_s: float = 8.0, max_html_bytes: int = _MAX_HTML_BYTES,
    ) -> None:
        self.router = router if router is not None else RLRouter()
        self.cache = cache if cache is not None else SearchCacheStore()
        self.cdp, self.webmcp_bridge, self.agents_json_client = cdp, webmcp_bridge, agents_json_client
        self.http_get, self.cdp_fetch_fn, self.wayback_fetch_fn = http_get, cdp_fetch_fn, wayback_fetch_fn
        self.per_url_timeout_s = max(0.5, float(per_url_timeout_s))
        self.max_html_bytes = max(1024, min(_MAX_HTML_BYTES, int(max_html_bytes)))

    def _find_matching_tab(self, url: str) -> dict[str, Any] | None:
        if self.cdp is None or not callable(getattr(self.cdp, "list_tabs", None)):
            return None
        origin = _origin_of(url)
        with contextlib.suppress(Exception):
            return next((t for t in (self.cdp.list_tabs() or ()) if isinstance(t, dict) and origin and _origin_of(str(t.get("url") or "")) == origin), None)
        return None

    def _effective_timeout(self, timeout_s: float | None, deadline: float | None) -> float:
        base = self.per_url_timeout_s if timeout_s is None else max(0.1, float(timeout_s))
        return base if deadline is None else max(0.0, min(base, deadline - time.monotonic()))

    def _run_t0b(self, url: str, tab: dict[str, Any] | None) -> dict[str, Any] | None:
        bridge = self.webmcp_bridge or (WebMCPBridge(self.cdp) if self.cdp is not None else None)
        if bridge is None or tab is None:
            return None
        tid = str(tab.get("target_id") or "")
        tools = (bridge.list_page_tools(target_id=tid or None) or {}).get("tools") or []
        if not tools:
            return None
        read_tool = next(
            (t for t in tools if isinstance(t, dict) and not ((t.get("inputSchema") or {}).get("required"))
             and (bool((t.get("annotations") or {}).get("readOnlyHint")) or bool(t.get("readOnlyHint"))
                  or any(w in str(t.get("name") or "").lower() for w in ("read", "get", "search", "extract", "content")))), None)
        tool_res = bridge.call_page_tool(str(read_tool["name"]), {}, target_id=tid or None) if read_tool else None
        payload = (tool_res.get("fenced_result") or tool_res.get("result") or tool_res) if isinstance(tool_res, dict) else tools
        text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
        return {"ok": True, "url": url, "tier": "T0b", "status": "COMPLETED", "title": str(tab.get("title") or ""),
                "text": text, "headings": [], "webmcp_tools": [str(t.get("name") or "") for t in tools if isinstance(t, dict)]}

    def _run_t0c(self, url: str) -> dict[str, Any] | None:
        if self.agents_json_client is None:
            return None
        disc = self.agents_json_client.discover_origin(url)
        tools, flows = (disc.get("tools") or []), (disc.get("flows") or [])
        if not isinstance(disc, dict) or not disc.get("found") or (not tools and not flows):
            return None
        summary = {"origin": disc.get("origin", _origin_of(url)), "flows": flows,
                   "tools": [{"name": t.get("name"), "description": t.get("description", "")} for t in tools if isinstance(t, dict)]}
        return {"ok": True, "url": url, "tier": "T0c", "status": "COMPLETED", "title": f"agents.json ({summary['origin']})",
                "text": json.dumps(summary, ensure_ascii=False), "headings": [], "agents_json": disc}

    def _decode_http_payload(self, url: str, payload: Any) -> dict[str, Any]:
        if isinstance(payload, tuple) and len(payload) == 3:
            code, raw_body = int(payload[0]), payload[2]
            raw_b = raw_body.encode(_ENCODING, errors="replace") if isinstance(raw_body, str) else bytes(raw_body or b"")
            truncated, final_url = len(raw_b) > self.max_html_bytes, url
            html_str = raw_b[: self.max_html_bytes].decode(_ENCODING, errors="replace")
        elif isinstance(payload, dict):
            code = int(payload.get("http_status") or payload.get("status_code") or 200)
            html_str = str(payload.get("html") or payload.get("body") or "")
            raw_b = payload.get("raw_bytes")
            if not html_str and isinstance(raw_b, (bytes, bytearray)):
                html_str = bytes(raw_b[: self.max_html_bytes]).decode(_ENCODING, errors="replace")
            final_url, truncated = str(payload.get("url") or url), bool(payload.get("truncated", False))
        elif isinstance(payload, (bytes, bytearray, str)):
            raw_b = payload.encode(_ENCODING, errors="replace") if isinstance(payload, str) else bytes(payload)
            code, truncated, final_url = 200, len(raw_b) > self.max_html_bytes, url
            html_str = raw_b[: self.max_html_bytes].decode(_ENCODING, errors="replace")
        else:
            return {"ok": False, "status": "EMPTY", "http_status": 0}
        if code >= 400:
            return {"ok": False, "url": final_url, "status": "FAILED", "http_status": code}
        extracted = extract_main_text_from_html(html_str)
        if (gate := _detect_human_gate(html_str, extracted["text"])) is not None:
            return _handoff_result(final_url, gate, http_status=code)
        return {"ok": True, "url": final_url, "status": "COMPLETED", "http_status": code, "truncated": truncated, "html": html_str, **extracted}

    def _run_t1(self, url: str, timeout_s: float) -> dict[str, Any]:
        raw = self.http_get(url, timeout_s) if self.http_get is not None else _pinned_http_get(url, timeout_s, max_bytes=self.max_html_bytes)
        if raw is None:
            return {"ok": False, "url": url, "tier": "T1", "status": "EMPTY"}
        decoded = self._decode_http_payload(url, raw)
        decoded["tier"] = "T1"
        return decoded

    def _run_t2(self, url: str, timeout_s: float) -> dict[str, Any]:
        if self.cdp_fetch_fn is not None:
            res = self.cdp_fetch_fn(url, timeout_s)
        elif self.cdp is not None:
            _assert_all_global_ips(url)
            tid = str(self.cdp.open_tab(url, background=True)["target_id"])
            try:
                deadline_t = time.monotonic() + min(3.0, max(0.2, float(timeout_s)))
                dom: Any = None
                while True:
                    dom = self.cdp.evaluate_js(
                        tid, "(() => ({ready: document.readyState, url: location.href, title: document.title || '', "
                        "text: (document.body ? document.body.innerText : '').slice(0, 65536), "
                        "html: (document.documentElement ? document.documentElement.outerHTML : '').slice(0, 102400)}))()", await_promise=False)
                    if isinstance(dom, dict) and (dom.get("ready") == "complete" or time.monotonic() >= deadline_t):
                        break
                    time.sleep(0.05)
                if isinstance(dom, dict) and dom.get("url"):
                    cur_u = str(dom["url"])
                    if cur_u == "about:blank":
                        return {"ok": False, "url": url, "tier": "T2", "status": "EMPTY", "wasted_cdp": 1.0}
                    _validate_public_url(cur_u)
                res = dom if isinstance(dom, dict) else None
            finally:
                with contextlib.suppress(Exception):
                    self.cdp.close_tab(tid)
        else:
            return {"ok": False, "url": url, "tier": "T2", "status": "FAILED", "wasted_cdp": 1.0}
        if not isinstance(res, dict):
            return {"ok": False, "url": url, "tier": "T2", "status": "EMPTY", "wasted_cdp": 1.0}
        target_u = str(res.get("url") or url)
        if str(res.get("status") or "").upper() == "PAUSED_HUMAN_HANDOFF":
            return _handoff_result(target_u, str(res.get("gate_type") or "human_verification_gate"), tier="T2", error=str(res.get("error") or "Human verification gate detected"))
        html_str, text_str = str(res.get("html") or ""), str(res.get("text") or "")
        if (gate := _detect_human_gate(html_str, text_str)) is not None:
            return _handoff_result(target_u, gate, tier="T2")
        ext = extract_main_text_from_html(html_str) if html_str and not text_str else {
            "title": str(res.get("title") or ""), "text": text_str, "headings": list(res.get("headings") or []), "text_length": len(text_str), "is_spa_shell": False}
        return {"ok": False, "url": target_u, "tier": "T2", "status": "EMPTY", "wasted_cdp": 1.0} if not ext["text"].strip() else {"ok": True, "url": target_u, "tier": "T2", "status": "COMPLETED", **ext}

    def _run_t3(self, url: str, timeout_s: float, snapshot_as_of: str | None) -> dict[str, Any]:
        if self.wayback_fetch_fn is not None:
            res = self.wayback_fetch_fn(url, timeout_s)
            if not isinstance(res, dict):
                return {"ok": False, "url": url, "tier": "T3", "status": "EMPTY"}
            if res.get("html") and not res.get("text"):
                ext = extract_main_text_from_html(str(res["html"]))
                if (gate := _detect_human_gate(str(res["html"]), ext["text"])) is not None:
                    return _handoff_result(url, gate, tier="T3")
                if not ext["text"].strip():
                    return {"ok": False, "url": url, "tier": "T3", "status": "EMPTY"}
                return {"ok": True, "url": url, "tier": "T3", "status": "COMPLETED", **ext}
            text = str(res.get("text") or "")
            if (gate := _detect_human_gate("", text)) is not None:
                return _handoff_result(url, gate, tier="T3")
            return {"ok": False, "url": url, "tier": "T3", "status": "EMPTY"} if not text.strip() else {
                "ok": True, "url": str(res.get("url") or url), "tier": "T3", "status": "COMPLETED", "title": str(res.get("title") or ""), "text": text, "headings": list(res.get("headings") or [])}
        to_param = f"&to={datetime.fromtimestamp(_epoch_or_now(snapshot_as_of, end_of_day=True), tz=timezone.utc).strftime('%Y%m%d%H%M%S')}" if snapshot_as_of else ""
        cdx = _pinned_http_get(f"https://web.archive.org/cdx/search/cdx?url={urllib.parse.quote(url, safe='')}&output=json&limit=3&filter=statuscode:200{to_param}", timeout_s, max_bytes=32768, accept="application/json")
        if int(cdx["http_status"]) != 200:
            return {"ok": False, "url": url, "tier": "T3", "status": "FAILED"}
        rows = json.loads(cdx["raw_bytes"].decode(_ENCODING, errors="replace"))
        if not isinstance(rows, list) or len(rows) < 2 or not isinstance(rows[-1], (list, tuple)) or len(rows[-1]) < 3:
            return {"ok": False, "url": url, "tier": "T3", "status": "EMPTY"}
        ts, orig = str(rows[-1][1]), str(rows[-1][2])
        decoded = self._decode_http_payload(url, _pinned_http_get(f"https://web.archive.org/web/{ts}id_/{orig}", timeout_s, max_bytes=self.max_html_bytes))
        decoded.update({"tier": "T3", "wayback_timestamp": ts})
        return decoded

    def fetch(
        self, url: str, *, content_kind: str = "general", max_age_hours: float | None = None,
        snapshot_as_of: str | None = None, mode: str = "auto", timeout_s: float | None = None,
        deadline: float | None = None, raise_on_ssrf: bool = False,
    ) -> dict[str, Any]:
        """Execute SSRF-validated 6-tier escalating fetch for a single URL."""
        try:
            checked_url = _validate_public_url(url)
        except CDPError as exc:
            if raise_on_ssrf:
                raise
            return _ssrf_refusal(url, exc)
        domain = _domain_of(checked_url)
        cached = self.cache.get(checked_url, content_kind=content_kind, max_age_hours=max_age_hours, snapshot_as_of=snapshot_as_of)
        tab = self._find_matching_tab(checked_url)
        has_cache, has_live, has_agents = cached is not None, tab is not None, self.agents_json_client is not None
        has_cdp, has_wb = (self.cdp_fetch_fn is not None or self.cdp is not None), (self.wayback_fetch_fn is not None or self.http_get is None)
        if mode in ("fast_http", "cdp", "webmcp"):
            avail = ["T1"] if mode == "fast_http" else (["T2"] if mode == "cdp" and has_cdp else (["T0b"] if mode == "webmcp" and (has_live or self.webmcp_bridge is not None) else ["T1"]))
        else:
            avail = [t for t, ok in (("T0a", has_cache), ("T0b", has_live and (self.webmcp_bridge is not None or self.cdp is not None)),
                                     ("T0c", has_agents), ("T1", True), ("T2", has_cdp), ("T3", has_wb)) if ok]
        decision = self.router.choose_tier(domain, available_tiers=avail, has_live_tab=has_live, has_agents_json=has_agents, has_cache=has_cache)
        queue = (["T0a"] + [t for t in decision["ordered_tiers"] if t != "T0a"]) if cached is not None else (list(avail) if decision["total_pulls"] == 0 else list(decision["ordered_tiers"]))
        tried, last_res = [], None

        while queue:
            rem = self._effective_timeout(timeout_s, deadline)
            if deadline is not None and rem <= 0.0:
                self.router.record_outcome(domain, queue[0], void_turn=True, status="CANCELLED")
                return {"ok": False, "url": checked_url, "tier": None, "status": "TIMEOUT", "tiers_tried": tried, "error": "Fetch deadline exceeded"}
            tier = queue.pop(0)
            tried.append(tier)
            t0 = time.monotonic()
            try:
                runners = {
                    "T0a": lambda: None if cached is None else {"ok": True, "url": checked_url, "tier": "T0a", "status": "COMPLETED", "cache_hit": True, "title": cached["title"], "text": cached["text"], "headings": cached["headings"], "captured_at_iso": cached["captured_at_iso"], "content_sha256": cached["content_sha256"]},
                    "T0b": lambda: self._run_t0b(checked_url, tab), "T0c": lambda: self._run_t0c(checked_url),
                    "T1": lambda: self._run_t1(checked_url, rem), "T2": lambda: self._run_t2(checked_url, rem), "T3": lambda: self._run_t3(checked_url, rem, snapshot_as_of),
                }
                res = runners[tier]()
            except CDPError as exc:
                if raise_on_ssrf:
                    raise
                return _ssrf_refusal(checked_url, exc, tier=tier, tried=tried)
            except (OSError, TimeoutError, ValueError, RuntimeError) as exc:
                is_net = isinstance(exc, OSError)
                self.router.record_outcome(domain, tier, latency_s=time.monotonic() - t0, status="NETWORK_DOWN" if is_net else "FAILED", void_turn=is_net)
                last_res = {"ok": False, "url": checked_url, "tier": tier, "status": "FAILED", "error": str(exc)}
                continue
            elapsed = time.monotonic() - t0
            if res is None:
                self.router.record_outcome(domain, tier, latency_s=elapsed, status="EMPTY")
                continue
            if res.get("status") == "PAUSED_HUMAN_HANDOFF":
                self.router.record_outcome(domain, tier, latency_s=elapsed, status="PAUSED_HUMAN_HANDOFF")
                return {**res, "requested_url": url, "tiers_tried": tried}
            if res.get("ok") and tier == "T1" and res.get("is_spa_shell") and "T2" in queue:
                self.router.record_outcome(domain, "T1", info_gain=0.0, latency_s=elapsed, redundancy=0.2)
                queue.remove("T2")
                queue.insert(0, "T2")
                last_res = res
                continue
            if res.get("ok"):
                text = str(res.get("text") or "")
                if tier != "T0a" and text.strip():
                    self.cache.put(checked_url, title=str(res.get("title") or ""), text=text, headings=res.get("headings") or (), content_kind=content_kind)
                self.router.record_outcome(domain, tier, info_gain=1.0 if text.strip() else 0.2, tokens=max(0, len(text) // 4), latency_s=elapsed)
                return {**res, "requested_url": url, "tiers_tried": tried}
            self.router.record_outcome(domain, tier, latency_s=elapsed, wasted_cdp=float(res.get("wasted_cdp", 0.0)), status=str(res.get("status") or "FAILED"))
            last_res = res
        return {**(last_res or {"ok": False, "url": checked_url, "tier": None, "status": "FAILED"}), "requested_url": url, "tiers_tried": tried}

    def fetch_batch(
        self, urls: Sequence[str], *, content_kind: str = "general", max_age_hours: float | None = None,
        snapshot_as_of: str | None = None, batch_timeout_s: float = 20.0, max_workers: int = 4, mode: str = "auto",
    ) -> dict[str, Any]:
        """Fetch URLs concurrently with a bounded ThreadPoolExecutor and wall-clock deadline."""
        started = time.monotonic()
        deadline, url_list = started + max(0.1, float(batch_timeout_s)), [str(u) for u in urls]
        results: list[dict[str, Any] | None] = [None] * len(url_list)
        pool = ThreadPoolExecutor(max_workers=min(4, max(1, int(max_workers))))
        pending: set[Future[dict[str, Any]]] = set()
        try:
            fmap: dict[Future[dict[str, Any]], int] = {
                pool.submit(self.fetch, u, content_kind=content_kind, max_age_hours=max_age_hours, snapshot_as_of=snapshot_as_of, mode=mode, deadline=deadline): i
                for i, u in enumerate(url_list)
            }
            pending = set(fmap)
            while pending and (rem := deadline - time.monotonic()) > 0.0:
                done, pending = wait(pending, timeout=rem, return_when=FIRST_COMPLETED)
                if not done:
                    break
                for fut in done:
                    i = fmap[fut]
                    try:
                        results[i] = fut.result()
                    except Exception as exc:
                        results[i] = {"ok": False, "url": url_list[i], "requested_url": url_list[i], "tier": None, "status": "FAILED", "error": str(exc)}
            for fut in pending:
                fut.cancel()
                i = fmap[fut]
                results[i] = {"ok": False, "url": url_list[i], "requested_url": url_list[i], "tier": None, "status": "TIMEOUT", "error": "Batch deadline exceeded"}
        finally:
            pool.shutdown(wait=(not pending), cancel_futures=True)
        final_results = [r or {"ok": False, "url": url_list[i], "status": "FAILED"} for i, r in enumerate(results)]
        succeeded = sum(1 for r in final_results if r.get("ok"))
        return {"ok": succeeded > 0 or not final_results, "count": len(final_results), "succeeded": succeeded,
                "failed": len(final_results) - succeeded, "timed_out": sum(1 for r in final_results if r.get("status") == "TIMEOUT"),
                "elapsed_s": round(time.monotonic() - started, 4), "results": final_results}
