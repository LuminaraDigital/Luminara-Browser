"""Private Electron child process. Its parent grants one document over JSONL stdio."""

from __future__ import annotations

from concurrent.futures import Future
from contextlib import ExitStack
import hashlib
import json
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit, urlunsplit

from .action_ledger import ActionLedger
from .agent_native import _batch_envelope, _envelope
from .agent_engine import PerDomainThrottle
from .batch_jobs import BatchJobs
from .cdp_client import validate_navigation_url
from .extraction_recipe import canonical_origin
from .extractor import format_extracted_rows
from .luminara_automation import PlaybookMemory
from .luminara_security import DEFAULT_REDACTOR
from .perception_refs import fence_untrusted
from .read_extraction import prepare_repair, project_extraction
from .scoped_tab_http import create_scoped_server


def public_url(value):
    url = urlsplit(validate_navigation_url(value))
    if url.scheme not in ("http", "https"):
        raise ValueError("Only HTTP(S) documents are shareable")
    return urlunsplit((url.scheme, url.netloc, url.path, "", ""))


class ShellBridge:
    def __init__(self, send, clock=time.monotonic, *, recipe_dir=None, open_batches=None):
        self.send = send
        self.clock = clock
        self.lock = threading.RLock()
        self.pending = {}
        self.grant = None
        self.token = ""
        self.expires = 0.0
        self.open_batches = open_batches
        self.jobs = None
        self.throttle = PerDomainThrottle()
        self.store = PlaybookMemory(recipe_dir) if recipe_dir is not None else None
        self.ledger = ActionLedger(recipe_dir / "receipts" / f"{secrets.token_hex(16)}.jsonl") if recipe_dir is not None else None

    def resolve(self, token):
        with self.lock:
            if (not self.grant or not token or not token.isascii() or self.clock() >= self.expires
                    or not secrets.compare_digest(token, self.token)):
                return None
            return dict(self.grant)

    def revoke(self):
        with self.lock:
            self.grant = None
            self.token = ""
            for waiter in self.pending.values():
                if not waiter.done():
                    waiter.set_exception(PermissionError("Shared document revoked"))

    def frame(self, message, base):
        key = message.get("id")
        if not isinstance(key, (int, str)) or isinstance(key, bool):
            raise ValueError("Missing frame id")
        op = message.get("operation")
        with self.lock:
            if op == "grant":
                fields = ("target_id", "document_id", "url")
                if not all(isinstance(message.get(k), str) and message[k] for k in fields):
                    raise ValueError("Incomplete document grant")
                url = public_url(message["url"])
                self.revoke()
                self.grant = {"target_id": message["target_id"], "document_id": message["document_id"],
                              "url": url, "title": str(message.get("title", ""))[:512],
                              "operations": ["connect", "observe", "extract", "assist"]}
                if self.open_batches is not None and message.get("allow_batch") is True:
                    if self.jobs is None:
                        self.jobs = self.open_batches()
                    self.grant["operations"].append("scrape")
                self.token = secrets.token_urlsafe(32)
                self.expires = self.clock() + 3600
                self.send({"id": key, "ok": True, "base_url": base, "token": self.token})
            elif op == "revoke":
                self.revoke()
                self.send({"id": key, "ok": True})
            elif op is None:
                waiter = self.pending.get(key)
                if waiter and not waiter.done():
                    waiter.set_result(message)
            else:
                raise ValueError("Unknown parent operation")

    def dispatch(self, token, op, args):
        grant = self.resolve(token)
        if not grant or grant["target_id"] != args.get("target_id") or op not in grant["operations"]:
            raise PermissionError("No matching active document")
        if op == "scrape":
            return self.batch(token, grant, args)
        if op not in {"assist", "extract", "observe"} or (op == "assist" and args.get("mode") != "repair"):
            raise PermissionError("Only read-only tab operations are permitted")
        data = self.read(token, grant, "extract" if op == "assist" else op)
        if public_url(data.get("url", "")) != grant["url"]:
            raise PermissionError("Shared document changed")
        return self.project(token, grant, op, args, data)

    def read(self, token, grant, operation, *, url=None, cancel_event=None):
        with self.lock:
            if not self.resolve(token):
                raise PermissionError("No matching active document")
            if len(self.pending) >= 12:
                raise RuntimeError("Shared document is busy")
            key = "read-" + secrets.token_hex(12)
            waiter = self.pending[key] = Future()
        frame = {"id": key, "operation": operation, "target_id": grant["target_id"], "document_id": grant["document_id"]}
        try:
            self.send({**frame, **({"url": url} if url is not None else {})})
            if cancel_event is not None:
                deadline = time.monotonic() + 12
                while not waiter.done():
                    if cancel_event.is_set() or time.monotonic() >= deadline:
                        self.send({**frame, "operation": "cancel_source"})
                        raise TimeoutError("Batch source was cancelled or timed out")
                    try:
                        waiter.result(timeout=0.1)
                    except TimeoutError:
                        pass
            reply = waiter.result(timeout=8)
        finally:
            with self.lock:
                self.pending.pop(key, None)
        data = reply.get("data")
        if not reply.get("ok") or not isinstance(data, dict) or data.get("document_id") != grant["document_id"]:
            raise PermissionError("Shared document is unavailable or has changed")
        if not self.resolve(token):
            raise PermissionError("Shared document changed")
        return data

    def batch(self, token, grant, body):
        origin = canonical_origin(grant["url"])
        for url in body.get("urls", []):
            if (canonical_origin(validate_navigation_url(url)) != origin or urlsplit(url).fragment or
                    DEFAULT_REDACTOR.redact_text(url) != url):
                raise PermissionError("Only public documents on the shared origin are permitted")
        authorized = body.get("_authorized")
        def current():
            return self.resolve(token) is not None and (authorized is None or authorized())

        def process(url, cancel):
            self.throttle.wait(url, cancel)
            if cancel.is_set() or not current():
                raise PermissionError("Batch source cancelled")
            if canonical_origin(validate_navigation_url(url)) != origin:
                raise PermissionError("Source outside the shared origin")
            data = self.read(token, grant, "read_source", url=url, cancel_event=cancel)
            if not current() or cancel.is_set() or data.get("url") != url:
                raise PermissionError("Source or grant changed")
            status = data.get("http_status", 0)
            if data.get("handoff"):
                return {"url": url, "status": "PAUSED_HUMAN_HANDOFF", "rows": [],
                        "error": "Open this page and explicitly share its rendered document"}
            if data.get("failed") or not 200 <= status < 300:
                delay = 0.1
                if status in (429, 503):
                    delay = self.throttle.on_rate_limit(url, retry_after=data.get("retry_after", ""))
                return {"url": url, "status": "FAILED", "http_status": status, "rows": [],
                        "retryable": status in (429, 503), "retry_after": delay, "error": f"Source unavailable (HTTP {status})"}
            self.throttle.on_success(url)
            rows = [{**row, "_source_url": url} for row in data["rows"]]
            return {"url": url, "status": "COMPLETED", "rows": DEFAULT_REDACTOR.redact_payload(rows),
                    "capture_incomplete": bool(data.get("capture_issues", ["unknown"]))}

        recipe = body.get("recipe")
        if body.get("recipe_id"):
            recipe = self.store.load_extraction_recipe(body["recipe_id"])
        if recipe is not None and recipe.get("origin") != origin:
            raise PermissionError("Recipe is outside the shared origin")
        owner = hashlib.sha256(token.encode("ascii")).hexdigest()
        result = self.jobs.handle(body, owner=owner, process=process, authorize=current, recipe=recipe)
        return _batch_envelope(result)

    def project(self, token, grant, op, args, data):
        result = {"target_id": grant["target_id"], "url": grant["url"], "title": str(data.get("title", ""))[:512]}
        if op == "observe":
            if args.get("interactive_only"):
                raise ValueError("Shell read-only observations contain page text")
            lines = str(data.get("text", "")).splitlines()
            query = str(args.get("query") or args.get("instruction") or "").casefold()
            text = "\n".join(line for line in lines if query in line.casefold())
            result["outline"] = fence_untrusted(text, grant["url"])
            return _envelope(op, result)
        rows = data.get("rows")
        if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
            raise ValueError("Shared document supplied invalid rows")
        issues = data.get("capture_issues", ["capture_state_unknown"])
        if not isinstance(issues, list) or any(not isinstance(code, str) for code in issues):
            raise ValueError("Shared document supplied invalid capture status")
        rows = [{**row, "_source_url": grant["url"]} for row in rows]
        if op == "assist":
            return self.repair(token, grant, args, rows, result, capture_incomplete=bool(issues))
        result["extracted"] = {"rows": rows, "url": grant["url"], "title": result["title"],
                               "capture_incomplete": bool(issues), "capture_issues": issues}
        result["formatted"] = format_extracted_rows(rows, args.get("format") or "json")
        with self.lock:
            if not self.resolve(token):
                raise PermissionError("Shared document changed")
            extra = project_extraction(rows, grant["url"], args, self.store, capture_incomplete=bool(issues))
        return _envelope(op, result, **extra)

    def repair(self, token, grant, args, rows, result, *, capture_incomplete):
        if self.ledger is None:
            raise RuntimeError("Repair receipt ledger is unavailable")
        target = grant["target_id"]
        parent = self.ledger.record("external-agent", "assist", target, {"mode": "repair"}, status="REQUESTED")
        parent_id = parent["receipt_id"]
        cancel_call = args.get("_cancelled")
        def cancelled():
            return self.resolve(token) is None or bool(cancel_call and cancel_call())

        status = "failed"
        try:
            repair = prepare_repair(rows, grant["url"], args, cancelled=cancelled, capture_incomplete=capture_incomplete)
            status = repair["status"]
        finally:
            child = self.ledger.record("pi", "repair", target, {"parent_receipt_id": parent_id},
                                       status="cancelled" if cancelled() else status)
        if not self.resolve(token):
            raise PermissionError("Shared document changed during repair")
        if cancelled() and status != "cancelled":
            raise PermissionError("Repair was cancelled")
        extra = {k: repair[k] for k in ("recipe", "structured_data", "schema_validation") if k in repair and status == "repaired"}
        result.update(repair=repair, parent_receipt_id=parent_id, child_receipt_id=child["receipt_id"], ok=status == "repaired")
        return _envelope("assist", result, **extra)


def main(recipe_dir=None):
    write_lock = threading.Lock()

    def send(frame):
        with write_lock:
            sys.stdout.buffer.write(json.dumps(frame, ensure_ascii=True).encode("ascii") + b"\n")
            sys.stdout.buffer.flush()

    with ExitStack() as stack:
        if recipe_dir is None:
            recipe_dir = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="luminara-shell-bridge-")))
        def open_batches():
            batch_dir = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="luminara-batch-")))
            jobs = BatchJobs(batch_dir)
            stack.callback(jobs.close)
            return jobs
        bridge = ShellBridge(send, recipe_dir=recipe_dir, open_batches=open_batches)
        server = stack.enter_context(create_scoped_server(bridge.resolve, bridge.dispatch,
                                     operations=("connect", "observe", "extract", "assist", "scrape")))
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            while frame := sys.stdin.buffer.readline(2_097_153):
                if len(frame) > 2_097_152 or not frame.endswith(b"\n"):
                    break
                parsed = json.loads(frame)
                if not isinstance(parsed, dict):
                    break
                try:
                    bridge.frame(parsed, f"http://127.0.0.1:{server.server_port}")
                except (ValueError, RuntimeError):
                    send({"id": parsed.get("id"), "ok": False, "error": "Invalid document or bridge operation"})
        finally:
            bridge.revoke()
            server.shutdown()
            worker.join()


if __name__ == "__main__":
    main()
