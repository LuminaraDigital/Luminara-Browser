"""robots.txt policy for the local fetcher.

The hosted edge API has its own parser. This module is the daemon-side gate:
disallow wins by longest match, a named LuminaraBrowser group beats `*`,
a missing robots.txt allows, and an unreadable robots.txt fails closed.
Decisions are returned with a log record the caller stores.
"""

from __future__ import annotations

import time
from typing import Any
from urllib.parse import urlsplit

UA_TOKEN = "luminarabrowser"


def parse_robots(text: str) -> list[dict[str, Any]]:
    """Parse a robots.txt body into user-agent groups."""
    groups: list[dict[str, Any]] = []
    agents: list[str] = []
    rules: list[dict[str, str]] = []
    crawl_delay: float | None = None

    def flush() -> None:
        nonlocal agents, rules, crawl_delay
        if agents:
            groups.append({"agents": agents, "rules": rules, "crawl_delay": crawl_delay})
        agents, rules, crawl_delay = [], [], None

    for raw in (text or "").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line or ":" not in line:
            continue
        field, value = line.split(":", 1)
        field, value = field.strip().lower(), value.strip()
        if field == "user-agent":
            if rules or crawl_delay is not None:
                flush()
            agents.append(value.lower())
        elif field in ("allow", "disallow"):
            if not agents:
                agents.append("*")
            rules.append({"type": field, "path": value})
        elif field == "crawl-delay":
            try:
                parsed = float(value)
            except ValueError:
                continue
            if 0 <= parsed <= 300:
                crawl_delay = parsed
    flush()
    return groups


def _ua_match(agent: str) -> bool:
    return agent != "*" and (UA_TOKEN in agent or agent in UA_TOKEN)


def robots_allows(groups: list[dict[str, Any]], path: str) -> dict[str, Any]:
    """Return allow/deny for `path` using the LuminaraBrowser group when present."""
    specific = [g for g in groups if any(_ua_match(a) for a in g["agents"])]
    chosen = specific or [g for g in groups if "*" in g["agents"]]
    crawl_delay = 0.0
    best_len = -1
    allowed = True
    matched = ""
    for group in chosen:
        if isinstance(group.get("crawl_delay"), (int, float)):
            crawl_delay = float(group["crawl_delay"])
        for rule in group["rules"]:
            rule_path = str(rule.get("path") or "")
            if not rule_path:
                continue
            end = rule_path.endswith("$")
            prefix = rule_path[:-1] if end else rule_path
            hit = path == prefix if end else path.startswith(prefix)
            if hit and len(prefix) >= best_len:
                best_len = len(prefix)
                allowed = rule.get("type") == "allow"
                matched = rule_path
    return {"allowed": allowed, "crawl_delay_s": crawl_delay, "matched_path": matched}


def _coerce_http(raw: Any) -> tuple[int, str]:
    if isinstance(raw, dict):
        status = int(raw.get("http_status") or raw.get("status") or 0)
        body = raw.get("raw_bytes") if raw.get("raw_bytes") is not None else raw.get("body") or b""
    elif isinstance(raw, tuple) and len(raw) >= 3:
        status = int(raw[0])
        body = raw[2]
    else:
        raise ValueError("Unrecognized robots fetch result")
    if isinstance(body, str):
        body = body.encode("utf-8", errors="replace")
    return status, bytes(body).decode("utf-8", errors="replace")


def evaluate_robots_fetch(page_url: str, raw: Any) -> dict[str, Any]:
    """Turn a robots.txt response, or a fetch exception, into an allow/deny decision."""
    parts = urlsplit(page_url)
    path = parts.path or "/"
    host = (parts.hostname or "").lower()
    log = {"at_ms": int(time.time() * 1000), "host": host, "path": path[:120], "ua": "LuminaraBrowser"}
    if isinstance(raw, Exception):
        decision = {"allowed": False, "status": "ROBOTS_UNAVAILABLE", "crawl_delay_s": 0, "matched_path": ""}
    else:
        try:
            status, text = _coerce_http(raw)
        except (TypeError, ValueError):
            status, text = 0, ""
        if status == 404:
            decision = {"allowed": True, "status": "ROBOTS_ABSENT", "crawl_delay_s": 0, "matched_path": ""}
        elif status in (401, 403):
            decision = {"allowed": False, "status": "ROBOTS_FORBIDDEN", "crawl_delay_s": 0, "matched_path": ""}
        elif status < 200 or status >= 300:
            decision = {"allowed": False, "status": "ROBOTS_UNAVAILABLE", "crawl_delay_s": 0, "matched_path": ""}
        else:
            parsed = robots_allows(parse_robots(text), path)
            decision = {
                "allowed": parsed["allowed"],
                "status": "ROBOTS_ALLOWED" if parsed["allowed"] else "ROBOTS_DISALLOWED",
                "crawl_delay_s": parsed["crawl_delay_s"],
                "matched_path": parsed["matched_path"],
            }
    log["decision"] = "allow" if decision["allowed"] else "disallow"
    log["status"] = decision["status"]
    return {**decision, "log": log}
