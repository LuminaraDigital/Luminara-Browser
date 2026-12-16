"""Unit and integration tests for Phase 5A Swarm Research, BRIDGE, Typed Decisions, Websets & PXP."""

from __future__ import annotations

from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

FORGE_ROOT = Path(__file__).resolve().parent.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.luminara_crypto import EphemeralSessionSigner
from forge.protocol_security import ContextDesensitizer
from forge.search_rank import sanitize_research_result, sign_citation_envelope, verify_citation_envelope
from forge.swarm_research import (
    SwarmResearchEngine,
    build_local_webset,
    evaluate_typed_decisions,
    verify_claim_bridge,
)


def _sample_search(query: str, max_results: int = 5) -> list[dict[str, object]]:
    q = query.lower()
    if "impossible_dead_branch" in q or "limitations" in q:
        return []
    if "technical specification" in q or "documentation" in q:
        return [
            {
                "url": "https://docs.python.org/3/library/concurrent.futures.html",
                "title": "concurrent.futures specification",
                "text": "ThreadPoolExecutor uses a bounded worker pool for concurrent execution. Python 3.11 supports cancel_futures on shutdown.",
            }
        ]
    return [
        {
            "url": "https://arxiv.org/abs/2501.00001",
            "title": "Swarm Research Architecture",
            "text": (
                "Swarm research decomposes complex queries into DAG sub-queries across bounded workers. "
                "Pooled highlights verify claims with signed citations and deterministic fallback. "
                "Contact ops@example.com or Bearer sk-proj-1234567890abcdefghijklmnop should be redacted."
            ),
        },
        {
            "url": "https://github.com/luminara/forge",
            "title": "Forge Reference",
            "text": "Name: LuminaraForge | License: MIT | Version: 3.2.1. Supports parallel, sequential, and backtracking hops.",
        },
    ][:max_results]


class TestSwarmResearch(unittest.TestCase):
    def setUp(self) -> None:
        self.signer = EphemeralSessionSigner(b"0123456789abcdef0123456789abcdef")
        self.desensitizer = ContextDesensitizer()

    def test_file_constraints_and_clean_room_compliance(self) -> None:
        src_path = FORGE_ROOT / "forge" / "swarm_research.py"
        text = src_path.read_text(encoding="utf-8")
        self.assertLess(len(text.splitlines()), 630)
        for dash in ("\u2013", "\u2014", "\u2015"):
            self.assertNotIn(dash, text)

    def test_citation_signature_with_card_like_digits_survives_redaction(self) -> None:
        env = sign_citation_envelope("https://example.com", "a" * 64, 1799999000028, "test", 0.5, [], self.signer)
        private = sign_citation_envelope("https://example.com/ops@example.com", "a" * 64, 12, "test", 0.5, [], self.signer)
        result = {"citations": [{"citation_envelope": env}, {"citation_envelope": private}],
                  "highlights": [{"citation_envelope": env}], "text": "ops@example.com 4111111111111111"}
        clean = sanitize_research_result(result, self.desensitizer, self.signer)
        for group in ("citations", "highlights"):
            self.assertEqual(clean[group][0]["citation_envelope"], env)
        self.assertIsNone(clean["citations"][1]["citation_envelope"])
        self.assertNotIn("ops@example.com", str(clean))
        self.assertNotIn("4111111111111111", str(clean))

    def test_dag_strategies_parallel_sequential_backtracking_and_tts_budgets(self) -> None:
        engine = SwarmResearchEngine(search_fn=_sample_search, signer=self.signer, desensitizer=self.desensitizer)

        # 1. Parallel DAG with quality preset and worker hard cap (max_workers=16 -> capped at 4)
        res_par = engine.research(
            "swarm research architecture",
            mode="quality",
            strategy="parallel",
            max_workers=16,
            max_depth=2,
            max_steps=6,
        )
        self.assertTrue(res_par["ok"])
        self.assertEqual(res_par["status"], "COMPLETED")
        self.assertEqual(res_par["synthesis_mode"], "extractive_fallback")
        self.assertLessEqual(res_par["budget"]["max_workers"], 4)
        self.assertEqual(res_par["budget"]["max_workers"], 4)
        self.assertGreaterEqual(len(res_par["dag_nodes"]), 2)
        self.assertGreaterEqual(len(res_par["citations"]), 1)
        for cit in res_par["citations"]:
            env = cit["citation_envelope"]
            self.assertIsNotNone(env)
            self.assertEqual(env["signature_scheme"], "LUM-SIG-V2")
            self.assertTrue(verify_citation_envelope(env, self.signer)["valid"])
        # Desensitizer scrubbed email & bearer token
        self.assertNotIn("ops@example.com", res_par["synthesis"])
        self.assertNotIn("sk-proj-1234567890abcdefghijklmnop", res_par["synthesis"])

        # 2. Speed preset defaults (max_workers=2, max_depth=1, max_tokens=2000, max_wall_sec=6.0)
        res_spd = engine.research("swarm research", mode="speed", strategy="auto")
        self.assertEqual(res_spd["budget"]["max_workers"], 2)
        self.assertEqual(res_spd["budget"]["max_depth"], 1)
        self.assertEqual(res_spd["budget"]["max_tokens"], 2000)
        self.assertEqual(res_spd["budget"]["max_wall_sec"], 6.0)
        self.assertTrue(all(n["depth"] == 0 for n in res_spd["dag_nodes"]))

        # 3. Sequential multi-hop refinement across depth levels
        seen_queries: list[str] = []

        def _seq_search(query: str) -> list[dict[str, object]]:
            seen_queries.append(query)
            if len(seen_queries) == 1:
                return [{"url": "https://arxiv.org/abs/1", "title": "Hop1", "text": "Quantum routing uses photonic waveguides and lattice couplers."}]
            return [{"url": "https://nist.gov/q1", "title": "Hop2", "text": "Photonic waveguides lattice couplers achieve 99% fidelity in quantum routing."}]

        res_seq = SwarmResearchEngine(search_fn=_seq_search, signer=self.signer).research(
            "quantum routing", mode="balanced", strategy="sequential", max_depth=2
        )
        self.assertEqual(len(res_seq["dag_nodes"]), 2)
        self.assertEqual([n["depth"] for n in res_seq["dag_nodes"]], [0, 1])
        self.assertNotEqual(seen_queries[0], seen_queries[1])

        # 4. Backtracking branch pruning when top_score < min_branch_score or 0 kept highlights
        def _bt_search(query: str) -> list[dict[str, object]]:
            if "documentation" in query.lower() or "limitations" in query.lower() or "technical" in query.lower():
                return [{"url": "https://example.com/weak", "title": "Offtopic", "text": "Cooking recipes for sourdough bread."}]
            return [{"url": "https://arxiv.org/abs/99", "title": "Target", "text": "Backtracking recovers pruned branches using core topic terms."}]

        res_bt = SwarmResearchEngine(search_fn=_bt_search).research(
            "backtracking pruned branches", mode="balanced", strategy="backtracking", max_depth=2, min_branch_score=0.35
        )
        self.assertGreaterEqual(len(res_bt["pruned_branches"]), 1)
        self.assertEqual(res_bt["pruned_branches"][0]["status"], "PRUNED")
        self.assertGreaterEqual(len(res_bt["highlights"]), 1)

    def test_wall_clock_non_blocking_timeout(self) -> None:
        release_event = threading.Event()

        def _stalled_search(query: str) -> list[dict[str, object]]:
            if "technical" in query.lower() or "limitations" in query.lower():
                release_event.wait(timeout=4.0)
                return []
            return [{"url": "https://arxiv.org/abs/2", "title": "Fast", "text": "Fast worker returned grounded timeout test evidence."}]

        t0 = time.monotonic()
        res = SwarmResearchEngine(search_fn=_stalled_search).research(
            "timeout test evidence", mode="balanced", strategy="parallel", max_workers=3, max_depth=1, max_wall_sec=0.25
        )
        elapsed = time.monotonic() - t0
        release_event.set()
        self.assertLess(elapsed, 1.2)
        self.assertEqual(res["status"], "COMPLETED_TIMEOUT_PARTIAL")
        self.assertTrue(res["budget"]["timed_out"])
        self.assertTrue(any(n["status"] == "TIMEOUT" for n in res["dag_nodes"]))

    def test_synthesis_injectable_llm_mcp_sampling_and_mocked_ollama(self) -> None:
        # 1. Injectable llm_fn receives fenced untrusted evidence
        captured: dict[str, str] = {}

        def _fake_llm(system_prompt: str, user_prompt: str) -> str:
            captured["sys"] = system_prompt
            captured["usr"] = user_prompt
            return "Synthesized via local SLM [1] with email secret ops@example.com."

        res_llm = SwarmResearchEngine(search_fn=_sample_search, llm_fn=_fake_llm).research(
            "swarm research architecture ops@example.com", mode="speed"
        )
        self.assertEqual(res_llm["synthesis_mode"], "injectable_llm")
        self.assertTrue(captured["usr"].startswith("Topic: "))
        self.assertNotIn("FENCE_BREAKOUT", captured["usr"])
        self.assertNotIn("ops@example.com", captured["usr"])
        self.assertIn("LUMINARA_UNTRUSTED_PAGE", captured["usr"])
        self.assertIn("[REDACTED:EMAIL]", res_llm["synthesis"])

        # 2. MCP sampling/createMessage callback
        sampling_calls: list[dict[str, object]] = []

        def _fake_sampling(payload: dict[str, object]) -> dict[str, object]:
            sampling_calls.append(payload)
            return {"role": "assistant", "content": {"type": "text", "text": "Synthesized via MCP sampling [1]."}, "stopReason": "endTurn"}

        res_samp = SwarmResearchEngine(search_fn=_sample_search, sampling_fn=_fake_sampling).research(
            "swarm research architecture", mode="speed"
        )
        self.assertEqual(res_samp["synthesis_mode"], "mcp_sampling")
        self.assertEqual(len(sampling_calls), 1)
        self.assertIn("messages", sampling_calls[0])
        self.assertIn("MCP sampling", res_samp["synthesis"])

        # 3. Runtime configured Ollama via call_llm_completion
        fake_rt = SimpleNamespace(
            signer=self.signer,
            desensitizer=self.desensitizer,
            team_hub=SimpleNamespace(
                llm_config=SimpleNamespace(
                    get_runtime_config=lambda: {
                        "provider": "ollama",
                        "model": "llama3.2",
                        "base_url": "http://127.0.0.1:11434",
                        "api_key": "",
                        "configured": True,
                    }
                )
            ),
        )
        with patch("forge.swarm_research.call_llm_completion", return_value="Ollama local synthesis [1].") as mock_llm:
            res_ol = SwarmResearchEngine(runtime=fake_rt, search_fn=_sample_search).research(
                "swarm research architecture", mode="speed"
            )
            self.assertTrue(mock_llm.called)
            self.assertEqual(res_ol["synthesis_mode"], "local_llm")
            self.assertIn("Ollama local synthesis", res_ol["synthesis"])

    def test_bridge_fact_conflict_verifier_all_verdicts(self) -> None:
        # 1. SUPPORTED
        sup_docs = [
            {"url": "https://arxiv.org/abs/10", "title": "Rust Memory", "text": "Rust provides memory safety without garbage collection at compile time."},
            {"url": "https://github.com/rust-lang/rust", "title": "Rust Repo", "text": "Rust guarantees memory safety without a garbage collector."},
        ]
        res_sup = verify_claim_bridge("Rust provides memory safety without garbage collection", sup_docs, signer=self.signer)
        self.assertEqual(res_sup["verdict"], "SUPPORTED")
        self.assertGreater(res_sup["confidence"], 0.4)
        self.assertGreaterEqual(len(res_sup["supporting_citations"]), 1)
        self.assertEqual(res_sup["contradicting_citations"], [])

        # 2. REFUTED (explicit negation + numeric mismatch)
        ref_neg_docs = [
            {"url": "https://docs.python.org/3/whatsnew/3.11.html", "title": "Python 3.11", "text": "Python 3.11 did not remove list comprehensions; list comprehensions remain supported."},
        ]
        res_ref1 = verify_claim_bridge("Python 3.11 removed list comprehensions", ref_neg_docs)
        # Note: 'removed' vs 'did not remove' -> negation conflict
        self.assertEqual(res_ref1["verdict"], "REFUTED")
        self.assertGreaterEqual(len(res_ref1["contradicting_citations"]), 1)

        ref_num_docs = [
            {"url": "https://nist.gov/bench", "title": "Benchmark", "text": "Measured tail latency is 250 ms under load."},
        ]
        res_ref2 = verify_claim_bridge("Measured tail latency is 10 ms under load", ref_num_docs)
        self.assertEqual(res_ref2["verdict"], "REFUTED")
        self.assertEqual(res_ref2["contradicting_citations"][0]["reason"], "numeric_mismatch")

        # 3. CONFLICTING
        conf_docs = [
            {"url": "https://arxiv.org/abs/20", "title": "Study A", "text": "Model Alpha supports deterministic streaming with 95% accuracy."},
            {"url": "https://github.com/eval/audit", "title": "Study B", "text": "Model Alpha does not support deterministic streaming and achieved 62% accuracy."},
        ]
        res_conf = verify_claim_bridge("Model Alpha supports deterministic streaming", conf_docs)
        self.assertEqual(res_conf["verdict"], "CONFLICTING")
        self.assertGreaterEqual(len(res_conf["supporting_citations"]), 1)
        self.assertGreaterEqual(len(res_conf["contradicting_citations"]), 1)

        # 4. INSUFFICIENT (empty + typosquat domain < 0.40 trust)
        self.assertEqual(verify_claim_bridge("Some claim", [])["verdict"], "INSUFFICIENT")
        typo_docs = [{"url": "https://githuh.com/fake", "title": "Fake", "text": "Model Alpha supports deterministic streaming."}]
        res_ins = verify_claim_bridge("Model Alpha supports deterministic streaming", typo_docs)
        self.assertEqual(res_ins["verdict"], "INSUFFICIENT")
        self.assertGreaterEqual(res_ins["filtered_low_trust_count"], 1)

    def test_evaluate_typed_decisions_noul_choice_score(self) -> None:
        highlights = [
            {
                "url": "https://docs.python.org/3/",
                "domain": "docs.python.org",
                "trust_tier": 5,
                "trust_score": 0.98,
                "score": 0.92,
                "ui_view": {"highlight_text": "WebGPU compute shaders are supported, stable, fast, and production ready. Recommended backend is Vulkan."},
            },
            {
                "url": "https://arxiv.org/abs/33",
                "domain": "arxiv.org",
                "trust_tier": 5,
                "trust_score": 0.98,
                "score": 0.85,
                "ui_view": {"highlight_text": "Vulkan backend achieved high reliability and score: 9/10 across benchmarks; avoid OpenGL."},
            },
            {
                "url": "https://github.com/org/legacy",
                "domain": "github.com",
                "trust_tier": 4,
                "trust_score": 0.86,
                "score": 0.80,
                "ui_view": {"highlight_text": "Legacy mode is deprecated and not supported in release builds."},
            },
        ]
        spec = {
            "webgpu_ready": {"type": "noul", "question": "Are WebGPU compute shaders supported and production ready?"},
            "legacy_supported": {"type": "noul", "question": "Is legacy mode supported in release builds?"},
            "unknown_topic": {"type": "noul", "question": "Does it cook espresso automatically?"},
            "backend": {"type": "choice", "options": ["Vulkan", "OpenGL", "DirectX9"], "question": "Which backend is recommended?"},
            "unsupported_choice": {"type": "choice", "options": ["Fortran", "COBOL"], "question": "Which mainframe language is used?"},
            "maturity": {"type": "score", "min": 0, "max": 10, "question": "WebGPU compute maturity rating"},
        }
        out = evaluate_typed_decisions(spec, highlights)
        self.assertIs(out["webgpu_ready"]["value"], True)
        self.assertGreaterEqual(len(out["webgpu_ready"]["citations"]), 1)
        self.assertIs(out["legacy_supported"]["value"], False)
        self.assertIsNone(out["unknown_topic"]["value"])
        self.assertEqual(out["backend"]["value"], "Vulkan")
        self.assertIsNone(out["unsupported_choice"]["value"])
        self.assertIsInstance(out["maturity"]["value"], float)
        self.assertGreaterEqual(out["maturity"]["value"], 5.0)
        self.assertLessEqual(out["maturity"]["value"], 10.0)
        self.assertIsNone(evaluate_typed_decisions({"missing": {"type": "score", "min": 1, "max": 5}}, [])["missing"]["value"])
        none_b = evaluate_typed_decisions({"none_bounds": {"type": "score", "min": None, "max": None}}, highlights)["none_bounds"]
        self.assertEqual((none_b["min"], none_b["max"]), (0.0, 10.0))

    def test_build_local_webset_dedup_and_per_cell_provenance(self) -> None:
        docs = [
            {
                "url": "https://example.com/post",
                "title": "LuminaraForge overview",
                "text": "Name: LuminaraForge\nLicense: MIT\nSummary: Browser automation engine.",
            },
            {
                "url": "https://github.com/luminara/forge",
                "title": "LuminaraForge GitHub",
                "text": "Name: LuminaraForge\nVersion: 3.2.1\nDate: 2026-04-01",
            },
            {
                "url": "https://docs.python.org/tools",
                "title": "Tool Directory",
                "text": "- Name: AlphaTool | License: Apache-2.0 | Version: 1.0.4\n- Name: BetaTool | License: BSD-3-Clause | Version: 2.1.0",
            },
        ]
        ws = build_local_webset("browser tools", ["name", "license", "version", "date"], docs, signer=self.signer)
        self.assertEqual(ws["row_count"], 3)
        self.assertEqual(ws["deduplicated_count"], 1)
        rows_by_key = {r["entity_key"]: r for r in ws["rows"]}
        lum = rows_by_key["luminaraforge"]
        # Merged cells retain exact per-cell source provenance
        self.assertEqual(lum["cells"]["license"]["value"], "MIT")
        self.assertEqual(lum["cells"]["license"]["provenance"]["url"], "https://example.com/post")
        self.assertEqual(lum["cells"]["license"]["provenance"]["trust_tier"], 3)
        self.assertEqual(lum["cells"]["version"]["value"], "3.2.1")
        self.assertEqual(lum["cells"]["version"]["provenance"]["url"], "https://github.com/luminara/forge")
        self.assertEqual(lum["cells"]["version"]["provenance"]["trust_tier"], 4)
        env = lum["cells"]["version"]["provenance"]["citation_envelope"]
        self.assertTrue(verify_citation_envelope(env, self.signer)["valid"])

    def test_pxp_steering_transitions_ratify_refute_revise_reject(self) -> None:
        engine = SwarmResearchEngine(search_fn=_sample_search, signer=self.signer)

        # 1. REJECT halts cleanly before executing workers
        res_rej = engine.research("swarm research", pxp_action="REJECT")
        self.assertFalse(res_rej["ok"])
        self.assertEqual(res_rej["status"], "PAUSED_PXP_REJECTED")
        self.assertEqual(res_rej["dag_nodes"], [])
        self.assertEqual(res_rej["pxp_history"][0]["action"], "REJECT")

        # 2. REVISE updates sub-queries
        res_rev = engine.research(
            "swarm research",
            mode="speed",
            pxp_action="REVISE",
            revised_queries=["concurrent.futures technical specification"],
        )
        self.assertTrue(res_rev["ok"])
        self.assertEqual(res_rev["pxp_history"][0]["action"], "REVISE")
        self.assertEqual(res_rev["dag_nodes"][0]["query"], "concurrent.futures technical specification")

        # 3. REFUTE prunes first branch and keeps remaining
        res_ref = engine.research("swarm research", mode="balanced", strategy="parallel", pxp_action="REFUTE")
        self.assertTrue(res_ref["ok"])
        self.assertEqual(res_ref["pxp_history"][0]["action"], "REFUTE")
        self.assertTrue(any(b["status"] == "PRUNED_PXP_REFUTED" for b in res_ref["pruned_branches"]))

        # 4. RATIFY callback across plan and depth_hop
        phases: list[str] = []

        def _ratify_cb(ckpt: dict[str, object]) -> str:
            phases.append(str(ckpt["phase"]))
            return "RATIFY"

        res_rat = engine.research("swarm research architecture", mode="balanced", max_depth=2, pxp_callback=_ratify_cb)
        self.assertTrue(res_rat["ok"])
        self.assertIn("plan", phases)
        self.assertEqual(res_rat["pxp_history"][0]["action"], "RATIFY")


if __name__ == "__main__":
    unittest.main()
