"""Canonical Zero-Dependency LLM & Ollama HTTP Client (`forge/llm_client.py`).

Shared by `agent_team_hub.py` and `agent_engine.py` (single source of truth):
- Enforces non-redirecting HTTP (`_NoRedirectHandler`) so 301/302 redirects can NEVER bypass SSRF checks.
- Validates every LLM `base_url` against `validate_navigation_url` and locks `probe_ollama` strictly to
  loopback hosts (`127.0.0.1`, `localhost`, `::1`), excluding Luminara control/CDP ports.
- `luminara` reaches the code-distill Edge Gateway through Luminara Suite, which owns sign-in, limits and metering.
- Safely handles Gemini multi-part / safety blocks, Anthropic thinking / multi-block content, OpenAI
  `content: null`, OpenRouter `X-Title` + `response_format` 400 fallback, and 20s local Ollama timeouts.
"""

from __future__ import annotations

from functools import partial
import json
import os
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

from .cdp_client import CDPError, validate_navigation_url

ENCODING = "utf-8"
DEFAULT_INTERNAL_PORTS = frozenset({8795, 8796, 9229})
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

# Cloudflare rejects urllib's default agent (error 1010) in front of luminarasuite.com and luminarasi.app.
CLIENT_USER_AGENT = "LuminaraBrowser/5.0"

SUPPORTED_LLM_PROVIDERS = frozenset({"luminara", "ollama", "openrouter", "gemini", "anthropic", "openai", "custom"})
PROVIDER_DEFAULTS: dict[str, tuple[str, str]] = {
    "luminara": ("https://luminarasuite.com/api/providers/luminara/v1", "luminara-code"),
    "ollama": ("http://127.0.0.1:11434", "llama3.2"),
    "openrouter": ("https://openrouter.ai/api/v1", "anthropic/claude-3.5-sonnet"),
    "gemini": ("https://generativelanguage.googleapis.com/v1beta", "gemini-2.5-flash"),
    "anthropic": ("https://api.anthropic.com/v1", "claude-3-5-haiku-latest"),
    "openai": ("https://api.openai.com/v1", "gpt-4o-mini"),
    "custom": ("", "default"),
}


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Fail-closed redirect blocker preventing HTTP 3xx SSRF pivots to metadata or loopback control ports."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        raise urllib.error.HTTPError(req.full_url, code, f"Blocked HTTP {code} redirect in LLM client", headers, fp)


NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def luminara_env_config() -> dict[str, Any] | None:
    """Provider config from `LUMINARA_SUITE_API_KEY`, or None when the key is not set."""
    if not (key := os.environ.get("LUMINARA_SUITE_API_KEY", "").strip()):
        return None
    base, model = PROVIDER_DEFAULTS["luminara"]
    return {"provider": "luminara", "model": model, "base_url": base, "api_key": key, "configured": True}


class ToolFirewallBlockedError(ValueError):
    """Luminara Edge Gateway HTTP 422 TOOL_FIREWALL_BLOCKED error preserving confirmation token."""

    def __init__(self, message: str, *, code: str = "TOOL_FIREWALL_BLOCKED", reason: str = "", blocked_call: Any = None, confirmation_token: str = "") -> None:
        super().__init__(message)
        self.code, self.reason, self.blocked_call, self.confirmation_token = code, reason or message, blocked_call, confirmation_token


def _luminara_error(exc: urllib.error.HTTPError) -> ValueError:
    """Keep the Suite's or Edge Gateway's own reason (revoked key, plan cap, blocked tool) instead of a bare status."""
    try:
        try:
            payload = json.loads(exc.read(4096))
        finally:
            exc.close()
        if not isinstance(payload, dict):
            payload = {}
    except (OSError, ValueError, AttributeError):
        payload = {}
    err = payload.get("error")
    err_dict = err if isinstance(err, dict) else {}
    code = str(err_dict.get("code") or payload.get("code") or "").strip()
    reason = str(err_dict.get("reason") or err_dict.get("message") or (err if isinstance(err, str) else "") or exc.reason or "")[:200]
    confirm_tok = str(err_dict.get("confirmation_token") or payload.get("confirmation_token") or "").strip()
    if exc.code == 422 and (code == "TOOL_FIREWALL_BLOCKED" or confirm_tok):
        return ToolFirewallBlockedError(
            f"Luminara AI HTTP 422 ({code or 'TOOL_FIREWALL_BLOCKED'}): {reason}",
            code=code or "TOOL_FIREWALL_BLOCKED", reason=reason,
            blocked_call=err_dict.get("blocked_call") or payload.get("blocked_call"), confirmation_token=confirm_tok,
        )
    return ValueError(f"Luminara AI HTTP {exc.code}: {reason}")


class CompletionLimitError(ValueError):
    """The configured provider or transport reached the bounded call's output limit."""


def validate_llm_base_url(base_url: str, *, blocked_ports: frozenset[int] | None = None) -> str:
    """Validate an LLM endpoint URL against scheme/metadata/internal-control-port SSRF rules."""
    cleaned = (base_url or "").strip()
    if not cleaned:
        return ""
    ports = DEFAULT_INTERNAL_PORTS | (blocked_ports or frozenset())
    return validate_navigation_url(cleaned, allow_file=False, blocked_ports=ports)


def probe_ollama(base_url: str = "http://127.0.0.1:11434", *, timeout: float = 1.0, blocked_ports: frozenset[int] | None = None) -> dict[str, Any]:
    """Probe a loopback Ollama daemon (`/api/tags`) without following redirects; return `{running, models}`."""
    try:
        clean = validate_llm_base_url(base_url or "http://127.0.0.1:11434", blocked_ports=blocked_ports).rstrip("/")
        if (urllib.parse.urlparse(clean).hostname or "").lower().rstrip(".") not in _LOOPBACK_HOSTS:
            return {"running": False, "models": []}
        clean = clean[:-3] if clean.endswith("/v1") else clean
        req = urllib.request.Request(f"{clean}/api/tags", method="GET")
        with NO_REDIRECT_OPENER.open(req, timeout=max(0.2, min(float(timeout), 5.0))) as resp:
            if getattr(resp, "status", 200) != 200:
                return {"running": False, "models": []}
            data = json.loads(resp.read().decode(ENCODING))
        raw_models = data.get("models") if isinstance(data, dict) else []
        models = [str(m["name"]).strip() for m in (raw_models or []) if isinstance(m, dict) and isinstance(m.get("name"), str) and m["name"].strip()]
        models.sort(key=lambda m: 0 if m.lower().startswith(("luminara-code", "luminara-mini", "luminara-pro")) else 1)
        return {"running": True, "models": models}
    except Exception:  # noqa: BLE001
        return {"running": False, "models": []}


def _post_json_no_redirect(url: str, payload: dict[str, Any], headers: dict[str, str], timeout: float, *, max_bytes: int | None = None) -> dict[str, Any]:
    req = urllib.request.Request(url, data=json.dumps(payload, ensure_ascii=False).encode(ENCODING), headers={"User-Agent": CLIENT_USER_AGENT, **headers}, method="POST")
    with NO_REDIRECT_OPENER.open(req, timeout=timeout) as resp:
        raw = resp.read(max_bytes + 1) if max_bytes is not None else resp.read()
        if max_bytes is not None and len(raw) > max_bytes:
            raise CompletionLimitError("LLM response exceeds byte budget")
        data = json.loads(raw.decode(ENCODING))
    if not isinstance(data, dict):
        raise ValueError("LLM provider returned non-object JSON payload")
    return data


def _extract_gemini_text(data: dict[str, Any], *, bounded: bool = False) -> str:
    cands = data.get("candidates")
    if not isinstance(cands, list) or not cands or not isinstance(cands[0], dict):
        raise ValueError("Gemini returned no candidates")
    if bounded and cands[0].get("finishReason") == "MAX_TOKENS":
        raise CompletionLimitError("Gemini reached its output limit")
    content = cands[0].get("content")
    parts = content.get("parts") if isinstance(content, dict) else None
    if not isinstance(parts, list):
        raise ValueError("Gemini returned no content parts")
    texts = [p["text"] for p in parts if isinstance(p, dict) and isinstance(p.get("text"), str) and p["text"].strip() and not p.get("thought")]
    if not texts:
        texts = [p["text"] for p in parts if isinstance(p, dict) and isinstance(p.get("text"), str) and p["text"].strip()]
    joined = "\n".join(texts).strip()
    if not joined:
        raise ValueError("Gemini returned empty text content")
    return joined


def _extract_anthropic_text(data: dict[str, Any]) -> str:
    blocks = data.get("content")
    if not isinstance(blocks, list) or not blocks:
        raise ValueError("Anthropic returned no content blocks")
    texts = [b["text"] for b in blocks if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str) and b["text"].strip()]
    if not texts:
        texts = [b["text"] for b in blocks if isinstance(b, dict) and isinstance(b.get("text"), str) and b["text"].strip()]
    joined = "\n".join(texts).strip()
    if not joined:
        raise ValueError("Anthropic returned empty text content")
    return joined


def _extract_openai_text(data: dict[str, Any], *, bounded: bool = False) -> str:
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise ValueError("OpenAI-compatible provider returned no choices")
    if bounded and choices[0].get("finish_reason") == "length":
        raise CompletionLimitError("Provider reached its output limit")
    msg = choices[0].get("message")
    if not isinstance(msg, dict):
        raise ValueError("OpenAI-compatible provider returned malformed message")
    content = msg.get("content")
    if content is None:
        raise ValueError("OpenAI-compatible provider returned null content")
    if isinstance(content, str):
        cleaned = content.strip()
        if not cleaned:
            raise ValueError("OpenAI-compatible provider returned empty content")
        return cleaned
    if isinstance(content, list):
        parts = [p["text"] for p in content if isinstance(p, dict) and isinstance(p.get("text"), str) and p["text"].strip()]
        if joined := "\n".join(parts).strip():
            return joined
    raise ValueError("OpenAI-compatible provider returned unsupported content payload")


def call_llm_completion(
    provider: str, *, api_key: str, model: str, base_url: str, user_prompt: str,
    system_prompt: str = "", json_mode: bool = False, temperature: float = 0.2,
    max_tokens: int = 900, timeout: float | None = None,
    blocked_ports: frozenset[int] | None = None, bounded: bool = False, confirm_token: str = "",
) -> str:
    """Execute one non-redirecting LLM completion request across Gemini, Anthropic, or OpenAI-compatible APIs."""
    prov = (provider or "").strip().lower()
    if prov not in SUPPORTED_LLM_PROVIDERS:
        raise ValueError(f"Unsupported LLM provider: {provider!r}")
    if bounded and (type(max_tokens) is not int or not 1 <= max_tokens <= 1024):
        raise ValueError("Bounded completions require a token limit from 1 to 1024")
    post = partial(_post_json_no_redirect, max_bytes=65536) if bounded else _post_json_no_redirect
    def_base, def_model = PROVIDER_DEFAULTS.get(prov, ("", "default"))
    eff_model = (model or "").strip() or def_model
    eff_timeout = float(timeout) if timeout is not None else (20.0 if prov == "ollama" else 15.0)
    raw_base = (base_url or "").strip() or def_base
    if not raw_base:
        raise ValueError(f"Missing base_url for provider {prov!r}")
    eff_base = validate_llm_base_url(raw_base, blocked_ports=blocked_ports).rstrip("/")
    if not eff_base:
        raise CDPError(f"Invalid base_url for provider {prov!r}")

    if prov == "gemini":
        url = f"{eff_base}/models/{urllib.parse.quote(eff_model, safe='')}:generateContent"
        gen_cfg: dict[str, Any] = {"temperature": temperature}
        if bounded:
            gen_cfg["maxOutputTokens"] = max_tokens
        if json_mode:
            gen_cfg["responseMimeType"] = "application/json"
        body: dict[str, Any] = {
            "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
            "generationConfig": gen_cfg,
        }
        if system_prompt.strip():
            body["systemInstruction"] = {"parts": [{"text": system_prompt}]}
        data = post(url, body, {"Content-Type": "application/json", "x-goog-api-key": api_key}, eff_timeout)
        return _extract_gemini_text(data, bounded=bounded)

    if prov == "anthropic":
        body = {
            "model": eff_model,
            "max_tokens": max_tokens if bounded else max(64, int(max_tokens)),
            "messages": [{"role": "user", "content": user_prompt}],
        }
        if system_prompt.strip():
            body["system"] = system_prompt
        hdrs = {"Content-Type": "application/json", "x-api-key": api_key, "anthropic-version": "2023-06-01"}
        data = post(f"{eff_base}/messages", body, hdrs, eff_timeout)
        if bounded and data.get("stop_reason") == "max_tokens":
            raise CompletionLimitError("Anthropic reached its output limit")
        return _extract_anthropic_text(data)

    if prov == "ollama" and not eff_base.endswith("/v1"):
        eff_base = f"{eff_base}/v1"
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {api_key or 'ollama'}"}
    if prov == "openrouter":
        headers["X-Title"] = "Luminara Browser"
    if prov == "luminara" and confirm_token.strip():
        headers["X-Luminara-Confirm-Token"] = confirm_token.strip()
    messages: list[dict[str, str]] = []
    if system_prompt.strip():
        messages.append({"role": "system", "content": system_prompt})
    messages.append({"role": "user", "content": user_prompt})
    body = {"model": eff_model, "temperature": temperature, "messages": messages}
    if prov == "luminara":
        body["reasoning_effort"] = "none"
    if bounded or prov == "luminara":
        body["max_tokens"] = max_tokens
    if json_mode:
        body["response_format"] = {"type": "json_object"}
    endpoint = f"{eff_base}/chat/completions"
    try:
        try:
            data = post(endpoint, body, headers, eff_timeout)
        except urllib.error.HTTPError as exc:
            retry_codes = (400,) if prov == "luminara" else (400, 422)
            if not (json_mode and not bounded and exc.code in retry_codes):
                raise
            exc.close()
            body.pop("response_format", None)
            data = post(endpoint, body, headers, eff_timeout)
    except urllib.error.HTTPError as exc:
        if prov == "luminara":
            raise _luminara_error(exc) from exc
        raise
    return _extract_openai_text(data, bounded=bounded)


__all__ = [
    "CLIENT_USER_AGENT", "DEFAULT_INTERNAL_PORTS", "NO_REDIRECT_OPENER", "PROVIDER_DEFAULTS",
    "SUPPORTED_LLM_PROVIDERS", "ToolFirewallBlockedError", "call_llm_completion",
    "luminara_env_config", "probe_ollama", "validate_llm_base_url",
]
