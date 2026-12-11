"""Canonical Security Primitives: Path Containment (`safe_join`) & Loopback HTTP Guard (`forge/http_base.py`).

Eliminates duplicated HTTP scaffolding across `studio.py` and `agent_server.py` while enforcing:
1. `safe_join`: Blocks `..` traversal, Windows drive resets (`C:/...`), and POSIX root anchors (`/...`).
2. `LoopbackHTTPServer` + `LoopbackJSONHandler`:
   - Strict `Host` validation (`127.0.0.1`, `localhost`, `[::1]`) blocking DNS rebinding.
   - Exact port-matching on unkeyed loopback `Origin` headers (blocks cross-port local dev server CSRF/scraping)
     and rejects `Sec-Fetch-Site: same-site` / `cross-site` and `Origin: null` unless authenticated.
   - Mandatory `Content-Type: application/json` on `POST` (blocks `<form>` / `no-cors` CSRF).
   - Bounded `MAX_BODY_BYTES = 2 MiB`, `0o600` atomic `local_ui_key.txt`, and `timeout = 30.0s`.
"""

from __future__ import annotations

from collections.abc import Iterator
import contextlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import secrets
import socket
import sqlite3
import ssl
import threading
from typing import Any
import urllib.parse

ENCODING = "utf-8"
MAX_BODY_BYTES = 2 * 1024 * 1024
ALLOWED_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "[::1]", "::1"})


class SafePathError(ValueError):
    """Raised when an archive, patch, list, or checkpoint path escapes its sandbox root."""


def safe_join(root: Path, *rel_parts: str) -> Path:
    """Resolve `rel_parts` strictly inside `root`, rejecting drive letters, root anchors, and `..`."""
    root_resolved = root.resolve()
    cleaned_segments: list[str] = []
    for raw in rel_parts:
        norm = raw.replace("\\", "/")
        win_probe = PureWindowsPath(raw)
        posix_probe = PurePosixPath(norm)
        if win_probe.drive or win_probe.root or posix_probe.is_absolute():
            raise SafePathError(f"Absolute or drive-anchored path rejected: {raw!r}")
        for seg in posix_probe.parts:
            if seg in ("", "."):
                continue
            if seg == ".." or ":" in seg:
                raise SafePathError(f"Path traversal segment rejected in {raw!r}")
            cleaned_segments.append(seg)

    candidate = root_resolved.joinpath(*cleaned_segments).resolve()
    if candidate != root_resolved and not candidate.is_relative_to(root_resolved):
        raise SafePathError(f"Resolved path {candidate} escapes root {root_resolved}")
    return candidate


def atomic_write_private(path: Path, content: str) -> None:
    """Atomically write UTF-8 text with owner-only (`0o600`) file permissions (zero TOCTOU)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f".{path.name}.{secrets.token_hex(6)}.tmp")
    fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding=ENCODING, newline="\n") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(str(tmp_path), str(path))
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def ensure_local_ui_key(forge_root: Path) -> str:
    """Load or atomically generate an owner-only (`0o600`) 256-bit local UI key."""
    out_dir = forge_root / "outputs"
    out_dir.mkdir(parents=True, exist_ok=True)
    key_file = out_dir / "local_ui_key.txt"
    if key_file.exists():
        existing = key_file.read_text(encoding=ENCODING).strip()
        if len(existing) >= 32:
            return existing
    token = secrets.token_hex(32)
    atomic_write_private(key_file, token + "\n")
    return token


def _extract_host_only(host_header: str) -> str:
    h = (host_header or "").strip().lower().rstrip(".")
    if not h:
        return ""
    if h.startswith("["):
        end = h.find("]")
        return h[: end + 1] if end != -1 else h
    return h.split(":", 1)[0].rstrip(".")


def is_valid_loopback_host(host_header: str) -> bool:
    return _extract_host_only(host_header) in ALLOWED_LOOPBACK_HOSTS


class LoopbackHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True

    def handle_error(self, request: object, client_address: object) -> None:
        import sys

        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError)):
            return
        super().handle_error(request, client_address)


class LoopbackJSONHandler(BaseHTTPRequestHandler):
    """Hardened loopback HTTP handler shared by Studio (`:8795`) and Agent Daemon (`:8796`)."""

    timeout = 30.0
    local_ui_key: str = ""
    bearer_token: str = ""
    session_verifier: Any = None
    allow_extension_origins: bool = True
    forge_root_dir: Path | None = None
    public_get_paths: frozenset[str] = frozenset()

    def log_message(self, fmt: str, *args: object) -> None:
        return

    def _has_static_ui_key(self, ui_hdr: str) -> bool:
        if not ui_hdr:
            return False
        if self.local_ui_key and secrets.compare_digest(ui_hdr, self.local_ui_key):
            return True
        if self.forge_root_dir is not None:
            fresh_key = ensure_local_ui_key(self.forge_root_dir)
            if fresh_key and secrets.compare_digest(ui_hdr, fresh_key):
                self.__class__.local_ui_key = fresh_key
                return True
        return False

    def _has_valid_ui_key(self, ui_hdr: str) -> bool:
        if not ui_hdr:
            return False
        if callable(self.session_verifier) and self.session_verifier(ui_hdr, required_scope="ui"):
            return True
        return self._has_static_ui_key(ui_hdr)

    def _has_valid_bearer(self) -> bool:
        auth = (self.headers.get("Authorization") or "").strip()
        if not auth.startswith("Bearer "):
            return False
        tok = auth[7:].strip()
        if not tok:
            return False
        if callable(self.session_verifier) and self.session_verifier(tok):
            return True
        return bool(self.bearer_token and secrets.compare_digest(tok, self.bearer_token))

    def _is_authenticated_caller(self) -> bool:
        ui_hdr = (self.headers.get("X-Luminara-UI-Key") or "").strip()
        return self._has_valid_ui_key(ui_hdr) or self._has_valid_bearer()

    def _matched_cors_origin(self) -> str | None:
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            return None
        authed = self._is_authenticated_caller()
        if self.allow_extension_origins and origin.startswith("chrome-extension://"):
            return origin if authed else None
        if origin in ("null", "file://"):
            return "null" if authed else None
        parsed = urllib.parse.urlparse(origin)
        host = (parsed.hostname or "").lower().rstrip(".")
        if host in ("127.0.0.1", "localhost", "::1"):
            srv_port = getattr(self.server, "server_port", None)
            eff_port = parsed.port or (443 if parsed.scheme == "https" else 80)
            if authed or (srv_port is not None and eff_port == srv_port):
                return origin
        return None

    def _drain_small_body(self) -> None:
        """Drain small unread POST bodies before returning early 4xx responses (prevents Windows TCP RST / WinError 10054)."""
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
            if 0 < length <= 65536:
                self.rfile.read(length)
        except Exception:  # noqa: BLE001
            pass

    def check_loopback_security(self, *, is_post: bool = False) -> bool:
        # 1. Always enforce Host header against DNS rebinding
        if not is_valid_loopback_host(self.headers.get("Host", "")):
            if is_post:
                self._drain_small_body()
            self.send_json({"error": "Forbidden Host header (DNS rebinding guard)"}, status=403)
            return False

        # 2. Enforce Origin / Sec-Fetch-Site against cross-site, cross-port, & sandboxed-iframe attacks
        origin = (self.headers.get("Origin") or "").strip()
        sec_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
        authed = self._is_authenticated_caller()

        if origin:
            if self._matched_cors_origin() is None:
                if is_post:
                    self._drain_small_body()
                self.send_json({"error": f"Forbidden Origin: {origin}"}, status=403)
                return False
        elif not authed and sec_site not in ("", "same-origin", "none"):
            if is_post:
                self._drain_small_body()
            self.send_json({"error": f"Forbidden Sec-Fetch-Site: {sec_site}"}, status=403)
            return False

        # 3. Require Content-Type: application/json on POST to defeat <form> / no-cors CSRF
        if is_post:
            ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            if ctype != "application/json":
                self._drain_small_body()
                self.send_json({"error": "POST requires Content-Type: application/json"}, status=415)
                return False

        # 4. Enforce optional Bearer Passport token (top-level GET to UI pages / manifest remains navigable)
        if self.bearer_token and not authed:
            req_path = urllib.parse.urlparse(self.path).path
            is_top_level_ui_get = (
                not is_post
                and not origin
                and sec_site in ("", "same-origin", "none")
                and req_path in self.public_get_paths
            )
            if not is_top_level_ui_get:
                if is_post:
                    self._drain_small_body()
                self.send_json({"error": "Missing or invalid Luminara Agent Passport token"}, status=401)
                return False

        return True

    def write_cors_headers(self, *, is_preflight: bool = False) -> None:
        origin = (self.headers.get("Origin") or "").strip()
        if is_preflight and origin in ("null", "file://"):
            self.send_header("Access-Control-Allow-Origin", "null")
        elif is_preflight and self.allow_extension_origins and origin.startswith("chrome-extension://"):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        else:
            matched = self._matched_cors_origin()
            if matched:
                self.send_header("Access-Control-Allow-Origin", matched)
                self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Luminara-UI-Key, Mcp-Session-Id")
        self.send_header("Access-Control-Expose-Headers", "Mcp-Session-Id")
        if is_preflight and (self.headers.get("Access-Control-Request-Private-Network") or "").strip().lower() == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")

    def send_json(self, payload: Any, status: int = 200, *, extra_headers: dict[str, str] | None = None) -> None:
        raw = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode(ENCODING)
        self.send_response(status)
        self.write_cors_headers()
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def send_text(self, text: str, content_type: str = "text/plain; charset=utf-8", status: int = 200) -> None:
        raw = text.encode(ENCODING)
        self.send_response(status)
        self.write_cors_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def send_bytes(self, raw: bytes, content_type: str = "application/octet-stream", *, filename: str = "", status: int = 200) -> None:
        self.send_response(status)
        self.write_cors_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        if filename:
            safe_fn = "".join(ch for ch in filename if ch.isalnum() or ch in "._-")[:96] or "download.bin"
            self.send_header("Content-Disposition", f'attachment; filename="{safe_fn}"')
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def read_json_dict(self) -> dict[str, Any]:
        raw_len = self.headers.get("Content-Length", "0") or "0"
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header") from exc
        if length < 0 or length > MAX_BODY_BYTES:
            raise ValueError(f"Request body exceeds {MAX_BODY_BYTES} byte limit")
        if length == 0:
            return {}

        def _reject_nonfinite(constant: str) -> None:
            raise ValueError(f"Non-standard JSON number rejected: {constant}")

        parsed = json.loads(self.rfile.read(length).decode(ENCODING), parse_constant=_reject_nonfinite)
        if not isinstance(parsed, dict):
            raise ValueError("JSON request body must be a JSON object")
        return parsed

    def do_OPTIONS(self) -> None:  # noqa: N802
        if not is_valid_loopback_host(self.headers.get("Host", "")):
            self.send_response(403)
            self.end_headers()
            return
        self.send_response(204)
        self.write_cors_headers(is_preflight=True)
        self.end_headers()


class SQLiteWALStore:
    """Thread-safe SQLite WAL / `:memory:` base with 0o600 permissions, STRICT support, and closed guard."""

    def __init__(self, db_path: str | Path, schema_sql: str, *, rlock: bool = True) -> None:
        self._lock = threading.RLock() if rlock else threading.Lock()
        self._closed = False
        self._is_memory = str(db_path) == ":memory:"
        if self._is_memory:
            self.db_path: str | Path = ":memory:"
            self._mem_conn: sqlite3.Connection | None = sqlite3.connect(":memory:", timeout=10.0, check_same_thread=False)
            self._mem_conn.row_factory = sqlite3.Row
        else:
            resolved = Path(db_path).resolve()
            resolved.parent.mkdir(parents=True, exist_ok=True)
            self.db_path, self._mem_conn = resolved, None
        with self._lock, self._connect() as conn:
            if not self._is_memory:
                conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(schema_sql)
        if not self._is_memory:
            with contextlib.suppress(OSError):
                os.chmod(self.db_path, 0o600)

    @contextlib.contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        if self._closed:
            raise RuntimeError(f"{type(self).__name__} is closed")
        conn = self._mem_conn if self._mem_conn is not None else sqlite3.connect(str(self.db_path), timeout=10.0, check_same_thread=False)
        if self._mem_conn is None:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA busy_timeout=10000")
            conn.execute("PRAGMA synchronous=NORMAL")
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            if self._mem_conn is None:
                conn.close()

    def close(self) -> None:
        """Close any persistent in-memory SQLite connection and prevent further operations."""
        with self._lock:
            self._closed = True
            if self._mem_conn is not None:
                self._mem_conn.close()
                self._mem_conn = None


_CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")


def is_global_public_ip(ip_str: str) -> bool:
    """Return True only if `ip_str` (unwrapping IPv4-mapped/6to4/Teredo) is globally routable."""
    try:
        ip = ipaddress.ip_address(ip_str.strip("[]"))
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip.sixtofour is not None or ip.teredo is not None:
            return False
    if isinstance(ip, ipaddress.IPv4Address) and ip in _CGNAT_NET:
        return False
    return bool(ip.is_global and not (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified))


def resolve_global_public_ips(
    host: str, port: int, *, allow_loopback: bool = False, error_cls: type[Exception] = ValueError, dns_error_cls: type[Exception] | None = None,
) -> list[str]:
    """Resolve `host` and verify all A/AAAA addresses are public (unless `allow_loopback` explicitly opted in)."""
    bare = host.strip("[]").lower().rstrip(".")
    try:
        ip = ipaddress.ip_address(bare)
        if not allow_loopback and not is_global_public_ip(str(ip)):
            raise error_cls(f"Blocked non-global IP address: {bare}")
        return [str(ip)]
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(bare, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise (dns_error_cls or error_cls)(f"DNS resolution failed for {bare!r}: {exc}") from exc
    ips = sorted({str(i[4][0]) for i in infos if i and i[4]})
    if not ips or (not allow_loopback and not all(is_global_public_ip(x) for x in ips)):
        raise error_cls(f"Blocked DNS resolution to non-public IP for {bare!r}: {ips}")
    return ips


def pinned_http_get(
    url: str, *, validate_fn: Any, headers: dict[str, str] | None = None, timeout_s: float = 8.0,
    max_bytes: int = MAX_BODY_BYTES, max_redirects: int = 4, allow_loopback_initial: bool = False,
    error_cls: type[Exception] = ValueError, dns_error_cls: type[Exception] | None = None,
) -> dict[str, Any]:
    """Execute GET pinned to verified public IPs with hop-by-hop SSRF redirect checks (loopback never enabled on redirect)."""
    current_url, eff_timeout = url, max(0.5, float(timeout_s))
    for hop in range(max_redirects + 1):
        allow_loop = allow_loopback_initial and hop == 0
        checked = validate_fn(current_url, allow_loopback=allow_loop)
        parsed = urllib.parse.urlsplit(checked)
        scheme, host = parsed.scheme.lower(), (parsed.hostname or "").strip().lower().rstrip(".")
        port = parsed.port or (443 if scheme == "https" else 80)
        ips = resolve_global_public_ips(host, port, allow_loopback=(allow_loop and host in ("localhost", "127.0.0.1", "::1")), error_cls=error_cls, dns_error_cls=dns_error_cls)
        host_fmt = f"[{host}]" if ":" in host else host
        host_hdr = f"{host_fmt}:{port}" if parsed.port else host_fmt
        path_q = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")
        raw_sock = socket.create_connection((ips[0], port), timeout=eff_timeout)
        sock, conn, resp = raw_sock, None, None
        try:
            if scheme == "https":
                sock = ssl.create_default_context().wrap_socket(raw_sock, server_hostname=host)
            conn = http.client.HTTPConnection(host_fmt, port, timeout=eff_timeout)
            conn.sock = sock
            conn.request("GET", path_q, headers={"Host": host_hdr, **(headers or {})})
            resp = conn.getresponse()
            status = int(resp.status)
            if status in (301, 302, 303, 307, 308):
                loc = resp.getheader("Location") or ""
                if not loc:
                    raise RuntimeError(f"Redirect HTTP {status} missing Location header")
                current_url = urllib.parse.urljoin(checked, loc)
                continue
            body = resp.read(max_bytes + 1)
            return {"url": checked, "status": status, "headers": {k.lower(): v for k, v in resp.getheaders()},
                    "raw_bytes": body[:max_bytes], "truncated": len(body) > max_bytes, "pinned_ip": ips[0]}
        finally:
            for obj in (resp, conn, sock, raw_sock):
                if obj is not None:
                    with contextlib.suppress(OSError):
                        obj.close()
    raise RuntimeError(f"Exceeded max redirects ({max_redirects}) fetching {url}")
