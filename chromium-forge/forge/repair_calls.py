"""Track caller-labelled repairs only while a request is running."""

from contextlib import contextmanager
import threading


class RepairCalls:
    def __init__(self):
        self._lock = threading.Lock()
        self._running = {}

    @contextmanager
    def track(self, owner, request_id, target=None):
        event = threading.Event()
        key = owner, request_id or object()
        with self._lock:
            if key in self._running:
                raise ValueError("A repair with this cancel_id is already running")
            self._running[key] = target, event
        try:
            yield event.is_set
        finally:
            with self._lock:
                self._running.pop(key, None)

    def cancel(self, owner, request_id):
        with self._lock:
            call = self._running.get((owner, request_id))
            if call is not None:
                call[1].set()
            return call is not None

    def cancel_target(self, target=None):
        with self._lock:
            for tab, event in self._running.values():
                if target is None or tab == target:
                    event.set()
