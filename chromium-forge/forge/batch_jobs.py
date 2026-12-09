"""Bounded browser jobs with durable, append-ordered source outcomes."""

from collections import deque
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import math
import os
from pathlib import Path
import secrets
import sqlite3
import threading
import time
from urllib.parse import urlsplit

from .cdp_client import CDPError, validate_navigation_url
from .extraction_recipe import canonical_origin, replay_recipe
from .luminara_security import DEFAULT_REDACTOR


def _json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _integer(value, name, minimum, maximum):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"{name} must be an integer from {minimum} to {maximum}")
    return value


def _authorized(check):
    try:
        return bool(check())
    except Exception:
        return False


def _source(url):
    if not isinstance(url, str) or len(url.encode("utf-8")) > 4096:
        raise ValueError("Expected an HTTP(S) source URL of at most 4096 bytes")
    origin = canonical_origin(url)
    try:
        validate_navigation_url(url)
    except CDPError as exc:
        raise ValueError("Invalid browser batch source URL") from exc
    if DEFAULT_REDACTOR.redact_text(url) != url:
        raise ValueError("Remove credentials from the batch source URL")
    parts = urlsplit(url)
    return origin + (parts.path or "/") + ("?" + parts.query if parts.query else "") + ("#" + parts.fragment if parts.fragment else "")


class _Cancel(threading.Event):
    def __init__(self, recipe_json):
        super().__init__()
        self._recipe_json = recipe_json

    @property
    def recipe(self):
        return json.loads(self._recipe_json)


class _Run:
    def __init__(self, sources, workers, recipe_json):
        self.sources = deque(sources)
        self.workers = workers
        self.futures = []
        self.event = _Cancel(recipe_json)


class BatchJobs:
    MAX_WORKERS = 8
    MAX_JOBS = 64
    MAX_ACTIVE = 8
    MAX_SOURCES = 100
    MAX_SOURCE_BYTES = 256 * 1024
    MAX_PAGE_BYTES = 1024 * 1024
    MAX_STORE_BYTES = 256 * 1024 * 1024

    def __init__(self, directory):
        self.directory = Path(directory)
        self._condition = threading.Condition()
        self._pool = ThreadPoolExecutor(max_workers=self.MAX_WORKERS, thread_name_prefix="browser-batch")
        self._db = None
        self._active = {}
        self._closed = False

    def _open(self):
        if self._closed:
            raise RuntimeError("Batch job store is closed")
        if self._db is not None:
            return
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        path = self.directory / "jobs.sqlite3"
        os.close(os.open(path, os.O_CREAT | os.O_RDWR, 0o600))
        db = sqlite3.connect(path, timeout=0.2, check_same_thread=False)
        try:
            # An exclusive connection gives a single scheduler ownership of this
            # directory. Process exit releases its OS locks, including on crashes.
            db.execute("PRAGMA locking_mode=EXCLUSIVE")
            self._page_size = db.execute("PRAGMA page_size").fetchone()[0]
            db.execute(f"PRAGMA max_page_count={max(1, self.MAX_STORE_BYTES // self._page_size)}")
            db.executescript("""
                BEGIN EXCLUSIVE;
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, owner_hash TEXT NOT NULL, token_hash TEXT NOT NULL,
                    status TEXT NOT NULL, recipe TEXT NOT NULL, version TEXT NOT NULL, concurrency INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sources (
                    job TEXT NOT NULL, idx INTEGER NOT NULL, url TEXT NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0, retry_at REAL,
                    seq INTEGER, failed INTEGER, result TEXT,
                    PRIMARY KEY (job, idx), UNIQUE (job, seq), UNIQUE (job, url)
                );
                UPDATE jobs SET status='COMPLETED' WHERE status!='COMPLETED' AND NOT EXISTS
                    (SELECT 1 FROM sources WHERE job=jobs.id AND seq IS NULL);
                UPDATE jobs SET status='PAUSED' WHERE status='RUNNING';
                COMMIT;
            """)
            db.row_factory = sqlite3.Row
        except Exception:
            db.close()
            raise
        self._db = db

    def _prepare(self, body, recipe):
        urls = body.get("urls")
        if not isinstance(urls, list) or not 1 <= len(urls) <= 1000:
            raise ValueError("Supply 1 to 1000 source URL entries")
        sources = list(dict.fromkeys(_source(url) for url in urls))
        if len(sources) > self.MAX_SOURCES:
            raise ValueError(f"Supply at most {self.MAX_SOURCES} distinct source URLs")
        concurrency = _integer(body.get("concurrency", 4), "concurrency", 1, self.MAX_WORKERS)
        recipe_json = _json(recipe)
        if len(recipe_json.encode()) > 32768:
            raise ValueError("Batch recipe exceeds 32 KiB")
        if recipe is not None:
            for origin in {canonical_origin(url) for url in sources}:
                replay_recipe([], recipe, origin)
        return sources, concurrency, recipe_json

    def _start(self, owner, prepared):
        unfinished, pending = self._db.execute("""SELECT count(DISTINCT j.id),count(s.idx) FROM jobs j
            LEFT JOIN sources s ON j.id=s.job AND s.seq IS NULL WHERE j.status!='COMPLETED'""").fetchone()
        if unfinished >= self.MAX_JOBS:
            raise ValueError("Unfinished job quota reached for this store")
        if len(self._active) >= self.MAX_ACTIVE:
            raise ValueError("Active job limit reached")
        sources, concurrency, recipe_json = prepared
        allocated = self._db.execute("PRAGMA page_count").fetchone()[0] * self._page_size
        # Reserve a full result per unresolved read, plus SQLite index and page
        # overhead, before admitting another manifest. Existing cursors remain readable.
        reserved = (pending + len(sources)) * (self.MAX_SOURCE_BYTES + 8 * self._page_size)
        if allocated + reserved + len(recipe_json.encode()) + 4 * self._page_size > self.MAX_STORE_BYTES:
            raise ValueError("Batch store capacity reached. Stop the host and archive its batch job directory before starting a fresh store")
        job_id, token = secrets.token_hex(16), secrets.token_urlsafe(32)
        with self._db:
            self._db.execute("INSERT INTO jobs VALUES (?,?,?,'PAUSED',?,?,?)",
                             (job_id, _digest(owner), _digest(token), recipe_json, _digest(recipe_json), concurrency))
            self._db.executemany("INSERT INTO sources(job,idx,url) VALUES (?,?,?)",
                                 ((job_id, idx, url) for idx, url in enumerate(sources)))
        return job_id, token

    def _job(self, job_id, token, owner):
        if not isinstance(job_id, str) or len(job_id) != 32 or not isinstance(token, str) or len(token) != 43:
            raise PermissionError("Invalid batch job handle")
        job = self._db.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
        if not job or not secrets.compare_digest(job["owner_hash"], _digest(owner)) or not secrets.compare_digest(job["token_hash"], _digest(token)):
            raise PermissionError("Invalid batch job handle")
        return job

    def _launch(self, job, process, authorize):
        jid = job["id"]
        if jid in self._active or job["status"] == "COMPLETED":
            return
        if len(self._active) >= self.MAX_ACTIVE:
            raise ValueError("Active job limit reached")
        sources = self._db.execute("SELECT idx,url,retry_at FROM sources WHERE job=? AND seq IS NULL ORDER BY idx",
                                   (jid,)).fetchall()
        if not sources:
            with self._db:
                self._db.execute("UPDATE jobs SET status='COMPLETED' WHERE id=?", (jid,))
            return
        workers = min(job["concurrency"], len(sources))
        run = _Run(sources, workers, job["recipe"])
        self._active[jid] = run
        with self._db:
            self._db.execute("UPDATE jobs SET status='RUNNING' WHERE id=?", (jid,))
        for _ in range(workers):
            future = self._pool.submit(self._worker, jid, run, process, authorize)
            run.futures.append(future)
            future.add_done_callback(lambda _: self._worker_finished(jid, run))

    def _worker(self, jid, run, process, authorize):
        while not run.event.is_set():
            with self._condition:
                if not run.sources:
                    break
                source = run.sources.popleft()
            self._source_work(jid, source, run.event, process, authorize)

    def _worker_finished(self, jid, run):
        with self._condition:
            run.workers -= 1
            if not run.workers:
                self._active.pop(jid, None)
                run.futures.clear()
                with self._db:
                    self._db.execute("""UPDATE jobs SET status=CASE WHEN
                        EXISTS(SELECT 1 FROM sources WHERE job=? AND seq IS NULL)
                        THEN 'PAUSED' ELSE 'COMPLETED' END WHERE id=? AND status='RUNNING'""", (jid, jid))
                self._condition.notify_all()

    def _source_work(self, jid, source, event, process, authorize):
        idx, url, retry_at = source
        while not event.is_set():
            if retry_at is not None and event.wait(max(0, retry_at - time.time())):
                return
            if not _authorized(authorize):
                event.set()
                return
            with self._condition, self._db:
                if event.is_set():
                    return
                self._db.execute("UPDATE sources SET attempts=attempts+1 WHERE job=? AND idx=?", (jid, idx))
            try:
                result = process(url, event)
                if not isinstance(result, dict):
                    raise ValueError("Invalid source response")
                retry = result.get("status") == "RETRY" or (result.get("status") == "FAILED" and result.get("retryable") is True)
                delay = result.get("retry_after", 0.1)
                can_retry = type(delay) in (int, float) and 0 <= delay <= 30 and math.isfinite(delay)
                if retry and retry_at is None and can_retry:
                    if not _authorized(authorize):
                        event.set()
                        return
                    retry_at = time.time() + delay
                    with self._condition, self._db:
                        if not event.is_set():
                            self._db.execute("UPDATE sources SET retry_at=? WHERE job=? AND idx=?", (retry_at, jid, idx))
                    continue
                result = self._outcome(result, url, event.recipe)
            except Exception as exc:
                # Provider exceptions can carry request credentials or raw page data.
                result = {"status": "FAILED", "url": url, "rows": [], "error": f"Source processing failed ({type(exc).__name__})"}
            if not _authorized(authorize):
                event.set()
                return
            with self._condition, self._db:
                if event.is_set():
                    return
                self._db.execute("""UPDATE sources SET seq=(SELECT coalesce(max(seq),0)+1 FROM sources WHERE job=?),
                    result=?,failed=? WHERE job=? AND idx=? AND seq IS NULL""",
                                 (jid, _json(result), int(result["status"] != "COMPLETED"), jid, idx))
                self._db.execute("""UPDATE jobs SET status='COMPLETED' WHERE id=? AND NOT EXISTS
                    (SELECT 1 FROM sources WHERE job=? AND seq IS NULL)""", (jid, jid))
            return

    def _outcome(self, output, source, recipe):
        actual = output.get("url", source)
        if canonical_origin(actual) != canonical_origin(source):
            return {"status": "FAILED", "url": source, "rows": [], "error": "Source changed origin"}
        # Persist only documented source evidence, never callback internals, handles or tokens.
        result = {key: output[key] for key in ("title", "read_path", "timings", "http_status", "capture_incomplete",
                                                "error", "gate_type", "retryable") if key in output}
        status = str(output.get("status", "FAILED"))
        if status == "COMPLETED" and output.get("capture_incomplete"):
            status = "FAILED"
            result.update(error="incomplete_capture", error_code="incomplete_capture")
        rows = output.get("rows", []) if status == "COMPLETED" else []
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError("Invalid source rows")
        if any(canonical_origin(row.get("_source_url", actual)) != canonical_origin(source) for row in rows):
            return {"status": "FAILED", "url": source, "rows": [], "error": "Row changed origin"}
        if recipe is not None and status == "COMPLETED":
            rows, report = replay_recipe(rows, recipe, actual)
            # Duplicate valid projections are emitted once. Other validation
            # failures are terminal and never become successful records.
            problems = [err for err in report["errors"] if err["code"] != "duplicate_row"]
            if problems:
                status, rows, result["error"] = "FAILED", [], problems[0]["code"]
        seen, unique = set(), []
        for row in rows:
            key = _json({k: v for k, v in row.items() if not k.startswith("_")})
            if key not in seen:
                seen.add(key)
                unique.append(row)
        result.update(status="FAILED" if status == "RETRY" else status, url=source, rows=unique, row_count=len(unique))
        if actual != source:
            result["final_url"] = actual
        result = DEFAULT_REDACTOR.redact_payload(result)
        if len(_json(result).encode()) > self.MAX_SOURCE_BYTES:
            return {"status": "FAILED", "url": source, "rows": [], "error": "Source result exceeds the storage limit"}
        return result

    def _page(self, jid, cursor, limit):
        total, completed, failed = self._db.execute("SELECT count(*),count(seq),coalesce(sum(failed),0) FROM sources WHERE job=?",
                                                   (jid,)).fetchone()
        if cursor > completed:
            raise ValueError("Cursor exceeds the number of committed sources")
        status, version = self._db.execute("SELECT status,version FROM jobs WHERE id=?", (jid,)).fetchone()
        items, size = [], 0
        for item in self._db.execute("""SELECT seq,idx,attempts,result FROM sources
            WHERE job=? AND seq>? ORDER BY seq LIMIT ?""", (jid, cursor, limit)):
            size += len(item["result"].encode())
            if size > self.MAX_PAGE_BYTES and items:
                break
            items.append({**json.loads(item["result"]), "source_index": item["idx"], "cursor": item["seq"], "attempts": item["attempts"]})
        return {"job_id": jid, "status": status, "total": total, "completed": completed, "failed": failed,
                "cursor": cursor, "next_cursor": cursor + len(items), "items": items, "recipe_version": version}

    def handle(self, body, *, owner, process, authorize, recipe=None):
        if not isinstance(owner, str) or not owner or not _authorized(authorize):
            raise PermissionError("Batch authorization is no longer active")
        mode = body.get("mode")
        if mode not in ("start", "progress", "cancel", "resume"):
            raise ValueError("Unsupported batch job mode")
        cursor = _integer(body.get("cursor", 0), "cursor", 0, self.MAX_SOURCES)
        limit = _integer(body.get("limit", 20), "limit", 1, self.MAX_SOURCES)
        if mode != "start" and (recipe is not None or any(key in body for key in ("urls", "recipe", "recipe_id", "concurrency"))):
            raise ValueError("Batch sources, recipe and concurrency are immutable")
        if mode == "start" and cursor:
            raise ValueError("A new job starts at cursor zero")
        prepared = self._prepare(body, recipe) if mode == "start" else None
        with self._condition:
            self._open()
            jid, token = self._start(owner, prepared) if mode == "start" else (body.get("job_id"), body.get("job_token"))
            job = self._job(jid, token, owner)
            if mode in ("resume", "cancel"):
                self._page(jid, cursor, 1)  # Reject future cursors before changing state.
            if mode in ("start", "resume"):
                self._launch(job, process, authorize)
            elif mode == "cancel" and job["status"] != "COMPLETED":
                run = self._active.get(jid)
                if run is not None:
                    run.event.set()
                    for future in list(run.futures):
                        future.cancel()
                with self._db:
                    self._db.execute("UPDATE jobs SET status='CANCELLED' WHERE id=?", (jid,))
                if run is not None:
                    self._condition.wait_for(lambda: self._active.get(jid) is not run)
            page = self._page(jid, cursor, limit)
        if not _authorized(authorize):
            raise PermissionError("Batch authorization is no longer active")
        if mode == "start":
            page["job_token"] = token
        return page

    def close(self):
        with self._condition:
            if self._closed:
                return
            self._closed = True
            for run in self._active.values():
                run.event.set()
        self._pool.shutdown(wait=True, cancel_futures=True)
        with self._condition:
            if self._db is not None:
                self._db.close()
