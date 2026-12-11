"""RL Tier/Timing Router with SQLite WAL, SimpleTIR Void-Turn Filter & StarPO-S Floor (`forge/rl_router.py`).

Pure Python >= 3.11 stdlib contextual bandit across fetch tiers (`T0a` .. `T3`) and IKEA
retrieval timing (`internal_only` vs `web_retrieve`), with SimpleTIR void-turn filtering
and StarPO-S adaptive `epsilon >= 0.05` floor.

License: MIT - Luminara Engineering.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
import contextlib, os, random, sqlite3, threading, time, urllib.parse
from pathlib import Path
from typing import Any

__all__ = ["FETCH_TIERS", "RLRouter"]

FETCH_TIERS: tuple[str, ...] = ("T0a", "T0b", "T0c", "T1", "T2", "T3")

_TIER_INDEX: dict[str, int] = {tier: idx for idx, tier in enumerate(FETCH_TIERS)}
_TIMING_ACTIONS: tuple[str, ...] = ("internal_only", "web_retrieve")
_MIN_EPSILON_FLOOR = 0.05
_VOID_EXACT: frozenset[str] = frozenset({
    "EMPTY", "CANCELLED", "CANCELED", "NETWORK_DOWN", "NETWORK_ERROR",
    "OFFLINE", "PAUSED_HUMAN_HANDOFF", "HUMAN_HANDOFF", "HANDOFF",
    "VOID", "VOID_TURN", "TIMEOUT", "CONNECTION_ERROR",
})
_VOID_TOKENS: tuple[str, ...] = ("EMPTY", "CANCEL", "NETWORK_DOWN", "HANDOFF", "VOID")


def _normalize_domain(domain: str) -> str:
    raw = (domain or "").strip()
    if "://" in raw:
        raw = urllib.parse.urlsplit(raw).hostname or ""
    return raw.strip().lower().rstrip(".") or "_global"


def _is_void_status(status: str) -> bool:
    norm = str(status or "").strip().upper()
    return not norm or norm in _VOID_EXACT or any(tok in norm for tok in _VOID_TOKENS)


class RLRouter:
    """Thread-safe SQLite WAL contextual bandit for fetch tier and retrieval timing."""

    def __init__(
        self,
        db_path: str | Path = Path("outputs/rl_router.sqlite3"),
        *,
        min_epsilon: float = 0.05,
        base_epsilon: float = 0.25,
        learning_rate: float = 0.20,
    ) -> None:
        self.min_epsilon = max(_MIN_EPSILON_FLOOR, float(min_epsilon))
        self.base_epsilon = max(self.min_epsilon, float(base_epsilon))
        self.learning_rate = max(0.01, min(1.0, float(learning_rate)))
        self._lock = threading.Lock()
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
                CREATE TABLE IF NOT EXISTS tier_stats (
                    domain TEXT NOT NULL, tier TEXT NOT NULL, q_value REAL NOT NULL DEFAULT 0.0,
                    pulls INTEGER NOT NULL DEFAULT 0, reward_sum REAL NOT NULL DEFAULT 0.0,
                    last_updated_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (domain, tier)
                ) STRICT;
                CREATE TABLE IF NOT EXISTS timing_stats (
                    domain TEXT NOT NULL, action TEXT NOT NULL, q_value REAL NOT NULL DEFAULT 0.0,
                    pulls INTEGER NOT NULL DEFAULT 0, reward_sum REAL NOT NULL DEFAULT 0.0,
                    last_updated_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (domain, action)
                ) STRICT;
                """
            )

    def close(self) -> None:
        """Close persistent in-memory SQLite connection if open."""
        with self._lock:
            if self._mem_conn is not None:
                self._mem_conn.close()
                self._mem_conn = None

    @staticmethod
    def compute_reward(
        *, info_gain: float = 0.0, tokens: int | float = 0.0,
        latency_s: float = 0.0, redundancy: float = 0.0, wasted_cdp: float = 0.0,
    ) -> float:
        """Compute scalar bandit reward balancing information gain against token/latency/CDP costs."""
        return float(info_gain) - 0.0005 * float(tokens) - 0.15 * float(latency_s) - 0.25 * float(redundancy) - 0.40 * float(wasted_cdp)

    def _load_stats(self, conn: sqlite3.Connection, table: str, key_col: str, domain: str) -> dict[str, tuple[float, int]]:
        rows = conn.execute(f"SELECT {key_col}, q_value, pulls FROM {table} WHERE domain = ?", (domain,)).fetchall()
        return {str(r[key_col]): (float(r["q_value"]), int(r["pulls"])) for r in rows}

    def _resolve_candidates(
        self, available_tiers: Sequence[str] | None, *, has_live_tab: bool, has_agents_json: bool, has_cache: bool,
    ) -> list[str]:
        if available_tiers is None:
            pool = [t for t, ok in (("T0a", has_cache), ("T0b", has_live_tab), ("T0c", has_agents_json)) if ok]
            return pool + ["T1", "T2", "T3"]
        seen: set[str] = set()
        filtered = [t for raw in available_tiers if (t := str(raw).strip()) in _TIER_INDEX and not (t in seen or seen.add(t))]
        if not filtered:
            raise ValueError("available_tiers must include at least one valid tier from FETCH_TIERS")
        return sorted(filtered, key=lambda t: _TIER_INDEX[t])

    def choose_tier(
        self, domain: str, available_tiers: Sequence[str] | None = None,
        has_live_tab: bool = False, has_agents_json: bool = False, has_cache: bool = False, seed: int | None = None,
    ) -> dict[str, Any]:
        """Select a fetch tier using StarPO-S adaptive epsilon-greedy and deterministic tie-breaking."""
        norm_domain = _normalize_domain(domain)
        candidates = self._resolve_candidates(available_tiers, has_live_tab=has_live_tab, has_agents_json=has_agents_json, has_cache=has_cache)
        with self._lock, self._connect() as conn:
            stats = self._load_stats(conn, "tier_stats", "tier", norm_domain)

        q_map = {t: stats.get(t, (0.0, 0))[0] for t in candidates}
        pull_map = {t: stats.get(t, (0.0, 0))[1] for t in candidates}
        total_pulls = sum(v[1] for v in stats.values())
        epsilon = max(self.min_epsilon, self.base_epsilon / (1.0 + 0.1 * total_pulls))
        greedy_tier = min(candidates, key=lambda t: (-q_map[t], _TIER_INDEX[t]))
        rng = random.Random(seed) if seed is not None else random.Random()
        explored = len(candidates) > 1 and rng.random() < epsilon
        chosen = rng.choice(candidates) if explored else greedy_tier
        ordered = [chosen] + sorted((t for t in candidates if t != chosen), key=lambda t: (-q_map[t], _TIER_INDEX[t]))
        return {
            "tier": chosen, "ordered_tiers": ordered, "greedy_tier": greedy_tier, "explored": explored,
            "mode": "explore" if explored else "exploit", "epsilon": round(epsilon, 6), "domain": norm_domain,
            "total_pulls": total_pulls, "q_values": {t: round(q_map[t], 6) for t in candidates}, "pulls": pull_map,
        }

    def record_outcome(
        self, domain: str, tier: str, *, info_gain: float = 0.0, tokens: int | float = 0.0,
        latency_s: float = 0.0, redundancy: float = 0.0, wasted_cdp: float = 0.0,
        void_turn: bool = False, status: str = "COMPLETED", action_type: str | None = None,
    ) -> dict[str, Any]:
        """Update per-domain Q-value unless filtered by the SimpleTIR Void-Turn Filter."""
        norm_domain = _normalize_domain(domain)
        reward = self.compute_reward(info_gain=info_gain, tokens=tokens, latency_s=latency_s, redundancy=redundancy, wasted_cdp=wasted_cdp)
        status_norm = str(status or "").strip().upper()
        if void_turn or _is_void_status(status_norm):
            return {"updated": False, "reason": "void_turn_filtered", "domain": norm_domain, "tier": tier, "status": status_norm, "reward": round(reward, 6)}

        is_timing = action_type == "timing" or tier in _TIMING_ACTIONS
        if is_timing:
            if tier not in _TIMING_ACTIONS:
                raise ValueError(f"Invalid retrieval timing action: {tier!r}")
            table, col = "timing_stats", "action"
        else:
            if tier not in _TIER_INDEX:
                raise ValueError(f"Invalid fetch tier: {tier!r}")
            table, col = "tier_stats", "tier"

        now_ms = int(time.time() * 1000)
        with self._lock, self._connect() as conn:
            row = conn.execute(f"SELECT q_value, pulls, reward_sum FROM {table} WHERE domain = ? AND {col} = ?", (norm_domain, tier)).fetchone()
            q_old, pulls_old, sum_old = (float(row["q_value"]), int(row["pulls"]), float(row["reward_sum"])) if row else (0.0, 0, 0.0)
            pulls_new = pulls_old + 1
            alpha = max(self.learning_rate, 1.0 / pulls_new)
            q_new = q_old + alpha * (reward - q_old)
            conn.execute(
                f"""INSERT INTO {table} (domain, {col}, q_value, pulls, reward_sum, last_updated_ms) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(domain, {col}) DO UPDATE SET q_value=excluded.q_value, pulls=excluded.pulls,
                reward_sum=excluded.reward_sum, last_updated_ms=excluded.last_updated_ms""",
                (norm_domain, tier, q_new, pulls_new, sum_old + reward, now_ms),
            )
        return {"updated": True, "domain": norm_domain, "tier": tier, "reward": round(reward, 6), "q_value": round(q_new, 6), "pulls": pulls_new}

    def choose_retrieval_timing(self, domain: str, internal_confidence: float, *, novelty_need: float = 0.5) -> dict[str, Any]:
        """IKEA retrieval timing decision: internal_only vs web_retrieve."""
        norm_domain = _normalize_domain(domain)
        conf, novelty = max(0.0, min(1.0, float(internal_confidence))), max(0.0, min(1.0, float(novelty_need)))
        with self._lock, self._connect() as conn:
            stats = self._load_stats(conn, "timing_stats", "action", norm_domain)
        q_int, p_int = stats.get("internal_only", (0.0, 0))
        q_web, p_web = stats.get("web_retrieve", (0.0, 0))
        score_int = conf * (1.0 - 0.65 * novelty) + min(0.5, p_int / (p_int + 4.0)) * q_int
        score_web = ((1.0 - conf) * 0.60 + novelty * 0.65 - 0.25) + min(0.5, p_web / (p_web + 4.0)) * q_web
        action = "internal_only" if score_int >= score_web else "web_retrieve"
        return {
            "action": action, "domain": norm_domain, "internal_confidence": conf, "novelty_need": novelty,
            "score_internal": round(score_int, 6), "score_web": round(score_web, 6),
            "q_internal": round(q_int, 6), "q_web": round(q_web, 6),
            "pulls": {"internal_only": p_int, "web_retrieve": p_web},
        }

    def get_domain_stats(self, domain: str) -> dict[str, Any]:
        """Return persisted tier and retrieval-timing Q-values and pull counts for a domain."""
        norm_domain = _normalize_domain(domain)
        with self._lock, self._connect() as conn:
            tiers = self._load_stats(conn, "tier_stats", "tier", norm_domain)
            timing = self._load_stats(conn, "timing_stats", "action", norm_domain)
        return {
            "domain": norm_domain,
            "tiers": {t: {"q_value": round(v[0], 6), "pulls": v[1]} for t, v in sorted(tiers.items())},
            "timing": {a: {"q_value": round(v[0], 6), "pulls": v[1]} for a, v in sorted(timing.items())},
        }
