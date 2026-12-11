"""Unit and integration tests for Phase 5B Persistent Delta Search Monitors & Compat API."""

from __future__ import annotations

import ast
import contextlib
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

FORGE_ROOT = Path(__file__).resolve().parent.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.agent_server import LuminaraAgentRuntime, create_agent_http_server
from forge.arch_ratchet import STDLIB_MODULE_NAMES, run_architecture_ratchet
from forge.compat_api import SearchMonitorStore, handle_compat_get, handle_compat_post
from forge.perception_refs import fence_untrusted
from forge.search_discovery import SearchDiscoveryEngine
from forge.search_fetch import EscalatingFetcher


def _mock_vertical_http(url: str, headers: dict[str, str], timeout: float) -> tuple[int, dict[str, str], bytes]:
    if "export.arxiv.org" in url:
        atom = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<feed xmlns="http://www.w3.org/2005/Atom">'
            "<entry><id>https://arxiv.org/abs/2510.16724</id>"
            "<title>RL Routing for Web Agents</title>"
            "<summary>Contextual bandit routing across HTTP and headless tiers.</summary>"
            "<published>2026-02-10T00:00:00Z</published></entry></feed>"
        )
        return 200, {"Content-Type": "application/atom+xml"}, atom.encode("utf-8")
    if "api.github.com" in url:
        return 200, {}, b'{"items": [{"html_url": "https://github.com/luminara/webmcp", "full_name": "luminara/webmcp", "description": "WebMCP reference implementation", "updated_at": "2026-04-01T00:00:00Z"}]}'
    if "wikipedia.org" in url:
        return 200, {}, b'{"query": {"search": [{"title": "Model Context Protocol", "snippet": "Open standard for agent tools."}]}}'
    return 404, {}, b""


def _mock_fetch_http(url: str, timeout: float) -> tuple[int, dict[str, str], bytes]:
    if "arxiv.org" in url:
        body = (
            "<html><head><title>RL Routing Paper</title></head>"
            "<body><p>Contextual bandit routing lowers wasted browser hops across HTTP and CDP tiers. "
            "Contact researcher@lab.example and Authorization: Bearer sk-proj-1234567890abcdefghijklmnop.</p></body></html>"
        )
        return 200, {"Content-Type": "text/html"}, body.encode("utf-8")
    if "github.com" in url:
        body = "<html><head><title>WebMCP Spec</title></head><body><p>Declarative browser tool contracts for local agents.</p></body></html>"
        return 200, {"Content-Type": "text/html"}, body.encode("utf-8")
    return 404, {"Content-Type": "text/html"}, b"<html><body>Not found</body></html>"


def _make_runtime(tmp: str) -> LuminaraAgentRuntime:
    rt = LuminaraAgentRuntime(forge_root=Path(tmp))
    rt.search_discovery = SearchDiscoveryEngine(http_get=_mock_vertical_http)
    rt.search_fetcher = EscalatingFetcher(cache=rt.search_cache, router=rt.rl_router, http_get=_mock_fetch_http)
    return rt


class TestSearchMonitorStore(unittest.TestCase):
    def test_delta_dedup_persistence_and_close_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "monitors.sqlite3"
            store = SearchMonitorStore(db_path)
            if os.name != "nt":
                self.assertEqual(os.stat(db_path).st_mode & 0o777, 0o600)

            mon = store.create_monitor("AI Agents Watch", "arxiv RL routing", search_type="keyword", num_results=5, include_domains=["arxiv.org"])
            mid = mon["monitor_id"]
            self.assertEqual(mon["search_type"], "lite")
            self.assertEqual(len(store.list_monitors()), 1)

            # Run 1: two brand new URLs (snippets fenced with random nonces each call)
            run1 = store.run_monitor(
                mid,
                lambda q, **kw: {
                    "results": [
                        {"url": "https://arxiv.org/abs/2510.16724?utm_source=test", "title": "Paper A", "snippet": fence_untrusted("Alpha body", origin="https://arxiv.org")},
                        {"url": "https://github.com/luminara/webmcp/", "title": "Repo B", "snippet": fence_untrusted("Beta body", origin="https://github.com")},
                    ]
                },
            )
            self.assertEqual((run1["total_seen"], run1["new_count"], run1["changed_count"], run1["delta_count"]), (2, 2, 0, 2))
            self.assertEqual({r["change_type"] for r in run1["delta_results"]}, {"new"})

            # Run 2: identical canonical URLs + content (different random fence nonces must NOT trigger false change)
            run2 = store.run_monitor(
                mid,
                lambda q, **kw: {
                    "results": [
                        {"url": "https://arxiv.org/abs/2510.16724", "title": "Paper A", "snippet": fence_untrusted("Alpha body", origin="https://arxiv.org")},
                        {"url": "https://github.com/luminara/webmcp", "title": "Repo B", "snippet": fence_untrusted("Beta body", origin="https://github.com")},
                    ]
                },
            )
            self.assertEqual((run2["total_seen"], run2["new_count"], run2["changed_count"], run2["delta_count"]), (2, 0, 0, 0))
            self.assertEqual(run2["delta_results"], [])
            self.assertEqual(run2["status"], "UNCHANGED")

            # Run 3: reopen from disk; 1 unchanged, 1 modified content, 1 brand new URL
            store.close()
            with self.assertRaises(RuntimeError):
                store.list_monitors()

            reopened = SearchMonitorStore(db_path)
            try:
                run3 = reopened.run_monitor(
                    mid,
                    lambda q: {
                        "results": [
                            {"url": "https://arxiv.org/abs/2510.16724", "title": "Paper A", "snippet": "Alpha body"},
                            {"url": "https://github.com/luminara/webmcp", "title": "Repo B", "snippet": "Beta body v2 updated"},
                            {"url": "https://nist.gov/ai-rmf", "title": "NIST AI RMF", "snippet": "New institutional doc"},
                        ]
                    },
                )
                self.assertEqual((run3["total_seen"], run3["new_count"], run3["changed_count"], run3["delta_count"]), (3, 1, 1, 2))
                by_url = {r["canonical_url"]: r["change_type"] for r in run3["delta_results"]}
                self.assertEqual(by_url, {"https://github.com/luminara/webmcp": "changed", "https://nist.gov/ai-rmf": "new"})
                runs = reopened.get_runs(monitor_id=mid, limit=10)
                self.assertEqual(len(runs), 3)
                self.assertEqual(runs[0]["delta_count"], 2)
            finally:
                reopened.close()

        mem = SearchMonitorStore(":memory:")
        m = mem.create_monitor("Mem Watch", "mcp protocol")
        self.assertEqual(len(mem.list_monitors()), 1)
        mem.close()
        with self.assertRaises(RuntimeError):
            mem.get_runs()


class TestCompatAPI(unittest.TestCase):
    def test_unowned_routes_and_input_validation_and_ssrf_boundaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            rt = _make_runtime(tmp)
            try:
                rt.redactor.register_secret("TopSecretVaultToken#2026")
                self.assertIsNone(handle_compat_post(rt, "/api/agent/open", {"url": "https://example.org"}))
                self.assertIsNone(handle_compat_get(rt, "/api/agent/health", {}))

                # 400 validation checks across routes
                for path, body in (
                    ("/v1/exa/search", {"query": ""}),
                    ("/v1/exa/search", {"query": "x" * 2001}),
                    ("/v1/exa/search", {"query": "test", "type": "bogus"}),
                    ("/v1/exa/contents", {"urls": []}),
                    ("/v1/exa/contents", {"urls": [f"https://example.org/{i}" for i in range(21)]}),
                    ("/v1/tavily/search", {"query": "test", "search_depth": "invalid"}),
                    ("/v1/tavily/extract", {"urls": "https://example.org"}),
                    ("/v1/chat/completions", {"messages": []}),
                    ("/v1/chat/completions", {"messages": [{"role": "system", "content": "hi"}]}),
                    ("/v1/responses", {"input": 123}),
                    ("/api/agent/verify/claim", {"claim": "   "}),
                    ("/v1/exa/monitors", {"action": "run", "monitor_id": "mon-missing"}),
                ):
                    out = handle_compat_post(rt, path, body)
                    self.assertIsNotNone(out, path)
                    payload, status = out
                    self.assertEqual(status, 400, (path, body, payload))
                    self.assertIn("error", payload)

                # Redaction on error message
                _, err_st = handle_compat_post(rt, "/v1/exa/search", {"query": "q", "type": "TopSecretVaultToken#2026"})
                self.assertEqual(err_st, 400)
                err_payload, _ = handle_compat_post(rt, "/v1/exa/search", {"query": "q", "type": "TopSecretVaultToken#2026"})
                self.assertNotIn("TopSecretVaultToken#2026", err_payload["error"])

                # 403 SSRF checks (literal private, loopback, metadata, scheme, DNS resolution)
                for bad_url in (
                    "http://127.0.0.1/admin",
                    "http://localhost:8080/internal",
                    "http://metadata/computeMetadata/v1/",
                    "http://169.254.169.254/latest/meta-data/",
                    "http://10.0.0.1/secret",
                    "http://[::1]/local",
                    "file:///etc/passwd",
                    "javascript:alert(1)",
                ):
                    for route, req_body in (
                        ("/v1/exa/contents", {"urls": [bad_url]}),
                        ("/v1/tavily/extract", {"urls": [bad_url]}),
                        ("/v1/exa/findSimilar", {"url": bad_url}),
                    ):
                        payload, status = handle_compat_post(rt, route, req_body)
                        self.assertEqual(status, 403, (route, bad_url, payload))
                        self.assertEqual(payload["status"], "SSRF_BLOCKED")

                # DNS SSRF block when public hostname resolves to private IP
                with patch("forge.compat_api.socket.getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 0))]):
                    payload, status = handle_compat_post(rt, "/v1/exa/contents", {"urls": ["https://rebind.example.org/secret"]})
                    self.assertEqual(status, 403)
                    self.assertEqual(payload["status"], "SSRF_BLOCKED")
            finally:
                rt.close()

    def test_all_exa_tavily_openai_monitors_and_verify_claim_routes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            rt = _make_runtime(tmp)
            try:
                with patch("forge.compat_api.socket.getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]):
                    # 1. Exa /search with type normalization + typed decisions
                    p_search, s_search = handle_compat_post(
                        rt,
                        "/v1/exa/search",
                        {
                            "query": "arxiv RL routing",
                            "type": "deep",
                            "numResults": 3,
                            "contents": {"text": True, "highlights": True},
                            "decisions": {"questions": {"has_evidence": {"type": "boolean"}, "summary": {"type": "string"}}},
                        },
                    )
                    self.assertEqual(s_search, 200)
                    self.assertEqual(p_search["resolvedSearchType"], "deep")
                    self.assertTrue(p_search["results"])
                    self.assertIn("highlights", p_search["results"][0])
                    self.assertNotIn("sk-proj-1234567890abcdefghijklmnop", str(p_search))
                    self.assertTrue(p_search["decisions"]["has_evidence"]["answer"])

                    # 2. Exa /contents (partial SSRF + valid URL -> 200 with mixed statuses)
                    p_cont, s_cont = handle_compat_post(
                        rt,
                        "/v1/exa/contents",
                        {"ids": ["https://arxiv.org/abs/2510.16724", "http://169.254.169.254/latest/meta-data/"]},
                    )
                    self.assertEqual(s_cont, 200)
                    self.assertEqual(len(p_cont["results"]), 1)
                    self.assertNotIn("researcher@lab.example", p_cont["results"][0]["text"])
                    self.assertTrue(any(st["status"] == "error" and "SSRF_BLOCKED" in st["error"] for st in p_cont["statuses"]))

                    # 3. Exa /findSimilar
                    p_sim, s_sim = handle_compat_post(
                        rt,
                        "/v1/exa/findSimilar",
                        {"url": "https://arxiv.org/abs/2510.16724", "numResults": 3, "excludeSourceDomain": True},
                    )
                    self.assertEqual(s_sim, 200)
                    self.assertTrue(p_sim["autopromptString"])
                    self.assertTrue(all("arxiv.org" not in r["url"] for r in p_sim["results"]))

                    # 4. Exa /answer (fallback to web_search when research_service unmounted)
                    p_ans, s_ans = handle_compat_post(rt, "/v1/exa/answer", {"query": "arxiv RL routing", "stream": True})
                    self.assertEqual(s_ans, 200)
                    self.assertIn("costDollars", p_ans)
                    self.assertTrue(p_ans["citations"])

                    # 5. Exa /monitors POST + GET with delta dedup
                    p_mon1, s_mon1 = handle_compat_post(
                        rt, "/v1/exa/monitors", {"action": "create", "name": "RL Watch", "query": "arxiv RL routing", "run_now": True}
                    )
                    self.assertEqual(s_mon1, 200)
                    mid = p_mon1["monitor"]["monitor_id"]
                    self.assertGreaterEqual(p_mon1["run"]["new_count"], 1)

                    p_mon2, s_mon2 = handle_compat_post(rt, "/v1/exa/monitors", {"action": "run", "monitor_id": mid})
                    self.assertEqual(s_mon2, 200)
                    self.assertEqual(p_mon2["run"]["delta_count"], 0)

                    g_mon, g_st = handle_compat_get(rt, "/v1/exa/monitors", {"monitor_id": [mid]})
                    self.assertEqual(g_st, 200)
                    self.assertEqual(len(g_mon["monitors"]), 1)
                    self.assertEqual(len(g_mon["runs"]), 2)

                    # 6. Tavily /search & /extract
                    p_ts, s_ts = handle_compat_post(
                        rt, "/v1/tavily/search", {"query": "arxiv RL routing", "search_depth": "advanced", "include_answer": True, "include_raw_content": False}
                    )
                    self.assertEqual(s_ts, 200)
                    self.assertTrue(p_ts["answer"])
                    self.assertTrue(p_ts["results"])
                    self.assertIsNone(p_ts["results"][0]["raw_content"])

                    # Verify secret redaction persisted into SQLite monitor_runs.delta_json
                    sec_mon = rt.search_monitors.create_monitor("Sec Watch", "secret leak check")
                    rt.search_monitors.run_monitor(
                        sec_mon["monitor_id"],
                        lambda q, **kw: {"results": [{"url": "https://arxiv.org/abs/999", "title": "Sec", "snippet": "key=sk-proj-abcdefghijklmnopqrstuvwxyz1234"}]},
                    )
                    with contextlib.closing(sqlite3.connect(str(Path(tmp) / "outputs" / "search_monitors.sqlite3"))) as sconn:
                        d_json = sconn.execute("SELECT delta_json FROM monitor_runs WHERE monitor_id = ?", (sec_mon["monitor_id"],)).fetchone()[0]
                    self.assertNotIn("sk-proj-abcdefghijklmnopqrstuvwxyz1234", d_json)

                    # Verify findSimilar fails closed (403) if web_fetch detects SSRF on DNS rebind
                    orig_dispatch = rt.dispatch_tool
                    with patch.object(rt, "dispatch_tool", side_effect=lambda name, a, **kw: {"ok": False, "results": [{"status": "SSRF_BLOCKED", "error": "DNS rebind"}]} if name == "web_fetch" else orig_dispatch(name, a, **kw)):
                        _, s_reb = handle_compat_post(rt, "/v1/exa/findSimilar", {"url": "https://example.org/post"})
                        self.assertEqual(s_reb, 403)

                    p_te, s_te = handle_compat_post(
                        rt, "/v1/tavily/extract", {"urls": ["https://arxiv.org/abs/2510.16724", "http://127.0.0.1/nope"]}
                    )
                    self.assertEqual(s_te, 200)
                    self.assertEqual(len(p_te["results"]), 1)
                    self.assertEqual(len(p_te["failed_results"]), 1)

                    # 7. OpenAI /v1/chat/completions & /v1/responses (fallback + mounted research_service)
                    p_cc, s_cc = handle_compat_post(
                        rt,
                        "/v1/chat/completions",
                        {"model": "luminara-search-1", "messages": [{"role": "user", "content": [{"type": "text", "text": "arxiv RL routing"}]}]},
                    )
                    self.assertEqual(s_cc, 200)
                    self.assertEqual(p_cc["object"], "chat.completion")
                    self.assertTrue(p_cc["choices"][0]["message"]["annotations"])

                    rt.research_service = lambda topic, args, agent_id="mcp-agent": {
                        "ok": True, "answer": f"Verified research summary for {topic}",
                        "citations": [{"url": "https://arxiv.org/abs/2510.16724", "title": "RL Paper"}],
                    }
                    p_rp, s_rp = handle_compat_post(rt, "/v1/responses", {"input": "arxiv RL routing"})
                    self.assertEqual(s_rp, 200)
                    self.assertEqual(p_rp["object"], "response")
                    self.assertIn("Verified research summary", p_rp["output_text"])

                    # 8. BRIDGE /api/agent/verify/claim
                    rt.verify_claim_service = lambda claim, args, agent_id="mcp-agent": {
                        "ok": True, "claim": claim, "verdict": "SUPPORTED", "confidence": 0.94,
                        "citations": [{"url": "https://arxiv.org/abs/2510.16724", "title": "RL Paper"}],
                    }
                    p_vc, s_vc = handle_compat_post(rt, "/api/agent/verify/claim", {"claim": "RL routing reduces wasted hops"})
                    self.assertEqual(s_vc, 200)
                    self.assertEqual(p_vc["verdict"], "SUPPORTED")
                    self.assertTrue(p_vc["citations"])
            finally:
                rt.close()

    def test_live_loopback_http_server_compat_routes(self) -> None:
        def _http_req(method: str, url: str, payload: dict | None = None) -> tuple[int, dict]:
            data = json.dumps(payload).encode("utf-8") if payload is not None else None
            hdrs = {"Content-Type": "application/json"} if payload is not None else {}
            req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
            try:
                with urllib.request.urlopen(req, timeout=10.0) as resp:
                    return resp.status, json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

        with tempfile.TemporaryDirectory() as tmp:
            rt = _make_runtime(tmp)
            srv = create_agent_http_server(rt, host="127.0.0.1", port=0)
            th = threading.Thread(target=srv.serve_forever, daemon=True)
            th.start()
            base = f"http://127.0.0.1:{srv.server_port}"
            real_gai = socket.getaddrinfo

            def _compat_gai(host: Any, port: Any, *args: Any, **kwargs: Any) -> Any:
                if host in ("127.0.0.1", "::1", "localhost"):
                    return real_gai(host, port, *args, **kwargs)
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]

            try:
                with patch("forge.compat_api.socket.getaddrinfo", side_effect=_compat_gai):
                    st, exa_s = _http_req("POST", f"{base}/v1/exa/search", {"query": "arxiv RL routing", "numResults": 2})
                    self.assertEqual(st, 200)
                    self.assertTrue(exa_s["results"])

                    st_ans, exa_ans = _http_req("POST", f"{base}/v1/exa/answer", {"query": "arxiv RL routing"})
                    self.assertEqual(st_ans, 200)
                    self.assertTrue(exa_ans["answer"])
                    self.assertTrue(exa_ans["citations"])

                    st_tav, tav_s = _http_req("POST", f"{base}/v1/tavily/search", {"query": "arxiv RL routing", "include_answer": True})
                    self.assertEqual(st_tav, 200)
                    self.assertTrue(tav_s["results"])

                    st_oai, oai_cc = _http_req("POST", f"{base}/v1/chat/completions", {"messages": [{"role": "user", "content": "arxiv RL routing"}]})
                    self.assertEqual(st_oai, 200)
                    self.assertTrue(oai_cc["choices"][0]["message"]["content"])

                    st_clm, clm_r = _http_req("POST", f"{base}/api/agent/verify/claim", {"claim": "RL routing saves agent tokens"})
                    self.assertEqual(st_clm, 200)
                    self.assertIn(clm_r["verdict"], ("SUPPORTED", "INSUFFICIENT", "CONFLICTING", "REFUTED"))
                    self.assertNotIn("FENCE_BREAKOUT", json.dumps(clm_r))

                    st_mon_g, mon_g = _http_req("GET", f"{base}/v1/exa/monitors")
                    self.assertEqual(st_mon_g, 200)
                    self.assertIn("monitors", mon_g)

                    st_400, _ = _http_req("POST", f"{base}/v1/exa/search", {"query": ""})
                    self.assertEqual(st_400, 400)
                    st_403, _ = _http_req("POST", f"{base}/v1/exa/contents", {"urls": ["http://127.0.0.1/secret"]})
                    self.assertEqual(st_403, 403)
                    st_404, _ = _http_req("GET", f"{base}/v1/nonexistent/route")
                    self.assertEqual(st_404, 404)
            finally:
                srv.shutdown()
                srv.server_close()
                rt.close()

    def test_compat_api_line_cap_stdlib_purity_and_clean_room_hygiene(self) -> None:
        compat_path = FORGE_ROOT / "forge" / "compat_api.py"
        test_path = FORGE_ROOT / "tests" / "test_compat_api.py"
        src = compat_path.read_text(encoding="utf-8")
        self.assertLess(len(src.splitlines()), 580)

        tree = ast.parse(src, filename=str(compat_path))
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
        for p in (compat_path, test_path):
            txt = p.read_text(encoding="utf-8")
            for dash in ("\u2013", "\u2014", "\u2015"):
                self.assertNotIn(dash, txt, f"Found dash {dash!r} in {p}")
            self.assertIsNone(forbidden_re.search(txt), f"Found forbidden brand word in {p}")

        ratchet = run_architecture_ratchet(FORGE_ROOT)
        self.assertNotIn("compat_api", ratchet["unreachable_files"])
        self.assertEqual([m for m in ratchet["non_stdlib_imports"] if m.get("module") == "compat_api"], [])
        self.assertEqual([e for e in ratchet["unreferenced_exports"] if e.startswith("compat_api.")], [])
        self.assertEqual([v for v in ratchet["line_violations"] if "compat_api" in v.get("file", "")], [])
        self.assertEqual(ratchet["layer_violations"], [])


if __name__ == "__main__":
    unittest.main()
