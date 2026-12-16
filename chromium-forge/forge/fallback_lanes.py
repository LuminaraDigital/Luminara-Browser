"""Choose the next lane after a page read does not complete.

A lane names who acts next and whether Luminara may act alone. Isolation protects the
user from a page; it is never a route around a site's refusal, a login or a challenge.
Only ``retry_later`` is automatic, and it honours the throttle's Retry-After delay.
"""

from __future__ import annotations

from typing import Any
from urllib.parse import urlsplit

LANE_SCHEMA = "luminara.fallback-lane/v1"

# Files that run code or unpack it. Open them only in a disposable environment.
_RISKY_SUFFIXES = (
    ".exe", ".msi", ".msix", ".appx", ".bat", ".cmd", ".ps1", ".scr", ".dll", ".jar",
    ".dmg", ".pkg", ".app", ".apk", ".deb", ".rpm", ".appimage", ".sh",
    ".zip", ".7z", ".rar", ".tar", ".gz", ".tgz", ".iso", ".img", ".vhd", ".vhdx",
)
_REFUSALS = {"ROBOTS_DISALLOWED", "ROBOTS_FORBIDDEN", "ROBOTS_UNAVAILABLE"}


def _lane(lane: str, reason: str, user_action: str, automatic: bool = False) -> dict[str, Any]:
    return {"schema": LANE_SCHEMA, "lane": lane, "reason": reason, "automatic": automatic,
            "user_action": user_action}


def plan_fallback(item: dict[str, Any]) -> dict[str, Any] | None:
    """Return the next lane for one bulk or fetch outcome, or None when nothing remains."""
    status = str(item.get("status") or "")
    if status in {"COMPLETED", "CANCELLED"} or item.get("ok") is True:
        return None
    http = item.get("http_status") or 0
    path = urlsplit(str(item.get("url") or "")).path.lower()
    if status in _REFUSALS or http in {403, 451}:
        return _lane("respect_refusal", status or f"HTTP {http}",
                     "The site declined automated access. Open it yourself if you have the right to.")
    if status == "PAUSED_HUMAN_HANDOFF" or item.get("gate_type") or http in {401, 407}:
        return _lane("human_handoff", str(item.get("gate_type") or f"HTTP {http}"),
                     "Sign in or complete the check yourself, then resume.")
    if status == "ROBOTS_CRAWL_DELAY" or http in {429, 503}:
        return _lane("retry_later", status or f"HTTP {http}", "None. Luminara waits, then retries once.",
                     automatic=bool(item.get("retryable", status == "ROBOTS_CRAWL_DELAY")))
    if path.endswith(_RISKY_SUFFIXES):
        return _lane("isolated_sandbox", "executable_or_archive",
                     "Approve opening it in a disposable sandbox. Nothing persists after closing.")
    if item.get("handoff"):
        return _lane("rendered_read", "page_requires_scripts", "Open the page in a tab and share it read-only.")
    return _lane("report", str(item.get("error") or status or "unknown"), "Review the error. No action is taken.")
