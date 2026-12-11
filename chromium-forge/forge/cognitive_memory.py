"""Phase 4A: 4-Stage Bi-Temporal Cognitive Memory Store (`forge/cognitive_memory.py`).

Pure Python >= 3.11 stdlib persistence and retrieval engine implementing:
1. Stage 1 - Episode consolidation into atomic `(subject, predicate, object)` claims & entities.
2. Stage 2 - Multi-modal bi-temporal SQLite WAL + FTS5 + unit-normalized `int8` vector indexing.
3. Stage 3 - Conflict resolution (`ADD`, `UPDATE` superseding `t_invalid_ms`, `MERGE` corroboration).
4. Stage 4 - Ebbinghaus forgetting curve, strict `as_of_ms` recall, reinforcement, and trace distillation.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Sequence
import contextlib, hashlib, math, os, re, sqlite3, struct, threading, time
from pathlib import Path
from typing import Any

from .protocol_security import ContextDesensitizer
from .tool_discovery import _cosine_similarity, _fallback_embed, _ollama_embed, tokenize_identifiers

__all__ = ["CognitiveMemoryStore"]

_ENCODING = "utf-8"
_MS_PER_DAY = 86_400_000.0
_DEFAULT_STABILITY_DAYS, _MIN_STABILITY_DAYS, _MAX_STABILITY_DAYS = 7.0, 0.1, 365.0
_REINFORCE_FACTOR, _MERGE_STABILITY_FACTOR = 1.4, 1.25

_CLAUSE_SPLIT_RE = re.compile(r"[\r\n;]+|\.(?:\s+|$)")
_EQ_TRIPLE_RE = re.compile(r"^([A-Za-z0-9_.\- /]{1,80}?)\s*=\s*(.+)$")
_VERB_TRIPLE_RE = re.compile(r"^(.+?)\s+\b(is|has|was|released)\b\s+(.+)$", re.IGNORECASE)
_URL_RE = re.compile(r"https?://[^\s<>\"']+")
_ID_ENTITY_RE = re.compile(r"\b(?:LUM|CASE|CVE|PR|ISSUE|RUN|TAB)-[A-Za-z0-9_-]+\b")
_PROPER_ENTITY_RE = re.compile(r"\b[A-Z][A-Za-z0-9_.-]*(?:\s+[A-Z][A-Za-z0-9_.-]*){0,2}\b")


def _now_ms() -> int:
    return int(time.time() * 1000)


def _norm_space(text: str) -> str:
    return " ".join(str(text or "").split()).strip()


def _norm_workspace(workspace_id: str | None) -> str:
    return _norm_space(workspace_id or "default").lower() or "default"


def _norm_key_part(text: str) -> str:
    return _norm_space(text).lower()


def _build_normalized_key(workspace_id: str, subject: str, predicate: str) -> str:
    return f"{workspace_id}\x1f{_norm_key_part(subject)}\x1f{_norm_key_part(predicate)}"


def _quantize_int8(vec: Sequence[float]) -> bytes:
    """Unit-normalize float vector and quantize symmetrically to signed int8 [-127, 127]."""
    if not vec:
        return b""
    floats = [float(x) for x in vec]
    norm = math.sqrt(sum(x * x for x in floats))
    if norm <= 0.0:
        return bytes(len(floats))
    q = [max(-127, min(127, int(round((x / norm) * 127.0)))) for x in floats]
    return struct.pack(f"<{len(q)}b", *q)


def _dequantize_int8(blob: bytes) -> list[float]:
    return [v / 127.0 for v in struct.unpack(f"<{len(blob)}b", blob)] if blob else []


def _extract_entities(text: str, extra: Sequence[str] = ()) -> list[str]:
    seen, entities = set(), []

    def _add(val: str) -> None:
        clean = _norm_space(val).strip(".,;:\"'()[]{}")
        if len(clean) >= 2 and (low := clean.lower()) not in seen:
            seen.add(low)
            entities.append(clean)

    for item in extra:
        _add(item)
    for pat in (_URL_RE, _ID_ENTITY_RE, _PROPER_ENTITY_RE):
        for m in pat.finditer(text):
            _add(m.group(0))
    return entities[:32]


def _extract_claims(text: str, *, subject: str | None = None, predicate: str | None = None) -> list[tuple[str, str, str]]:
    clean_text = _norm_space(text)
    if not clean_text:
        return []
    subj_in, pred_in = _norm_space(subject or ""), _norm_space(predicate or "")
    if subj_in and pred_in:
        return [(subj_in, pred_in, clean_text)]

    claims: list[tuple[str, str, str]] = []
    for raw_clause in _CLAUSE_SPLIT_RE.split(clean_text):
        clause = _norm_space(raw_clause).rstrip(".,;")
        if not clause:
            continue
        eq_m = _EQ_TRIPLE_RE.match(clause)
        if eq_m and "://" not in eq_m.group(1) and "?" not in eq_m.group(1):
            s, o = _norm_space(eq_m.group(1)).strip("\"'"), _norm_space(eq_m.group(2)).strip("\"'")
            if s and o:
                claims.append((subj_in or s, pred_in or "=", o))
                continue
        verb_m = _VERB_TRIPLE_RE.match(clause)
        if verb_m:
            s, v, o = _norm_space(verb_m.group(1)).strip("\"'"), verb_m.group(2).lower(), _norm_space(verb_m.group(3)).strip("\"'")
            if s and o:
                if subj_in and subj_in.lower() != s.lower():
                    claims.append((subj_in, pred_in or v, clause))
                else:
                    claims.append((subj_in or s, pred_in or v, o))
                continue

    if claims:
        return claims
    entities = _extract_entities(clean_text)
    if subj_in:
        return [(subj_in, pred_in or "episode_snippet", clean_text)]
    if pred_in:
        return [(entities[0] if entities else "episode", pred_in, clean_text)]
    digest = hashlib.sha256(_norm_key_part(clean_text).encode(_ENCODING)).hexdigest()[:10]
    return [(entities[0] if entities else "episode", f"episode_snippet:{digest}", clean_text)]


def _fts_match_query(query: str) -> str:
    tokens = list(dict.fromkeys(tokenize_identifiers(query)))
    return " OR ".join(f'"{tok}"' for tok in tokens[:24]) if tokens else ""


def _ebbinghaus_retention(last_accessed_ms: int, now_ms: int, stability_days: float) -> float:
    elapsed_days = max(0.0, (int(now_ms) - int(last_accessed_ms)) / _MS_PER_DAY)
    return math.exp(-elapsed_days / max(_MIN_STABILITY_DAYS, float(stability_days)))


def _clamp_int(val: Any, default: int, lo: int, hi: int) -> int:
    try:
        return max(lo, min(hi, int(val if val is not None else default)))
    except (TypeError, ValueError):
        return default


def _row_to_fact(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "workspace_id": str(row["workspace_id"]),
        "subject": str(row["subject"]),
        "predicate": str(row["predicate"]),
        "object_value": str(row["object_value"]),
        "normalized_key": str(row["normalized_key"]),
        "fact_text": str(row["fact_text"]),
        "source_url": str(row["source_url"]),
        "t_valid_ms": int(row["t_valid_ms"]),
        "t_invalid_ms": int(row["t_invalid_ms"]) if row["t_invalid_ms"] is not None else None,
        "stability_days": round(float(row["stability_days"]), 6),
        "strength": round(float(row["strength"]), 6),
        "corroborations": int(row["corroborations"]),
        "access_count": int(row["access_count"]),
        "last_accessed_ms": int(row["last_accessed_ms"]),
    }


class CognitiveMemoryStore:
    """Thread-safe 4-stage bi-temporal episodic and semantic memory store."""

    def __init__(
        self,
        db_path: str | Path = Path("outputs/cognitive_memory.sqlite3"),
        *,
        embed_fn: Callable[[str], Sequence[float]] | None = None,
        ollama_url: str | None = None,
        ollama_model: str = "nomic-embed-text",
        desensitizer: ContextDesensitizer | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self._closed = False
        self._embed_fn = embed_fn
        self._ollama_url = (ollama_url or "").strip() or None
        self._ollama_model = ollama_model
        self.desensitizer = desensitizer if desensitizer is not None else ContextDesensitizer()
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
            try:
                os.chmod(self.db_path, 0o600)
            except OSError:
                pass

    @contextlib.contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        if self._closed:
            raise RuntimeError("CognitiveMemoryStore is closed")
        if self._is_memory:
            if self._mem_conn is None:
                raise RuntimeError("CognitiveMemoryStore is closed")
            conn = self._mem_conn
        else:
            conn = sqlite3.connect(str(self.db_path), timeout=10.0, check_same_thread=False)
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
            if not self._is_memory:
                conn.close()

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            if not self._is_memory:
                conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS memory_facts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    workspace_id TEXT NOT NULL DEFAULT 'default',
                    subject TEXT NOT NULL,
                    predicate TEXT NOT NULL,
                    object_value TEXT NOT NULL,
                    normalized_key TEXT NOT NULL,
                    fact_text TEXT NOT NULL,
                    source_url TEXT NOT NULL DEFAULT '',
                    t_valid_ms INTEGER NOT NULL,
                    t_invalid_ms INTEGER,
                    stability_days REAL NOT NULL DEFAULT 7.0,
                    strength REAL NOT NULL DEFAULT 1.0,
                    corroborations INTEGER NOT NULL DEFAULT 1,
                    access_count INTEGER NOT NULL DEFAULT 0,
                    last_accessed_ms INTEGER NOT NULL,
                    vec_int8 BLOB NOT NULL
                ) STRICT;
                CREATE INDEX IF NOT EXISTS idx_mf_active ON memory_facts(workspace_id, normalized_key) WHERE t_invalid_ms IS NULL;
                CREATE INDEX IF NOT EXISTS idx_mf_temporal ON memory_facts(workspace_id, t_valid_ms, t_invalid_ms);
                CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
                    subject, predicate, object_value, fact_text,
                    content='memory_facts', content_rowid='id', tokenize='porter unicode61'
                );
                CREATE TRIGGER IF NOT EXISTS mf_ai AFTER INSERT ON memory_facts BEGIN
                    INSERT INTO memory_fts(rowid, subject, predicate, object_value, fact_text)
                    VALUES (new.id, new.subject, new.predicate, new.object_value, new.fact_text);
                END;
                CREATE TRIGGER IF NOT EXISTS mf_ad AFTER DELETE ON memory_facts BEGIN
                    INSERT INTO memory_fts(memory_fts, rowid, subject, predicate, object_value, fact_text)
                    VALUES ('delete', old.id, old.subject, old.predicate, old.object_value, old.fact_text);
                END;
                CREATE TRIGGER IF NOT EXISTS mf_au AFTER UPDATE ON memory_facts BEGIN
                    INSERT INTO memory_fts(memory_fts, rowid, subject, predicate, object_value, fact_text)
                    VALUES ('delete', old.id, old.subject, old.predicate, old.object_value, old.fact_text);
                    INSERT INTO memory_fts(rowid, subject, predicate, object_value, fact_text)
                    VALUES (new.id, new.subject, new.predicate, new.object_value, new.fact_text);
                END;
                """
            )

    def close(self) -> None:
        """Close SQLite connection(s) and mark store closed."""
        with self._lock:
            self._closed = True
            if self._mem_conn is not None:
                self._mem_conn.close()
                self._mem_conn = None

    def _embed(self, text: str, *, embed_fn: Callable[[str], Sequence[float]] | None = None) -> list[float]:
        fn = embed_fn or self._embed_fn
        if fn is not None and (vec := [float(x) for x in fn(text)]):
            return vec
        if self._ollama_url and (remote := _ollama_embed(text, ollama_url=self._ollama_url, model=self._ollama_model)):
            return remote
        return _fallback_embed(text)

    def consolidate_episode(
        self,
        text: str,
        *,
        workspace_id: str = "default",
        source_url: str = "",
        observed_at_ms: int | None = None,
        subject: str | None = None,
        predicate: str | None = None,
        embed_fn: Callable[[str], Sequence[float]] | None = None,
    ) -> dict[str, Any]:
        """Stage 1-3: Extract claims/entities, encode int8 embeddings, and apply ADD/UPDATE/MERGE."""
        ws = _norm_workspace(workspace_id)
        effective_ms = int(observed_at_ms) if observed_at_ms is not None else _now_ms()
        safe_text = self.desensitizer.desensitize_text(str(text or ""), level="standard")
        safe_subj = self.desensitizer.desensitize_text(str(subject), level="standard") if subject else None
        safe_pred = self.desensitizer.desensitize_text(str(predicate), level="standard") if predicate else None
        src = _norm_space(self.desensitizer.desensitize_text(str(source_url or ""), level="standard"))
        claims = _extract_claims(safe_text, subject=safe_subj, predicate=safe_pred)
        if not claims:
            raise ValueError("consolidate_episode requires non-empty text")
        entities = _extract_entities(safe_text, extra=[s for s, _, _ in claims])
        prepared = [
            (subj, pred, obj, _build_normalized_key(ws, subj, pred), f"{subj} {pred} {obj}".strip(),
             _quantize_int8(self._embed(f"{subj} {pred} {obj}".strip(), embed_fn=embed_fn)))
            for subj, pred, obj in claims
        ]

        fact_results: list[dict[str, Any]] = []
        with self._lock, self._connect() as conn:
            for subj, pred, obj, norm_key, fact_text, vec_blob in prepared:
                active = conn.execute(
                    "SELECT * FROM memory_facts WHERE workspace_id = ? AND normalized_key = ? AND t_invalid_ms IS NULL ORDER BY id DESC LIMIT 1",
                    (ws, norm_key),
                ).fetchone()

                if active is not None and _norm_key_part(active["object_value"]) == _norm_key_part(obj):
                    new_corr = int(active["corroborations"]) + 1
                    new_strength = min(5.0, float(active["strength"]) + 0.25)
                    new_stab = min(_MAX_STABILITY_DAYS, max(_MIN_STABILITY_DAYS, float(active["stability_days"]) * _MERGE_STABILITY_FACTOR))
                    new_acc = max(int(active["last_accessed_ms"]), effective_ms)
                    conn.execute(
                        "UPDATE memory_facts SET corroborations = ?, strength = ?, stability_days = ?, last_accessed_ms = ?, "
                        "source_url = CASE WHEN source_url = '' THEN ? ELSE source_url END WHERE id = ?",
                        (new_corr, new_strength, new_stab, new_acc, src, int(active["id"])),
                    )
                    row = conn.execute("SELECT * FROM memory_facts WHERE id = ?", (int(active["id"]),)).fetchone()
                    fact_results.append({**_row_to_fact(row), "op": "MERGE"})
                    continue

                op, superseded_id = "ADD", None
                if active is not None:
                    op, superseded_id = "UPDATE", int(active["id"])
                    conn.execute(
                        "UPDATE memory_facts SET t_invalid_ms = ? WHERE workspace_id = ? AND normalized_key = ? AND t_invalid_ms IS NULL",
                        (effective_ms, ws, norm_key),
                    )
                cur = conn.execute(
                    "INSERT INTO memory_facts (workspace_id, subject, predicate, object_value, normalized_key, fact_text, "
                    "source_url, t_valid_ms, t_invalid_ms, stability_days, strength, corroborations, access_count, last_accessed_ms, vec_int8) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1.0, 1, 0, ?, ?)",
                    (ws, subj, pred, obj, norm_key, fact_text, src, effective_ms, _DEFAULT_STABILITY_DAYS, effective_ms, vec_blob),
                )
                row = conn.execute("SELECT * FROM memory_facts WHERE id = ?", (int(cur.lastrowid),)).fetchone()
                entry = {**_row_to_fact(row), "op": op}
                if superseded_id is not None:
                    entry["superseded_id"] = superseded_id
                fact_results.append(entry)

        return {
            "ok": True,
            "workspace_id": ws,
            "observed_at_ms": effective_ms,
            "entities": entities,
            "claims_count": len(fact_results),
            "operations": [f["op"] for f in fact_results],
            "facts": fact_results,
        }

    def recall(
        self,
        query: str,
        *,
        workspace_id: str = "default",
        as_of_ms: int | None = None,
        limit: int = 8,
        now_ms: int | None = None,
        reinforce: bool | None = None,
        embed_fn: Callable[[str], Sequence[float]] | None = None,
    ) -> dict[str, Any]:
        """Stage 4: Hybrid FTS5 + int8 vector + Ebbinghaus recall with strict as_of_ms filtering."""
        ws, lim, q_clean = _norm_workspace(workspace_id), _clamp_int(limit, 8, 1, 50), _norm_space(query)
        as_of = int(as_of_ms) if as_of_ms is not None else None
        do_reinforce = (as_of is None) if reinforce is None else bool(reinforce)
        ref_now = int(now_ms) if now_ms is not None else (as_of if as_of is not None else _now_ms())
        if as_of is not None:
            t_sql = "workspace_id = ? AND t_valid_ms <= ? AND (t_invalid_ms IS NULL OR t_invalid_ms > ?)"
            jt_sql = "mf.workspace_id = ? AND mf.t_valid_ms <= ? AND (mf.t_invalid_ms IS NULL OR mf.t_invalid_ms > ?)"
            t_params: tuple[Any, ...] = (ws, as_of, as_of)
        else:
            t_sql, jt_sql, t_params = "workspace_id = ? AND t_invalid_ms IS NULL", "mf.workspace_id = ? AND mf.t_invalid_ms IS NULL", (ws,)
        q_vec = self._embed(q_clean, embed_fn=embed_fn) if q_clean else []

        with self._lock, self._connect() as conn:
            rows = conn.execute(f"SELECT * FROM memory_facts WHERE {t_sql}", t_params).fetchall()
            fts_scores: dict[int, float] = {}
            if (fts_query := _fts_match_query(q_clean)) and rows:
                try:
                    fts_rows = conn.execute(
                        f"SELECT mf.id AS id, bm25(memory_fts) AS rank FROM memory_fts "
                        f"JOIN memory_facts mf ON mf.id = memory_fts.rowid "
                        f"WHERE memory_fts MATCH ? AND {jt_sql} ORDER BY rank ASC LIMIT 200",
                        (fts_query, *t_params),
                    ).fetchall()
                    raw_vals = [max(0.0, -float(r["rank"])) for r in fts_rows]
                    max_raw = max(raw_vals) if raw_vals else 0.0
                    for idx, frow in enumerate(fts_rows):
                        fts_scores[int(frow["id"])] = 0.5 * (1.0 / (1.0 + 0.25 * idx)) + 0.5 * ((raw_vals[idx] / max_raw) if max_raw > 0.0 else 1.0)
                except sqlite3.OperationalError:
                    fts_scores = {}

            scored_hits: list[dict[str, Any]] = []
            for row in rows:
                rid = int(row["id"])
                fts_s = fts_scores.get(rid, 0.0)
                dense_s = _cosine_similarity(q_vec, _dequantize_int8(bytes(row["vec_int8"]))) if q_vec else 0.0
                if q_clean and fts_s <= 0.0 and dense_s < 0.05:
                    continue
                retention = _ebbinghaus_retention(int(row["last_accessed_ms"]), ref_now, float(row["stability_days"]))
                strength, corrob = float(row["strength"]), int(row["corroborations"])
                if q_clean:
                    relevance = (0.55 * fts_s) + (0.45 * dense_s)
                    score = relevance * (0.4 + 0.6 * retention) * min(1.5, 0.8 + 0.2 * strength) + min(0.15, 0.03 * max(0, corrob - 1)) * relevance
                else:
                    score = retention * min(1.5, 0.8 + 0.2 * strength)
                scored_hits.append({
                    **_row_to_fact(row),
                    "score": round(score, 6), "fts_score": round(fts_s, 6),
                    "dense_score": round(dense_s, 6), "retention": round(retention, 6),
                })

            scored_hits.sort(key=lambda h: (h["score"], h["retention"], h["fts_score"], h["dense_score"], h["t_valid_ms"]), reverse=True)
            top_hits = scored_hits[:lim]
            if do_reinforce and top_hits:
                for hit in top_hits:
                    new_access = int(hit["access_count"]) + 1
                    new_stab = min(_MAX_STABILITY_DAYS, max(_MIN_STABILITY_DAYS, float(hit["stability_days"]) * _REINFORCE_FACTOR))
                    new_last = max(int(hit["last_accessed_ms"]), ref_now)
                    conn.execute(
                        "UPDATE memory_facts SET access_count = ?, stability_days = ?, last_accessed_ms = ? WHERE id = ?",
                        (new_access, new_stab, new_last, int(hit["id"])),
                    )
                    hit["access_count"], hit["stability_days"], hit["last_accessed_ms"] = new_access, round(new_stab, 6), new_last

        safe_hits = self.desensitizer.desensitize_payload(top_hits, level="standard")
        return {
            "ok": True, "query": self.desensitizer.desensitize_text(q_clean, level="standard"),
            "workspace_id": ws, "as_of_ms": as_of, "now_ms": ref_now,
            "reinforced": bool(do_reinforce and safe_hits), "total_candidates": len(rows),
            "hit_count": len(safe_hits), "hits": safe_hits,
        }

    def store_snippet(
        self,
        content: str,
        *,
        workspace_id: str = "default",
        subject: str = "",
        predicate: str = "",
        source_url: str = "",
        observed_at_ms: int | None = None,
        embed_fn: Callable[[str], Sequence[float]] | None = None,
    ) -> dict[str, Any]:
        """Store a memory snippet or claim through Stage 1-3 consolidation."""
        return {"action": "store_snippet", **self.consolidate_episode(
            content, workspace_id=workspace_id, source_url=source_url, observed_at_ms=observed_at_ms,
            subject=subject or None, predicate=predicate or None, embed_fn=embed_fn,
        )}

    def clean_memory(self, *, min_retention: float = 0.15, workspace_id: str | None = None, now_ms: int | None = None) -> dict[str, Any]:
        """Prune inactive (superseded) rows and active rows below `min_retention`."""
        threshold = max(0.0, min(1.0, float(min_retention)))
        ref_now = int(now_ms) if now_ms is not None else _now_ms()
        ws = _norm_workspace(workspace_id) if workspace_id is not None else None
        with self._lock, self._connect() as conn:
            ws_where = "workspace_id = ? AND " if ws is not None else ""
            ws_param = (ws,) if ws is not None else ()
            inact_cur = conn.execute(f"DELETE FROM memory_facts WHERE {ws_where}t_invalid_ms IS NOT NULL", ws_param)
            active_rows = conn.execute(f"SELECT id, last_accessed_ms, stability_days FROM memory_facts WHERE {ws_where}t_invalid_ms IS NULL", ws_param).fetchall()
            decayed_ids = [
                int(r["id"]) for r in active_rows
                if _ebbinghaus_retention(int(r["last_accessed_ms"]), ref_now, float(r["stability_days"])) < threshold
            ]
            for i in range(0, len(decayed_ids), 500):
                batch = decayed_ids[i : i + 500]
                conn.execute(f"DELETE FROM memory_facts WHERE id IN ({','.join('?' for _ in batch)})", batch)
            rem = conn.execute(
                "SELECT COUNT(*) FROM memory_facts WHERE workspace_id = ?" if ws is not None else "SELECT COUNT(*) FROM memory_facts",
                ws_param,
            ).fetchone()[0]
        removed_inactive, removed_decayed = max(0, int(inact_cur.rowcount or 0)), len(decayed_ids)
        return {
            "ok": True, "workspace_id": ws, "min_retention": threshold, "now_ms": ref_now,
            "removed": removed_inactive + removed_decayed, "removed_inactive": removed_inactive,
            "removed_decayed": removed_decayed, "remaining": int(rem),
        }

    def summarize_trace(
        self,
        steps: Sequence[Any],
        *,
        workspace_id: str = "default",
        store: bool = True,
        source_url: str = "",
        observed_at_ms: int | None = None,
    ) -> dict[str, Any]:
        """Distill agent trajectory steps into a concise summary and optionally consolidate it."""
        ws = _norm_workspace(workspace_id)
        if not isinstance(steps, Sequence) or isinstance(steps, (str, bytes)):
            raise ValueError("summarize_trace requires a sequence of steps")
        distilled, urls = [], []
        for idx, step in enumerate(steps, 1):
            if isinstance(step, dict):
                act = _norm_space(self.desensitizer.desensitize_text(str(step.get("action") or step.get("tool") or step.get("name") or f"step_{idx}"), level="standard"))
                status = _norm_space(str(step.get("status") or ("ok" if step.get("ok", True) else "error")))
                raw_det = str(step.get("summary") or step.get("result") or step.get("error") or step.get("text") or "")
                detail = _norm_space(self.desensitizer.desensitize_text(raw_det, level="standard"))
                if step_url := _norm_space(self.desensitizer.desensitize_text(str(step.get("url") or ""), level="standard")):
                    urls.append(step_url)
                distilled.append(f"[{idx}] {act} ({status})" + (f": {detail[:160]}" if detail else ""))
            elif txt := _norm_space(self.desensitizer.desensitize_text(str(step), level="standard")):
                distilled.append(f"[{idx}] {txt[:160]}")
        summary = "; ".join(distilled) if distilled else "Empty execution trace"
        consolidation = None
        if store and distilled:
            consolidation = self.consolidate_episode(
                summary, workspace_id=ws, source_url=_norm_space(source_url) or (urls[0] if urls else ""),
                observed_at_ms=observed_at_ms, subject=f"trace_{hashlib.sha256(summary.encode(_ENCODING)).hexdigest()[:8]}",
                predicate="trace_summary",
            )
        return {
            "ok": True, "workspace_id": ws, "step_count": len(steps), "summary": summary,
            "entities": _extract_entities(summary), "stored": consolidation is not None, "consolidation": consolidation,
        }

    def stats(self, *, workspace_id: str | None = None) -> dict[str, Any]:
        """Return counts of active/superseded facts, workspaces, and mean stability."""
        ws = _norm_workspace(workspace_id) if workspace_id is not None else None
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT workspace_id, t_invalid_ms, stability_days, strength FROM memory_facts WHERE workspace_id = ?"
                if ws is not None else "SELECT workspace_id, t_invalid_ms, stability_days, strength FROM memory_facts",
                (ws,) if ws is not None else (),
            ).fetchall()
        active_facts = historical_facts = 0
        ws_counts: dict[str, int] = {}
        stab_sum = strength_sum = 0.0
        for row in rows:
            w = str(row["workspace_id"])
            ws_counts[w] = ws_counts.get(w, 0) + 1
            active_facts += 1 if row["t_invalid_ms"] is None else 0
            historical_facts += 0 if row["t_invalid_ms"] is None else 1
            stab_sum += float(row["stability_days"])
            strength_sum += float(row["strength"])
        total = len(rows)
        return {
            "ok": True, "active_facts": active_facts, "historical_facts": historical_facts, "total_facts": total,
            "workspaces": sorted(ws_counts), "workspace_counts": ws_counts,
            "mean_stability_days": round(stab_sum / total, 6) if total else 0.0,
            "mean_strength": round(strength_sum / total, 6) if total else 0.0,
        }

    def dispatch_action(self, args: dict[str, Any], *, agent_id: str = "mcp-agent") -> dict[str, Any]:
        """Dispatch MCP `cognitive_memory` tool actions uniformly."""
        _ = agent_id
        if not isinstance(args, dict):
            raise ValueError("cognitive_memory args must be a dict")
        act = str(args.get("action") or "recall").strip().lower()
        ws = _norm_workspace(args.get("workspace_id") or "default")
        if act == "store_snippet":
            content = str(args.get("content") if args.get("content") is not None else (args.get("text") or ""))
            if not _norm_space(content):
                raise ValueError("store_snippet requires non-empty 'content'")
            return self.store_snippet(
                content, workspace_id=ws, subject=str(args.get("subject") or ""), predicate=str(args.get("predicate") or ""),
                source_url=str(args.get("source_url") or ""), observed_at_ms=args.get("observed_at_ms"),
            )
        if act == "recall":
            reinforce_arg = args.get("reinforce")
            return self.recall(
                str(args.get("query") or ""), workspace_id=ws, as_of_ms=args.get("as_of_ms"),
                limit=_clamp_int(args.get("limit"), 8, 1, 50), now_ms=args.get("now_ms"),
                reinforce=None if reinforce_arg is None else bool(reinforce_arg),
            )
        if act == "clean_memory":
            ws_arg = args.get("workspace_id")
            return self.clean_memory(
                min_retention=float(args["min_retention"]) if args.get("min_retention") is not None else 0.15,
                workspace_id=str(ws_arg) if ws_arg is not None else None, now_ms=args.get("now_ms"),
            )
        if act == "summarize_trace":
            if (steps := args.get("steps")) is None:
                raise ValueError("summarize_trace requires 'steps'")
            return self.summarize_trace(
                steps, workspace_id=ws, store=bool(args.get("store", True)),
                source_url=str(args.get("source_url") or ""), observed_at_ms=args.get("observed_at_ms"),
            )
        if act == "stats":
            ws_arg = args.get("workspace_id")
            return self.stats(workspace_id=str(ws_arg) if ws_arg is not None else None)
        raise ValueError(f"Unsupported cognitive_memory action: {act!r}")
