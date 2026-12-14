"""Proof for robots.txt policy and the benchmarking-range SSRF block."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from forge.http_base import is_global_public_ip
from forge.robots_policy import evaluate_robots_fetch, parse_robots, robots_allows
from forge.rl_router import RLRouter
from forge.search_fetch import EscalatingFetcher, SearchCacheStore


class TestRobotsPolicy(unittest.TestCase):
    def test_longest_match_and_named_agent(self) -> None:
        groups = parse_robots(
            "User-agent: *\nDisallow: /\n\nUser-agent: LuminaraBrowser\nDisallow: /secret\nAllow: /secret/public\nCrawl-delay: 2\n"
        )
        secret = robots_allows(groups, "/secret/page")
        opened = robots_allows(groups, "/secret/public/doc")
        self.assertFalse(secret["allowed"])
        self.assertTrue(opened["allowed"])
        self.assertEqual(opened["crawl_delay_s"], 2.0)
        self.assertEqual(opened["matched_path"], "/secret/public")

    def test_missing_robots_allows_and_failure_denies(self) -> None:
        absent = evaluate_robots_fetch("https://public.example/a", (404, {"Content-Type": "text/plain"}, b"missing"))
        self.assertTrue(absent["allowed"])
        self.assertEqual(absent["log"]["decision"], "allow")
        down = evaluate_robots_fetch("https://public.example/a", (503, {}, b"no"))
        self.assertFalse(down["allowed"])
        self.assertEqual(down["status"], "ROBOTS_UNAVAILABLE")
        self.assertEqual(down["log"]["decision"], "disallow")

    def test_fetcher_does_not_touch_disallowed_page(self) -> None:
        seen: list[str] = []

        def http_get(url: str, _timeout: float):
            seen.append(url)
            if url.endswith("/robots.txt"):
                return (200, {"Content-Type": "text/plain"}, b"User-agent: *\nDisallow: /private\n")
            return (200, {"Content-Type": "text/html"}, b"<html><title>Should not load</title></html>")

        with tempfile.TemporaryDirectory() as tmp:
            fetcher = EscalatingFetcher(
                cache=SearchCacheStore(Path(tmp) / "cache.sqlite3"),
                router=RLRouter(Path(tmp) / "rl.sqlite3"),
                http_get=http_get,
                enforce_robots=True,
            )
            blocked = fetcher.fetch("https://example.org/private/item", raise_on_ssrf=False)
            self.assertEqual(blocked["status"], "ROBOTS_DISALLOWED")
            self.assertEqual(blocked["http_status"], 403)
            self.assertTrue(fetcher.robots_log)
            self.assertEqual(fetcher.robots_log[-1]["decision"], "disallow")
            self.assertFalse(any(url.endswith("/private/item") for url in seen))
            allowed = fetcher.fetch("https://example.org/open", raise_on_ssrf=False)
            self.assertNotEqual(allowed.get("status"), "ROBOTS_DISALLOWED")
            self.assertTrue(any(url.endswith("/open") for url in seen))

    def test_benchmark_range_is_not_a_public_address(self) -> None:
        """198.18.0.0/15 is the benchmarking range. A resolver that returns it must not be treated as public."""
        self.assertFalse(is_global_public_ip("198.18.0.1"))
        self.assertFalse(is_global_public_ip("198.19.255.255"))
        self.assertTrue(is_global_public_ip("93.184.216.34"))


if __name__ == "__main__":
    unittest.main()
