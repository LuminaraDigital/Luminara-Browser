"""Unit tests for Tool Discovery Engine, Hybrid BoR Adaptive-K, and RE-Agent Normalizer."""

from __future__ import annotations

import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

FORGE_ROOT = Path(__file__).resolve().parent.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.arch_ratchet import run_architecture_ratchet
from forge.mcp_specs import MCP_TOOLS_SPEC
from forge.tool_discovery import (
    FROZEN_ADAPTIVE_TOOLS,
    RRF_K,
    VALID_CAPABILITY_KINDS,
    BorDepthController,
    CapabilityRecord,
    CapabilityRegistry,
    EntityNormalizationRule,
    ToolDiscoveryEngine,
    _ollama_embed,
    compute_bor_bits,
    extract_entity_rules,
    normalize_query_with_rules,
    tokenize_identifiers,
    verify_intent_manual_random_negatives,
)


class _FakeHTTPResponse:
    def __init__(self, payload: dict[str, object], status: int = 200) -> None:
        self._buf = io.BytesIO(json.dumps(payload).encode("utf-8"))
        self.status = status

    def read(self) -> bytes:
        return self._buf.read()

    def __enter__(self) -> _FakeHTTPResponse:
        return self

    def __exit__(self, *_: object) -> bool:
        return False


def _make_sample_registry() -> CapabilityRegistry:
    reg = CapabilityRegistry()
    reg.register_many(MCP_TOOLS_SPEC, kind="mcp_tool", origin="luminara")
    reg.register(
        {
            "name": "arxiv_paper_lookup",
            "kind": "skill",
            "description": "Search scholarly arXiv preprints, DOIs, and academic citation graphs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "doi": {"type": "string", "description": "Academic DOI identifier"},
                    "topic": {"type": "string", "description": "Research topic"},
                },
            },
            "origin": "local-skill",
        }
    )
    reg.register(
        {
            "name": "maps_search",
            "kind": "openapi",
            "description": "Search street addresses, directions, and nearby geographic locations.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "location": {"type": "string"},
                    "radius_km": {"type": "number"},
                },
            },
            "origin": "https://maps.example.com",
        }
    )
    reg.register(
        {
            "name": "checkout_submit_order",
            "kind": "webmcp",
            "description": "Submit shopping cart checkout order on the active storefront page.",
            "inputSchema": {
                "type": "object",
                "properties": {"cart_id": {"type": "string"}},
            },
            "origin": "https://shop.example.com",
        }
    )
    reg.register(
        {
            "name": "replay_login_flow",
            "kind": "playbook",
            "description": "Replay learned authentication co-browsing playbook for portal sign-in.",
            "inputSchema": {
                "type": "object",
                "properties": {"playbook_id": {"type": "string"}},
            },
            "origin": "https://portal.example.com",
        }
    )
    reg.register(
        {
            "name": "ledger_receipt_verify",
            "kind": "mcp_tool",
            "description": "Inspect verifiable LUM action receipt in the cryptographic ledger and verify HMAC chain.",
            "inputSchema": {
                "type": "object",
                "properties": {"receipt_id": {"type": "string", "pattern": r"^LUM-\d+-[0-9a-f]+$"}},
            },
            "origin": "luminara",
        }
    )
    reg.register(
        {
            "name": "crm_get_invoice",
            "kind": "openapi",
            "description": "Retrieve customer billing invoice details by invoice identifier.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "invoice_id": {"type": "string", "pattern": r"^INV-[0-9]{4,}$"},
                },
            },
            "origin": "https://crm.example.com",
        }
    )
    return reg


class TestToolDiscoveryBoR(unittest.TestCase):
    def test_frozen_constants_and_tokenizer(self) -> None:
        self.assertEqual(FROZEN_ADAPTIVE_TOOLS, ("discover_tools", "web_search"))
        self.assertIsInstance(FROZEN_ADAPTIVE_TOOLS, tuple)
        self.assertEqual(RRF_K, 20)
        self.assertEqual(
            VALID_CAPABILITY_KINDS,
            frozenset({"mcp_tool", "skill", "webmcp", "openapi", "playbook"}),
        )

        self.assertEqual(tokenize_identifiers("webmcp_call_tool"), ["webmcp", "call", "tool"])
        self.assertEqual(tokenize_identifiers("getElementById"), ["get", "element", "by", "id"])
        self.assertEqual(tokenize_identifiers("HTMLParser.parse-v2"), ["html", "parser", "parse", "v2"])
        self.assertEqual(tokenize_identifiers(""), [])

    def test_capability_registry_and_authoritative_spec_isolation(self) -> None:
        reg = _make_sample_registry()
        for kind in VALID_CAPABILITY_KINDS:
            self.assertGreaterEqual(len(reg.list_capabilities(kind=kind)), 1)

        rec = reg.get("arxiv_paper_lookup")
        self.assertIsNotNone(rec)
        assert rec is not None
        self.assertEqual(rec.params, ("doi", "topic"))
        v0 = reg.version
        reg.set_intent_queries("arxiv_paper_lookup", ["find preprint citations", "lookup research paper by doi"])
        self.assertGreater(reg.version, v0)

        spec = rec.authoritative_spec()
        self.assertEqual(set(spec.keys()), {"name", "description", "inputSchema"})
        self.assertNotIn("intent_queries", spec)

        reg.record_usage("arxiv_paper_lookup", success=True)
        reg.record_usage("arxiv_paper_lookup", success=False)
        self.assertEqual(rec.usage_count, 2)
        self.assertEqual(rec.success_count, 1)

        with self.assertRaises(ValueError):
            CapabilityRecord(name="bad_kind", kind="unknown_kind")
        with self.assertRaises(ValueError):
            CapabilityRecord(name="  ", kind="mcp_tool")
        with self.assertRaises(ValueError):
            reg.list_capabilities(kind="invalid")

        self.assertIn("arxiv_paper_lookup", reg)
        self.assertTrue(reg.unregister("checkout_submit_order"))
        self.assertNotIn("checkout_submit_order", reg)

    def test_verify_intent_manual_random_negatives(self) -> None:
        reg = _make_sample_registry()
        target = reg.get("arxiv_paper_lookup")
        assert target is not None
        pool = reg.list_capabilities()

        candidates = [
            "lookup scholarly preprints and academic citation graphs",
            "search",
            "query arxiv paper by doi",
            "navigate browser tab",
        ]
        rep = verify_intent_manual_random_negatives(
            target,
            candidates,
            pool,
            num_negatives=8,
            rng_seed=42,
        )
        self.assertEqual(rep["num_negatives_used"], 8)
        self.assertIn("lookup scholarly preprints and academic citation graphs", rep["verified_queries"])
        self.assertIn("query arxiv paper by doi", rep["verified_queries"])
        rejected_map = {r["query"]: r["reason"] for r in rep["rejected_queries"]}
        self.assertEqual(rejected_map["search"], "generic_single_verb")
        self.assertEqual(rejected_map["navigate browser tab"], "insufficient_discrimination")

    def test_re_agent_rule_extraction_and_entity_normalization(self) -> None:
        reg = _make_sample_registry()
        rules = extract_entity_rules(reg.list_capabilities())
        self.assertTrue(any(isinstance(r, EntityNormalizationRule) and r.source == "schema" for r in rules))

        lum_norm = normalize_query_with_rules("LUM-1700000000-abcdef1234", rules)
        self.assertEqual(
            lum_norm["normalized_query"],
            "LUM-1700000000-abcdef1234 inspect verifiable action receipt ledger verify",
        )
        self.assertIn("luminara_receipt", lum_norm["matched_entity_types"])

        inv_norm = normalize_query_with_rules("INV-9021", rules)
        self.assertIn("crm_get_invoice", inv_norm["hinted_tools"])
        self.assertIn("invoice", inv_norm["normalized_query"])

        for sample_q, expected_type in (
            ("CASE-2026-seq_9", "casebundle"),
            ("CVE-2025-44228", "cve_id"),
            ("https://example.org/docs", "url"),
            ("10.1145/3586183.3606763", "doi"),
            ("target_id=tab-42", "target_id"),
            ("vault_id=v-1", "vault_id"),
            ("run_id=r-9", "run_id"),
            ("playbook_id=pb-3", "playbook_id"),
            ("monitor_id=mon-7", "monitor_id"),
        ):
            res = normalize_query_with_rules(sample_q, rules)
            self.assertIn(expected_type, res["matched_entity_types"], f"Missing {expected_type} for {sample_q}")

    def test_single_word_generic_collision_guard_and_dense_hooks(self) -> None:
        reg = CapabilityRegistry(
            [
                {
                    "name": "maps_search",
                    "kind": "openapi",
                    "description": "Search street addresses, directions, and nearby geographic locations.",
                    "inputSchema": {"type": "object", "properties": {"location": {"type": "string"}}},
                },
                {
                    "name": "scholar_lookup",
                    "kind": "skill",
                    "description": "Academic literature preprints, citation graphs, and scholarly papers.",
                    "inputSchema": {"type": "object", "properties": {"doi": {"type": "string"}}},
                },
            ]
        )
        engine = ToolDiscoveryEngine(reg)
        res = engine.discover("search academic literature preprints and citation graphs", min_k=1, max_k=2)
        self.assertEqual(res["tools"][0]["name"], "scholar_lookup")

        # Pluggable embed_fn test
        def fake_embed(text: str) -> list[float]:
            low = text.lower()
            return [
                1.0 if "maps" in low or "street" in low else 0.0,
                1.0 if "academic" in low or "scholar" in low or "preprint" in low else 0.0,
            ]

        custom_engine = ToolDiscoveryEngine(reg, embed_fn=fake_embed)
        custom_res = custom_engine.discover("academic scholarly manuscripts", min_k=1, max_k=1)
        self.assertEqual(custom_res["tools"][0]["name"], "scholar_lookup")

        # _ollama_embed stdlib HTTP path + failure fallback
        with patch("forge.tool_discovery._NO_REDIRECT_OPENER.open", return_value=_FakeHTTPResponse({"embedding": [0.3, 0.4]})):
            vec = _ollama_embed("test prompt", ollama_url="http://127.0.0.1:11434")
            self.assertEqual(vec, [0.3, 0.4])
        with patch("forge.tool_discovery._NO_REDIRECT_OPENER.open", side_effect=OSError("connection refused")):
            self.assertIsNone(_ollama_embed("test prompt", ollama_url="http://127.0.0.1:11434"))
        self.assertIsNone(_ollama_embed("test prompt", ollama_url="file:///etc/passwd"))

    def test_bor_bits_and_depth_controller(self) -> None:
        self.assertAlmostEqual(compute_bor_bits(1.0, 2, 64), 5.0, places=6)
        self.assertAlmostEqual(compute_bor_bits(1.0, 64, 64), 0.0, places=6)
        self.assertLess(compute_bor_bits(0.0, 1, 10), 0.0)

        ctrl = BorDepthController(alpha=0.5)
        sharp_k = ctrl.select_depth([0.96, 0.28, 0.21, 0.16, 0.12, 0.08], min_k=1, max_k=12)
        self.assertIn(sharp_k, (1, 2))

        two_winner_k = ctrl.select_depth([0.92, 0.87, 0.25, 0.20, 0.15, 0.10], min_k=1, max_k=12)
        self.assertEqual(two_winner_k, 2)

        plateau_scores = [0.55, 0.53, 0.51, 0.49, 0.48, 0.46, 0.45, 0.43, 0.41, 0.38, 0.35, 0.32]
        plateau_k = ctrl.select_depth(plateau_scores, min_k=1, max_k=12)
        self.assertGreaterEqual(plateau_k, 6)
        self.assertLessEqual(plateau_k, 12)

        feats = ctrl.state_features(plateau_scores, plateau_k, 64)
        self.assertEqual(
            set(feats.keys()),
            {"top_score", "score_gap_1_k", "spread", "depth_k", "pool_n", "bor_opt_ceiling"},
        )

        # Tabular Q-learning convergence: top-1 hit learns Q[STOP] > Q[CONTINUE]
        for _ in range(15):
            stats = ctrl.train_episode([True, False, False, False, False, False], step_cost=0.01, gamma=0.95)
            self.assertGreater(stats["td_updates"], 0.0)
        s1 = ctrl._discretize(ctrl.state_features([1.0, 0.94, 0.88, 0.82, 0.76, 0.70], 1, 6))
        self.assertGreater(ctrl._q_table[s1][0], ctrl._q_table[s1][1])

    def test_prereq_dag_and_64_entry_lru_cache_and_spec_hygiene(self) -> None:
        reg = _make_sample_registry()
        # Add chained skill -> browser_act -> browser_snapshot
        reg.register(
            {
                "name": "form_autofill_wizard",
                "kind": "skill",
                "description": "Autofill complex checkout wizard steps via browser action.",
                "requires": ["browser_act"],
            }
        )
        engine = ToolDiscoveryEngine(reg, cache_size=64)

        res = engine.discover("Autofill complex checkout wizard steps", min_k=1, max_k=2, include_prereqs=True)
        returned_names = [t["name"] for t in res["tools"]]
        self.assertIn("form_autofill_wizard", returned_names)
        self.assertIn("browser_snapshot", res["prereq_added"])
        self.assertIn("browser_act", res["prereq_added"])
        # Topological order: browser_snapshot precedes browser_act
        self.assertLess(res["prereq_added"].index("browser_snapshot"), res["prereq_added"].index("browser_act"))
        self.assertFalse(res["cache_hit"])
        self.assertGreater(res["bor_opt_bits"], 0.0)

        # Self-edge browser_vault should not duplicate browser_vault
        vault_res = engine.discover("vault_id=v-123 fill password totp", min_k=1, max_k=2, include_prereqs=True)
        vault_names = [t["name"] for t in vault_res["tools"]]
        self.assertEqual(vault_names.count("browser_vault"), 1)
        self.assertNotIn("browser_vault", vault_res["prereq_added"])

        # No leaked internal intent_queries in returned specs
        for spec in res["tools"]:
            self.assertEqual(set(spec.keys()), {"name", "description", "inputSchema"})
            self.assertNotIn("intent_queries", spec)

        # Cache hit on repeat query
        res_hit = engine.discover("Autofill complex checkout wizard steps", min_k=1, max_k=2, include_prereqs=True)
        self.assertTrue(res_hit["cache_hit"])

        # 64-entry LRU eviction test
        for idx in range(65):
            r = engine.discover(f"unique discovery probe number {idx}", min_k=1, max_k=2)
            self.assertFalse(r["cache_hit"])
        # Query 0 was evicted after 65 inserts; query 64 remains cached
        self.assertFalse(engine.discover("unique discovery probe number 0", min_k=1, max_k=2)["cache_hit"])
        self.assertTrue(engine.discover("unique discovery probe number 64", min_k=1, max_k=2)["cache_hit"])

        # Registry mutation invalidates cache automatically
        reg.register({"name": "new_dummy_tool", "kind": "mcp_tool", "description": "Temporary probe tool."})
        self.assertFalse(engine.discover("unique discovery probe number 64", min_k=1, max_k=2)["cache_hit"])

        # Empty registry, include_prereqs=False, and cyclic prerequisite DAG safety
        empty_res = ToolDiscoveryEngine().discover("anything")
        self.assertEqual(empty_res["selected_k"], 0)
        self.assertEqual(empty_res["tools"], [])
        self.assertEqual(empty_res["bor_opt_bits"], 0.0)

        no_prereq_res = engine.discover("Autofill complex checkout wizard steps", min_k=1, max_k=2, include_prereqs=False)
        self.assertEqual(no_prereq_res["prereq_added"], [])

        cyc_reg = CapabilityRegistry([
            {"name": "cyc_alpha", "kind": "skill", "description": "Unique cyclic alpha workflow", "requires": ["cyc_beta"]},
            {"name": "cyc_beta", "kind": "skill", "description": "Secondary cyclic beta helper", "requires": ["cyc_alpha"]},
        ])
        cyc_res = ToolDiscoveryEngine(cyc_reg).discover("Unique cyclic alpha workflow", min_k=1, max_k=1, include_prereqs=True)
        self.assertEqual(cyc_res["prereq_added"], ["cyc_beta"])

        # Concurrent discovery + registry usage recording must remain thread-safe
        import threading as _threading

        conc_errs: list[Exception] = []

        def _worker(tid: int) -> None:
            try:
                for step in range(20):
                    r_conc = engine.discover(f"conc query {step} tid {tid}", min_k=1, max_k=3)
                    self.assertTrue(r_conc["tools"])
                    reg.record_usage(r_conc["tools"][0]["name"], success=True)
            except Exception as exc:  # noqa: BLE001
                conc_errs.append(exc)

        workers = [_threading.Thread(target=_worker, args=(i,)) for i in range(6)]
        for w in workers:
            w.start()
        for w in workers:
            w.join()
        self.assertEqual(conc_errs, [])

        # ReDoS pattern is skipped cleanly during extract_entity_rules
        bad_rules = extract_entity_rules([{
            "name": "evil_redos_tool",
            "inputSchema": {"type": "object", "properties": {"x": {"type": "string", "pattern": r"^([a-z]+)+$"}}},
        }])
        self.assertFalse(any(r.rule_id.startswith("schema_pat_evil_redos") for r in bad_rules))

    def test_arch_ratchet_and_file_hygiene(self) -> None:
        mod_path = FORGE_ROOT / "forge" / "tool_discovery.py"
        test_path = Path(__file__).resolve()
        mod_src = mod_path.read_text(encoding="utf-8")
        test_src = test_path.read_text(encoding="utf-8")
        self.assertLess(len(mod_src.splitlines()), 650)
        for ch in ("\u2013", "\u2014", "\u2015"):
            self.assertNotIn(ch, mod_src)
            self.assertNotIn(ch, test_src)

        rep = run_architecture_ratchet(FORGE_ROOT)
        self.assertTrue(rep["ok"], f"Arch ratchet failed: {rep}")
        self.assertEqual(rep["non_stdlib_imports"], [])
        self.assertEqual(rep["unreachable_files"], [])
        self.assertEqual(rep["unreferenced_exports"], [])


if __name__ == "__main__":
    unittest.main()
