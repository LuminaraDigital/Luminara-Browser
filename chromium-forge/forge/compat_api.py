"""Phase 5B: Persistent Delta Search Monitors & Drop-In Exa / Tavily / OpenAI Compat API (`forge/compat_api.py`).

Pure Python >= 3.11 stdlib implementation exposing:
- `SearchMonitorStore`: Thread-safe SQLite WAL persistent search monitor with
  `(canonical_url, content_sha256)` delta deduplication and run telemetry.
- `handle_compat_post` / `handle_compat_get`: Drop-in Exa, Tavily, OpenAI
  search-grounded (`/v1/chat/completions`, `/v1/responses`), and BRIDGE
  `/api/agent/verify/claim` dispatchers with strict `400`/`403` SSRF boundaries.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Sequence
import contextlib, hashlib, inspect, ipaddress, json, os, re, secrets, socket, sqlite3, threading, time, urllib.parse
from pathlib import Path
from typing import Any

from .cdp_client import CDPError, validate_navigation_url
from .luminara_security import DEFAULT_REDACTOR
from .monitors_eval import _is_global_public_ip
from .search_discovery import canonicalize_url

__all__ = ["SearchMonitorStore", "handle_compat_post", "handle_compat_get"]

_ENCODING, _MAX_QUERY_CHARS, _MAX_URL_BATCH = "utf-8", 2000, 20
_FENCE_LINE_RE = re.compile(r"^<<(?:END_)?LUMINARA_UNTRUSTED_PAGE\b[^>]*>>\s*$", re.MULTILINE)
_WORD_RE = re.compile(r"[a-zA-Z0-9]{3,}")
_STOPWORDS = frozenset({"the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "have", "has", "not", "but", "into", "about", "http", "https", "www", "com", "org"})
_EXA_SEARCH_TYPES = {"lite": "lite", "keyword": "lite", "auto": "auto", "neural": "auto", "deep": "deep", "deep-reasoning": "deep-reasoning"}
_TAVILY_DEPTH_MAP = {"fast": "lite", "ultra-fast": "lite", "basic": "auto", "advanced": "deep", "lite": "lite", "auto": "auto", "deep": "deep", "deep-reasoning": "deep-reasoning"}


def _pick(d: dict[str, Any], *keys: str, default: Any = None) -> Any:
    return next((d[k] for k in keys if k in d and d[k] is not None), default)


def _clamp_int(val: Any, default: int, lo: int, hi: int) -> int:
    if isinstance(val, bool):
        raise ValueError("Boolean is not a valid integer parameter")
    if val is None:
        return default
    try:
        return max(lo, min(hi, int(val)))
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Expected integer parameter, got {val!r}") from exc


def _strip_fence(text: str) -> str:
    return _FENCE_LINE_RE.sub("", text or "").strip()


def _validate_query(value: Any, *, field: str = "query") -> str:
    if not isinstance(value, str) or not (cleaned := value.strip()):
        raise ValueError(f"{field} must be a non-empty string")
    if len(cleaned) > _MAX_QUERY_CHARS:
        raise ValueError(f"{field} exceeds maximum length of {_MAX_QUERY_CHARS} characters")
    return cleaned


def _validate_str_list(value: Any, *, field: str, allow_none: bool = False, max_items: int | None = None, lower: bool = False) -> list[str]:
    if value is None and allow_none:
        return []
    if not isinstance(value, (list, tuple)) or (not allow_none and not value):
        raise ValueError(f"{field} must be a non-empty list")
    if max_items is not None and len(value) > max_items:
        raise ValueError(f"{field} accepts at most {max_items} items")
    out: list[str] = []
    for item in value:
        if not isinstance(item, str) or not (s := item.strip()):
            raise ValueError(f"Each entry in {field} must be a non-empty string")
        out.append(s.lower() if lower else s)
    return out


def _assert_public_http_url(raw_url: str) -> str:
    if not isinstance(raw_url, str) or not raw_url.strip():
        raise ValueError("URL must be a non-empty string")
    checked = validate_navigation_url(raw_url)
    if checked == "about:blank":
        raise CDPError("about:blank is not permitted for remote fetch")
    host = (urllib.parse.urlsplit(checked).hostname or "").strip().lower().rstrip(".")
    if not host or host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        raise CDPError(f"Blocked non-public host: {host!r}")
    bare = host.strip("[]")
    try:
        ipaddress.ip_address(bare)
        if not _is_global_public_ip(bare):
            raise CDPError(f"Blocked non-global IP address: {bare}")
        return checked
    except ValueError:
        pass
    if "." not in host:
        raise CDPError(f"Blocked non-public single-label host: {host!r}")
    try:
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise CDPError(f"Blocked unresolvable host {host!r}: {exc}") from exc
    if not (ips := sorted({str(i[4][0]) for i in infos if i and i[4]})) or not all(_is_global_public_ip(x) for x in ips):
        raise CDPError(f"Blocked DNS resolution to non-public IP for {host!r}: {ips}")
    return checked


def _redact(runtime: Any, payload: Any) -> Any:
    return (getattr(runtime, "redactor", None) or DEFAULT_REDACTOR).redact_payload(payload)


def _safe_canonical(url: str) -> str:
    try:
        return canonicalize_url(url)
    except Exception:  # noqa: BLE001
        return url.strip()


def _invoke_search_fn(search_fn: Callable[..., Any], mon: dict[str, Any]) -> Any:
    params = inspect.signature(search_fn).parameters
    cand = {"search_type": mon["search_type"], "num_results": mon["num_results"], "include_domains": mon["include_domains"], "exclude_domains": mon["exclude_domains"]}
    has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    return search_fn(mon["query"], **(cand if has_var_kw else {k: v for k, v in cand.items() if k in params}))


class SearchMonitorStore:
    """Thread-safe SQLite WAL persistent delta-deduped search monitor store."""

    def __init__(self, db_path: str | Path = Path("outputs/search_monitors.sqlite3")) -> None:
        self._lock, self._closed = threading.RLock(), False
        self._is_memory = str(db_path) == ":memory:"
        if self._is_memory:
            self.db_path: str | Path = ":memory:"
            self._mem_conn: sqlite3.Connection | None = sqlite3.connect(":memory:", timeout=10.0, check_same_thread=False)
            self._mem_conn.row_factory = sqlite3.Row
        else:
            resolved = Path(db_path).resolve()
            resolved.parent.mkdir(parents=True, exist_ok=True)
            self.db_path, self._mem_conn = resolved, None
        self._init_schema()
        if not self._is_memory:
            with contextlib.suppress(OSError):
                os.chmod(self.db_path, 0o600)

    @contextlib.contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        if self._closed:
            raise RuntimeError("SearchMonitorStore is closed")
        conn = self._mem_conn if self._mem_conn is not None else sqlite3.connect(str(self.db_path), timeout=10.0, check_same_thread=False)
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

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            if not self._is_memory:
                conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS search_monitors (
                    monitor_id TEXT PRIMARY KEY, name TEXT NOT NULL, query TEXT NOT NULL,
                    search_type TEXT NOT NULL DEFAULT 'auto', num_results INTEGER NOT NULL DEFAULT 8,
                    include_domains_json TEXT NOT NULL DEFAULT '[]', exclude_domains_json TEXT NOT NULL DEFAULT '[]',
                    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
                ) STRICT;
                CREATE TABLE IF NOT EXISTS monitor_seen_urls (
                    monitor_id TEXT NOT NULL, canonical_url TEXT NOT NULL, content_sha256 TEXT NOT NULL,
                    title TEXT NOT NULL DEFAULT '', first_seen_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL,
                    PRIMARY KEY (monitor_id, canonical_url)
                ) STRICT;
                CREATE TABLE IF NOT EXISTS monitor_runs (
                    run_id TEXT PRIMARY KEY, monitor_id TEXT NOT NULL, status TEXT NOT NULL,
                    total_seen INTEGER NOT NULL, new_count INTEGER NOT NULL, changed_count INTEGER NOT NULL,
                    delta_count INTEGER NOT NULL, delta_json TEXT NOT NULL, ran_at_ms INTEGER NOT NULL
                ) STRICT;
                """
            )

    def close(self) -> None:
        """Close the monitor store and prevent further operations."""
        with self._lock:
            self._closed = True
            if self._mem_conn is not None:
                self._mem_conn.close()
                self._mem_conn = None

    @staticmethod
    def _row_to_monitor(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "monitor_id": row["monitor_id"], "name": row["name"], "query": row["query"], "search_type": row["search_type"],
            "num_results": int(row["num_results"]), "include_domains": json.loads(row["include_domains_json"]),
            "exclude_domains": json.loads(row["exclude_domains_json"]), "created_at_ms": int(row["created_at_ms"]),
            "updated_at_ms": int(row["updated_at_ms"]),
        }

    def create_monitor(self, name: str, query: str, *, search_type: str = "auto", num_results: int = 8, include_domains: Sequence[str] = (), exclude_domains: Sequence[str] = ()) -> dict[str, Any]:
        """Create and persist a delta-deduped search monitor."""
        if not isinstance(name, str) or not name.strip():
            raise ValueError("Monitor name must be a non-empty string")
        clean_q = _validate_query(query)
        if (stype := _EXA_SEARCH_TYPES.get(str(search_type or "auto").strip().lower())) is None:
            raise ValueError(f"Unsupported search_type: {search_type!r}")
        limit = _clamp_int(num_results, 8, 1, 20)
        inc = _validate_str_list(list(include_domains), field="include_domains", allow_none=True, lower=True)
        exc = _validate_str_list(list(exclude_domains), field="exclude_domains", allow_none=True, lower=True)
        now_ms, mid = int(time.time() * 1000), f"mon-{secrets.token_hex(8)}"
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO search_monitors (monitor_id, name, query, search_type, num_results, include_domains_json, exclude_domains_json, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (mid, name.strip(), clean_q, stype, limit, json.dumps(inc), json.dumps(exc), now_ms, now_ms),
            )
            row = conn.execute("SELECT * FROM search_monitors WHERE monitor_id = ?", (mid,)).fetchone()
        return self._row_to_monitor(row)

    def list_monitors(self) -> list[dict[str, Any]]:
        """List all persisted search monitors."""
        with self._lock, self._connect() as conn:
            return [self._row_to_monitor(r) for r in conn.execute("SELECT * FROM search_monitors ORDER BY created_at_ms DESC, rowid DESC").fetchall()]

    def get_runs(self, monitor_id: str | None = None, limit: int = 25) -> list[dict[str, Any]]:
        """Return historical monitor run telemetry and deltas."""
        cap = _clamp_int(limit, 25, 1, 100)
        with self._lock, self._connect() as conn:
            sql = "SELECT * FROM monitor_runs WHERE monitor_id = ? ORDER BY ran_at_ms DESC, rowid DESC LIMIT ?" if monitor_id else "SELECT * FROM monitor_runs ORDER BY ran_at_ms DESC, rowid DESC LIMIT ?"
            rows = conn.execute(sql, (monitor_id, cap) if monitor_id else (cap,)).fetchall()
        return [{"run_id": r["run_id"], "monitor_id": r["monitor_id"], "status": r["status"], "total_seen": int(r["total_seen"]), "new_count": int(r["new_count"]), "changed_count": int(r["changed_count"]), "delta_count": int(r["delta_count"]), "delta_results": json.loads(r["delta_json"]), "ran_at_ms": int(r["ran_at_ms"])} for r in rows]

    def run_monitor(self, monitor_id: str, search_fn: Callable[..., Any], *, redactor: Any = None) -> dict[str, Any]:
        """Run `search_fn` and emit only new or content-changed canonical URLs."""
        if not isinstance(monitor_id, str) or not monitor_id.strip():
            raise ValueError("monitor_id must be a non-empty string")
        with self._lock, self._connect() as conn:
            if (row := conn.execute("SELECT * FROM search_monitors WHERE monitor_id = ?", (monitor_id.strip(),)).fetchone()) is None:
                raise ValueError(f"Unknown monitor_id: {monitor_id!r}")
            mon = self._row_to_monitor(row)
        raw_out = _invoke_search_fn(search_fn, mon)
        raw_items = raw_out.get("results", []) if isinstance(raw_out, dict) else (raw_out if isinstance(raw_out, list) else [])
        deduped, batch_seen = [], set()
        for item in raw_items:
            if not isinstance(item, dict) or not (raw_u := str(item.get("url") or item.get("canonical_url") or "").strip()):
                continue
            can_u = _safe_canonical(raw_u)
            if not can_u or can_u in batch_seen:
                continue
            batch_seen.add(can_u)
            title = str(item.get("title") or "").strip()
            body_text = _strip_fence(str(item.get("text") or item.get("content") or item.get("snippet") or ""))
            chash = str(item.get("content_sha256") or "").strip() or hashlib.sha256(f"{title}\n{body_text}".encode(_ENCODING)).hexdigest()
            deduped.append((can_u, chash, title, item))
        now_ms, run_id = int(time.time() * 1000), f"run-{secrets.token_hex(8)}"
        new_count, changed_count, delta_results = 0, 0, []
        with self._lock, self._connect() as conn:
            for can_u, chash, title, item in deduped:
                prev = conn.execute("SELECT content_sha256 FROM monitor_seen_urls WHERE monitor_id = ? AND canonical_url = ?", (mon["monitor_id"], can_u)).fetchone()
                if prev is None:
                    new_count += 1
                    conn.execute("INSERT INTO monitor_seen_urls (monitor_id, canonical_url, content_sha256, title, first_seen_ms, last_seen_ms) VALUES (?, ?, ?, ?, ?, ?)", (mon["monitor_id"], can_u, chash, title, now_ms, now_ms))
                    delta_results.append({**item, "canonical_url": can_u, "content_sha256": chash, "change_type": "new"})
                elif prev["content_sha256"] != chash:
                    changed_count += 1
                    conn.execute("UPDATE monitor_seen_urls SET content_sha256 = ?, title = ?, last_seen_ms = ? WHERE monitor_id = ? AND canonical_url = ?", (chash, title, now_ms, mon["monitor_id"], can_u))
                    delta_results.append({**item, "canonical_url": can_u, "content_sha256": chash, "change_type": "changed"})
                else:
                    conn.execute("UPDATE monitor_seen_urls SET last_seen_ms = ? WHERE monitor_id = ? AND canonical_url = ?", (now_ms, mon["monitor_id"], can_u))
            status = "DELTA" if delta_results else "UNCHANGED"
            safe_deltas = (redactor or DEFAULT_REDACTOR).redact_payload(delta_results)
            conn.execute("INSERT INTO monitor_runs (run_id, monitor_id, status, total_seen, new_count, changed_count, delta_count, delta_json, ran_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", (run_id, mon["monitor_id"], status, len(deduped), new_count, changed_count, len(safe_deltas), json.dumps(safe_deltas), now_ms))
            conn.execute("UPDATE search_monitors SET updated_at_ms = ? WHERE monitor_id = ?", (now_ms, mon["monitor_id"]))
        return {"ok": True, "run_id": run_id, "monitor_id": mon["monitor_id"], "query": mon["query"], "status": status, "total_seen": len(deduped), "new_count": new_count, "changed_count": changed_count, "delta_count": len(safe_deltas), "delta_results": safe_deltas, "ran_at_ms": now_ms}


def _get_monitor_store(runtime: Any) -> SearchMonitorStore:
    if isinstance(existing := getattr(runtime, "search_monitors", None), SearchMonitorStore):
        return existing
    out_dir = getattr(runtime, "outputs_dir", None)
    store = SearchMonitorStore(Path(out_dir) / "search_monitors.sqlite3" if out_dir else ":memory:")
    runtime.search_monitors = store
    return store


def _index_highlights(ws_res: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    by_url: dict[str, list[dict[str, Any]]] = {}
    for h in ws_res.get("highlights") or ():
        if isinstance(h, dict) and h.get("url"):
            by_url.setdefault(_safe_canonical(str(h["url"])), []).append(h)
    return by_url

def _extract_result_text(item: dict[str, Any], hs: list[dict[str, Any]]) -> str:
    if raw := _strip_fence(str(item.get("text") or item.get("content") or item.get("snippet") or "")):
        return raw
    return next((str(h["ui_view"]["highlight_text"]) for h in hs if isinstance(h.get("ui_view"), dict) and h["ui_view"].get("highlight_text")), "")

def _build_exa_results(ws_res: dict[str, Any], *, want_text: bool = True, want_highlights: bool = True) -> list[dict[str, Any]]:
    hl_map, out = _index_highlights(ws_res), []
    for r in (x for x in (ws_res.get("results") or ()) if isinstance(x, dict)):
        url = str(r.get("url") or r.get("canonical_url") or "")
        can_u = _safe_canonical(url)
        hs = hl_map.get(can_u, [])
        entry: dict[str, Any] = {"id": can_u or url, "url": url, "title": str(r.get("title") or ""), "score": float(r.get("score") or 0.0), "publishedDate": str(r.get("published_date") or r.get("publishedDate") or "")}
        if want_text:
            entry["text"] = _extract_result_text(r, hs)
        if want_highlights:
            h_texts = [str((h.get("ui_view") or {}).get("highlight_text") or _strip_fence(str(h.get("model_view") or ""))) for h in hs]
            entry["highlights"] = [t for t in h_texts if t] or ([entry["text"][:320]] if want_text and entry.get("text") else [])
        if (env := r.get("citation_envelope") or (hs[0].get("citation_envelope") if hs else None)) is not None:
            entry["citation_envelope"] = env
        out.append(entry)
    return out


def _evaluate_decisions(runtime: Any, query: str, decisions_spec: Any, ws_res: dict[str, Any]) -> dict[str, Any]:
    questions = decisions_spec["questions"] if isinstance(decisions_spec, dict) and isinstance(decisions_spec.get("questions"), dict) else (decisions_spec if isinstance(decisions_spec, dict) else {str(k): {} for k in (decisions_spec if isinstance(decisions_spec, list) else [])})
    typed_specs = {str(k): dict(s) for k, s in questions.items() if isinstance(s, dict) and str(s.get("type") or "").strip().lower() in ("noul", "choice", "score")}
    typed_out: dict[str, Any] = {}
    if typed_specs and callable(getattr(runtime, "research_service", None)):
        dr = runtime.dispatch_tool("deep_research", {"topic": query, "decisions": typed_specs})
        if isinstance(dr, dict) and isinstance(dr.get("decisions"), dict):
            typed_out = {str(k): ({**v, "answer": v.get("value")} if isinstance(v, dict) and "answer" not in v else v) for k, v in dr["decisions"].items()}
            if len(typed_out) == len(questions):
                return typed_out
    results = ws_res.get("results") or []
    top_urls = [str(r.get("url") or "") for r in results[:3] if isinstance(r, dict) and r.get("url")]
    corpus = " ".join(_strip_fence(str(r.get("snippet") or r.get("title") or "")) for r in results if isinstance(r, dict)).strip()
    out: dict[str, Any] = {}
    for key, spec in questions.items():
        if str(key) in typed_out:
            out[str(key)] = typed_out[str(key)]
            continue
        qtype = str(spec.get("type") or "string").lower() if isinstance(spec, dict) else "string"
        val: Any = bool(results) if qtype == "boolean" else (len(results) if qtype in ("number", "integer") else (corpus[:240] or f"Evaluated {key} across {len(results)} source(s)"))
        out[str(key)] = {"answer": val, "value": val, "type": qtype, "confidence": round(min(0.95, 0.4 + 0.1 * len(results)), 2), "citations": top_urls}
    return out


def _run_grounded_synthesis(runtime: Any, query: str, *, num_results: int = 6) -> tuple[str, list[dict[str, Any]]]:
    if callable(getattr(runtime, "research_service", None)):
        dr = runtime.dispatch_tool("deep_research", {"topic": query, "mode": "balanced"})
        if isinstance(dr, dict) and dr.get("ok") and (ans := str(dr.get("answer") or dr.get("synthesis") or dr.get("summary") or "").strip()):
            return ans, [c for c in (dr.get("citations") or []) if isinstance(c, dict)]
    ws = runtime.dispatch_tool("web_search", {"query": query, "search_type": "auto", "num_results": num_results})
    hl_map, citations, parts = _index_highlights(ws), [], []
    for idx, r in enumerate((x for x in (ws.get("results") or ()) if isinstance(x, dict)), 1):
        url, title = str(r.get("url") or r.get("canonical_url") or ""), str(r.get("title") or "")
        hs = hl_map.get(_safe_canonical(url), [])
        excerpt = _extract_result_text(r, hs)[:240]
        if url:
            cite: dict[str, Any] = {"id": url, "url": url, "title": title or url, "publishedDate": str(r.get("published_date") or "")}
            if (env := r.get("citation_envelope") or (hs[0].get("citation_envelope") if hs else None)) is not None:
                cite["citation_envelope"] = env
            citations.append(cite)
        if excerpt:
            parts.append(f"[{idx}] {title or url}: {excerpt}")
    return ("\n".join(parts) if parts else f"No verified search evidence found for: {query}"), citations


def _fetch_public_batch(runtime: Any, urls: list[str], extra_args: dict[str, Any] | None = None) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    allowed, blocked, first_err = [], [], None
    for u in urls:
        try:
            allowed.append(_assert_public_http_url(u))
        except CDPError as exc:
            first_err = first_err or exc
            blocked.append({"url": u, "error": f"SSRF_BLOCKED: {exc}"})
    if not allowed:
        raise first_err or CDPError("All URLs blocked by SSRF policy")
    wf = runtime.dispatch_tool("web_fetch", {"urls": allowed, **(extra_args or {})})
    fetched = [r for r in (wf.get("results") or ()) if isinstance(r, dict)]
    if fetched and all(r.get("status") == "SSRF_BLOCKED" for r in fetched) and not blocked:
        raise CDPError(str(fetched[0].get("error") or "Blocked by SSRF policy"))
    ok_items, fail_items = [], list(blocked)
    for item in fetched:
        u = str(item.get("requested_url") or item.get("url") or "")
        if item.get("ok"):
            ok_items.append({"requested_url": u, "url": str(item.get("url") or u), "title": str(item.get("title") or ""), "text": str(item.get("text") or ""), "fenced_text": str(item.get("fenced_text") or ""), "trust_score": item.get("trust_score"), "citation_envelope": item.get("citation_envelope")})
        else:
            fail_items.append({"url": u, "error": str(item.get("status") or item.get("error") or "FAILED")})
    if not ok_items and fail_items and all("SSRF_BLOCKED" in f["error"] for f in fail_items):
        raise CDPError("All URLs blocked by SSRF policy")
    return ok_items, fail_items


def _post_exa_search(runtime: Any, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
    query = _validate_query(body.get("query"))
    raw_type = str(body.get("type") or "auto").strip().lower()
    if (norm_type := _EXA_SEARCH_TYPES.get(raw_type)) is None:
        raise ValueError(f"Unsupported Exa search type: {raw_type!r}")
    args: dict[str, Any] = {
        "query": query, "search_type": norm_type, "num_results": _clamp_int(_pick(body, "numResults", "num_results"), 8, 1, 20),
        "include_domains": _validate_str_list(_pick(body, "includeDomains", "include_domains"), field="includeDomains", allow_none=True, lower=True),
        "exclude_domains": _validate_str_list(_pick(body, "excludeDomains", "exclude_domains"), field="excludeDomains", allow_none=True, lower=True),
    }
    for src_k, dst_k in (("startPublishedDate", "start_published_date"), ("endPublishedDate", "end_published_date"), ("snapshotAsOf", "snapshot_as_of"), ("maxAgeHours", "max_age_hours")):
        if (val := _pick(body, src_k, dst_k)) is not None:
            args[dst_k] = val
    ws = runtime.dispatch_tool("web_search", args)
    contents = body.get("contents")
    want_text = True if not isinstance(contents, dict) else bool(contents.get("text", True))
    want_hl = True if not isinstance(contents, dict) else bool(contents.get("highlights", True))
    resp: dict[str, Any] = {"requestId": f"req-{secrets.token_hex(8)}", "autopromptString": query, "resolvedSearchType": str(ws.get("search_type") or norm_type), "results": _build_exa_results(ws, want_text=want_text, want_highlights=want_hl)}
    if body.get("decisions") is not None:
        resp["decisions"] = _evaluate_decisions(runtime, query, body["decisions"], ws)
    return resp, 200


def _post_exa_contents(runtime: Any, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
    urls = _validate_str_list(_pick(body, "urls", "ids"), field="urls", max_items=_MAX_URL_BATCH)
    extra = {dst_k: val for src_k, dst_k in (("snapshotAsOf", "snapshot_as_of"), ("maxAgeHours", "max_age_hours")) if (val := _pick(body, src_k, dst_k)) is not None}
    ok_items, fail_items = _fetch_public_batch(runtime, urls, extra)
    results = [{"id": it["requested_url"], **{k: it[k] for k in ("url", "title", "text", "fenced_text", "trust_score", "citation_envelope")}} for it in ok_items]
    statuses = [{"id": it["requested_url"], "status": "success"} for it in ok_items] + [{"id": f["url"], "status": "error", "error": f["error"]} for f in fail_items]
    return {"requestId": f"req-{secrets.token_hex(8)}", "results": results, "statuses": statuses}, 200


def _post_exa_find_similar(runtime: Any, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
    raw_url, raw_q = body.get("url"), body.get("query")
    if raw_url is not None and (not isinstance(raw_url, str) or not raw_url.strip()):
        raise ValueError("url must be a non-empty string")
    checked_url = _assert_public_http_url(raw_url.strip()) if isinstance(raw_url, str) and raw_url.strip() else ""
    source_domain = (urllib.parse.urlsplit(checked_url).hostname or "").strip().lower().rstrip(".") if checked_url else ""
    if not checked_url and raw_q is None:
        raise ValueError("findSimilar requires 'url' or 'query'")
    num_results = _clamp_int(_pick(body, "numResults", "num_results"), 8, 1, 20)
    inc, exc = _validate_str_list(_pick(body, "includeDomains", "include_domains"), field="includeDomains", allow_none=True, lower=True), _validate_str_list(_pick(body, "excludeDomains", "exclude_domains"), field="excludeDomains", allow_none=True, lower=True)
    if source_domain and bool(body.get("excludeSourceDomain", True)) and source_domain not in exc:
        exc.append(source_domain)
    if isinstance(raw_q, str) and raw_q.strip():
        derived_q = _validate_query(raw_q)
    else:
        seed = str(body.get("title") or body.get("text") or "").strip()
        if not seed and checked_url:
            wf = runtime.dispatch_tool("web_fetch", {"url": checked_url})
            first = (wf.get("results") or [{}])[0] if isinstance(wf.get("results"), list) and wf.get("results") else {}
            if isinstance(first, dict) and first.get("status") == "SSRF_BLOCKED":
                raise CDPError(str(first.get("error") or "Blocked by SSRF policy"))
            seed = f"{first.get('title', '')} {first.get('text', '')[:300]}".strip()
        words = [w for w in _WORD_RE.findall(seed) if w.lower() not in _STOPWORDS] or ([w for w in _WORD_RE.findall(urllib.parse.urlsplit(checked_url).path) if w.lower() not in _STOPWORDS] if checked_url else [])
        derived_q = _validate_query(" ".join(list(dict.fromkeys(words))[:10]) or source_domain)
    ws = runtime.dispatch_tool("web_search", {"query": derived_q, "search_type": "auto", "num_results": num_results, "include_domains": inc, "exclude_domains": exc})
    results = [r for r in _build_exa_results(ws) if not checked_url or _safe_canonical(r["url"]) != _safe_canonical(checked_url)]
    return {"requestId": f"req-{secrets.token_hex(8)}", "autopromptString": derived_q, "resolvedSearchType": str(ws.get("search_type") or "auto"), "sourceUrl": checked_url, "results": results}, 200


def _post_exa_answer(runtime: Any, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
    answer, citations = _run_grounded_synthesis(runtime, _validate_query(body.get("query")))
    return {"answer": answer, "citations": citations, "costDollars": {"total": 0.0}}, 200

def _post_exa_monitors(runtime: Any, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
    store = _get_monitor_store(runtime)
    action = str(body.get("action") or ("create" if "query" in body else "run")).strip().lower()
    search_fn = lambda q, **kw: runtime.dispatch_tool("web_search", {"query": q, **kw})  # noqa: E731
    if action == "create":
        query = _validate_query(body.get("query"))
        mon = store.create_monitor(
            str(body.get("name") or query[:64]).strip(), query,
            search_type=str(_pick(body, "search_type", "type", default="auto")).strip().lower(),
            num_results=_clamp_int(_pick(body, "num_results", "numResults"), 8, 1, 20),
            include_domains=_validate_str_list(_pick(body, "include_domains", "includeDomains"), field="include_domains", allow_none=True, lower=True),
            exclude_domains=_validate_str_list(_pick(body, "exclude_domains", "excludeDomains"), field="exclude_domains", allow_none=True, lower=True),
        )
        out: dict[str, Any] = {"ok": True, "monitor": mon}
        if bool(_pick(body, "run_now", "runNow", default=False)):
            out["run"] = store.run_monitor(mon["monitor_id"], search_fn, redactor=getattr(runtime, "redactor", None))
        return out, 200
    if action == "run":
        return {"ok": True, "run": store.run_monitor(str(body.get("monitor_id") or "").strip(), search_fn, redactor=getattr(runtime, "redactor", None))}, 200
    raise ValueError(f"Unsupported monitor action: {action!r}")

def _post_tavily_search(runtime: Any, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
    t0, query = time.monotonic(), _validate_query(body.get("query"))
    depth_raw = str(body.get("search_depth") or "basic").strip().lower()
    if (stype := _TAVILY_DEPTH_MAP.get(depth_raw)) is None:
        raise ValueError(f"Unsupported Tavily search_depth: {depth_raw!r}")
    max_res = _clamp_int(body.get("max_results"), 5, 1, 20)
    ws = runtime.dispatch_tool("web_search", {"query": query, "search_type": stype, "num_results": max_res, "include_domains": _validate_str_list(body.get("include_domains"), field="include_domains", allow_none=True, lower=True), "exclude_domains": _validate_str_list(body.get("exclude_domains"), field="exclude_domains", allow_none=True, lower=True)})
    hl_map, inc_raw, results = _index_highlights(ws), bool(body.get("include_raw_content", False)), []
    for r in (x for x in (ws.get("results") or ()) if isinstance(x, dict)):
        url = str(r.get("url") or r.get("canonical_url") or "")
        hs = hl_map.get(_safe_canonical(url), [])
        txt = _extract_result_text(r, hs)
        results.append({"title": str(r.get("title") or ""), "url": url, "content": txt[:600], "score": float(r.get("score") or 0.0), "raw_content": txt if inc_raw else None, "citation_envelope": r.get("citation_envelope") or (hs[0].get("citation_envelope") if hs else None)})
    answer = _run_grounded_synthesis(runtime, query, num_results=max_res)[0] if bool(body.get("include_answer", False)) else None
    return {"query": query, "answer": answer, "results": results, "response_time": round(time.monotonic() - t0, 4)}, 200


def _post_tavily_extract(runtime: Any, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
    t0, urls = time.monotonic(), _validate_str_list(body.get("urls"), field="urls", max_items=_MAX_URL_BATCH)
    ok_items, fail_items = _fetch_public_batch(runtime, urls)
    results = [{"url": it["url"], "title": it["title"], "raw_content": it["text"], "citation_envelope": it["citation_envelope"]} for it in ok_items]
    return {"results": results, "failed_results": fail_items, "response_time": round(time.monotonic() - t0, 4)}, 200


def _last_user_query(messages: Any) -> str:
    if not isinstance(messages, list) or not messages:
        raise ValueError("messages must be a non-empty list")
    for msg in reversed(messages):
        if isinstance(msg, dict) and str(msg.get("role") or "").lower() == "user":
            content = msg.get("content")
            txt = content if isinstance(content, str) else (" ".join(str(p.get("text") or "").strip() for p in content if isinstance(p, dict) and p.get("type") in (None, "text", "input_text") and str(p.get("text") or "").strip()) if isinstance(content, list) else "")
            return _validate_query(txt, field="user message")
    raise ValueError("messages must include at least one user message")


def _openai_grounded(runtime: Any, body: dict[str, Any], query: str) -> tuple[str, str, list[dict[str, Any]], list[dict[str, Any]]]:
    model = str(body.get("model") or "luminara-search-1").strip() or "luminara-search-1"
    answer, citations = _run_grounded_synthesis(runtime, query)
    annotations = []
    for idx, c in enumerate(citations, 1):
        pos = answer.find(marker := f"[{idx}]")
        start, end = (pos, pos + len(marker)) if pos >= 0 else (0, min(len(answer), 1))
        annotations.append({"type": "url_citation", "url_citation": {"url": c.get("url", ""), "title": c.get("title", ""), "start_index": start, "end_index": end}})
    return model, answer, citations, annotations


def _post_chat_completions(runtime: Any, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
    model, answer, citations, annotations = _openai_grounded(runtime, body, _last_user_query(body.get("messages")))
    return {"id": f"chatcmpl-lum-{secrets.token_hex(8)}", "object": "chat.completion", "created": int(time.time()), "model": model, "choices": [{"index": 0, "message": {"role": "assistant", "content": answer, "annotations": annotations}, "finish_reason": "stop"}], "citations": citations}, 200


def _post_responses(runtime: Any, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
    raw_input = body.get("input")
    if isinstance(raw_input, str):
        query = _validate_query(raw_input, field="input")
    elif isinstance(raw_input, list):
        query = _last_user_query(raw_input)
    else:
        raise ValueError("input must be a non-empty string or message list")
    model, answer, citations, annotations = _openai_grounded(runtime, body, query)
    return {"id": f"resp-lum-{secrets.token_hex(8)}", "object": "response", "created_at": int(time.time()), "model": model, "status": "completed", "output_text": answer, "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": answer, "annotations": annotations}]}], "citations": citations}, 200


def _post_verify_claim(runtime: Any, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
    claim = _validate_query(body.get("claim"), field="claim")
    res = runtime.dispatch_tool("verify_claim", {**body, "claim": claim})
    out = dict(res) if isinstance(res, dict) else {"ok": False, "result": res}
    out.setdefault("citations", list(out.get("sources") or out.get("evidence") or []))
    return out, 200


_POST_ROUTES: dict[str, Callable[[Any, dict[str, Any]], tuple[dict[str, Any], int]]] = {
    "/v1/exa/search": _post_exa_search, "/v1/exa/contents": _post_exa_contents, "/v1/exa/findSimilar": _post_exa_find_similar,
    "/v1/exa/answer": _post_exa_answer, "/v1/exa/monitors": _post_exa_monitors, "/v1/tavily/search": _post_tavily_search,
    "/v1/tavily/extract": _post_tavily_extract, "/v1/chat/completions": _post_chat_completions, "/v1/responses": _post_responses,
    "/api/agent/verify/claim": _post_verify_claim,
}


def handle_compat_post(runtime: Any, req_path: str, body: dict[str, Any]) -> tuple[dict[str, Any], int] | None:
    """Dispatch Phase 5B Exa/Tavily/OpenAI/claim POST routes; returns `None` for unowned paths."""
    if (handler := _POST_ROUTES.get((req_path or "").rstrip("/") or "/")) is None:
        return None
    try:
        if not isinstance(body, dict):
            raise ValueError("Request body must be a JSON object")
        payload, status = handler(runtime, body)
        return _redact(runtime, payload), status
    except CDPError as exc:
        return _redact(runtime, {"error": str(exc), "status": "SSRF_BLOCKED"}), 403
    except (ValueError, TypeError) as exc:
        return _redact(runtime, {"error": str(exc)}), 400


def handle_compat_get(runtime: Any, req_path: str, qs: dict[str, list[str]]) -> tuple[dict[str, Any], int] | None:
    """Dispatch Phase 5B GET routes; returns `None` for unowned paths."""
    if ((req_path or "").rstrip("/") or "/") != "/v1/exa/monitors":
        return None
    try:
        store = _get_monitor_store(runtime)
        mid = ((qs or {}).get("monitor_id") or [None])[0]
        clean_mid = mid.strip() if isinstance(mid, str) and mid.strip() else None
        limit = _clamp_int(((qs or {}).get("limit") or [None])[0], 25, 1, 100)
        monitors = [m for m in store.list_monitors() if clean_mid is None or m["monitor_id"] == clean_mid]
        return _redact(runtime, {"ok": True, "monitors": monitors, "runs": store.get_runs(monitor_id=clean_mid, limit=limit)}), 200
    except (ValueError, TypeError) as exc:
        return _redact(runtime, {"error": str(exc)}), 400
