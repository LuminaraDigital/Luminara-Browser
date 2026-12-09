"""Credential-free, single-document GET for an explicitly shared site's static tables."""

import http.client
import socket
import threading
import time
from urllib.parse import urlsplit

from .extraction_recipe import canonical_origin
from .extractor import extract_structured_page, is_passive_table_html

REQUEST_TIMEOUT = 8.0


def read_batch_source(url, *, origin, throttle, cancel_event, authorize):
    if canonical_origin(url) != origin:
        raise PermissionError("Source lies outside the shared site")
    if cancel_event.is_set() or not authorize():
        return {"url": url, "status": "CANCELLED", "rows": []}
    throttle.wait(url, cancel_event)
    if cancel_event.is_set() or not authorize():
        return {"url": url, "status": "CANCELLED", "rows": []}
    parts = urlsplit(url)
    transport = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
    deadline = time.monotonic() + REQUEST_TIMEOUT
    conn = transport(parts.hostname, parts.port, timeout=REQUEST_TIMEOUT)
    finished = threading.Event()
    watcher = None
    try:
        conn.connect()
        stream = conn.sock
        def abort_stalled_read():
            while not finished.wait(.1):
                if cancel_event.is_set() or time.monotonic() >= deadline:
                    try:
                        stream.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    return
        watcher = threading.Thread(target=abort_stalled_read, daemon=True)
        watcher.start()
        if cancel_event.is_set() or not authorize():
            return {"url": url, "status": "CANCELLED", "rows": []}
        path = parts.path or "/"
        conn.request("GET", path + ("?" + parts.query if parts.query else ""),
                     headers={"Accept": "text/html,application/xhtml+xml", "Accept-Encoding": "identity"})
        response = conn.getresponse()
        delay = .1
        if response.status in {429, 503}:
            delay = throttle.on_rate_limit(url, retry_after=response.headers.get("Retry-After"))
        if response.status != 200:
            return {"url": url, "status": "FAILED", "http_status": response.status,
                    "retryable": response.status in {429, 503} and delay <= throttle.max_delay,
                    "retry_after": delay, "rows": []}
        if response.headers.get_content_type() not in {"text/html", "application/xhtml+xml"}:
            return {"url": url, "status": "FAILED", "error": "Expected an HTML document", "rows": []}
        raw = bytearray()
        while len(raw) <= 250000:
            chunk = response.read1(min(32768, 250001 - len(raw)))
            if cancel_event.is_set():
                return {"url": url, "status": "CANCELLED", "rows": []}
            if time.monotonic() >= deadline:
                raise TimeoutError("Site document exceeded its request deadline")
            if not chunk:
                break
            raw.extend(chunk)
        if response.length not in (None, 0) and len(raw) <= 250000:
            return {"url": url, "status": "FAILED", "capture_incomplete": True, "rows": []}
        if len(raw) > 250000:
            return {"url": url, "status": "FAILED", "capture_incomplete": True, "rows": []}
        html = raw.decode(response.headers.get_content_charset() or "utf-8", errors="strict")
        if response.headers.get("Refresh") is not None or not is_passive_table_html(html):
            return {"url": url, "status": "PAUSED_HUMAN_HANDOFF", "rows": [],
                    "error": "Open this page and explicitly share its rendered document"}
        parsed = extract_structured_page(html, url)
        throttle.on_success(url)
        return {"url": url, "title": parsed["title"], "status": "COMPLETED", "rows": parsed["rows"],
                "capture_incomplete": parsed["capture_incomplete"]}
    except (OSError, http.client.HTTPException):
        if cancel_event.is_set():
            return {"url": url, "status": "CANCELLED", "rows": []}
        raise
    finally:
        finished.set()
        if watcher is not None:
            watcher.join()
        conn.close()
