"""Unit tests for Phase 7 Frontier Eval Harness and deterministic No-Em-Dash CI Guard."""

from __future__ import annotations

import ast
from decimal import Decimal
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

FORGE_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = FORGE_ROOT.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.arch_ratchet import STDLIB_MODULE_NAMES, run_architecture_ratchet
from forge.frontier_eval import render_frontier_eval_markdown, run_frontier_eval_suite

_BANNED_DASHES = ("\u2013", "\u2014", "\u2015")
_V5_FORGE_MODULES = (
    "cli.py",
    "agent_server.py",
    "mcp_specs.py",
    "http_base.py",
    "cdp_client.py",
    "protocol_security.py",
    "webmcp.py",
    "agents_json.py",
    "tool_discovery.py",
    "mcp_gateway.py",
    "plugin_validator.py",
    "agent_tools_v5.py",
    "search_discovery.py",
    "rl_router.py",
    "search_fetch.py",
    "search_rank.py",
    "cognitive_memory.py",
    "wap_replay.py",
    "swarm_research.py",
    "compat_api.py",
    "frontier_eval.py",
)
_V5_TESTS = (
    "test_protocol_security.py",
    "test_webmcp_v2.py",
    "test_agents_json.py",
    "test_tool_discovery_bor.py",
    "test_mcp_gateway.py",
    "test_plugin_schemas.py",
    "test_rl_router.py",
    "test_search_pipeline.py",
    "test_cognitive_memory.py",
    "test_wap_replay.py",
    "test_swarm_research.py",
    "test_compat_api.py",
    "test_frontier_eval.py",
)


class TestFrontierEvalHarness(unittest.TestCase):
    def test_metrics_decimal_billing_temporal_cutoff_and_judge_symmetry(self) -> None:
        env_clean = {k: v for k, v in os.environ.items() if k not in ("EXA_API_KEY", "TAVILY_API_KEY", "FIRECRAWL_API_KEY")}
        with patch.dict(os.environ, env_clean, clear=True), tempfile.TemporaryDirectory() as tmp:
            jpath = Path(tmp) / "eval_frontier.json"
            mpath = Path(tmp) / "eval_frontier.md"
            rep = run_frontier_eval_suite(FORGE_ROOT, out_json=jpath, out_md=mpath, include_live_third_party=True)

            self.assertTrue(rep["ok"])
            disc = rep["tool_discovery"]
            self.assertGreater(disc["avg_bor_bits"], 0.0)
            self.assertGreaterEqual(disc["hit_at_3"], 0.8)
            self.assertGreater(disc["mrr"], 0.7)
            self.assertGreaterEqual(disc["fc_at_10"], 0.9)
            self.assertGreater(disc["tool_context_reduction_pct"], 50.0)

            pc = rep["prompt_cache"]
            self.assertGreater(pc["adaptive_cache_hit_rate"], 0.8)
            self.assertLess(pc["mutating_prefix_cache_hit_rate"], pc["adaptive_cache_hit_rate"])
            self.assertLess(Decimal(pc["adaptive_cost_usd"]), Decimal(pc["full_34_tool_cost_usd"]))
            self.assertLess(Decimal(pc["adaptive_cost_usd"]), Decimal(pc["mutating_prefix_cost_usd"]))
            self.assertGreater(pc["savings_vs_full_pct"], 10.0)

            sb = rep["search_and_bridge"]
            self.assertIn(sb["rl_chosen_arxiv_tier"], ("T0a", "T0b", "T0c", "T1"))
            self.assertLess(sb["visit_search_ratio"], 1.0)
            self.assertGreaterEqual(sb["logical_coherence"], 0.99)
            self.assertGreater(sb["evidence_utilization"], 0.0)
            self.assertGreater(sb["kpr"], 0.5)
            self.assertGreater(sb["kpc"], 0.5)

            tc = rep["temporal_cutoff"]
            self.assertTrue(tc["temporal_cutoff_ok"])
            self.assertFalse(tc["future_leakage_detected"])
            self.assertFalse(tc["stale_leakage_detected"])

            judge = rep["position_swapped_judge"]
            self.assertTrue(judge["position_swap_consistent"])
            self.assertEqual(judge["forward"]["winner"], "Luminara_OS_v5")
            self.assertEqual(judge["swapped"]["winner"], "Luminara_OS_v5")

            # Honest skipped status when third-party keys are absent
            tps = rep["third_party_adapters"]
            self.assertEqual(len(tps), 3)
            self.assertTrue(all(p["status"] == "skipped_missing_api_key" for p in tps))

            self.assertTrue(jpath.is_file())
            self.assertTrue(mpath.is_file())
            md_txt = mpath.read_text(encoding="utf-8")
            self.assertIn("Luminara OS v5 Frontier Evaluation Report", md_txt)
            self.assertEqual(md_txt, render_frontier_eval_markdown(rep))

    def test_third_party_offline_flag_when_keys_present(self) -> None:
        with patch.dict(os.environ, {"EXA_API_KEY": "dummy-exa", "TAVILY_API_KEY": "dummy-tavily", "FIRECRAWL_API_KEY": "dummy-fc"}, clear=False):
            rep = run_frontier_eval_suite(FORGE_ROOT, include_live_third_party=False)
            by_name = {p["provider"]: p for p in rep["third_party_adapters"]}
            self.assertEqual(by_name["exa"]["status"], "skipped_offline_mode")
            self.assertEqual(by_name["tavily"]["status"], "skipped_offline_mode")
            self.assertEqual(by_name["firecrawl"]["status"], "skipped_offline_mode")

    def test_cli_eval_frontier_subcommand(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_json = Path(tmp) / "cli_frontier.json"
            out_md = Path(tmp) / "cli_frontier.md"
            proc = subprocess.run(
                [
                    sys.executable,
                    "-W",
                    "error",
                    "-m",
                    "forge",
                    "eval-frontier",
                    "--offline",
                    "--out-json",
                    str(out_json),
                    "--out-md",
                    str(out_md),
                ],
                cwd=str(FORGE_ROOT),
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            parsed = json.loads(proc.stdout)
            self.assertTrue(parsed["ok"])
            self.assertTrue(out_json.is_file())
            self.assertTrue(out_md.is_file())

    def test_no_em_dash_ci_guard_and_architecture_clean_room(self) -> None:
        scan_paths: list[Path] = []
        for mod in _V5_FORGE_MODULES:
            scan_paths.append(FORGE_ROOT / "forge" / mod)
        for tf in _V5_TESTS:
            scan_paths.append(FORGE_ROOT / "tests" / tf)
        for rel in (
            "README.md",
            "CHANGELOG.md",
            "docs/architecture-100x.md",
            ".mcp.json",
            "gemini-extension.json",
            "server.json",
            "wrangler.toml",
            "cloudflare/tests/edge_gateway.test.mjs",
        ):
            p = REPO_ROOT / rel
            if p.exists():
                scan_paths.append(p)
        for sub_dir in ("cloudflare/src", "plugins", ".claude-plugin", "docs/rea-search"):
            root_d = REPO_ROOT / sub_dir
            if root_d.is_dir():
                for f in sorted(root_d.rglob("*")):
                    if f.is_file() and f.suffix.lower() in (".py", ".js", ".mjs", ".json", ".yaml", ".yml", ".md", ".toml"):
                        scan_paths.append(f)

        offenders: list[str] = []
        for p in scan_paths:
            txt = p.read_text(encoding="utf-8", errors="replace")
            for dash in _BANNED_DASHES:
                if dash in txt:
                    offenders.append(f"{p.relative_to(REPO_ROOT)} ({repr(dash)})")
        self.assertEqual(offenders, [], f"Disallowed Unicode dashes found: {offenders}")

        # PLAN.md v5 section (header, gate table, checklist, rollback) must have zero banned dashes
        plan_v5 = (REPO_ROOT / "PLAN.md").read_text(encoding="utf-8").split("\n# Historical Release Plan", 1)[0]
        plan_lines = plan_v5.splitlines()
        for idx, ln in enumerate(plan_lines, 1):
            for dash in _BANNED_DASHES:
                self.assertNotIn(dash, ln, f"Disallowed Unicode dash on PLAN.md:{idx}")

        # Clean-room & line limits for frontier_eval.py
        fe_path = FORGE_ROOT / "forge" / "frontier_eval.py"
        fe_src = fe_path.read_text(encoding="utf-8")
        self.assertLess(len(fe_src.splitlines()), 580)
        tree = ast.parse(fe_src, filename=str(fe_path))
        known = {p.stem for p in (FORGE_ROOT / "forge").glob("*.py")}
        ext = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                ext.update(a.name.split(".")[0] for a in node.names)
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                ext.add(node.module.split(".")[0])
        self.assertEqual(ext - STDLIB_MODULE_NAMES - known, set())

        forbidden_words = (
            "herm" + "es", "no" + "us", "open" + "claw", "browser" + "base",
            "camo" + "fox", "browser" + "pilot", "com" + "et",
        )
        forbidden_re = re.compile(r"\b(" + "|".join(forbidden_words) + r")\b", re.IGNORECASE)
        skill_md = REPO_ROOT / "plugins" / "luminara-search" / "skills" / "luminara-search" / "SKILL.md"
        for p in (fe_path, Path(__file__), REPO_ROOT / "README.md", REPO_ROOT / "CHANGELOG.md", skill_md):
            self.assertIsNone(forbidden_re.search(p.read_text(encoding="utf-8")), f"Forbidden brand word in {p}")

        ratchet = run_architecture_ratchet(FORGE_ROOT)
        self.assertTrue(ratchet["ok"])
        self.assertEqual(ratchet["unreachable_files"], [])
        self.assertEqual(ratchet["non_stdlib_imports"], [])


if __name__ == "__main__":
    unittest.main()
