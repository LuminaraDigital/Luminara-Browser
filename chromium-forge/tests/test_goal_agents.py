"""Proof that spend/send cannot finish without a person, and that gates pause."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from forge.action_ledger import ActionLedger
from forge.agent_server import LuminaraAgentRuntime
from forge.goal_agents import BOTS, classify_step, handle_goal_agent_post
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


if __name__ == "__main__":
    unittest.main()
