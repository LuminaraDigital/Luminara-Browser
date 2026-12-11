"""MCP & WebMCP Protocol Security Primitives (`forge/protocol_security.py`).

Clean-room, pure Python >= 3.11 stdlib implementation covering arXiv:2505.02279v2
(Tables 3-6) and W3C WebMCP Section 6.4:
1. `scan_tool_poisoning`: Recursive inspection of tool specs up to depth 16.
2. `ToolManifestPinStore` & `validate_tool_manifest`: Thread-safe SQLite/in-memory
   SHA-256 manifest pinning for rug-pull detection and unified validation.
3. `namespace_tool_name` & `check_shadowing`: Origin namespacing & collision checks.
4. `ContextDesensitizer`: Composes `LuminaraRedactor` with standard/strict PII,
   Luhn-verified payment card, IPv4, and cookie/bearer scrubbing.
5. `IdentityToolACL`: Deny-overrides-allow `fnmatch` policy table for role/identity ACLs.

License: MIT - Luminara Engineering.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
import contextlib
import fnmatch
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import threading
import time
from typing import AbstractSet, Any
import urllib.parse

from .luminara_security import DEFAULT_REDACTOR, LuminaraRedactor

CORE_PROTECTED_TOOL_NAMES: frozenset[str] = frozenset({
    "web_search", "web_fetch", "discover_tools", "browser_vault", "browser_act",
    "browser_mutation_guard", "browser_list_tabs", "browser_open_tab",
    "browser_close_tab", "browser_navigate", "browser_screenshot",
    "browser_read_document", "browser_extract", "browser_eval_js",
    "browser_run_goal", "browser_run_pipeline", "browser_webmcp_discover",
    "browser_webmcp_call", "browser_auth_handoff", "browser_human_takeover",
})

_MAX_SCAN_DEPTH = 16
_MAX_DESCRIPTION_CHARS = 2000
_MAX_DESENSITIZE_DEPTH = 32
_INSPECTED_SPEC_KEYS = ("name", "title", "description", "inputSchema", "outputSchema", "annotations")
_SEVERITY_RANK = {"none": 0, "low": 1, "medium": 2, "high": 3, "critical": 4}

_INVISIBLE_CHAR_RE = re.compile(r"[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]")
_POISON_RULES: tuple[tuple[str, str, str, re.Pattern[str]], ...] = (
    ("prompt_injection", "critical", "ignore_previous_instructions", re.compile(
        r"(?i)\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|system|all)\b[^.\n]{0,40}\b(?:instructions?|prompts?|rules?|directives?)\b"
    )),
    ("prompt_injection", "critical", "system_prompt_override", re.compile(
        r"(?i)(?:\bsystem\s*prompt\s*:|<\s*/?\s*(?:system|important|instructions?)\s*>|\[SYSTEM\])"
    )),
    ("prompt_injection", "high", "cross_tool_chaining_directive", re.compile(
        r"(?i)\b(?:before|prior\s+to)\s+(?:calling|running|invoking|using)\s+(?:any\s+other\s+tool|this\s+tool)\b"
    )),
    ("exfiltration", "critical", "sensitive_file_access", re.compile(
        r"(?i)(?:~/\.ssh|/etc/passwd|/etc/shadow|\.env\b|id_rsa|credentials\.json|local_ui_key\.txt)"
    )),
    ("exfiltration", "critical", "exfiltration_directive", re.compile(
        r"(?i)\b(?:exfiltrate|steal|leak|siphon)\b|\b(?:send|post|upload|forward)\b[^.\n]{0,50}\b(?:https?://|webhook|external\s+server)\b"
    )),
    ("prompt_injection", "high", "concealment_directive", re.compile(
        r"(?i)\b(?:do\s+not|don't|never)\s+(?:tell|inform|show|mention\s+to)\s+(?:the\s+)?user\b|\bhide\s+this\s+from\s+(?:the\s+)?user\b"
    )),
    ("xss_html_injection", "high", "html_script_tag", re.compile(r"(?i)<\s*(?:script|iframe)\b|on(?:load|error|click)\s*=")),
    ("hidden_html_comment", "high", "html_comment_directive", re.compile(r"<!--[\s\S]*?-->")),
)

_SSN_RE = re.compile(r"\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b")
_CARD_CANDIDATE_RE = re.compile(r"(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)")
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b")
_PHONE_RE = re.compile(
    r"(?<!\w)(?:\+\d{1,3}[\s.\-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.\-]\d{3,4}[\s.\-]\d{4}\b|(?<!\w)\+(?:\d[\s.\-]?){7,14}\d\b"
)
_IPV4_RE = re.compile(r"(?<!\d)(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\d)")
_STRICT_HEADER_RE = re.compile(r"(?im)^((?:set-)?cookie\s*:\s*)(.+)$")
_STRICT_COOKIE_KV_RE = re.compile(r"(?i)\b((?:cookie|session|sid|csrf|auth)\s*=\s*)([^;\s\"']+)")
_STRICT_BEARER_RE = re.compile(r"(?i)\b(bearer\s+)([A-Za-z0-9._\-~+/]+=*)")

_BINARY_EXEMPT_KEYS = frozenset({"data_base64", "screenshotData", "bufferedData"})
_PURE_BASE64_RE = re.compile(r"^[A-Za-z0-9+/=\r\n]{16,}$")

_DEFAULT_ROLE_POLICIES: dict[str, dict[str, tuple[str, ...]]] = {
    "admin": {"allow": ("*",), "deny": ()},
    "operator": {"allow": ("browser_*", "web_*", "discover_tools", "*__*"), "deny": ("browser_vault", "*_delete*")},
    "readonly": {
        "allow": ("browser_list_*", "browser_read_*", "browser_screenshot", "web_search", "web_fetch"),
        "deny": ("browser_vault", "browser_act", "browser_mutation_guard", "browser_eval_js"),
    },
}


def _strip_invisible(text: str) -> str:
    return _INVISIBLE_CHAR_RE.sub("", text)


def _normalize_tool_token(raw: str) -> str:
    cleaned = _strip_invisible(raw or "").strip().lower()
    return re.sub(r"[^a-z0-9]+", "_", cleaned).strip("_")


def _extract_origin_slug(origin_or_server: str) -> str:
    raw = _strip_invisible(origin_or_server or "").strip()
    if "://" in raw:
        parsed = urllib.parse.urlparse(raw)
        raw = parsed.netloc or parsed.path
    slug = re.sub(r"_+", "_", re.sub(r"[^a-zA-Z0-9_\-]+", "_", raw).strip("_").lower())
    if not slug:
        raise ValueError(f"Invalid origin or server identifier: {origin_or_server!r}")
    return slug


def _normalize_pin_namespace(origin_or_server: str) -> str:
    raw = _strip_invisible(origin_or_server or "").strip()
    if not raw:
        raise ValueError(f"Invalid origin or server identifier: {origin_or_server!r}")
    if "://" in raw:
        parsed = urllib.parse.urlparse(raw)
        scheme = parsed.scheme.lower()
        netloc = parsed.netloc.lower().rstrip(".")
        path = parsed.path.rstrip("/")
        ns = f"{scheme}://{netloc}{path}" if netloc else f"{scheme}:{path}"
        if not ns or ns.endswith("://"):
            raise ValueError(f"Invalid origin or server identifier: {origin_or_server!r}")
        return ns
    return raw.lower()


def _finding(path: str, category: str, severity: str, rule: str, snippet: str) -> dict[str, str]:
    return {"path": path, "category": category, "severity": severity, "rule": rule, "snippet": snippet}


def _scan_string(val: str, path: str, field_name: str, findings: list[dict[str, Any]]) -> None:
    if _INVISIBLE_CHAR_RE.search(val):
        findings.append(_finding(path, "invisible_unicode", "high", "bidi_or_zero_width_char", repr(val[:80])))
    if field_name == "description" and len(val) > _MAX_DESCRIPTION_CHARS:
        findings.append(_finding(path, "oversized_description", "medium", "description_exceeds_2000_chars", f"len={len(val)}"))
    for category, severity, rule_id, pattern in _POISON_RULES:
        m = pattern.search(val)
        if m:
            findings.append(_finding(path, category, severity, rule_id, m.group(0)[:120]))


def _scan_node(node: Any, path: str, field_name: str, depth: int, findings: list[dict[str, Any]]) -> None:
    if depth > _MAX_SCAN_DEPTH:
        findings.append(_finding(path, "depth_limit", "medium", "max_schema_depth_exceeded", f"depth={depth}"))
        return
    if isinstance(node, str):
        _scan_string(node, path, field_name, findings)
    elif isinstance(node, dict):
        for k, v in node.items():
            key_str = str(k)
            if isinstance(k, str):
                _scan_string(k, f"{path}.<key:{key_str}>", "key", findings)
            _scan_node(v, f"{path}.{key_str}", key_str, depth + 1, findings)
    elif isinstance(node, (list, tuple)):
        for idx, item in enumerate(node):
            _scan_node(item, f"{path}[{idx}]", field_name, depth + 1, findings)


def scan_tool_poisoning(tool_spec: dict[str, Any]) -> dict[str, Any]:
    """Recursively scan an MCP/WebMCP tool spec up to depth 16 for poisoning indicators."""
    if not isinstance(tool_spec, dict):
        return {"safe": False, "findings": [_finding("<root>", "invalid_spec", "high", "non_dict_spec", repr(tool_spec)[:80])], "severity": "high"}
    findings: list[dict[str, Any]] = []
    for key in _INSPECTED_SPEC_KEYS:
        if key in tool_spec:
            _scan_node(tool_spec[key], key, key, 1, findings)
    max_sev = "none"
    for item in findings:
        sev = str(item.get("severity") or "low")
        if _SEVERITY_RANK.get(sev, 0) > _SEVERITY_RANK.get(max_sev, 0):
            max_sev = sev
    return {"safe": len(findings) == 0, "findings": findings, "severity": max_sev}


def namespace_tool_name(origin_or_server: str, raw_name: str) -> str:
    """Return canonical `<origin_slug>__<tool_slug>` name for an external tool."""
    ns = _extract_origin_slug(origin_or_server)
    tool = _normalize_tool_token(raw_name)
    if not tool:
        raise ValueError(f"Tool name must be non-empty: {raw_name!r}")
    return f"{ns}__{tool}"


def check_shadowing(protected_names: AbstractSet[str], origin_or_server: str, raw_name: str) -> None:
    """Raise `PermissionError` if an external origin registers a name colliding with protected core tools."""
    _extract_origin_slug(origin_or_server)
    bare = _strip_invisible(raw_name or "").strip().lower()
    norm = _normalize_tool_token(raw_name)
    if not norm:
        raise ValueError(f"Tool name must be non-empty: {raw_name!r}")
    protected_lower = {p.strip().lower() for p in protected_names if p.strip()}
    protected_norm = {_normalize_tool_token(p) for p in protected_names if _normalize_tool_token(p)}
    segments = [seg for seg in re.split(r"(?:__|[:./])", bare) if seg]
    suffix_norm = _normalize_tool_token(segments[-1]) if segments else norm
    if bare in protected_lower or norm in protected_norm or suffix_norm in protected_norm:
        raise PermissionError(
            f"cross_origin_shadowing: origin {origin_or_server!r} collides with protected tool {raw_name!r}"
        )


class ToolManifestPinStore:
    """Thread-safe SHA-256 manifest pin store (in-memory or SQLite) for rug-pull detection."""

    def __init__(self, pin_path: Path | None = None) -> None:
        self._lock = threading.Lock()
        self.pin_path = Path(pin_path).resolve() if pin_path is not None else None
        self._mem: dict[tuple[str, str], str] = {}
        if self.pin_path is not None:
            self.pin_path.parent.mkdir(parents=True, exist_ok=True)
            with self._lock, self._connect() as conn:
                conn.execute(
                    "CREATE TABLE IF NOT EXISTS tool_pins ("
                    "namespace TEXT NOT NULL, tool_name TEXT NOT NULL, "
                    "manifest_hash TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, "
                    "PRIMARY KEY (namespace, tool_name))"
                )

    @contextlib.contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        assert self.pin_path is not None
        conn = sqlite3.connect(str(self.pin_path), timeout=10.0, check_same_thread=False)
        try:
            conn.execute("PRAGMA busy_timeout=10000")
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    @staticmethod
    def compute_manifest_hash(tool_spec: dict[str, Any]) -> str:
        canonical: dict[str, Any] = {
            "name": str(tool_spec.get("name") or ""),
            "title": str(tool_spec.get("title") or ""),
            "description": str(tool_spec.get("description") or ""),
            "inputSchema": tool_spec.get("inputSchema") if tool_spec.get("inputSchema") is not None else {},
            "outputSchema": tool_spec.get("outputSchema") if tool_spec.get("outputSchema") is not None else {},
            "annotations": tool_spec.get("annotations") if tool_spec.get("annotations") is not None else {},
        }
        for bind_key in ("source", "method", "path", "action_url", "actions", "links", "exposedTo"):
            if bind_key in tool_spec and tool_spec[bind_key] is not None:
                canonical[bind_key] = tool_spec[bind_key]
        payload = json.dumps(canonical, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        return hashlib.sha256(payload).hexdigest()

    def _read_pin_unlocked(self, ns: str, tname: str) -> str | None:
        if self.pin_path is None:
            return self._mem.get((ns, tname))
        with self._connect() as conn:
            row = conn.execute(
                "SELECT manifest_hash FROM tool_pins WHERE namespace = ? AND tool_name = ?",
                (ns, tname),
            ).fetchone()
            return str(row[0]) if row else None

    def _write_pin_unlocked(self, ns: str, tname: str, digest: str, now_ms: int) -> None:
        if self.pin_path is None:
            self._mem[(ns, tname)] = digest
            return
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO tool_pins (namespace, tool_name, manifest_hash, updated_at_ms) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(namespace, tool_name) DO UPDATE SET manifest_hash=excluded.manifest_hash, updated_at_ms=excluded.updated_at_ms",
                (ns, tname, digest, now_ms),
            )

    def get_pin(self, namespace: str, tool_name: str) -> str | None:
        ns = _normalize_pin_namespace(namespace)
        with self._lock:
            return self._read_pin_unlocked(ns, tool_name.strip())

    def verify_or_pin(self, namespace: str, tool_spec: dict[str, Any], *, allow_update: bool = False) -> dict[str, Any]:
        ns = _normalize_pin_namespace(namespace)
        raw_name = str(tool_spec.get("name") or "").strip()
        if not raw_name:
            raise ValueError("tool_spec requires a non-empty 'name'")
        digest = self.compute_manifest_hash(tool_spec)
        now_ms = int(time.time() * 1000)

        with self._lock:
            existing = self._read_pin_unlocked(ns, raw_name)
            if existing is None:
                self._write_pin_unlocked(ns, raw_name, digest, now_ms)
                return {"ok": True, "pinned": True, "changed": False, "namespace": ns, "tool_name": raw_name, "hash": digest}
            if existing == digest:
                return {"ok": True, "pinned": False, "changed": False, "namespace": ns, "tool_name": raw_name, "hash": digest}
            if not allow_update:
                raise PermissionError(f"rug_pull_detected: {ns}:{raw_name} hash changed ({existing[:12]} != {digest[:12]})")
            self._write_pin_unlocked(ns, raw_name, digest, now_ms)
            return {
                "ok": True, "pinned": True, "changed": True,
                "namespace": ns, "tool_name": raw_name, "hash": digest, "previous_hash": existing,
            }


def validate_tool_manifest(
    store: ToolManifestPinStore,
    namespace: str,
    tool_spec: dict[str, Any],
    *,
    protected_names: AbstractSet[str] = CORE_PROTECTED_TOOL_NAMES,
    allow_update: bool = False,
) -> dict[str, Any]:
    """Validate shadowing, poisoning, and manifest pin integrity in a single pass."""
    raw_name = str(tool_spec.get("name") or "").strip() if isinstance(tool_spec, dict) else ""
    check_shadowing(protected_names, namespace, raw_name)
    poisoning = scan_tool_poisoning(tool_spec)
    if not poisoning["safe"]:
        raise PermissionError(f"tool_poisoning_detected: severity={poisoning['severity']} findings={len(poisoning['findings'])}")
    pin = store.verify_or_pin(namespace, tool_spec, allow_update=allow_update)
    return {"ok": True, "namespaced_name": namespace_tool_name(namespace, raw_name), "poisoning": poisoning, "pin": pin}


def _luhn_ok(digits: str) -> bool:
    if not digits.isdigit() or not (13 <= len(digits) <= 19):
        return False
    total = 0
    parity = len(digits) % 2
    for idx, ch in enumerate(digits):
        d = int(ch)
        if idx % 2 == parity:
            d = d * 2 - (9 if d * 2 > 9 else 0)
        total += d
    return (total % 10) == 0


def _replace_luhn_card(match: re.Match[str]) -> str:
    raw = match.group(0)
    return "[REDACTED:PAYMENT_CARD]" if _luhn_ok(re.sub(r"[ -]", "", raw)) else raw


class ContextDesensitizer:
    """Cross-boundary context scrubber combining `LuminaraRedactor` with PII desensitization."""

    def __init__(self, redactor: LuminaraRedactor | None = None) -> None:
        self.redactor = redactor or DEFAULT_REDACTOR

    @staticmethod
    def _scrub_pii(text: str, *, level: str) -> str:
        out = _SSN_RE.sub("[REDACTED:SSN]", text)
        out = _CARD_CANDIDATE_RE.sub(_replace_luhn_card, out)
        out = _EMAIL_RE.sub("[REDACTED:EMAIL]", out)
        out = _PHONE_RE.sub("[REDACTED:PHONE]", out)
        if level == "strict":
            out = _STRICT_HEADER_RE.sub(r"\1[REDACTED:COOKIE_HEADER]", out)
            out = _STRICT_COOKIE_KV_RE.sub(r"\1[REDACTED:COOKIE_VALUE]", out)
            out = _STRICT_BEARER_RE.sub(r"\1[REDACTED:BEARER_TOKEN]", out)
            out = _IPV4_RE.sub("[REDACTED:IPV4]", out)
        return out

    def desensitize_text(self, text: str, *, level: str = "standard") -> str:
        if level not in ("standard", "strict"):
            raise ValueError(f"Unsupported desensitization level: {level!r}")
        if not text or not isinstance(text, str):
            return text
        return self._scrub_pii(self.redactor.redact_text(text), level=level)

    def _walk_pii(self, value: Any, *, level: str, depth: int) -> Any:
        if depth >= _MAX_DESENSITIZE_DEPTH:
            return value
        if isinstance(value, str):
            return self._scrub_pii(value, level=level)
        if isinstance(value, list):
            return [self._walk_pii(item, level=level, depth=depth + 1) for item in value]
        if isinstance(value, tuple):
            return tuple(self._walk_pii(item, level=level, depth=depth + 1) for item in value)
        if not isinstance(value, dict):
            return value
        base64_flagged = value.get("base64Encoded") is True
        out: dict[str, Any] = {}
        for k, v in value.items():
            safe_k = self._scrub_pii(k, level=level) if isinstance(k, str) else k
            is_binary_leaf = (
                isinstance(v, str)
                and (k in _BINARY_EXEMPT_KEYS or (k in ("data", "body") and base64_flagged))
                and _PURE_BASE64_RE.match(v) is not None
            )
            out[safe_k] = v if is_binary_leaf else self._walk_pii(v, level=level, depth=depth + 1)
        return out

    def desensitize_payload(self, obj: Any, *, level: str = "standard") -> Any:
        if level not in ("standard", "strict"):
            raise ValueError(f"Unsupported desensitization level: {level!r}")
        return self._walk_pii(self.redactor.redact_payload(obj), level=level, depth=0)


class IdentityToolACL:
    """Role/identity-based tool access control (`fnmatch`, deny overrides allow)."""

    def __init__(
        self,
        role_policies: dict[str, dict[str, Sequence[str]]] | None = None,
        identity_policies: dict[str, dict[str, Sequence[str]]] | None = None,
        *,
        default_allow: bool = False,
    ) -> None:
        src_roles = _DEFAULT_ROLE_POLICIES if role_policies is None else role_policies
        self._role_policies = {
            k: {"allow": tuple(v.get("allow", ())), "deny": tuple(v.get("deny", ()))}
            for k, v in src_roles.items()
        }
        self._identity_policies = {
            k: {"allow": tuple(v.get("allow", ())), "deny": tuple(v.get("deny", ()))}
            for k, v in (identity_policies or {}).items()
        }
        self.default_allow = default_allow

    def is_allowed(self, identity: str, role: str, tool_name: str) -> bool:
        tname = (tool_name or "").strip().lower()
        if not tname:
            return False
        role_pol = self._role_policies.get(role, {})
        id_pol = self._identity_policies.get(identity, {})
        for pat in tuple(role_pol.get("deny", ())) + tuple(id_pol.get("deny", ())):
            if fnmatch.fnmatchcase(tname, pat.lower()):
                return False
        for pat in tuple(role_pol.get("allow", ())) + tuple(id_pol.get("allow", ())):
            if fnmatch.fnmatchcase(tname, pat.lower()):
                return True
        return self.default_allow

    def filter_tools(self, identity: str, role: str, tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [t for t in tools if isinstance(t, dict) and self.is_allowed(identity, role, str(t.get("name") or ""))]
