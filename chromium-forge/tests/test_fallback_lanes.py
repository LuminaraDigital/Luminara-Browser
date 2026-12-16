"""Every unfinished read gets one lane, and only rate limits act without the user."""

from __future__ import annotations

import unittest

from forge.fallback_lanes import plan_fallback


class TestFallbackLanes(unittest.TestCase):
    def lane(self, **item):
        return (plan_fallback(item) or {}).get("lane")

    def test_finished_reads_need_no_lane(self) -> None:
        self.assertIsNone(plan_fallback({"status": "COMPLETED"}))
        self.assertIsNone(plan_fallback({"status": "CANCELLED"}))
        self.assertIsNone(plan_fallback({"ok": True, "status": "LIVE"}))

    def test_refusals_are_respected_even_for_risky_files(self) -> None:
        for item in ({"status": "ROBOTS_DISALLOWED"}, {"status": "ROBOTS_UNAVAILABLE"},
                     {"status": "FAILED", "http_status": 403, "url": "https://a.example/setup.exe"},
                     {"status": "FAILED", "http_status": 451}):
            decision = plan_fallback(item)
            self.assertEqual(decision["lane"], "respect_refusal", item)
            self.assertFalse(decision["automatic"])

    def test_gates_go_to_the_person(self) -> None:
        self.assertEqual(self.lane(status="PAUSED_HUMAN_HANDOFF", gate_type="human_verification_gate"), "human_handoff")
        self.assertEqual(self.lane(status="FAILED", http_status=401), "human_handoff")
        self.assertEqual(plan_fallback({"status": "PAUSED_HUMAN_HANDOFF", "gate_type": "login_or_mfa_wall"})["reason"],
                         "login_or_mfa_wall")

    def test_rate_limits_retry_only_when_retryable(self) -> None:
        self.assertTrue(plan_fallback({"status": "FAILED", "http_status": 429, "retryable": True})["automatic"])
        self.assertFalse(plan_fallback({"status": "FAILED", "http_status": 503, "retryable": False})["automatic"])
        self.assertTrue(plan_fallback({"status": "ROBOTS_CRAWL_DELAY", "http_status": 429})["automatic"])

    def test_executables_and_archives_need_approved_isolation(self) -> None:
        for url in ("https://a.example/Setup.EXE", "https://a.example/x.dmg?v=1", "https://a.example/b.tar.gz"):
            decision = plan_fallback({"status": "FAILED", "url": url, "error": "download"})
            self.assertEqual(decision["lane"], "isolated_sandbox", url)
            self.assertFalse(decision["automatic"])
        self.assertEqual(self.lane(status="FAILED", url="https://a.example/exe/notes.html"), "report")

    def test_script_pages_and_unknown_failures(self) -> None:
        self.assertEqual(self.lane(handoff=True, url="https://a.example/app"), "rendered_read")
        decision = plan_fallback({"status": "FAILED", "error": "net::ERR_NAME_NOT_RESOLVED"})
        self.assertEqual((decision["lane"], decision["reason"]), ("report", "net::ERR_NAME_NOT_RESOLVED"))
        self.assertTrue(all(plan_fallback(i)["schema"] == "luminara.fallback-lane/v1"
                            for i in ({"status": "FAILED"}, {"handoff": True})))


if __name__ == "__main__":
    unittest.main()
