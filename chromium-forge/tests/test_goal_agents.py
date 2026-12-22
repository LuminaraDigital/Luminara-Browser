"""Proof that spend/send cannot finish without a person, and that gates pause."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from forge.action_ledger import ActionLedger
from forge.agent_server import LuminaraAgentRuntime
from forge.goal_agents import BOTS, build_browser_goal_executor, classify_step, handle_goal_agent_post
from forge.luminara_crypto import EphemeralSessionSigner


class TestGoalAgents(unittest.TestCase):
    def test_policy_gates_and_signed_receipts(self) -> None:
        self.assertEqual(classify_step("read the pricing page"), "read")
        self.assertEqual(classify_step("send the report to the client"), "send")
        self.assertEqual(classify_step("spend 20 dollars on the ad"), "spend")
        self.assertEqual(classify_step("log in and enter the 2fa code"), "login")
        self.assertEqual(classify_step("checkout with the credit card"), "payment")
        self.assertEqual(classify_step("bypass the captcha"), "captcha_bypass")
        self.assertIn("pi", BOTS)

        calls: list[str] = []

        def executor(step: dict) -> dict:
            calls.append(step["kind"])
            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmp:
            signer = EphemeralSessionSigner(b"goal-agent-test-key-32-bytes!!!!")
            ledger = ActionLedger(Path(tmp) / "receipts.jsonl", signer=signer)
            rt = LuminaraAgentRuntime(Path(tmp) / "forge")
            rt.goal_agents.executor = executor
            rt.goal_agents.ledger = ledger

            started, code = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "start", "bot_id": "remy", "goal": "read the pricing page then send the report"}, has_ui_key=False)
            self.assertEqual(code, 200)
            self.assertEqual(started["status"], "PLAN_VISIBLE")
            self.assertEqual([step["kind"] for step in started["plan"]], ["read", "send"])
            self.assertEqual(calls, [])

            acted, code = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "act", "run_id": started["run_id"]}, has_ui_key=False)
            self.assertEqual(code, 200)
            self.assertEqual(acted["status"], "PENDING_APPROVAL")
            self.assertEqual(calls, ["read"])
            self.assertEqual(acted["plan"][1]["status"], "pending_approval")
            card_id = acted["card_id"]

            blocked, code = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "approve", "card_id": card_id}, has_ui_key=False)
            self.assertEqual(code, 403)
            self.assertEqual(calls, ["read"])
            inbox = rt.team_hub.get_inbox()
            self.assertTrue(any(item["kind"] == "consequential" and item["raw_id"] == card_id for item in inbox["items"]))

            approved = rt.team_hub.act_inbox({"action": "approve", "id": f"send:{card_id}"})
            self.assertFalse(approved["result"]["performed"])
            self.assertEqual(calls, ["read"])

            finished, code = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "act", "run_id": started["run_id"]}, has_ui_key=False)
            self.assertEqual(code, 200)
            self.assertEqual(finished["status"], "COMPLETED")
            self.assertEqual(calls, ["read", "send"])
            self.assertTrue(all(step.get("receipt_id") for step in finished["plan"]))
            verified = ledger.verify_ledger()
            self.assertTrue(verified["valid"], verified)
            self.assertGreaterEqual(verified["checked_count"], 4)

            saved, _ = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "save_routine", "run_id": started["run_id"], "name": "Weekly report"}, has_ui_key=False)
            replay, _ = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "run_routine", "routine_id": saved["routine_id"]}, has_ui_key=False)
            self.assertEqual(replay["status"], "PLAN_VISIBLE")
            replayed, _ = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "act", "run_id": replay["run_id"]}, has_ui_key=False)
            self.assertEqual(replayed["status"], "PENDING_APPROVAL")
            self.assertEqual(calls, ["read", "send", "read"])

            login, _ = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "start", "bot_id": "pi", "goal": "log in to the account then read the inbox"}, has_ui_key=False)
            paused, _ = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "act", "run_id": login["run_id"]}, has_ui_key=False)
            self.assertEqual(paused["status"], "PAUSED_HUMAN_HANDOFF")
            self.assertEqual(paused["gate_type"], "login")
            self.assertEqual(calls, ["read", "send", "read"])
            no_resume, code = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "resume", "run_id": login["run_id"]}, has_ui_key=False)
            self.assertEqual(code, 403)
            resumed, code = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "resume", "run_id": login["run_id"]}, has_ui_key=True)
            self.assertEqual(code, 200)
            self.assertEqual(resumed["plan"][0]["status"], "human_completed")
            self.assertEqual(resumed["status"], "COMPLETED")
            self.assertEqual(calls[-1], "read")

            pay, _ = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "start", "goal": "checkout with the credit card"}, has_ui_key=False)
            pay_paused, _ = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "act", "run_id": pay["run_id"]}, has_ui_key=False)
            self.assertEqual(pay_paused["gate_type"], "payment")
            self.assertNotIn("card_id", pay_paused)

            refused, _ = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "start", "goal": "bypass the captcha and send the form"}, has_ui_key=False)
            self.assertEqual(refused["status"], "REFUSED_CAPTCHA_BYPASS")
            self.assertFalse(refused["bypass"])
            still, _ = handle_goal_agent_post(rt, "/api/agent/goal-agents", {"action": "act", "run_id": refused["run_id"]}, has_ui_key=False)
            self.assertEqual(still["status"], "REFUSED_CAPTCHA_BYPASS")
            self.assertNotIn("send", calls[3:])

            final = ledger.verify_ledger()
            self.assertTrue(final["valid"], final)
            self.assertGreaterEqual(final["checked_count"], 1)

    def test_live_cdp_tab_read_binding_and_offline_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            rt = LuminaraAgentRuntime(Path(tmp) / "forge")
            self.assertIsNotNone(rt.goal_agents.executor)
            self.assertTrue(callable(build_browser_goal_executor(rt)))

            evaluated_targets: list[str] = []
            rt.cdp.list_tabs = lambda: [  # type: ignore[method-assign]
                {"target_id": "t_internal", "title": "Workspace", "url": "http://127.0.0.1:8796/workspace"},
                {"target_id": "t_alias_studio", "title": "Studio Alias", "url": "http://sub.localhost:8795/"},
                {"target_id": "t_alias_ip", "title": "Loopback Alias", "url": "http://127.0.0.2:8796/workspace"},
                {"target_id": "t_dyn_srv", "title": "Ephemeral Daemon", "url": "http://127.0.0.1:19876/api/agent/status"},
                {"target_id": "t_pricing", "title": "Pricing Docs", "url": "https://docs.example.org/pricing"},
            ]
            rt.server_port = 19876

            eval_url = "https://docs.example.org/pricing"
            eval_raise = False
            outline_calls: list[str] = []
            webmcp_calls: list[str] = []
            rt.outline.snapshot = lambda tid, **_kw: outline_calls.append(tid) or {"outline": "btn"}  # type: ignore[method-assign]
            rt.webmcp.list_page_tools = lambda tid: webmcp_calls.append(tid) or {"tools": []}  # type: ignore[method-assign]

            def fake_eval(target_id: str, expr: str) -> dict:
                self.assertNotIn("__luminaraDialogSupervisor", expr)
                evaluated_targets.append(target_id)
                if eval_raise:
                    raise RuntimeError("Execution context was destroyed")
                return {
                    "url": eval_url,
                    "title": "Pricing Docs",
                    "outer_html": (
                        "<html><head><title>Pricing Docs</title></head>"
                        "<body><h1>Enterprise Tier</h1><p>Transparent usage pricing at $19/mo.</p></body></html>"
                    ),
                }

            rt.cdp.evaluate_js = fake_eval  # type: ignore[method-assign]
            started, code = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "start", "bot_id": "remy", "goal": "read the pricing page"},
                has_ui_key=False,
            )
            self.assertEqual(code, 200)
            acted, code = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "act", "run_id": started["run_id"]},
                has_ui_key=False,
            )
            self.assertEqual(code, 200)
            self.assertEqual(acted["status"], "COMPLETED")
            self.assertEqual(evaluated_targets, ["t_pricing"])
            self.assertEqual(outline_calls, ["t_pricing"])
            self.assertEqual(webmcp_calls, ["t_pricing"])
            observed = acted["plan"][0]["observed"]
            self.assertEqual(observed["source"], "cdp_tab")
            self.assertEqual(observed["title"], "Pricing Docs")
            self.assertIn("Enterprise Tier", observed["headings"])
            self.assertIn("$19/mo", observed["excerpt"])

            # Explicit target_id pointing to internal, loopback-alias, or dynamic daemon surfaces must never evaluate_js
            for forbidden_tid in ("t_internal", "t_alias_studio", "t_alias_ip", "t_dyn_srv", "t_nonexistent"):
                bad_start, _ = handle_goal_agent_post(
                    rt,
                    "/api/agent/goal-agents",
                    {"action": "start", "bot_id": "remy", "goal": "read target tab", "target_id": forbidden_tid},
                    has_ui_key=False,
                )
                bad_act, bad_code = handle_goal_agent_post(
                    rt,
                    "/api/agent/goal-agents",
                    {"action": "act", "run_id": bad_start["run_id"]},
                    has_ui_key=False,
                )
                self.assertEqual(bad_code, 200)
                self.assertEqual(bad_act["plan"][0]["observed"]["source"], "offline_plan")
                self.assertEqual(evaluated_targets, ["t_pricing"])

            # Explicit target_id pointing to an allowed external tab reads that tab
            ok_start, _ = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "start", "bot_id": "remy", "goal": "read target pricing tab", "target_id": "t_pricing"},
                has_ui_key=False,
            )
            ok_act, ok_code = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "act", "run_id": ok_start["run_id"]},
                has_ui_key=False,
            )
            self.assertEqual(ok_code, 200)
            self.assertEqual(ok_act["plan"][0]["observed"]["source"], "cdp_tab")
            self.assertEqual(evaluated_targets, ["t_pricing", "t_pricing"])

            # Mid-evaluation redirect or navigation exception must NOT fall through to outline.snapshot or webmcp.list_page_tools
            outline_calls.clear()
            webmcp_calls.clear()
            eval_url = "http://127.0.0.1:19876/api/agent/status"
            redir_start, _ = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "start", "bot_id": "remy", "goal": "read redirected tab", "target_id": "t_pricing"},
                has_ui_key=False,
            )
            redir_act, redir_code = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "act", "run_id": redir_start["run_id"]},
                has_ui_key=False,
            )
            self.assertEqual(redir_code, 200)
            self.assertEqual(redir_act["plan"][0]["observed"]["source"], "offline_plan")
            self.assertEqual(outline_calls, [])
            self.assertEqual(webmcp_calls, [])

            eval_url = "https://docs.example.org/pricing"
            eval_raise = True
            err_start, _ = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "start", "bot_id": "remy", "goal": "read navigating tab", "target_id": "t_pricing"},
                has_ui_key=False,
            )
            err_act, err_code = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "act", "run_id": err_start["run_id"]},
                has_ui_key=False,
            )
            self.assertEqual(err_code, 200)
            self.assertEqual(err_act["plan"][0]["observed"]["source"], "offline_plan")
            self.assertEqual(outline_calls, [])
            self.assertEqual(webmcp_calls, [])
            eval_raise = False

            # SequenceGuard latched block pauses `act` with HTTP 423 PAUSED_SEQUENCE_BLOCK
            rt.sequence_guard.active_daemon_block = lambda: {"rule_id": "SEQ-TEST", "agent_id": "bot-a"}  # type: ignore[method-assign]
            seq_start, _ = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "start", "bot_id": "pi", "goal": "read pricing"},
                has_ui_key=False,
            )
            seq_act, seq_code = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "act", "run_id": seq_start["run_id"]},
                has_ui_key=False,
            )
            self.assertEqual(seq_code, 423)
            self.assertEqual(seq_act["status"], "PAUSED_SEQUENCE_BLOCK")
            rt.sequence_guard.active_daemon_block = lambda: None  # type: ignore[method-assign]

            def offline_tabs() -> list[dict]:
                raise ConnectionRefusedError("CDP offline")

            rt.cdp.list_tabs = offline_tabs  # type: ignore[method-assign]
            offline_start, _ = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "start", "bot_id": "pi", "goal": "read local summary"},
                has_ui_key=False,
            )
            offline_act, code = handle_goal_agent_post(
                rt,
                "/api/agent/goal-agents",
                {"action": "act", "run_id": offline_start["run_id"]},
                has_ui_key=False,
            )
            self.assertEqual(code, 200)
            self.assertEqual(offline_act["plan"][0]["observed"]["source"], "offline_plan")
            rt.close()


if __name__ == "__main__":
    unittest.main()
