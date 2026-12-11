"""WAP (Web Action Playbook) Semantic Fallback & CAS Replay Engine (`forge/wap_replay.py`).

Pure Python >= 3.11 stdlib implementation providing:
1. `compile_teach_trace`: Origin-validated compilation of raw Teach Mode traces into normalized WAP playbooks.
2. `resolve_wap_step`: Fail-closed origin check, Tier 1 exact CSS/XPath matching, and Tier 2 weighted
   semantic fallback with low-confidence and ambiguity guards.
3. `WAPReplayEngine`: Thread-safe SQLite WAL playbook store with atomic CAS revision control and
   step-level replay telemetry.

License: MIT - Luminara Engineering.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
import contextlib
import difflib
import json
import os
from pathlib import Path
import re
import sqlite3
import threading
import time
from typing import Any
import urllib.parse
import uuid

__all__ = ["WAPReplayEngine", "compile_teach_trace", "resolve_wap_step"]

_SEMANTIC_WEIGHTS: dict[str, float] = {
    "role": 0.25,
    "aria_label": 0.28,
    "visible_text": 0.25,
    "placeholder": 0.12,
    "nearby_label": 0.05,
    "tag": 0.05,
}
_EXACT_SEMANTIC_KEYS: frozenset[str] = frozenset({"role", "tag"})
_AMBIGUITY_GAP = 0.05
_TOKEN_RE = re.compile(r"[a-z0-9]+")


def _normalize_origin(origin: str) -> str:
    """Validate and normalize an HTTP(S) origin to `scheme://host[:port]`."""
    raw = str(origin or "").strip()
    if not raw or "://" not in raw:
        raise ValueError(f"invalid_origin:{origin!r}")
    parsed = urllib.parse.urlsplit(raw)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"unsupported_origin_scheme:{scheme!r}")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("origin_must_not_contain_credentials")
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise ValueError(f"missing_origin_host:{origin!r}")
    port = parsed.port
    formatted_host = f"[{host}]" if ":" in host else host
    if port is None or (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        return f"{scheme}://{formatted_host}"
    return f"{scheme}://{formatted_host}:{port}"


def _clean_text(value: Any, *, lower: bool = False) -> str:
    text = " ".join(str(value or "").split())
    return text.lower() if lower else text


def _extract_semantic(source: dict[str, Any]) -> dict[str, str]:
    """Extract normalized 6-field semantic descriptor from a step or DOM candidate."""
    nested = source.get("semantic")
    sem: dict[str, Any] = nested if isinstance(nested, dict) else {}

    def _pick(*keys: str, lower: bool = False) -> str:
        for container in (sem, source):
            for key in keys:
                val = container.get(key)
                if val is not None and str(val).strip():
                    return _clean_text(val, lower=lower)
        return ""

    return {
        "role": _pick("role", "aria_role", "ariaRole", lower=True),
        "aria_label": _pick("aria_label", "ariaLabel", "label_aria"),
        "visible_text": _pick("visible_text", "visibleText", "text", "innerText", "name"),
        "tag": _pick("tag", "tagName", "tag_name", lower=True),
        "placeholder": _pick("placeholder"),
        "nearby_label": _pick("nearby_label", "nearbyLabel", "label"),
    }


def _extract_selector(source: dict[str, Any]) -> str:
    for key in ("selector", "css", "css_selector"):
        val = source.get(key)
        if val is not None and str(val).strip():
            return str(val).strip()
    return ""


def _extract_xpath(source: dict[str, Any]) -> str:
    val = source.get("xpath")
    return str(val).strip() if val is not None and str(val).strip() else ""


def _field_similarity(expected: str, actual: str, *, exact_only: bool = False) -> float:
    if not expected or not actual:
        return 0.0
    exp_norm = _clean_text(expected, lower=True)
    act_norm = _clean_text(actual, lower=True)
    if exp_norm == act_norm:
        return 1.0
    if exact_only:
        return 0.0
    seq_ratio = difflib.SequenceMatcher(None, exp_norm, act_norm).ratio()
    exp_tokens = set(_TOKEN_RE.findall(exp_norm))
    act_tokens = set(_TOKEN_RE.findall(act_norm))
    if not exp_tokens or not act_tokens:
        return seq_ratio
    jaccard = len(exp_tokens & act_tokens) / len(exp_tokens | act_tokens)
    return 0.6 * seq_ratio + 0.4 * jaccard


def _score_semantic_candidate(step_sem: dict[str, str], cand_sem: dict[str, str]) -> float:
    active_weight = 0.0
    weighted_sum = 0.0
    for field, weight in _SEMANTIC_WEIGHTS.items():
        expected = step_sem.get(field, "")
        if not expected:
            continue
        active_weight += weight
        sim = _field_similarity(expected, cand_sem.get(field, ""), exact_only=(field in _EXACT_SEMANTIC_KEYS))
        weighted_sum += weight * sim
    return (weighted_sum / active_weight) if active_weight > 0.0 else 0.0


def compile_teach_trace(
    name: str,
    origin: str,
    steps: Sequence[dict[str, Any]],
    *,
    playbook_id: str | None = None,
) -> dict[str, Any]:
    """Validate origin and compile raw Teach Mode steps into a normalized WAP playbook."""
    clean_name = _clean_text(name)
    if not clean_name:
        raise ValueError("playbook_name_required")
    norm_origin = _normalize_origin(origin)
    if not isinstance(steps, Sequence) or isinstance(steps, (str, bytes)) or len(steps) == 0:
        raise ValueError("playbook_steps_must_be_non_empty")

    compiled_steps: list[dict[str, Any]] = []
    for idx, raw_step in enumerate(steps):
        if not isinstance(raw_step, dict):
            raise ValueError(f"step_{idx}_must_be_dict")
        raw_step_origin = raw_step.get("origin")
        if raw_step_origin is not None and str(raw_step_origin).strip():
            if _normalize_origin(str(raw_step_origin)) != norm_origin:
                raise ValueError(f"step_{idx}_origin_mismatch")
        action = _clean_text(raw_step.get("action") or raw_step.get("type") or "", lower=True)
        if not action:
            raise ValueError(f"step_{idx}_action_required")
        raw_val = raw_step.get("value_template")
        if raw_val is None and "value" in raw_step:
            raw_val = raw_step.get("value")
        compiled_steps.append({
            "step_index": idx,
            "action": action,
            "selector": _extract_selector(raw_step),
            "xpath": _extract_xpath(raw_step),
            "origin": norm_origin,
            "value_template": "" if raw_val is None else str(raw_val),
            "semantic": _extract_semantic(raw_step),
        })

    pid = _clean_text(playbook_id) if playbook_id is not None else ""
    if not pid:
        pid = f"wap-{uuid.uuid4().hex[:12]}"
    return {
        "playbook_id": pid,
        "name": clean_name,
        "origin": norm_origin,
        "revision": 1,
        "steps": compiled_steps,
        "step_count": len(compiled_steps),
    }


def resolve_wap_step(
    step: dict[str, Any],
    dom_candidates: Sequence[dict[str, Any]],
    current_origin: str,
    *,
    min_confidence: float = 0.60,
) -> dict[str, Any]:
    """Resolve a WAP step against DOM candidates using fail-closed origin, exact, and semantic tiers."""
    if not isinstance(min_confidence, (int, float)) or not (0.0 <= float(min_confidence) <= 1.0):
        raise ValueError("min_confidence_must_be_between_0_and_1")
    threshold = float(min_confidence)

    try:
        norm_current = _normalize_origin(current_origin)
        norm_step_origin = _normalize_origin(str(step.get("origin", "")))
    except ValueError:
        return {"matched": False, "match_mode": "blocked", "reason": "origin_mismatch", "confidence": 0.0}
    if norm_current != norm_step_origin:
        return {"matched": False, "match_mode": "blocked", "reason": "origin_mismatch", "confidence": 0.0}

    candidates = [dict(c) for c in dom_candidates if isinstance(c, dict)]
    if not candidates:
        return {"matched": False, "match_mode": "none", "reason": "low_confidence", "confidence": 0.0}

    step_sel = _extract_selector(step)
    step_xpath = _extract_xpath(step)
    sel_looks_xpath = step_sel.startswith("/") or step_sel.startswith("(")
    for cand in candidates:
        cand_sel = _extract_selector(cand)
        cand_xpath = _extract_xpath(cand)
        sel_match = bool(step_sel and (cand_sel == step_sel or (sel_looks_xpath and cand_xpath == step_sel)))
        xpath_match = bool(step_xpath and cand_xpath == step_xpath)
        if sel_match or xpath_match:
            return {"matched": True, "match_mode": "exact", "confidence": 1.0, "candidate": cand, "ref": cand.get("ref")}

    step_sem = _extract_semantic(step)
    scored = [
        (_score_semantic_candidate(step_sem, _extract_semantic(cand)), -idx, cand)
        for idx, cand in enumerate(candidates)
    ]
    scored.sort(key=lambda item: (item[0], item[1]), reverse=True)

    best_score, _, best_cand = scored[0]
    rounded_best = round(best_score, 4)
    if best_score < threshold:
        return {"matched": False, "match_mode": "none", "reason": "low_confidence", "confidence": rounded_best}
    if len(scored) >= 2 and (best_score - scored[1][0]) < _AMBIGUITY_GAP:
        return {"matched": False, "match_mode": "none", "reason": "ambiguous_match", "confidence": rounded_best}

    return {
        "matched": True,
        "match_mode": "semantic_fallback",
        "confidence": rounded_best,
        "candidate": best_cand,
        "ref": best_cand.get("ref"),
    }


class WAPReplayEngine:
    """Thread-safe SQLite WAL store and CAS-protected replay engine for WAP playbooks."""

    def __init__(self, db_path: str | Path = Path("outputs/wap_playbooks.sqlite3")) -> None:
        self._lock = threading.RLock()
        self._closed = False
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
            raise RuntimeError("WAPReplayEngine is closed")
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
                CREATE TABLE IF NOT EXISTS playbooks (
                    playbook_id TEXT PRIMARY KEY, name TEXT NOT NULL, origin TEXT NOT NULL,
                    revision INTEGER NOT NULL, steps_json TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
                    total_runs INTEGER NOT NULL DEFAULT 0, successful_runs INTEGER NOT NULL DEFAULT 0,
                    failed_runs INTEGER NOT NULL DEFAULT 0, exact_hits INTEGER NOT NULL DEFAULT 0,
                    semantic_hits INTEGER NOT NULL DEFAULT 0
                ) STRICT;
                """
            )

    def close(self) -> None:
        """Close the persistent in-memory SQLite connection if open."""
        with self._lock:
            self._closed = True
            if self._mem_conn is not None:
                self._mem_conn.close()
                self._mem_conn = None

    @staticmethod
    def _row_to_playbook(row: sqlite3.Row) -> dict[str, Any]:
        steps = json.loads(row["steps_json"])
        return {
            "playbook_id": row["playbook_id"], "name": row["name"], "origin": row["origin"],
            "revision": int(row["revision"]), "steps": steps, "step_count": len(steps),
            "created_at_ms": int(row["created_at_ms"]), "updated_at_ms": int(row["updated_at_ms"]),
            "total_runs": int(row["total_runs"]), "successful_runs": int(row["successful_runs"]),
            "failed_runs": int(row["failed_runs"]), "exact_hits": int(row["exact_hits"]),
            "semantic_hits": int(row["semantic_hits"]),
        }

    def save_playbook(self, playbook: dict[str, Any], *, expected_revision: int | None = None) -> dict[str, Any]:
        """Persist a playbook using atomic CAS optimistic concurrency control."""
        if not isinstance(playbook, dict):
            raise ValueError("playbook_must_be_dict")
        raw_name = playbook.get("name")
        raw_origin = playbook.get("origin")
        if not isinstance(raw_name, str) or not isinstance(raw_origin, str):
            raise ValueError("playbook 'name' and 'origin' must be non-empty strings")
        compiled = compile_teach_trace(
            raw_name, raw_origin, playbook.get("steps", ()), playbook_id=playbook.get("playbook_id"),
        )
        pid = compiled["playbook_id"]
        steps_json = json.dumps(compiled["steps"], sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        now_ms = int(time.time() * 1000)

        with self._lock, self._connect() as conn:
            existing = conn.execute("SELECT revision FROM playbooks WHERE playbook_id = ?", (pid,)).fetchone()
            if existing is None:
                if expected_revision not in (None, 0):
                    raise ValueError("cas_revision_conflict")
                try:
                    conn.execute(
                        "INSERT INTO playbooks (playbook_id, name, origin, revision, steps_json, created_at_ms, updated_at_ms) "
                        "VALUES (?, ?, ?, 1, ?, ?, ?)",
                        (pid, compiled["name"], compiled["origin"], steps_json, now_ms, now_ms),
                    )
                except sqlite3.IntegrityError as exc:
                    raise ValueError("cas_revision_conflict") from exc
            else:
                if expected_revision is None:
                    raise ValueError("cas_revision_conflict")
                cur = conn.execute(
                    "UPDATE playbooks SET name = ?, origin = ?, revision = revision + 1, steps_json = ?, updated_at_ms = ? "
                    "WHERE playbook_id = ? AND revision = ?",
                    (compiled["name"], compiled["origin"], steps_json, now_ms, pid, int(expected_revision)),
                )
                if cur.rowcount != 1:
                    raise ValueError("cas_revision_conflict")
            row = conn.execute("SELECT * FROM playbooks WHERE playbook_id = ?", (pid,)).fetchone()
            assert row is not None
            return self._row_to_playbook(row)

    def get_playbook(self, playbook_id: str) -> dict[str, Any] | None:
        """Retrieve a stored playbook by ID, or None if not found."""
        pid = _clean_text(playbook_id)
        if not pid:
            return None
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM playbooks WHERE playbook_id = ?", (pid,)).fetchone()
            return self._row_to_playbook(row) if row is not None else None

    def list_playbooks(self) -> list[dict[str, Any]]:
        """Return all stored playbooks ordered by most recently updated."""
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM playbooks ORDER BY updated_at_ms DESC, playbook_id ASC").fetchall()
            return [self._row_to_playbook(row) for row in rows]

    def stats(self) -> dict[str, Any]:
        """Return aggregate store and replay telemetry counters."""
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS total_playbooks, COALESCE(SUM(total_runs), 0) AS total_runs, "
                "COALESCE(SUM(successful_runs), 0) AS successful_runs, COALESCE(SUM(failed_runs), 0) AS failed_runs, "
                "COALESCE(SUM(exact_hits), 0) AS exact_hits, COALESCE(SUM(semantic_hits), 0) AS semantic_hits FROM playbooks"
            ).fetchone()
            assert row is not None
            return {k: int(row[k]) for k in ("total_playbooks", "total_runs", "successful_runs", "failed_runs", "exact_hits", "semantic_hits")}

    def replay_playbook(
        self,
        playbook_id: str,
        page_candidates_by_step: Sequence[Sequence[dict[str, Any]]],
        current_origin: str,
        *,
        min_confidence: float = 0.60,
    ) -> dict[str, Any]:
        """Replay a stored playbook step-by-step, halting on first failed or blocked step."""
        playbook = self.get_playbook(playbook_id)
        if playbook is None:
            raise ValueError(f"playbook_not_found:{playbook_id}")

        steps: list[dict[str, Any]] = playbook["steps"]
        exact_hits, semantic_hits = 0, 0
        resolved_steps: list[dict[str, Any]] = []
        failed_step: dict[str, Any] | None = None

        for idx, step in enumerate(steps):
            candidates = page_candidates_by_step[idx] if idx < len(page_candidates_by_step) else ()
            res = resolve_wap_step(step, candidates, current_origin, min_confidence=min_confidence)
            resolved_steps.append({
                "step_index": step["step_index"], "action": step["action"],
                "value_template": step.get("value_template", ""), **res,
            })
            if res["matched"]:
                if res["match_mode"] == "exact":
                    exact_hits += 1
                else:
                    semantic_hits += 1
            else:
                failed_step = {
                    "step_index": step["step_index"], "action": step["action"], "match_mode": res["match_mode"],
                    "reason": res.get("reason", "unknown"), "confidence": res.get("confidence", 0.0),
                }
                break

        ok = failed_step is None
        now_ms = int(time.time() * 1000)
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE playbooks SET total_runs = total_runs + 1, successful_runs = successful_runs + ?, "
                "failed_runs = failed_runs + ?, exact_hits = exact_hits + ?, semantic_hits = semantic_hits + ?, "
                "updated_at_ms = ? WHERE playbook_id = ?",
                (1 if ok else 0, 0 if ok else 1, exact_hits, semantic_hits, now_ms, playbook["playbook_id"]),
            )
        return {
            "ok": ok, "playbook_id": playbook["playbook_id"], "revision": playbook["revision"],
            "origin": playbook["origin"], "steps_total": len(steps), "steps_resolved": exact_hits + semantic_hits,
            "exact_hits": exact_hits, "semantic_hits": semantic_hits, "failed_step": failed_step,
            "resolved_steps": resolved_steps,
        }
