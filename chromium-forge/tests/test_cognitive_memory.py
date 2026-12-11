"""Comprehensive tests for Phase 4A 4-Stage Bi-Temporal Cognitive Memory Store."""

from __future__ import annotations

import contextlib
import math
import os
from pathlib import Path
import re
import sqlite3
import struct
import sys
import tempfile
import threading
import unittest

FORGE_ROOT = Path(__file__).resolve().parent.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.arch_ratchet import run_architecture_ratchet
from forge.cognitive_memory import CognitiveMemoryStore


def _semantic_mock_embed(text: str) -> list[float]:
    """Deterministic 8-dim semantic mock embedding bridging synonyms with zero token overlap."""
    low = text.lower()
    vec = [0.05] * 8
    if any(w in low for w in ("canine", "retriever", "dog", "pet", "puppy")):
        vec[0] += 1.0
        vec[1] += 0.6
    if any(w in low for w in ("latency", "speed", "throughput", "benchmark", "fast")):
        vec[2] += 1.0
        vec[3] += 0.5
    if any(w in low for w in ("security", "vault", "credential", "encrypt")):
        vec[4] += 1.0
    return vec


class TestCognitiveMemory(unittest.TestCase):
    def test_stage1_consolidation_regex_entities_and_fallback(self) -> None:
        store = CognitiveMemoryStore(":memory:")
        try:
            res = store.consolidate_episode(
                "Luminara is a chromium browser. Luminara has WebMCP support. "
                "Legacy v1 was deprecated; timeout_ms = 5000. "
                "Core team released v2.0 at https://example.com/LUM-42",
                workspace_id="engineering",
                observed_at_ms=1_000_000,
            )
            self.assertTrue(res["ok"])
            self.assertEqual(res["workspace_id"], "engineering")
            self.assertEqual(res["claims_count"], 5)
            triples = [(f["subject"], f["predicate"], f["object_value"]) for f in res["facts"]]
            self.assertIn(("Luminara", "is", "a chromium browser"), triples)
            self.assertIn(("Luminara", "has", "WebMCP support"), triples)
            self.assertIn(("Legacy v1", "was", "deprecated"), triples)
            self.assertIn(("timeout_ms", "=", "5000"), triples)
            self.assertIn(("Core team", "released", "v2.0 at https://example.com/LUM-42"), triples)
            self.assertIn("https://example.com/LUM-42", res["entities"])
            self.assertIn("LUM-42", res["entities"])

            # Explicit subject + predicate overrides clause splitting
            explicit = store.consolidate_episode(
                "max_retries = 3 with exponential backoff",
                subject="retry_policy",
                predicate="config",
                observed_at_ms=1_100_000,
            )
            self.assertEqual(explicit["claims_count"], 1)
            self.assertEqual(explicit["facts"][0]["subject"], "retry_policy")
            self.assertEqual(explicit["facts"][0]["predicate"], "config")

            # Distinct unstructured fallback snippets must NOT supersede each other
            s1 = store.consolidate_episode("Checked quarterly metrics on dashboard", observed_at_ms=1_200_000)
            s2 = store.consolidate_episode("Exported signed audit report CSV", observed_at_ms=1_300_000)
            s1_repeat = store.consolidate_episode("Checked quarterly metrics on dashboard", observed_at_ms=1_400_000)
            self.assertEqual(s1["operations"], ["ADD"])
            self.assertEqual(s2["operations"], ["ADD"])
            self.assertEqual(s1_repeat["operations"], ["MERGE"])
            self.assertEqual(s1_repeat["facts"][0]["corroborations"], 2)
        finally:
            store.close()

    def test_stage2_int8_quantization_fts5_sync_and_disk_wal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_file = Path(tmp) / "cog_mem.sqlite3"
            store = CognitiveMemoryStore(db_file)
            try:
                self.assertTrue(db_file.is_file())
                if os.name != "nt":
                    self.assertEqual(os.stat(db_file).st_mode & 0o777, 0o600)

                store.consolidate_episode(
                    "VectorQuantizer = int8 symmetric",
                    workspace_id="default",
                    observed_at_ms=500_000,
                    embed_fn=lambda _: [3.0, 4.0, 0.0, -5.0],
                )
                with contextlib.closing(sqlite3.connect(str(db_file))) as conn:
                    mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
                    self.assertEqual(str(mode).lower(), "wal")
                    row = conn.execute("SELECT vec_int8 FROM memory_facts").fetchone()
                    self.assertIsNotNone(row)
                    blob = bytes(row[0])
                    self.assertEqual(len(blob), 4)
                    unpacked = struct.unpack("<4b", blob)
                    # Unit vector of [3, 4, 0, -5] has norm sqrt(50) ~ 7.0710678
                    self.assertTrue(all(-127 <= v <= 127 for v in unpacked))
                    self.assertGreater(unpacked[1], unpacked[0])
                    self.assertEqual(unpacked[2], 0)
                    self.assertLess(unpacked[3], 0)
                    fts_count = conn.execute("SELECT COUNT(*) FROM memory_fts").fetchone()[0]
                    self.assertEqual(fts_count, 1)
            finally:
                store.close()

    def test_stage3_conflict_resolution_add_merge_update_and_workspace_isolation(self) -> None:
        store = CognitiveMemoryStore(":memory:")
        try:
            r_add = store.consolidate_episode("API gateway is healthy", workspace_id="prod", observed_at_ms=10_000)
            self.assertEqual(r_add["operations"], ["ADD"])
            f1 = r_add["facts"][0]
            self.assertEqual(f1["corroborations"], 1)
            self.assertIsNone(f1["t_invalid_ms"])

            # Identical normalized object -> MERGE
            r_merge = store.consolidate_episode("API gateway is   HEALTHY", workspace_id="prod", observed_at_ms=20_000)
            self.assertEqual(r_merge["operations"], ["MERGE"])
            f_merged = r_merge["facts"][0]
            self.assertEqual(f_merged["id"], f1["id"])
            self.assertEqual(f_merged["corroborations"], 2)
            self.assertGreater(f_merged["strength"], f1["strength"])
            self.assertGreater(f_merged["stability_days"], f1["stability_days"])
            self.assertEqual(f_merged["last_accessed_ms"], 20_000)

            # Different object -> UPDATE (supersedes previous active row)
            r_upd = store.consolidate_episode("API gateway is degraded", workspace_id="prod", observed_at_ms=30_000)
            self.assertEqual(r_upd["operations"], ["UPDATE"])
            f2 = r_upd["facts"][0]
            self.assertEqual(f2["superseded_id"], f1["id"])
            self.assertEqual(f2["t_valid_ms"], 30_000)
            self.assertIsNone(f2["t_invalid_ms"])

            # Separate workspace remains unaffected
            r_other = store.consolidate_episode("API gateway is staging_ok", workspace_id="staging", observed_at_ms=35_000)
            self.assertEqual(r_other["operations"], ["ADD"])

            st_prod = store.stats(workspace_id="prod")
            self.assertEqual(st_prod["active_facts"], 1)
            self.assertEqual(st_prod["historical_facts"], 1)
        finally:
            store.close()

    def test_stage4_strict_temporal_as_of_ms_anti_leakage(self) -> None:
        store = CognitiveMemoryStore(":memory:")
        try:
            t1, t2, t3 = 1_000_000, 2_000_000, 3_000_000
            store.consolidate_episode("Release channel is alpha", observed_at_ms=t1)
            store.consolidate_episode("Release channel is beta", observed_at_ms=t2)
            store.consolidate_episode("Billing mode = active", observed_at_ms=t3)

            # Before t1: nothing exists
            q_before = store.recall("Release channel Billing", as_of_ms=500_000, reinforce=False)
            self.assertEqual(q_before["hit_count"], 0)

            # Between t1 and t2: only alpha, never beta or Billing
            q_mid = store.recall("Release channel Billing", as_of_ms=1_500_000, reinforce=False)
            objs_mid = [h["object_value"] for h in q_mid["hits"]]
            self.assertEqual(objs_mid, ["alpha"])

            # Between t2 and t3: only beta, never alpha or Billing
            q_t2 = store.recall("Release channel Billing", as_of_ms=2_500_000, reinforce=False)
            objs_t2 = [h["object_value"] for h in q_t2["hits"]]
            self.assertEqual(objs_t2, ["beta"])

            # Current (as_of_ms=None): active facts only (beta + active), never superseded alpha
            q_now = store.recall("Release channel Billing", now_ms=3_500_000, reinforce=False)
            objs_now = {h["object_value"] for h in q_now["hits"]}
            self.assertEqual(objs_now, {"beta", "active"})
            self.assertNotIn("alpha", objs_now)

            # Out-of-order supersession (observed_at_ms < active.t_valid_ms) and NaN/bool boundary guards fail closed
            with self.assertRaises(ValueError):
                store.consolidate_episode("Release channel is gamma", observed_at_ms=t1)
            with self.assertRaises(ValueError):
                store.clean_memory(min_retention=float("nan"))
            with self.assertRaises(ValueError):
                store.clean_memory(min_retention=True)  # type: ignore[arg-type]
            with self.assertRaises(ValueError):
                store.dispatch_action({"action": "recall", "query": "beta", "as_of_ms": True})
        finally:
            store.close()

    def test_stage4_ebbinghaus_decay_reinforcement_and_clean_memory(self) -> None:
        store = CognitiveMemoryStore(":memory:")
        try:
            day_ms = 86_400_000
            t0 = 1_000_000_000
            store.consolidate_episode("Cache TTL is 60s", observed_at_ms=t0)
            store.consolidate_episode("Cache mode is write-through", observed_at_ms=t0)

            # Reinforce only "Cache mode" at day 5
            r_reinf = store.recall("Cache mode write-through", now_ms=t0 + 5 * day_ms, limit=1, reinforce=True)
            self.assertEqual(r_reinf["hit_count"], 1)
            reinf_hit = r_reinf["hits"][0]
            self.assertEqual(reinf_hit["object_value"], "write-through")
            self.assertEqual(reinf_hit["access_count"], 1)
            self.assertAlmostEqual(reinf_hit["stability_days"], 7.0 * 1.4, places=5)

            # At day 20: "Cache TTL" has elapsed 20 days (R = exp(-20/7) ~ 0.0574 < 0.15)
            # "Cache mode" has elapsed 15 days with stability 9.8 (R = exp(-15/9.8) ~ 0.2164 >= 0.15)
            t_day20 = t0 + 20 * day_ms
            q_day20 = store.recall("Cache", now_ms=t_day20, reinforce=False)
            self.assertEqual(q_day20["hits"][0]["object_value"], "write-through")
            by_obj = {h["object_value"]: h for h in q_day20["hits"]}
            self.assertAlmostEqual(by_obj["60s"]["retention"], math.exp(-20.0 / 7.0), places=5)
            self.assertAlmostEqual(by_obj["write-through"]["retention"], math.exp(-15.0 / 9.8), places=5)

            # Add a superseded historical row to ensure clean_memory removes both inactive and decayed
            store.consolidate_episode("Cache mode is read-aside", observed_at_ms=t_day20)
            cleaned = store.clean_memory(min_retention=0.15, now_ms=t_day20)
            self.assertEqual(cleaned["removed_inactive"], 1)
            self.assertEqual(cleaned["removed_decayed"], 1)
            self.assertEqual(cleaned["removed"], 2)
            self.assertEqual(cleaned["remaining"], 1)

            # Verify FTS5 remains synced after deletion
            after = store.recall("60s", now_ms=t_day20, reinforce=False)
            self.assertEqual(after["hit_count"], 0)
        finally:
            store.close()

    def test_hybrid_fts5_and_int8_vector_recall_and_working_memory(self) -> None:
        store = CognitiveMemoryStore(":memory:", embed_fn=_semantic_mock_embed)
        try:
            store.store_snippet(
                "Canine companion is golden retriever",
                subject="pet_profile",
                predicate="breed",
                source_url="https://pets.example/1",
                observed_at_ms=100_000,
            )
            store.store_snippet(
                "Vault cipher = AES-256-GCM",
                observed_at_ms=110_000,
            )

            # Zero lexical overlap, matched purely via quantized int8 cosine similarity!
            semantic = store.recall("friendly dog", now_ms=120_000, reinforce=False)
            self.assertGreaterEqual(semantic["hit_count"], 1)
            top = semantic["hits"][0]
            self.assertEqual(top["subject"], "pet_profile")
            self.assertEqual(top["fts_score"], 0.0)
            self.assertGreater(top["dense_score"], 0.9)

            # FTS5 punctuation / reserved word safety
            safe_q = store.recall("AES-256-GCM? NOT OR AND (cipher)", now_ms=120_000, reinforce=False)
            self.assertGreaterEqual(safe_q["hit_count"], 1)
            self.assertEqual(safe_q["hits"][0]["object_value"], "AES-256-GCM")

            # summarize_trace + dispatch_action
            trace = store.dispatch_action(
                {
                    "action": "summarize_trace",
                    "workspace_id": "ops",
                    "steps": [
                        {"action": "web_search", "status": "ok", "summary": "Found NIST AI RMF spec", "url": "https://nist.gov/ai"},
                        {"action": "web_fetch", "status": "ok", "summary": "Extracted compliance matrix"},
                        "Verified LUM-901 signature",
                    ],
                },
                agent_id="tester",
            )
            self.assertTrue(trace["ok"])
            self.assertTrue(trace["stored"])
            self.assertEqual(trace["step_count"], 3)
            self.assertIn("NIST", trace["summary"])

            recalled = store.dispatch_action({"action": "recall", "workspace_id": "ops", "query": "NIST compliance"})
            self.assertGreaterEqual(recalled["hit_count"], 1)

            st = store.dispatch_action({"action": "stats"})
            self.assertTrue(st["ok"])
            self.assertIn("ops", st["workspaces"])
            self.assertGreaterEqual(st["active_facts"], 3)

            # Store & recall scrub secrets and PII at rest and on egress; as_of_ms defaults reinforce=False
            from forge.luminara_security import LuminaraRedactor
            from forge.protocol_security import ContextDesensitizer

            red = LuminaraRedactor()
            red.register_secret("VaultTopSecret!99")
            store.desensitizer = ContextDesensitizer(red)
            sec = store.store_snippet(
                "User key is sk-proj-1234567890abcdef123456 with email alice@corp.example and secret VaultTopSecret!99",
                subject="api_note",
                predicate="config",
                observed_at_ms=130_000,
            )
            self.assertEqual(sec["facts"][0]["op"], "ADD")
            stored_row = store.recall("api_note", now_ms=131_000)
            self.assertNotIn("sk-proj-1234567890abcdef123456", stored_row["hits"][0]["object_value"])
            self.assertNotIn("alice@corp.example", stored_row["hits"][0]["object_value"])
            self.assertNotIn("VaultTopSecret!99", stored_row["hits"][0]["object_value"])
            self.assertFalse(store.recall("api_note", as_of_ms=131_000)["reinforced"])

            with self.assertRaises(ValueError):
                store.dispatch_action({"action": "unknown_op"})
        finally:
            store.close()

        # Disk-backed store scrubs PII/secrets at rest, batches clean_memory (> 520 rows), and enforces closed state
        with tempfile.TemporaryDirectory() as tmp2:
            dpath = Path(tmp2) / "disk_close.sqlite3"
            red2 = LuminaraRedactor()
            red2.register_secret("VaultDiskSecret!77")
            disk_st = CognitiveMemoryStore(dpath, desensitizer=ContextDesensitizer(red2))
            disk_st.store_snippet(
                "Key is sk-live-9876543210fedcba987654 email bob@disk.example VaultDiskSecret!77",
                subject="disk_sec",
                predicate="config",
                observed_at_ms=2_000,
            )
            with contextlib.closing(sqlite3.connect(str(dpath))) as raw_conn:
                raw_dump = " ".join(str(r) for r in raw_conn.execute("SELECT fact_text FROM memory_facts").fetchall())
                self.assertNotIn("VaultDiskSecret!77", raw_dump)
                self.assertNotIn("bob@disk.example", raw_dump)
                self.assertNotIn("sk-live-9876543210fedcba987654", raw_dump)

            for idx in range(520):
                disk_st.store_snippet(f"Ephemeral item {idx}", subject=f"item_{idx}", predicate="note", observed_at_ms=1_000)
            cleaned = disk_st.clean_memory(min_retention=0.9, now_ms=1_000 + 30 * 86_400_000)
            self.assertGreaterEqual(cleaned["removed_decayed"], 520)
            disk_st.close()
            with self.assertRaises(RuntimeError):
                disk_st.stats()

    def test_concurrent_multithread_wal_access(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store = CognitiveMemoryStore(Path(tmp) / "concurrent.sqlite3")
            errors: list[BaseException] = []
            barrier = threading.Barrier(8)

            def _worker(tid: int) -> None:
                try:
                    barrier.wait(timeout=5.0)
                    for step in range(8):
                        ts = 1_000_000 + tid * 1000 + step * 10
                        store.consolidate_episode(
                            f"Worker_{tid} status is step_{step}",
                            workspace_id="shared",
                            observed_at_ms=ts,
                        )
                        res = store.recall(f"Worker_{tid}", workspace_id="shared", now_ms=ts + 1)
                        if res["hit_count"] < 1:
                            raise AssertionError(f"Expected hit for Worker_{tid}")
                except BaseException as exc:  # noqa: BLE001
                    errors.append(exc)

            threads = [threading.Thread(target=_worker, args=(i,)) for i in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=15.0)

            try:
                self.assertEqual(errors, [])
                st = store.stats(workspace_id="shared")
                self.assertEqual(st["active_facts"], 8)
                self.assertEqual(st["historical_facts"], 56)
                self.assertEqual(st["total_facts"], 64)
            finally:
                store.close()

    def test_hygiene_line_limit_no_em_dash_no_forbidden_brands_and_ratchet(self) -> None:
        mod_path = FORGE_ROOT / "forge" / "cognitive_memory.py"
        text = mod_path.read_text(encoding="utf-8")
        lines = text.splitlines()
        self.assertLess(len(lines), 620)
        for ch in ("\u2013", "\u2014", "\u2015"):
            self.assertNotIn(ch, text)

        ratchet = run_architecture_ratchet(FORGE_ROOT)
        self.assertTrue(ratchet["ok"], msg=f"Architecture ratchet failed: {ratchet}")


if __name__ == "__main__":
    unittest.main()
