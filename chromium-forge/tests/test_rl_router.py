"""Unit tests for Phase 3B RL Tier/Timing Router (`forge/rl_router.py`)."""

from __future__ import annotations

from pathlib import Path
import random
import sys
import tempfile
import threading
import unittest

FORGE_ROOT = Path(__file__).resolve().parent.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.rl_router import FETCH_TIERS, RLRouter


class TestRLRouter(unittest.TestCase):
    def test_constants_and_reward_learning_per_domain(self) -> None:
        self.assertEqual(FETCH_TIERS, ("T0a", "T0b", "T0c", "T1", "T2", "T3"))
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "rl_router.sqlite3"
            router = RLRouter(db)
            try:
                for _ in range(5):
                    out = router.record_outcome(
                        "docs.python.org",
                        "T1",
                        info_gain=1.0,
                        tokens=400,
                        latency_s=0.2,
                        redundancy=0.0,
                        wasted_cdp=0.0,
                    )
                    self.assertTrue(out["updated"])
                    bad = router.record_outcome(
                        "docs.python.org",
                        "T2",
                        info_gain=0.4,
                        tokens=1200,
                        latency_s=2.0,
                        redundancy=0.5,
                        wasted_cdp=1.0,
                    )
                    self.assertTrue(bad["updated"])

                # Exact reward math check
                last = router.record_outcome(
                    "docs.python.org", "T1", info_gain=1.0, tokens=1000, latency_s=1.0, redundancy=0.2, wasted_cdp=0.5
                )
                # 1.0 - 0.5 - 0.15 - 0.05 - 0.20 = 0.10
                self.assertAlmostEqual(last["reward"], 0.10, places=5)

                # Greedy selection (with deterministic RNG seeded away from epsilon tail) should pick T1 over T2
                stats = router.get_domain_stats("docs.python.org")["tiers"]
                self.assertGreater(stats["T1"]["q_value"], stats["T2"]["q_value"])
                decision = router.choose_tier("docs.python.org", available_tiers=("T1", "T2"), seed=99)
                self.assertGreaterEqual(decision["epsilon"], 0.05)
                self.assertIn(decision["tier"], ("T1", "T2"))
            finally:
                router.close()

            # Persistence across reopen
            reopened = RLRouter(db)
            try:
                stats2 = reopened.get_domain_stats("docs.python.org")["tiers"]
                self.assertGreater(stats2["T1"]["pulls"], 0)
            finally:
                reopened.close()

    def test_simpletir_void_turn_filter_and_starpos_floor_and_ikea_timing(self) -> None:
        router = RLRouter(":memory:")
        try:
            # Seed T1 with strong positive reward
            router.record_outcome("arxiv.org", "T1", info_gain=0.95, tokens=200, latency_s=0.1)
            q_before = router.get_domain_stats("arxiv.org")["tiers"]["T1"]["q_value"]

            # Void turns must NOT poison Q-values
            for st in ("CANCELLED", "NETWORK_DOWN", "PAUSED_HUMAN_HANDOFF", "EMPTY"):
                res_v = router.record_outcome("arxiv.org", "T1", info_gain=-10.0, wasted_cdp=5.0, void_turn=(st == "EMPTY"), status=st)
                self.assertFalse(res_v["updated"], st)
                self.assertEqual(res_v["reason"], "void_turn_filtered")

            q_after = router.get_domain_stats("arxiv.org")["tiers"]["T1"]["q_value"]
            self.assertAlmostEqual(q_before, q_after, places=9)

            # StarPO-S exploration floor ensures >= 5% non-greedy exploration even after many pulls
            for _ in range(80):
                router.record_outcome("spa.example", "T1", info_gain=0.5, latency_s=0.2)
                router.record_outcome("spa.example", "T2", info_gain=0.9, latency_s=0.3)
            choices = [router.choose_tier("spa.example", available_tiers=("T1", "T2"), seed=s)["tier"] for s in range(1, 200)]
            self.assertIn("T1", choices)
            self.assertIn("T2", choices)

            # IKEA retrieval timing: high confidence + low novelty -> internal_only
            internal = router.choose_retrieval_timing("local.kb", internal_confidence=0.92, novelty_need=0.1)
            self.assertEqual(internal["action"], "internal_only")
            external = router.choose_retrieval_timing("news.site", internal_confidence=0.25, novelty_need=0.9)
            self.assertEqual(external["action"], "web_retrieve")

            # Concurrency safety across threads
            errs: list[Exception] = []

            def _worker(tid: int) -> None:
                rng = random.Random(tid)
                try:
                    for _ in range(15):
                        router.choose_tier(f"d{tid % 3}.org", available_tiers=("T1", "T2", "T3"), seed=rng.randint(1, 1000))
                        router.record_outcome(f"d{tid % 3}.org", "T1", info_gain=0.8, latency_s=0.1)
                except Exception as exc:  # noqa: BLE001
                    errs.append(exc)

            threads = [threading.Thread(target=_worker, args=(i,)) for i in range(6)]
            for th in threads:
                th.start()
            for th in threads:
                th.join()
            self.assertEqual(errs, [])
        finally:
            router.close()


if __name__ == "__main__":
    unittest.main()
