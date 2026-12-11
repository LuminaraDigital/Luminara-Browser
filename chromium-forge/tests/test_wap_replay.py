"""Unit tests for Phase 4B WAP Semantic Fallback & CAS Replay Engine (`forge/wap_replay.py`)."""

from __future__ import annotations

from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest

FORGE_ROOT = Path(__file__).resolve().parent.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.wap_replay import WAPReplayEngine, compile_teach_trace, resolve_wap_step


class TestWAPCompileAndResolve(unittest.TestCase):
    def test_compile_teach_trace_normalizes_origin_and_steps(self) -> None:
        pb = compile_teach_trace(
            "  Checkout Flow  ",
            "HTTPS://Shop.Example.COM:443/cart?item=1#summary",
            [
                {
                    "action": "fill",
                    "css": "#coupon-input",
                    "xpath": "//input[@id='coupon-input']",
                    "value": "{{coupon_code}}",
                    "role": "textbox",
                    "ariaLabel": "Promo Code",
                    "tagName": "INPUT",
                    "placeholder": "Enter promo code",
                    "label": "Discount",
                },
                {
                    "type": "CLICK",
                    "selector": "button.checkout-primary",
                    "semantic": {
                        "role": "button",
                        "aria_label": "Complete Purchase",
                        "visible_text": "Buy Now",
                        "tag": "button",
                    },
                },
            ],
            playbook_id="pb-checkout",
        )
        self.assertEqual(pb["playbook_id"], "pb-checkout")
        self.assertEqual(pb["name"], "Checkout Flow")
        self.assertEqual(pb["origin"], "https://shop.example.com")
        self.assertEqual(pb["revision"], 1)
        self.assertEqual(pb["step_count"], 2)

        step0, step1 = pb["steps"]
        self.assertEqual(step0["step_index"], 0)
        self.assertEqual(step0["action"], "fill")
        self.assertEqual(step0["selector"], "#coupon-input")
        self.assertEqual(step0["xpath"], "//input[@id='coupon-input']")
        self.assertEqual(step0["origin"], "https://shop.example.com")
        self.assertEqual(step0["value_template"], "{{coupon_code}}")
        self.assertEqual(
            step0["semantic"],
            {
                "role": "textbox",
                "aria_label": "Promo Code",
                "visible_text": "",
                "tag": "input",
                "placeholder": "Enter promo code",
                "nearby_label": "Discount",
            },
        )
        self.assertEqual(step1["step_index"], 1)
        self.assertEqual(step1["action"], "click")
        self.assertEqual(step1["semantic"]["visible_text"], "Buy Now")

        localhost_pb = compile_teach_trace(
            "Local Admin",
            "http://localhost:8080/admin",
            [{"action": "click", "selector": "#ok"}],
        )
        self.assertEqual(localhost_pb["origin"], "http://localhost:8080")
        self.assertTrue(localhost_pb["playbook_id"].startswith("wap-"))

    def test_compile_teach_trace_rejects_invalid_inputs(self) -> None:
        valid_steps = [{"action": "click", "selector": "#go"}]
        for bad_origin in (
            "",
            "javascript:alert(1)",
            "ftp://files.example.com",
            "https://user:pass@example.com",
            "not-a-url",
        ):
            with self.assertRaises(ValueError):
                compile_teach_trace("Bad", bad_origin, valid_steps)

        with self.assertRaises(ValueError):
            compile_teach_trace("   ", "https://example.com", valid_steps)
        with self.assertRaises(ValueError):
            compile_teach_trace("Empty", "https://example.com", [])
        with self.assertRaises(ValueError):
            compile_teach_trace(
                "CrossOriginStep",
                "https://app.example.com",
                [{"action": "click", "selector": "#btn", "origin": "https://evil.example.com"}],
            )

    def test_resolve_origin_mismatch_is_fail_closed_first(self) -> None:
        pb = compile_teach_trace(
            "Login",
            "https://app.example.com",
            [{"action": "click", "selector": "#login-btn", "role": "button", "visible_text": "Sign In"}],
        )
        step = pb["steps"][0]
        exact_dom = [
            {"ref": "e1", "selector": "#login-btn", "role": "button", "visible_text": "Sign In", "tag": "button"}
        ]

        for bad_origin in (
            "https://evil.example.com",
            "http://app.example.com",
            "https://app.example.com:8443",
            "javascript:alert(1)",
            "",
        ):
            res = resolve_wap_step(step, exact_dom, bad_origin)
            self.assertFalse(res["matched"])
            self.assertEqual(res["match_mode"], "blocked")
            self.assertEqual(res["reason"], "origin_mismatch")
            self.assertEqual(res["confidence"], 0.0)

    def test_resolve_tier1_exact_css_and_xpath(self) -> None:
        pb = compile_teach_trace(
            "Exact",
            "https://app.example.com",
            [
                {"action": "click", "selector": "#submit-order", "xpath": "//button[@id='submit-order']"},
                {"action": "click", "selector": "#old-css", "xpath": "//button[@data-testid='pay']"},
            ],
        )
        res_css = resolve_wap_step(
            pb["steps"][0],
            [{"ref": "e10", "selector": "#submit-order", "xpath": "//button[1]"}],
            "https://app.example.com/checkout",
        )
        self.assertTrue(res_css["matched"])
        self.assertEqual(res_css["match_mode"], "exact")
        self.assertEqual(res_css["confidence"], 1.0)
        self.assertEqual(res_css["ref"], "e10")

        res_xpath = resolve_wap_step(
            pb["steps"][1],
            [{"ref": "e22", "selector": ".btn-v2-hash", "xpath": "//button[@data-testid='pay']"}],
            "https://app.example.com",
        )
        self.assertTrue(res_xpath["matched"])
        self.assertEqual(res_xpath["match_mode"], "exact")
        self.assertEqual(res_xpath["ref"], "e22")

    def test_resolve_tier2_semantic_fallback_when_css_and_id_change(self) -> None:
        pb = compile_teach_trace(
            "Submit",
            "https://app.example.com",
            [
                {
                    "action": "click",
                    "selector": "#checkout-btn-v1",
                    "xpath": "//div[@id='legacy']/button[1]",
                    "role": "button",
                    "aria_label": "Proceed to Checkout",
                    "visible_text": "Checkout Now",
                    "tag": "button",
                }
            ],
        )
        step = pb["steps"][0]
        mutated_dom = [
            {
                "ref": "e1",
                "selector": ".css-9f8a12",
                "xpath": "//main/section[2]/button[1]",
                "role": "button",
                "aria_label": "Cancel Order",
                "visible_text": "Cancel",
                "tag": "button",
            },
            {
                "ref": "e2",
                "selector": ".css-3b7c44",
                "xpath": "//main/section[2]/button[2]",
                "role": "button",
                "aria_label": "Proceed to Checkout",
                "visible_text": "Checkout",
                "tag": "button",
            },
        ]
        res = resolve_wap_step(step, mutated_dom, "https://app.example.com/cart")
        self.assertTrue(res["matched"])
        self.assertEqual(res["match_mode"], "semantic_fallback")
        self.assertGreaterEqual(res["confidence"], 0.85)
        self.assertEqual(res["ref"], "e2")

    def test_resolve_low_confidence_and_empty_candidates_fail_closed(self) -> None:
        pb = compile_teach_trace(
            "Settings",
            "https://app.example.com",
            [
                {
                    "action": "click",
                    "selector": "#delete-account",
                    "role": "button",
                    "aria_label": "Delete Account Permanently",
                    "visible_text": "Delete Account",
                    "tag": "button",
                }
            ],
        )
        step = pb["steps"][0]

        res_empty = resolve_wap_step(step, [], "https://app.example.com")
        self.assertFalse(res_empty["matched"])
        self.assertEqual(res_empty["match_mode"], "none")
        self.assertEqual(res_empty["reason"], "low_confidence")
        self.assertEqual(res_empty["confidence"], 0.0)

        unrelated_dom = [
            {
                "ref": "e5",
                "selector": ".nav-home",
                "role": "link",
                "aria_label": "Home Page",
                "visible_text": "Home",
                "tag": "a",
            }
        ]
        res_low = resolve_wap_step(step, unrelated_dom, "https://app.example.com")
        self.assertFalse(res_low["matched"])
        self.assertEqual(res_low["match_mode"], "none")
        self.assertEqual(res_low["reason"], "low_confidence")
        self.assertLess(res_low["confidence"], 0.60)

    def test_resolve_ambiguous_tie_fails_closed(self) -> None:
        pb = compile_teach_trace(
            "RowAction",
            "https://app.example.com",
            [
                {
                    "action": "click",
                    "selector": "#row-item-action",
                    "role": "button",
                    "aria_label": "Archive selected message",
                    "visible_text": "Archive",
                    "tag": "button",
                }
            ],
        )
        step = pb["steps"][0]
        tied_dom = [
            {
                "ref": "e11",
                "selector": ".row-1-btn",
                "role": "button",
                "aria_label": "Archive thread alpha",
                "visible_text": "Archive",
                "tag": "button",
            },
            {
                "ref": "e12",
                "selector": ".row-2-btn",
                "role": "button",
                "aria_label": "Archive thread beta",
                "visible_text": "Archive",
                "tag": "button",
            },
        ]
        res = resolve_wap_step(step, tied_dom, "https://app.example.com")
        self.assertFalse(res["matched"])
        self.assertEqual(res["match_mode"], "none")
        self.assertEqual(res["reason"], "ambiguous_match")
        self.assertGreaterEqual(res["confidence"], 0.60)
        self.assertLess(res["confidence"], 0.92)


class TestWAPReplayEngine(unittest.TestCase):
    def test_cas_revision_control_and_concurrent_update_conflict(self) -> None:
        engine = WAPReplayEngine(":memory:")
        try:
            pb = compile_teach_trace(
                "Search",
                "https://docs.example.org",
                [{"action": "fill", "selector": "#q", "value_template": "{{query}}", "role": "searchbox"}],
                playbook_id="pb-search",
            )
            saved_v1 = engine.save_playbook(pb)
            self.assertEqual(saved_v1["revision"], 1)

            # Updating existing playbook without expected_revision must fail
            with self.assertRaises(ValueError) as ctx_none:
                engine.save_playbook(saved_v1)
            self.assertIn("cas_revision_conflict", str(ctx_none.exception))

            # Updating non-existent playbook with nonzero expected_revision must fail
            ghost = compile_teach_trace(
                "Ghost",
                "https://docs.example.org",
                [{"action": "click", "selector": "#ghost"}],
                playbook_id="pb-ghost",
            )
            with self.assertRaises(ValueError) as ctx_ghost:
                engine.save_playbook(ghost, expected_revision=2)
            self.assertIn("cas_revision_conflict", str(ctx_ghost.exception))

            # Valid CAS update bumps revision 1 -> 2
            updated_payload = dict(saved_v1)
            updated_payload["name"] = "Search Docs"
            saved_v2 = engine.save_playbook(updated_payload, expected_revision=1)
            self.assertEqual(saved_v2["revision"], 2)
            self.assertEqual(saved_v2["name"], "Search Docs")

            # Stale expected_revision=1 must fail
            with self.assertRaises(ValueError) as ctx_stale:
                engine.save_playbook(saved_v1, expected_revision=1)
            self.assertIn("cas_revision_conflict", str(ctx_stale.exception))

            # Concurrent CAS race on revision 2: exactly 1 succeeds, 1 conflicts
            barrier = threading.Barrier(2)
            outcomes: list[str] = []
            lock = threading.Lock()

            def _worker(tag: str) -> None:
                candidate = dict(saved_v2)
                candidate["name"] = f"Search-{tag}"
                barrier.wait(timeout=5.0)
                try:
                    res = engine.save_playbook(candidate, expected_revision=2)
                    with lock:
                        outcomes.append(f"ok:{res['revision']}")
                except ValueError as exc:
                    with lock:
                        outcomes.append(f"err:{exc}")

            t1 = threading.Thread(target=_worker, args=("A",))
            t2 = threading.Thread(target=_worker, args=("B",))
            t1.start()
            t2.start()
            t1.join(timeout=5.0)
            t2.join(timeout=5.0)

            self.assertEqual(sorted(outcomes), ["err:cas_revision_conflict", "ok:3"])
        finally:
            engine.close()

    def test_replay_playbook_telemetry_and_halt_on_failure(self) -> None:
        engine = WAPReplayEngine(":memory:")
        try:
            pb = compile_teach_trace(
                "ProfileSave",
                "https://portal.example.com",
                [
                    {
                        "action": "fill",
                        "selector": "#display-name",
                        "value_template": "{{name}}",
                        "role": "textbox",
                        "aria_label": "Display Name",
                        "tag": "input",
                    },
                    {
                        "action": "click",
                        "selector": "#save-profile-old",
                        "role": "button",
                        "aria_label": "Save Profile",
                        "visible_text": "Save Changes",
                        "tag": "button",
                    },
                    {
                        "action": "click",
                        "selector": "#confirm-toast",
                        "role": "button",
                        "visible_text": "Done",
                        "tag": "button",
                    },
                ],
                playbook_id="pb-profile",
            )
            engine.save_playbook(pb)

            # Successful mixed exact + semantic fallback replay
            run_ok = engine.replay_playbook(
                "pb-profile",
                [
                    [{"ref": "e1", "selector": "#display-name", "role": "textbox", "tag": "input"}],
                    [
                        {
                            "ref": "e2",
                            "selector": ".btn-primary-hash99",
                            "role": "button",
                            "aria_label": "Save Profile",
                            "visible_text": "Save Changes",
                            "tag": "button",
                        }
                    ],
                    [{"ref": "e3", "selector": "#confirm-toast", "role": "button", "visible_text": "Done"}],
                ],
                "https://portal.example.com/settings",
            )
            self.assertTrue(run_ok["ok"])
            self.assertEqual(run_ok["steps_total"], 3)
            self.assertEqual(run_ok["steps_resolved"], 3)
            self.assertEqual(run_ok["exact_hits"], 2)
            self.assertEqual(run_ok["semantic_hits"], 1)
            self.assertIsNone(run_ok["failed_step"])

            # Halts on step 1 failure; step 2 must not run
            run_fail = engine.replay_playbook(
                "pb-profile",
                [
                    [{"ref": "e1", "selector": "#display-name"}],
                    [{"ref": "e9", "selector": ".unrelated", "role": "link", "visible_text": "Help", "tag": "a"}],
                    [{"ref": "e3", "selector": "#confirm-toast"}],
                ],
                "https://portal.example.com/settings",
            )
            self.assertFalse(run_fail["ok"])
            self.assertEqual(run_fail["steps_resolved"], 1)
            self.assertEqual(run_fail["exact_hits"], 1)
            self.assertEqual(run_fail["semantic_hits"], 0)
            self.assertEqual(len(run_fail["resolved_steps"]), 2)
            self.assertEqual(run_fail["failed_step"]["step_index"], 1)
            self.assertEqual(run_fail["failed_step"]["reason"], "low_confidence")

            stats = engine.stats()
            self.assertEqual(stats["total_playbooks"], 1)
            self.assertEqual(stats["total_runs"], 2)
            self.assertEqual(stats["successful_runs"], 1)
            self.assertEqual(stats["failed_runs"], 1)
            self.assertEqual(stats["exact_hits"], 3)
            self.assertEqual(stats["semantic_hits"], 1)
        finally:
            engine.close()

    def test_persistent_sqlite_wal_reload(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "wap_playbooks.sqlite3"
            engine1 = WAPReplayEngine(db_path)
            try:
                pb = compile_teach_trace(
                    "WalFlow",
                    "https://wal.example.com",
                    [{"action": "click", "selector": "#go", "role": "button", "visible_text": "Go"}],
                    playbook_id="pb-wal",
                )
                engine1.save_playbook(pb)
                engine1.replay_playbook(
                    "pb-wal",
                    [[{"ref": "e1", "selector": "#go"}]],
                    "https://wal.example.com",
                )
                check_conn = sqlite3.connect(str(db_path))
                try:
                    mode = check_conn.execute("PRAGMA journal_mode").fetchone()[0]
                    self.assertEqual(str(mode).lower(), "wal")
                finally:
                    check_conn.close()
            finally:
                engine1.close()

            engine2 = WAPReplayEngine(db_path)
            try:
                loaded = engine2.get_playbook("pb-wal")
                self.assertIsNotNone(loaded)
                assert loaded is not None
                self.assertEqual(loaded["revision"], 1)
                self.assertEqual(loaded["total_runs"], 1)
                self.assertEqual(loaded["exact_hits"], 1)
                self.assertEqual(len(engine2.list_playbooks()), 1)

                # Update persisted playbook via CAS after reload
                loaded["name"] = "WalFlow v2"
                updated = engine2.save_playbook(loaded, expected_revision=1)
                self.assertEqual(updated["revision"], 2)
                self.assertEqual(engine2.stats()["total_playbooks"], 1)
            finally:
                engine2.close()

    def test_closed_memory_engine_raises_runtime_error_and_edge_guards(self) -> None:
        # Identical top candidates even at >= 0.92 score fail closed as ambiguous_match
        tie_step = {
            "action": "click",
            "origin": "https://tie.example.com",
            "selector": "#gone",
            "semantic": {"role": "button", "aria_label": "Delete item", "visible_text": "Delete"},
        }
        tie_res = resolve_wap_step(
            tie_step,
            [
                {"ref": "b1", "selector": "#r1", "role": "button", "aria_label": "Delete item", "visible_text": "Delete"},
                {"ref": "b2", "selector": "#r2", "role": "button", "aria_label": "Delete item", "visible_text": "Delete"},
            ],
            "https://tie.example.com",
        )
        self.assertFalse(tie_res["matched"])
        self.assertEqual(tie_res["reason"], "ambiguous_match")

        engine = WAPReplayEngine(":memory:")
        with self.assertRaises(ValueError):
            engine.save_playbook({"name": None, "origin": "https://tie.example.com", "steps": [{"action": "click"}]})
        engine.close()
        with self.assertRaises(RuntimeError):
            engine.list_playbooks()


if __name__ == "__main__":
    unittest.main()
