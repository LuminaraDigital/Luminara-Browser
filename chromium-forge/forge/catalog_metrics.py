"""Instrumentation for the local, offline catalog benchmark."""

from contextlib import ExitStack, contextmanager
import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import threading
from unittest.mock import Mock, patch


class WorkingSetCounters(ctypes.Structure):
    _fields_ = [
        ("size", wintypes.DWORD), ("page_faults", wintypes.DWORD),
        ("peak_working_set", ctypes.c_size_t), ("working_set", ctypes.c_size_t),
        ("extra", ctypes.c_size_t * 6),
    ]


def resident_bytes(pid):
    if os.name != "nt":
        try:
            for line in Path(f"/proc/{pid}/status").read_text().splitlines():
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) * 1024
        except FileNotFoundError:
            return 0
        raise OSError("Catalog RSS instrumentation requires Windows or Linux /proc")
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = wintypes.HANDLE
    handle = kernel.OpenProcess(0x0410, False, pid)
    if not handle:
        if ctypes.get_last_error() == 87:  # Renderer exited between process listing and sampling.
            return 0
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        counters = WorkingSetCounters()
        counters.size = ctypes.sizeof(counters)
        if not kernel.K32GetProcessMemoryInfo(wintypes.HANDLE(handle), ctypes.byref(counters), counters.size):
            raise ctypes.WinError(ctypes.get_last_error())
        return counters.working_set
    finally:
        kernel.CloseHandle(wintypes.HANDLE(handle))


@contextmanager
def sample_resources(runtime):
    """Sample benchmark Python + this browser's process RSS, keeping sample errors visible."""
    metrics = {"sampled_peak_rss_bytes": 0, "rss_samples": 0, "rss_sample_errors": 0}
    done = threading.Event()

    def sample():
        try:
            processes = runtime.cdp.mux.send_command("SystemInfo.getProcessInfo", {}, timeout=1)["processInfo"]
            pids = {int(item["id"]) for item in processes} | {os.getpid()}
            rss = sum(resident_bytes(pid) for pid in pids)
            metrics["sampled_peak_rss_bytes"] = max(metrics["sampled_peak_rss_bytes"], rss)
            metrics["rss_samples"] += 1
        except (RuntimeError, OSError, KeyError):
            metrics["rss_sample_errors"] += 1

    def run():
        while not done.wait(.5):
            sample()

    with ExitStack() as stack:
        # The reference task uses deterministic table extraction. Any provider invocation
        # invalidates this offline trial, and is prevented from sending data to a model.
        model = Mock(side_effect=RuntimeError("Model invocation in offline benchmark"))
        for module in ("llm_client", "agent_team_hub", "agent_engine"):
            stack.enter_context(patch(f"forge.{module}.call_llm_completion", model))
        sample()
        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        try:
            yield metrics
        finally:
            done.set()
            thread.join()
            metrics["model_call_attempts"] = model.call_count
            metrics["model_tokens"] = 0
