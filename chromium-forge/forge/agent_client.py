"""Zero-dependency Python client for Luminara's agent-native browser API."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any


class LuminaraAPIError(RuntimeError):
    def __init__(self, status: int, outcome: str, message: str, next_action: str) -> None:
        super().__init__(f"Luminara API HTTP {status} ({outcome}): {message}. {next_action}")
        self.status = status
        self.outcome = outcome
        self.next_action = next_action


class LuminaraAgentClient:
    """Small synchronous client suitable for any Python agent runtime."""

    def __init__(self, base_url: str = "http://127.0.0.1:8796", *, token: str = "", agent_id: str = "external-agent", timeout: float = 60.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.agent_id = agent_id
        self.timeout = timeout

    def _post(self, operation: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        body = {**(payload or {}), "agent_id": self.agent_id}
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        request = urllib.request.Request(
            f"{self.base_url}/api/agent/v1/{operation}",
            data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:  # noqa: S310 - caller chooses loopback base
                result = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                try:
                    details = json.load(exc)
                except (ValueError, UnicodeError):
                    details = {}
            if not isinstance(details, dict):
                details = {}
            hint = ("Check the agent credentials and permissions." if exc.code in {401, 403}
                    else "Check the endpoint and request parameters.")
            raise LuminaraAPIError(exc.code, str(details.get("outcome", "http_error")),
                                   str(details.get("error", exc.reason)), str(details.get("next_action", hint))) from exc
        except urllib.error.URLError as exc:
            raise LuminaraAPIError(0, "disconnected", "Cannot reach the daemon",
                                   "Check the daemon address and connect again.") from exc
        if not isinstance(result, dict):
            raise RuntimeError("Luminara API returned a non-object response")
        return result

    def connect(self) -> dict[str, Any]:
        return self._post("connect")

    def observe(self, *, target_id: str | None = None, query: str = "", interactive_only: bool = False) -> dict[str, Any]:
        return self._post("observe", {"target_id": target_id, "query": query, "interactive_only": interactive_only})

    def act(self, action: str = "", *, instruction: str = "", **kwargs: Any) -> dict[str, Any]:
        return self._post("act", {**({"action": action} if action else {}), "instruction": instruction, **kwargs})

    def extract(self, *, target_id: str | None = None, schema: dict[str, Any] | None = None,
                fmt: str = "json", save_recipe: bool = False, recipe: dict | None = None,
                recipe_id: str | None = None, urls: list[str] | None = None) -> dict[str, Any]:
        payload = {"target_id": target_id, "schema": schema, "format": fmt}
        if save_recipe:
            payload["save_recipe"] = True
        if recipe is not None:
            payload["recipe"] = recipe
        if recipe_id is not None:
            payload["recipe_id"] = recipe_id
        if urls is not None:
            payload["urls"] = urls
        return self._post("extract", payload)

    def scrape(self, urls: str | list[str], *, fmt: str = "json", concurrency: int = 4) -> dict[str, Any]:
        payload = {"format": fmt, "concurrency": concurrency}
        payload["url" if isinstance(urls, str) else "urls"] = urls
        return self._post("scrape", payload)

    def start_batch(self, urls: list[str], *, concurrency: int = 4, recipe: dict | None = None) -> dict[str, Any]:
        body = {"mode": "start", "urls": urls, "concurrency": concurrency}
        if recipe is not None:
            body["recipe"] = recipe
        return self._post("scrape", body)

    def _batch_request(self, mode: str, handle: dict, **options) -> dict[str, Any]:
        return self._post("scrape", {"mode": mode, "job_id": handle["job_id"],
                                     "job_token": handle["job_token"], **options})

    def batch_progress(self, handle: dict, *, cursor: int = 0, limit: int = 20) -> dict[str, Any]:
        return self._batch_request("progress", handle, cursor=cursor, limit=limit)

    def resume_batch(self, handle: dict) -> dict[str, Any]:
        return self._batch_request("resume", handle)

    def cancel_batch(self, handle: dict) -> dict[str, Any]:
        return self._batch_request("cancel", handle)

    def assist(self, goal: str, *, start_url: str = "", max_steps: int = 8, target_id: str | None = None) -> dict[str, Any]:
        return self._post("assist", {"goal": goal, "start_url": start_url, "max_steps": max_steps, "target_id": target_id})

    def repair(self, *, target_id: str, schema: dict, evidence: list[dict], max_steps: int = 2,
               max_tokens: int = 1024, cancel_id: str | None = None) -> dict[str, Any]:
        body = {"mode": "repair", "target_id": target_id, "schema": schema, "evidence": evidence,
                "max_steps": max_steps, "max_tokens": max_tokens}
        if cancel_id is not None:
            body["cancel_id"] = cancel_id
        return self._post("assist", body)

    def cancel_repair(self, cancel_id: str) -> dict[str, Any]:
        return self._post("assist", {"mode": "cancel_repair", "cancel_id": cancel_id})


__all__ = ["LuminaraAgentClient", "LuminaraAPIError"]
