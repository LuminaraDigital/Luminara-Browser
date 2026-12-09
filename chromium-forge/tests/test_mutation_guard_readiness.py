"""A configured Fetch hook becomes usable for shared writes only after acknowledgment."""

from concurrent.futures import ThreadPoolExecutor
from threading import Event
import unittest
from unittest.mock import patch

from forge.cdp_client import CDPBridge, CDPError
from forge.mutation_firewall import NetworkMutationFirewall


class MutationGuardReadinessTests(unittest.TestCase):
    def setUp(self):
        self.bridge = CDPBridge()
        self.addCleanup(self.bridge.close)
        self.firewall = NetworkMutationFirewall(self.bridge)
        self.addCleanup(self.firewall.close)

    def test_failed_enable_preserves_prior_pattern_and_other_owner(self):
        for previous in (None, "https://catalog.example/order*", "*"):
            with self.subTest(previous=previous), patch.object(self.bridge, "run_session") as send:
                self.bridge.set_fetch_interception("tab", "vrt", enabled=True, url_pattern="https://vrt.example/*")
                if previous:
                    self.firewall.enable_guard("tab", url_pattern=previous)
                send.side_effect = [CDPError("Fetch.enable failed"), ("tab", [{}])]
                with self.assertRaisesRegex(CDPError, "Fetch.enable failed"):
                    self.firewall.enable_guard("tab")
                self.assertFalse(self.firewall.guards_all_requests("tab"))
                expected = {"vrt": "https://vrt.example/*"}
                if previous:
                    expected["mutation_firewall"] = previous
                self.assertEqual(self.bridge._fetch_policies["tab"], expected)
                self.assertEqual(self.firewall.status()["guarded_targets"], ["tab"] if previous else [])
                send.side_effect = None
                self.firewall.disable_guard("tab")

    def test_inflight_enable_and_detachment_cannot_authorize_a_writer(self):
        entered, release = Event(), Event()
        def wait_for_ack(*args, **kwargs):
            entered.set()
            if not release.wait(5):
                raise AssertionError("Enable never released")
            return "tab", [{}]
        with patch.object(self.bridge, "run_session", side_effect=wait_for_ack), ThreadPoolExecutor(1) as worker:
            enabling = worker.submit(self.firewall.enable_guard, "tab")
            try:
                self.assertTrue(entered.wait(5))
                self.assertFalse(self.firewall.guards_all_requests("tab"))
                self.firewall._on_target_detached({"target_id": "tab"})
            finally:
                release.set()
            with self.assertRaisesRegex(RuntimeError, "detached"):
                enabling.result(timeout=5)
        self.assertFalse(self.firewall.guards_all_requests("tab"))
        with patch.object(self.bridge, "run_session"):
            self.firewall.enable_guard("tab")
            self.assertTrue(self.firewall.guards_all_requests("tab"))
            self.firewall.disable_guard("tab")
            self.assertFalse(self.firewall.guards_all_requests("tab"))
