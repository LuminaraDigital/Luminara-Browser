"""Operator-issued, document-bound grants for the portable host."""

from dataclasses import dataclass, field
import secrets
import threading
import time
from urllib.parse import urlsplit

from .agent_native import _batch_envelope, dispatch_agent_native
from .agent_native_contract import RECIPE_OPTIONS, REPAIR_OPTIONS
from .cdp_client import CDPError, is_internal_browser_url
from .presence import TAKEOVER_STATE_JS
from .batch_source import read_batch_source
from .extraction_recipe import canonical_origin


@dataclass
class _Grant:
    session: str
    alias: str
    target: str
    document: str
    allow_actions: bool
    deadline: float
    batch_origin: str = ""
    lane: threading.Lock = field(default_factory=threading.Lock)


class SharedTabs:
    def __init__(self, runtime):
        self.runtime = runtime
        self._lock = threading.RLock()
        self._grants = {}
        self._server = None
        self._revision = 0

    def _document(self, target):
        _, values = self.runtime.cdp.run_session(target, [("Page.getFrameTree", {})])
        frame = values[0]["frameTree"]["frame"]
        url = frame.get("url", "")
        parts = urlsplit(url)
        agent_port = getattr(self.runtime, "server_port", None)
        on_control_origin = parts.hostname in {"localhost", "127.0.0.1", "::1"} and parts.port == agent_port
        if (parts.scheme not in {"http", "https"} or parts.username or parts.password or
                is_internal_browser_url(url, cdp_port=self.runtime.cdp.port) or on_control_origin):
            raise PermissionError("Choose a shareable HTTP or HTTPS document")
        document = frame.get("loaderId")
        if not document:
            raise PermissionError("Wait for the document to finish navigation")
        state = self.runtime.cdp.evaluate_js(target, TAKEOVER_STATE_JS, frame_id=frame["id"], presence_world=True)
        if (not isinstance(state, dict) or not state.get("world") or
                type(state.get("epoch")) is not int or state["epoch"] < 0):
            raise PermissionError("Could not verify the current tab's takeover state")
        return f"{document}:{state['world']}:{state['epoch']}", url

    def issue(self, body):
        from .scoped_tab_http import create_scoped_server

        if not self.runtime.passport_token:
            raise PermissionError("Configure the agent passport before sharing tabs")
        target = body.get("target_id")
        ttl = body.get("ttl_sec", 300)
        writable = body.get("allow_actions", False)
        batch = body.get("allow_site_batch", False)
        if type(batch) is not bool:
            raise ValueError("allow_site_batch must be a boolean")
        if type(ttl) is not int or not 1 <= ttl <= 3600 or type(writable) is not bool:
            raise ValueError("Use an integer ttl_sec from 1 to 3600 and a boolean allow_actions")
        with self._lock:
            revision = self._revision
        if not isinstance(target, str) or not any(t["target_id"] == target for t in self.runtime.cdp.list_tabs()):
            raise ValueError("Select a live browser tab")
        doc, url = self._document(target)
        if writable and not self.runtime.mutation_firewall.guards_all_requests(target):
            raise PermissionError("Enable the tab's mutation guard before granting click or type")
        with self._lock:
            if revision != self._revision:
                raise PermissionError("Sharing changed during setup. Select the tab again")
            now = time.monotonic()
            self._grants = {k: g for k, g in self._grants.items() if g.deadline > now}
            if len(self._grants) >= 64:
                raise ValueError("Too many active grants")
            if self._server is None:
                self._server = create_scoped_server(self.resolve, self.dispatch,
                    operations=("connect", "observe", "extract", "act", "assist", "scrape"), interactive_observations=True)
                threading.Thread(target=self._server.serve_forever, daemon=True).start()
            token = secrets.token_urlsafe(32)
            grant = _Grant(secrets.token_hex(16), secrets.token_hex(16), target, doc, writable, now + ttl,
                           canonical_origin(url) if batch else "")
            self._grants[token] = grant
            return {"session_id": grant.session, "target_id": grant.alias, "ttl_sec": ttl,
                    "base_url": f"http://127.0.0.1:{self._server.server_port}", "token": token}

    def resolve(self, token):
        with self._lock:
            grant = self._grants.get(token)
        if grant is None or time.monotonic() >= grant.deadline:
            return None
        try:
            document, url = self._document(grant.target)
        except (CDPError, ValueError, PermissionError, KeyError, OSError):
            return None
        with self._lock:
            if document != grant.document:
                self._grants.pop(token, None)
                return None
            if self._grants.get(token) is not grant or time.monotonic() >= grant.deadline:
                return None
        operations = ["connect", "observe", "extract", "assist"]
        if grant.allow_actions:
            operations.append("act")
        if grant.batch_origin:
            operations.append("scrape")
        return {"target_id": grant.alias, "document_id": grant.document, "title": "", "url": url,
                "operations": operations}

    def dispatch(self, token, operation, body):
        with self._lock:
            grant = self._grants.get(token)
        if grant is None:
            raise PermissionError("Grant expired or revoked")
        # Commands already waiting here must re-check after an operator revokes the grant.
        with grant.lane:
            if self.resolve(token) is None or body.get("target_id", grant.alias) not in (None, grant.alias):
                raise PermissionError("Tab grant expired or target is outside this session")
            if operation == "scrape":
                authorize = body.get("_authorized")
                if not grant.batch_origin or not callable(authorize):
                    raise PermissionError("The operator must share this site for batch reads")
                if body.get("mode") in {"start", "resume"} and self.runtime.sequence_guard.active_daemon_block() is not None:
                    raise PermissionError("The operator must clear the active sequence block")
                if any(canonical_origin(url) != grant.batch_origin for url in body.get("urls", [])):
                    raise PermissionError("Every batch source must belong to the shared site")
                def process(source, stop):
                    if self.runtime.sequence_refusal("browser_bulk_extract", {"urls": [source], "agent_id": grant.session}):
                        return {"url": source, "status": "PAUSED_SEQUENCE_BLOCK", "rows": []}
                    item = read_batch_source(source, origin=grant.batch_origin, throttle=self.runtime.bulk.throttle,
                                             cancel_event=stop, authorize=authorize)
                    return self.runtime.redactor.redact_payload(item)
                job = {k: v for k, v in body.items() if k not in {"_authorized", "target_id", "agent_id"}}
                data = self.runtime.batch_jobs.handle(job, owner=grant.session, process=process, authorize=authorize,
                                                      recipe=body.get("recipe"))
                return _batch_envelope(data)
            allowed = {"observe": {"query", "interactive_only"}, "extract": {"schema", "format", *RECIPE_OPTIONS},
                       "assist": {"max_steps", *REPAIR_OPTIONS},
                       "act": {"action", "ref", "text", "press_enter"}}
            cancelled = body.pop("_cancelled", None)
            if operation == "act" and body.get("instruction") == "":
                body = {key: value for key, value in body.items() if key != "instruction"}
            if operation not in allowed or body.keys() - allowed[operation] - {"agent_id", "target_id"}:
                raise ValueError("Unsupported option for shared tab")
            if operation == "act" and (not grant.allow_actions or body.get("action") not in {"click", "type"} or not body.get("ref")):
                raise PermissionError("This grant does not permit the requested action")
            if operation == "assist" and (body.get("mode") != "repair" or cancelled is None):
                raise PermissionError("This grant permits only read-only repair")
            args = {**body, "target_id": grant.target, "agent_id": grant.session}
            if operation == "act":
                if not self.runtime.mutation_firewall.guards_all_requests(grant.target):
                    raise PermissionError("The shared tab's mutation guard is unavailable")
                if self.runtime.cdp.evaluate_js(grant.target, "document.visibilityState") != "visible":
                    raise PermissionError("Select the shared tab before requesting a click or text entry")
                self.runtime.cdp.leases.acquire(grant.target, grant.session, purpose="shared tab input")
                try:
                    result = dispatch_agent_native(self.runtime, operation, args)
                finally:
                    self.runtime.cdp.leases.release(grant.target, grant.session, remember_actor=True)
            else:
                result = dispatch_agent_native(self.runtime, operation, args, cancelled=cancelled, allow_model=False)
            if self.resolve(token) is None:
                raise PermissionError("Document or grant changed before completion")
            result["data"]["target_id"] = grant.alias
            if result.get("outcome") == "blocked":
                result["data"] = {"blocked": True, "target_id": grant.alias, "receipt": result["data"].get("receipt")}
            receipt = result["data"].get("receipt")
            if isinstance(receipt, dict):
                result["data"]["receipt"] = {"receipt_id": receipt.get("receipt_id")}
            return self.runtime.redactor.redact_payload(result)

    def revoke(self, *, session=None, target=None):
        with self._lock:
            self._revision += 1
            selected = [(k, g) for k, g in self._grants.items()
                        if (session is None or g.session == session) and (target is None or g.target == target)]
            for key, _ in selected:
                self._grants.pop(key)
        # Revocation becomes visible before waiting for an action already in progress.
        for _, grant in selected:
            with grant.lane:
                pass
        return len(selected)

    def close(self):
        self.revoke()
        with self._lock:
            server, self._server = self._server, None
        if server is not None:
            server.shutdown()
            server.server_close()
