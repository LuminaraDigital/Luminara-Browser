"""Clean-room OBL-14: Luminara Agent Daemon (`127.0.0.1:8796`) - Hardened REST + MCP v2 + Same-Origin UI.

Production `v3.1.0` architecture:
- Inherits `LoopbackJSONHandler` (blocks DNS rebinding, cross-port loopback Origin scraping, `<iframe sandbox>`
  `Origin: null` bypass, `<form>` CSRF, and body OOM).
- Serves `/newtab` and `/workspace` directly on `http://127.0.0.1:8796` + caches redacted `GET /api/agent/genui/latest`
  so the MV3 `luminara-copilot` Side Panel opens Workspace hydrated with zero cross-origin `localStorage` loss.
- Exposes 28 MCP v2 tools and 9 MCP resources, enforcing `LuminaraRedactor` across all REST, MCP, and error egress.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import threading
import time
from typing import Any
import urllib.parse

from .agents_json import AgentsJsonClient
from .agent_desktop import build_desktop_heartbeat, initiate_graceful_shutdown, trigger_desktop_takeover
from .agent_engine import ActionLedger, AgentGoalRunner, BulkEngine
from .agent_native import (
    AGENT_NATIVE_OPERATIONS,
    build_agent_native_capabilities,
    build_agent_native_openapi,
    dispatch_agent_native,
    native_http_error,
)
from .agent_team_hub import TeamHub, handle_team_get, handle_team_post
from .goal_agents import GoalAgentService, build_browser_goal_executor, handle_goal_agent_get, handle_goal_agent_post
from .brand_profiles import active_brand_summary
from .mesh_bridge import get_mesh_status
from .suite_bridge import (
    DEFAULT_LSI_URL,
    DEFAULT_SUITE_URL,
    is_trusted_suite_url,
    lsi_mcp_call,
    lsi_mcp_list_tools,
    stack_status,
    suite_device_login_poll,
    suite_device_login_start,
    suite_health,
    suite_mcp_call,
    suite_mcp_list_tools,
    suite_probe_crawl,
)
from .agent_tools_100x import _int_opt, dispatch_100x_tool
from .agent_tools_core import dispatch_core_tool
from .agent_tools_flow import dispatch_flow_tool, run_scheduled_task
from .agent_tools_v31 import dispatch_v31_tool, requires_human_ui_key_v31
from .agent_tools_v5 import dispatch_v5_tool, mount_v5_services, resolve_suite_api_key
from .cdp_client import CDPBridge, CDPError
from .compat_api import handle_compat_get, handle_compat_post
from .http_base import LoopbackHTTPServer, LoopbackJSONHandler, atomic_write_private, ensure_local_ui_key, safe_join
from .knowledge_graph import KnowledgeWorkspaceStore, TabLifecycleManager
from .luminara_automation import PipelineSandboxRunner, PlaybookMemory
from .luminara_crypto import EphemeralSessionSigner
from .luminara_security import DEFAULT_REDACTOR, LuminaraVault
from .luminara_ui import build_luminara_newtab_html, build_luminara_workspace_html
from .mcp_gateway import MCPGateway
from .mcp_specs import (
    APP_VERSION, MCP_PROTOCOL_VERSION, MCP_RESOURCES_SPEC, MCP_TOOLS_SPEC,
    build_acp_agent_yml, build_agent_manifest, build_llms_txt,
)
from .models import ForkProfile
from .monitors_eval import MonitorEvalEngine
from .mutation_firewall import NetworkMutationFirewall
from .perception import HybridPerceptionEngine
from .perception_refs import OutlinePerception
from .presence import PresenceShield
from .protocol_security import ContextDesensitizer, ToolManifestPinStore
from .scheduler import ScheduledTaskStore, ScheduleRunner
from .sequence_guard import SequenceGuard
from .shared_tabs import SharedTabs
from .repair_calls import RepairCalls
from .batch_jobs import BatchJobs
from .vrt_isolation import VRTIsolationManager
from .webmcp import WebMCPBridge

ENCODING = "utf-8"


class LuminaraAgentRuntime:
    """Stateful coordinator shared by REST & MCP v2 handlers."""

    def __init__(self, forge_root: Path, cdp_host: str = "127.0.0.1", cdp_port: int = 9229) -> None:
        self.forge_root = forge_root.resolve()
        self.outputs_dir = self.forge_root / "outputs"
        self.outputs_dir.mkdir(parents=True, exist_ok=True)
        self.local_ui_key = ensure_local_ui_key(self.forge_root)
        try:
            key_bytes = bytes.fromhex(self.local_ui_key[:64]) if len(self.local_ui_key) >= 64 else b""
        except ValueError:
            key_bytes = b""
        if len(key_bytes) < 32:
            import hashlib

            key_bytes = hashlib.sha256(self.local_ui_key.encode(ENCODING)).digest()
        self.signer = EphemeralSessionSigner(key_bytes)
        self.redactor = DEFAULT_REDACTOR
        self.tool_pins = ToolManifestPinStore(self.outputs_dir / "tool_pins.sqlite3")
        self.desensitizer = ContextDesensitizer(self.redactor)
        self.agents_json = AgentsJsonClient(pin_store=self.tool_pins)
        self.cdp = CDPBridge(host=cdp_host, port=cdp_port)
        self.ledger = ActionLedger(self.outputs_dir / "action_ledger.jsonl", redactor=self.redactor, signer=self.signer)
        self.vault = LuminaraVault(self.outputs_dir / "vault.json", redactor=self.redactor)
        self.playbooks = PlaybookMemory(self.outputs_dir / "playbooks")
        self.perception = HybridPerceptionEngine(self.cdp)
        self.webmcp = WebMCPBridge(self.cdp, pin_store=self.tool_pins, desensitizer=self.desensitizer)
        self.mutation_firewall = NetworkMutationFirewall(self.cdp, redactor=self.redactor)
        self.knowledge = KnowledgeWorkspaceStore(self.outputs_dir / "knowledge_graph.sqlite3", redactor=self.redactor)
        self.lifecycle = TabLifecycleManager(self.cdp)
        self.bulk = BulkEngine(self.cdp, self.ledger, self.outputs_dir / "checkpoints")
        self.goals = AgentGoalRunner(self.cdp, self.ledger, self.outputs_dir / "active_handoffs.json", playbooks=self.playbooks)
        self.pipeline = PipelineSandboxRunner(self.dispatch_tool)
        self.outline = OutlinePerception(self.cdp)
        self.presence = PresenceShield(self.cdp, self.cdp.leases)
        self.cdp.leases.on_action = self.presence.hold
        self.schedules = ScheduledTaskStore(self.outputs_dir / "scheduled_tasks.json")
        self.sequence_guard = SequenceGuard(self.outputs_dir, redactor=self.redactor, signer=self.signer)
        self.vrt_isolation = VRTIsolationManager(self.cdp, self.outputs_dir / "vrt_baselines", redactor=self.redactor)
        self.monitors_eval = MonitorEvalEngine(
            self.outputs_dir / "monitors_eval.sqlite3", cdp=self.cdp, ledger=self.ledger, playbooks=self.playbooks, redactor=self.redactor
        )
        self.scheduler = ScheduleRunner(self.schedules, lambda task: run_scheduled_task(self, task), on_tick=lambda: self.monitors_eval.run_due_monitors())
        self.team_hub = TeamHub(self)
        self.goal_agents = GoalAgentService(self.ledger, executor=build_browser_goal_executor(self))
        self.shared_tabs = SharedTabs(self)
        self.repairs = RepairCalls()
        self.batch_jobs = BatchJobs(self.outputs_dir / "batch_jobs")
        self.batch_takeover = threading.Event()
        self.mcp_gateway = MCPGateway(self)
        mount_v5_services(self)
        self.goals.router.llm_config_getter = self.team_hub.llm_config.get_runtime_config
        self.passport_token = os.environ.get("LUMINARA_AGENT_TOKEN", "").strip()
        if self.passport_token:
            self.redactor.register_secret(self.passport_token)
        self._genui_lock = threading.Lock()
        self._genui_path = self.outputs_dir / "latest_genui.json"
        self.latest_genui: dict[str, Any] | None = None
        if self._genui_path.exists():
            try:
                loaded_genui = json.loads(self._genui_path.read_text(encoding=ENCODING))
                if isinstance(loaded_genui, dict):
                    self.latest_genui = self.redactor.redact_payload(loaded_genui)
            except Exception:  # noqa: BLE001
                self.latest_genui = None

    def close(self) -> None:
        self.mcp_gateway.shutdown()
        for attr in ("rl_router", "search_cache", "cognitive_memory", "wap_replay", "search_monitors"):
            if (svc := getattr(self, attr, None)) is not None and hasattr(svc, "close"):
                svc.close()
        self.shared_tabs.close()
        self.batch_jobs.close()
        self.scheduler.stop()
        self.vrt_isolation.close()
        self.mutation_firewall.close()
        self.cdp.close()

    def current_profile(self) -> ForkProfile:
        prof_path = self.forge_root / "fork.json"
        if prof_path.exists():
            try:
                return ForkProfile.load(prof_path)
            except Exception:  # noqa: BLE001
                pass
        return ForkProfile()

    def set_latest_genui(self, payload: dict[str, Any] | None) -> None:
        if isinstance(payload, dict):
            scrubbed = self.redactor.redact_payload(payload)
            with self._genui_lock:
                self.latest_genui = scrubbed
                try:
                    atomic_write_private(self._genui_path, json.dumps(scrubbed, ensure_ascii=False, allow_nan=False) + "\n")
                except OSError:
                    pass

    def get_latest_genui(self) -> dict[str, Any] | None:
        with self._genui_lock:
            return self.redactor.redact_payload(self.latest_genui) if self.latest_genui is not None else None

    def _index_extracted_rows(self, args: dict[str, Any], url: str, title: str, rows: list[dict[str, Any]] | None, receipt_id: str = "") -> None:
        if rows:
            self.knowledge.index_entities(
                workspace_id=str(args.get("workspace_id") or "default"),
                url=self.redactor.redact_text(str(url or "")),
                title=self.redactor.redact_text(str(title or "")),
                rows=self.redactor.redact_payload(rows),
                receipt_id=str(receipt_id or ""),
            )

    def _active_tab_url(self, target_id: str | None = None) -> str:
        if not self.cdp.is_alive():
            return ""
        try:
            tabs = self.cdp.list_tabs()
            if not tabs:
                return ""
            picked = target_id or self.cdp._pick_target_id(None)
            for t in tabs:
                if t.get("target_id") == picked:
                    return str(t.get("url") or "")
            return str(tabs[0].get("url") or "")
        except Exception:  # noqa: BLE001
            return ""

    @staticmethod
    def _is_readonly_or_recovery_tool(name: str, args: dict[str, Any]) -> bool:
        act = str(args.get("action") or "").strip().lower()
        if name in ("browser_list_tabs", "browser_sequence_guard"):
            return True
        if name == "browser_act" and act == "human_takeover":
            return True
        if name == "browser_vrt_isolation" and act in ("", "status", "unlock_origins"):
            return True
        if name == "browser_monitors" and act in ("", "list", "runs", "list_revisions", "delete"):
            return True
        if name == "browser_search_eval" and act in ("", "scorecard"):
            return True
        if name == "browser_mutation_guard" and act in ("", "status", "approve", "reject", "disable"):
            return True
        if name in ("browser_workspace", "browser_vault", "browser_playbooks", "browser_schedule") and act in ("", "list"):
            return True
        return False

    def _resolve_sequence_url(self, name: str, args: dict[str, Any]) -> str:
        for key in ("url", "origin", "start_url", "webhook_url", "target_url"):
            val = args.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        urls = args.get("urls")
        if isinstance(urls, list) and urls and isinstance(urls[0], str) and urls[0].strip():
            return urls[0].strip()
        if name == "browser_vault":
            vid = str(args.get("vault_id") or "").strip()
            if vid:
                for entry in self.vault.list_entries():
                    if entry.get("vault_id") == vid and entry.get("origin"):
                        return str(entry["origin"])
        if name == "browser_monitors" and str(args.get("action") or "").strip().lower() == "run_now":
            mid = str(args.get("monitor_id") or "").strip()
            if mid:
                for m in self.monitors_eval.list_monitors():
                    if m.get("monitor_id") == mid and m.get("target_url"):
                        return str(m["target_url"])
        if name in (
            "browser_snapshot", "browser_perception_axtree", "browser_extract_structured", "browser_generative_ui",
            "webmcp_list_tools", "webmcp_call_tool", "browser_act", "browser_outline",
            "browser_dialog", "browser_vault", "browser_run_goal", "browser_playbooks", "browser_exec_pipeline",
        ):
            return self._active_tab_url(args.get("target_id"))
        return ""

    def dispatch_tool(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        return self.redactor.redact_payload(self._dispatch_tool_raw(name, args))

    def sequence_refusal(self, name: str, args: dict[str, Any]) -> dict[str, Any] | None:
        agent_id = str(args.get("agent_id") or "luminara-agent")
        if not self._is_readonly_or_recovery_tool(name, args):
            latched = self.sequence_guard.active_daemon_block()
            if latched is not None:
                rec = self.ledger.record(
                    agent_id, "sequence_block", str(args.get("target_id") or ""),
                    {"blocked_tool": name, "status": "PAUSED_SEQUENCE_BLOCK"},
                    status="BLOCKED", summary=f"SequenceGuard latched block rejected {name} (PAUSED_SEQUENCE_BLOCK)",
                )
                return {"ok": False, "blocked": True, "status": "PAUSED_SEQUENCE_BLOCK", "findings": [latched], "receipt": rec}
            seq_urls = (
                [str(u).strip() for u in args["urls"] if isinstance(u, str) and u.strip()]
                if (name == "browser_bulk_extract" and isinstance(args.get("urls"), list))
                else []
            )
            if not seq_urls:
                seq_urls = [self._resolve_sequence_url(name, args)]
            for eval_u in seq_urls:
                step_params = {**args, "url": eval_u} if (len(seq_urls) > 1 and eval_u) else args
                seq_chk = self.sequence_guard.evaluate_step(
                    agent_id=agent_id, tool_name=name, params=step_params,
                    target_url=eval_u, workspace_id=str(args.get("workspace_id") or "default"),
                )
                if seq_chk.get("blocked"):
                    rec = self.ledger.record(
                        agent_id, "sequence_block", str(args.get("target_id") or ""),
                        {"blocked_tool": name, "status": "PAUSED_SEQUENCE_BLOCK"},
                        status="BLOCKED", summary=f"SequenceGuard blocked {name} (PAUSED_SEQUENCE_BLOCK)",
                    )
                    return {**seq_chk, "receipt": rec}
        return None

    def _dispatch_tool_raw(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        refusal = self.sequence_refusal(name, args)
        if refusal is not None:
            return refusal
        agent_id = str(args.get("agent_id") or "luminara-agent")
        handled = (
            dispatch_core_tool(self, name, args, agent_id)
            or dispatch_100x_tool(self, name, args, agent_id)
            or dispatch_flow_tool(self, name, args, agent_id)
            or dispatch_v31_tool(self, name, args, agent_id)
            or dispatch_v5_tool(self, name, args, agent_id)
        )
        if handled is not None:
            return handled

        raise ValueError(f"Unknown MCP tool: {name!r}")


def create_agent_http_server(
    runtime: LuminaraAgentRuntime,
    host: str = "127.0.0.1",
    port: int = 8796,
) -> LoopbackHTTPServer:
    """Create a thread-pooled HTTP + MCP v2 server bound strictly to loopback."""
    started_at = time.time()

    class Handler(LoopbackJSONHandler):
        local_ui_key = runtime.local_ui_key
        bearer_token = runtime.passport_token
        session_verifier = staticmethod(runtime.signer.verify_token)
        allow_extension_origins = True
        forge_root_dir = runtime.forge_root
        public_get_paths = frozenset({
            "/newtab", "/ui/newtab", "/workspace", "/ui/workspace", "/llms.txt",
            "/lake.png", "/ui/lake.png",
            "/.well-known/agent.json", "/.well-known/agent.yml",
            "/api/agent/capabilities", "/api/agent/openapi.json",
        })

        def do_GET(self) -> None:  # noqa: N802
            if not self.check_loopback_security(is_post=False):
                return
            try:
                parsed = urllib.parse.urlparse(self.path)
                path = parsed.path
                qs = urllib.parse.parse_qs(parsed.query)
                srv_port = self.server.server_port
                # Never expose static UI_KEY on unauthenticated public GET when LUMINARA_AGENT_TOKEN is active
                fresh_ui_key = ensure_local_ui_key(runtime.forge_root)
                runtime.local_ui_key = fresh_ui_key
                supplied_key = (self.headers.get("X-Luminara-UI-Key") or "").strip()
                embedded_ui_key = fresh_ui_key if not runtime.passport_token or self._has_static_ui_key(supplied_key) else ""

                if path in ("/lake.png", "/ui/lake.png"):
                    self.send_bytes((Path(__file__).parent / "ui" / "lake.png").read_bytes(), content_type="image/png")
                    return

                if path in ("/newtab", "/ui/newtab"):
                    html_doc = build_luminara_newtab_html(
                        runtime.current_profile(), workspace_uri="/workspace", agent_port=srv_port, cdp_port=runtime.cdp.port, ui_key=embedded_ui_key
                    )
                    self.send_text(html_doc, content_type="text/html; charset=utf-8")
                    return

                if path in ("/workspace", "/ui/workspace"):
                    html_doc = build_luminara_workspace_html(
                        runtime.current_profile(), newtab_uri="/newtab", agent_port=srv_port, ui_key=embedded_ui_key
                    )
                    self.send_text(html_doc, content_type="text/html; charset=utf-8")
                    return

                if path == "/llms.txt":
                    self.send_text(build_llms_txt(runtime.current_profile(), host, srv_port))
                    return

                if path == "/.well-known/agent.json":
                    self.send_json(build_agent_manifest(runtime.current_profile(), host, srv_port, runtime.cdp.base_http))
                    return

                if path == "/.well-known/agent.yml":
                    self.send_text(build_acp_agent_yml(runtime.current_profile(), host, srv_port), content_type="text/yaml; charset=utf-8")
                    return

                if path == "/api/agent/mcp/sse":
                    self._serve_mcp_sse()
                    return

                if path == "/api/agent/capabilities":
                    self.send_json(build_agent_native_capabilities(host, srv_port, runtime.cdp.port))
                    return

                if path == "/api/agent/openapi.json":
                    self.send_json(build_agent_native_openapi(host, srv_port, bearer_required=bool(self.bearer_token)))
                    return

                if path == "/api/agent/desktop/status":
                    self.send_json(build_desktop_heartbeat(runtime, started_at))
                    return

                if path == "/api/agent/status":
                    connected = runtime.cdp.is_alive()
                    tabs = runtime.cdp.list_tabs() if connected else []
                    self.send_json(
                        runtime.redactor.redact_payload(
                            {
                                "ok": True,
                                "browser": "Luminara Browser",
                                "version": APP_VERSION,
                                "brand_profile": active_brand_summary(runtime.forge_root),
                                "cdp_connected": connected,
                                "cdp_port": runtime.cdp.port,
                                "cdp_mux": runtime.cdp.mux.stats(),
                                "vault_encryption": runtime.vault.encryption_mode,
                                "open_tabs": len(tabs),
                                "vault_handles": len(runtime.vault.list_entries()),
                                "learned_playbooks": len(runtime.playbooks.list_playbooks()),
                                "active_handoffs": runtime.goals.list_handoffs(),
                                "pending_mutations": runtime.mutation_firewall.list_pending(),
                                "recent_receipts": runtime.ledger.recent(10),
                            }
                        )
                    )
                    return

                simple_get_tools = {
                    "/api/agent/workspaces": ("browser_workspace", {"action": "list"}),
                    "/api/agent/mutations": ("browser_mutation_guard", {"action": "status"}),
                    "/api/agent/tabs": ("browser_list_tabs", {}),
                    "/api/agent/vault": ("browser_vault", {"action": "list", "origin": (qs.get("origin") or [None])[0]}),
                    "/api/agent/playbooks": ("browser_playbooks", {"action": "list", "domain": (qs.get("domain") or [None])[0]}),
                    "/api/agent/schedules": ("browser_schedule", {"action": "list"}),
                    "/api/agent/sequences": ("browser_sequence_guard", {"action": "status"}),
                    "/api/agent/vrt": ("browser_vrt_isolation", {"action": "status"}),
                    "/api/agent/monitors": ("browser_monitors", {"action": "list", "workspace_id": (qs.get("workspace_id") or [None])[0]}),
                    "/api/agent/eval": ("browser_search_eval", {"action": "scorecard"}),
                }
                if path in simple_get_tools:
                    t_name, t_args = simple_get_tools[path]
                    self.send_json(runtime.dispatch_tool(t_name, t_args))
                    return

                if path == "/api/agent/casebundles":
                    raw_name = (qs.get("name") or qs.get("bundle_file") or [None])[0]
                    case_id = (qs.get("case_id") or [None])[0]
                    zpath: Path | None = None
                    if raw_name:
                        cand = safe_join(runtime.sequence_guard.casebundles_dir, Path(str(raw_name)).name)
                        if cand.is_file():
                            zpath = cand
                    elif case_id:
                        slug = "".join(ch for ch in str(case_id) if ch.isalnum() or ch in ("-", "_", "."))
                        cand_name = slug if slug.endswith(".zip") else f"{slug}.zip"
                        cand = safe_join(runtime.sequence_guard.casebundles_dir, cand_name)
                        if cand.is_file():
                            zpath = cand
                    else:
                        existing = sorted(
                            runtime.sequence_guard.casebundles_dir.glob("*.zip"),
                            key=lambda p: p.stat().st_mtime,
                            reverse=True,
                        )
                        if existing:
                            zpath = existing[0]
                    if zpath is None or not zpath.is_file():
                        self.send_json({"error": f"Casebundle not found: {raw_name or case_id or 'latest'}"}, status=404)
                        return
                    self.send_bytes(zpath.read_bytes(), content_type="application/zip", filename=zpath.name)
                    return

                if path == "/api/agent/genui/latest":
                    self.send_json({"generative_ui": runtime.get_latest_genui()})
                    return

                if path == "/api/agent/mesh/status":
                    self.send_json(get_mesh_status(runtime.forge_root))
                    return

                if path == "/api/agent/suite/status":
                    probe = (qs.get("probe_url") or [None])[0]
                    res = suite_probe_crawl(probe) if probe else suite_health()
                    self.send_json(res, status=200 if res.get("ok") else 502)
                    return

                if path == "/api/agent/suite/tools":
                    ui_ok = self._has_valid_ui_key((self.headers.get("X-Luminara-UI-Key") or "").strip())
                    if not ui_ok:
                        self.send_json({"error": "Listing Suite MCP tools requires human UI authorization (X-Luminara-UI-Key)"}, status=403)
                        return
                    api_key = resolve_suite_api_key(runtime)
                    res = suite_mcp_list_tools(api_key=api_key) if api_key else {"ok": False, "status": 400, "error": "Luminara Suite API key not configured"}
                    self.send_json(runtime.redactor.redact_payload(res), status=200 if res.get("ok") else max(400, res.get("status", 502)))
                    return

                if path == "/api/agent/lsi/tools":
                    res = lsi_mcp_list_tools()
                    self.send_json(runtime.redactor.redact_payload(res), status=200 if res.get("ok") else max(400, res.get("status", 502)))
                    return

                if path == "/api/agent/stack/status":
                    probe_ai = (qs.get("probe_ai") or ["0"])[0] == "1"
                    ui_ok = self._has_valid_ui_key((self.headers.get("X-Luminara-UI-Key") or "").strip())
                    if probe_ai and not ui_ok:
                        self.send_json({"error": "Metered AI probe requires human UI authorization (X-Luminara-UI-Key)"}, status=403)
                        return
                    res = stack_status(
                        api_key=resolve_suite_api_key(runtime),
                        hub_url=os.environ.get("LUMINARA_MESH_HUB_URL", "https://browser.luminarasuite.com"),
                        distill_url=os.environ.get("LUMINARA_DISTILL_URL", ""),
                        probe_ai=probe_ai,
                    )
                    self.send_json(runtime.redactor.redact_payload(res), status=200)
                    return

                if path == "/api/agent/receipts":
                    limit = max(1, min(200, int((qs.get("limit") or ["40"])[0])))
                    self.send_json(runtime.redactor.redact_payload({"receipts": runtime.ledger.recent(limit)}))
                    return

                if path == "/api/agent/ledger/verify":
                    self.send_json(runtime.ledger.verify_ledger())
                    return

                if path == "/api/agent/frames":
                    tid = (qs.get("target_id") or [None])[0]
                    self.send_json(runtime.redactor.redact_payload({"frames": runtime.cdp.get_frame_tree(tid)}))
                    return

                if path == "/api/agent/screenshot":
                    tid = (qs.get("target_id") or [None])[0]
                    fmt = (qs.get("format") or ["jpeg"])[0]
                    qual = int((qs.get("quality") or ["75"])[0])
                    resolved_tid, b64 = runtime.cdp.capture_screenshot(tid, fmt=fmt, quality=qual)
                    norm_fmt = "jpeg" if fmt.lower() == "jpg" else fmt.lower()
                    self.send_json(runtime.redactor.redact_payload({"target_id": resolved_tid, "mime": f"image/{norm_fmt}", "data_base64": b64}))
                    return

                runtime.server_port = srv_port
                norm_get = path.rstrip("/") or "/"
                compat_get = handle_compat_get(runtime, norm_get, qs)
                if compat_get is not None:
                    self.send_json(compat_get[0], status=compat_get[1])
                    return
                team_get = handle_team_get(runtime, norm_get, qs)
                if team_get is not None:
                    self.send_json(team_get[0], status=team_get[1])
                    return
                goal_get = handle_goal_agent_get(runtime, norm_get, qs)
                if goal_get is not None:
                    self.send_json(goal_get[0], status=goal_get[1])
                    return

                self.send_json({"error": "Not found"}, status=404)
            except CDPError as exc:
                self.send_json({"error": runtime.redactor.redact_text(str(exc)), "cdp_connected": runtime.cdp.is_alive()}, status=502)
            except Exception as exc:  # noqa: BLE001
                self.send_json({"error": runtime.redactor.redact_text(str(exc))}, status=400)

        def do_POST(self) -> None:  # noqa: N802
            if not self.check_loopback_security(is_post=True):
                return
            req_path = urllib.parse.urlparse(self.path).path.rstrip("/") or "/"
            try:
                body = self.read_json_dict()
            except json.JSONDecodeError as exc:
                msg = runtime.redactor.redact_text(str(exc))
                if req_path == "/api/agent/mcp":
                    self.send_json({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": f"Parse error: {msg}"}})
                else:
                    self.send_json({"error": f"Invalid JSON: {msg}"}, status=400)
                return
            except ValueError as exc:
                msg = runtime.redactor.redact_text(str(exc))
                if req_path == "/api/agent/mcp":
                    self.send_json({"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": msg}})
                else:
                    self.send_json({"error": msg}, status=400)
                return

            try:
                if req_path == "/api/agent/shared-tabs":
                    if not self._has_static_ui_key((self.headers.get("X-Luminara-UI-Key") or "").strip()):
                        self.send_json({"error": "Sharing requires operator authorization"}, status=403)
                        return
                    runtime.server_port = self.server.server_port
                    if body.get("action") == "share":
                        try:
                            self.send_json(runtime.shared_tabs.issue(body))
                        except PermissionError as exc:
                            self.send_json({"error": str(exc)}, status=403)
                    elif body.get("action") == "revoke" and isinstance(body.get("session_id"), str) and body["session_id"]:
                        self.send_json({"revoked": runtime.shared_tabs.revoke(session=body["session_id"])})
                    elif body.get("action") == "revoke_target" and isinstance(body.get("target_id"), str) and body["target_id"]:
                        self.send_json({"revoked": runtime.shared_tabs.revoke(target=body["target_id"])})
                    else:
                        raise ValueError("Choose share, revoke with session_id, or revoke_target with target_id")
                    return
                if req_path == "/api/agent/mcp":
                    self._handle_mcp(body)
                    return

                if req_path == "/api/agent/mcp/messages":
                    self._handle_mcp_sse_message(body)
                    return

                native_prefix = "/api/agent/v1/"
                if req_path.startswith(native_prefix):
                    operation = req_path[len(native_prefix):]
                    if operation not in AGENT_NATIVE_OPERATIONS:
                        self.send_json({"error": f"Unknown agent-native operation {operation}"}, status=404)
                        return
                    runtime.server_port = self.server.server_port
                    try:
                        result = dispatch_agent_native(runtime, operation, body)
                    except (CDPError, ValueError, PermissionError) as exc:
                        payload, status = native_http_error(exc, runtime)
                        self.send_json(payload, status=status)
                        return
                    self.send_json(runtime.redactor.redact_payload(result))
                    return

                if req_path in ("/api/agent/desktop/takeover", "/api/agent/shutdown"):
                    if not self._has_valid_ui_key((self.headers.get("X-Luminara-UI-Key") or "").strip()):
                        self.send_json({"error": f"{req_path} requires human UI authorization (X-Luminara-UI-Key)"}, status=403)
                        return
                    cb = bool(body.get("close_browser", False))
                    out = trigger_desktop_takeover(runtime) if req_path.endswith("/takeover") else initiate_graceful_shutdown(runtime, self.server, close_browser=cb)
                    self.send_json(out)
                    return

                if req_path == "/api/agent/bulk/cancel":
                    jid = str(body.get("job_id") or "")
                    runtime.bulk.cancel(jid)
                    self.send_json({"ok": True, "cancelled": jid})
                    return

                if req_path == "/api/agent/genui/sync":
                    payload = body.get("generative_ui") if isinstance(body.get("generative_ui"), dict) else body
                    runtime.set_latest_genui(payload)
                    self.send_json({"ok": True})
                    return

                if req_path == "/api/agent/session-token":
                    ui_hdr = (self.headers.get("X-Luminara-UI-Key") or "").strip()
                    auth_hdr = (self.headers.get("Authorization") or "").strip()
                    raw_bearer = auth_hdr[7:].strip() if auth_hdr.startswith("Bearer ") else ""
                    sec_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
                    same_origin_passport = bool(
                        runtime.passport_token
                        and raw_bearer
                        and secrets.compare_digest(raw_bearer, runtime.passport_token)
                        and sec_site == "same-origin"
                        and self._matched_cors_origin() is not None
                    )
                    scope = str(body.get("scope") or "ui")
                    if scope not in ("ui", "agent"):
                        raise ValueError("scope must be 'ui' or 'agent'")
                    has_static_ui = self._has_static_ui_key(ui_hdr)
                    if scope == "ui" and not has_static_ui:
                        self.send_json({"error": "Session token scope 'ui' requires static human UI authorization"}, status=403)
                        return
                    if scope == "agent" and not (has_static_ui or same_origin_passport):
                        self.send_json({"error": "Session token issuance requires static UI key or same-origin passport"}, status=403)
                        return
                    eff_ttl = max(10, min(3600, _int_opt(body, "ttl_sec", 300)))
                    tok = runtime.signer.issue_token(scope=scope, ttl_sec=eff_ttl)
                    self.send_json({"ok": True, "scope": scope, "ttl_sec": eff_ttl, "token": tok})
                    return

                if req_path == "/api/agent/suite/call":
                    tool = str(body.get("tool") or "").strip()
                    if not tool:
                        raise ValueError("tool is required")
                    explicit_key = str(body.get("api_key") or "").strip()
                    ui_ok = self._has_valid_ui_key((self.headers.get("X-Luminara-UI-Key") or "").strip())
                    if not explicit_key and not ui_ok:
                        self.send_json({"error": "Using stored Suite key requires human UI authorization (X-Luminara-UI-Key)"}, status=403)
                        return
                    surl = str(body.get("suite_url") or "").strip()
                    if surl and not explicit_key and not is_trusted_suite_url(surl):
                        self.send_json({"error": "Stored Suite API key cannot be sent to an untrusted suite_url"}, status=403)
                        return
                    api_key = resolve_suite_api_key(runtime, explicit_key)
                    res = suite_mcp_call(tool, body.get("arguments") or {}, api_key=api_key, suite_url=surl)
                    self.send_json(runtime.redactor.redact_payload(res), status=200 if res.get("ok") else max(400, res.get("status", 502)))
                    return

                if req_path == "/api/agent/suite/device-login/start":
                    if not self._has_valid_ui_key((self.headers.get("X-Luminara-UI-Key") or "").strip()):
                        self.send_json({"error": "Device login requires human UI authorization (X-Luminara-UI-Key)"}, status=403)
                        return
                    surl = str(body.get("suite_url") or "").strip()
                    if surl and not is_trusted_suite_url(surl):
                        self.send_json({"error": "Device login cannot use an untrusted suite_url"}, status=403)
                        return
                    res = suite_device_login_start(
                        suite_url=surl,
                        client_name=str(body.get("client_name") or "Luminara Browser"),
                        scope=str(body.get("scope") or "mcp:free inference:free"),
                    )
                    self.send_json(runtime.redactor.redact_payload(res), status=200 if res.get("ok") else max(400, res.get("status", 502)))
                    return

                if req_path == "/api/agent/suite/device-login/poll":
                    if not self._has_valid_ui_key((self.headers.get("X-Luminara-UI-Key") or "").strip()):
                        self.send_json({"error": "Device login poll requires human UI authorization (X-Luminara-UI-Key)"}, status=403)
                        return
                    surl = str(body.get("suite_url") or "").strip()
                    if surl and not is_trusted_suite_url(surl):
                        self.send_json({"error": "Device login cannot use an untrusted suite_url"}, status=403)
                        return
                    res = suite_device_login_poll(str(body.get("device_code") or ""), suite_url=surl)
                    if res.get("ok") and res.get("access_token"):
                        tok = str(res["access_token"])
                        runtime.redactor.register_secret(tok)
                        saved = runtime.team_hub.llm_config.save_config({"provider": "luminara", "api_key": tok})
                        safe = {k: v for k, v in res.items() if k != "access_token"}
                        self.send_json(runtime.redactor.redact_payload({**safe, "saved": True, "llm_config": saved}))
                        return
                    self.send_json(runtime.redactor.redact_payload(res), status=200 if res.get("state") in ("authorization_pending", "slow_down") else max(400, res.get("status", 502)))
                    return

                if req_path == "/api/agent/lsi/call":
                    tool = str(body.get("tool") or "").strip()
                    if not tool:
                        raise ValueError("tool is required")
                    res = lsi_mcp_call(tool, body.get("arguments") or {})
                    self.send_json(runtime.redactor.redact_payload(res), status=200 if res.get("ok") else max(400, res.get("status", 502)))
                    return

                runtime.server_port = self.server.server_port
                compat_post = handle_compat_post(runtime, req_path, body)
                if compat_post is not None:
                    self.send_json(compat_post[0], status=compat_post[1])
                    return
                ui_ok = self._has_valid_ui_key((self.headers.get("X-Luminara-UI-Key") or "").strip())
                team_post = handle_team_post(runtime, req_path, body, has_ui_key=ui_ok)
                if team_post is not None:
                    self.send_json(team_post[0], status=team_post[1])
                    return
                goal_post = handle_goal_agent_post(runtime, req_path, body, has_ui_key=ui_ok)
                if goal_post is not None:
                    self.send_json(goal_post[0], status=goal_post[1])
                    return

                route_map = {
                    "/api/agent/open": "browser_open_tab", "/api/agent/close": "browser_close_tab",
                    "/api/agent/snapshot": "browser_snapshot", "/api/agent/act": "browser_act",
                    "/api/agent/extract": "browser_extract_structured", "/api/agent/genui": "browser_generative_ui",
                    "/api/agent/goal": "browser_run_goal", "/api/agent/bulk": "browser_bulk_extract",
                    "/api/agent/handoff/resume": "browser_handoff_resume", "/api/agent/dialog": "browser_dialog",
                    "/api/agent/vault": "browser_vault", "/api/agent/pipeline": "browser_exec_pipeline",
                    "/api/agent/playbooks": "browser_playbooks", "/api/agent/perception": "browser_perception_axtree",
                    "/api/agent/webmcp/list": "webmcp_list_tools", "/api/agent/webmcp/call": "webmcp_call_tool",
                    "/api/agent/mutations": "browser_mutation_guard", "/api/agent/workspaces": "browser_workspace",
                    "/api/agent/hibernate": "browser_hibernate_tabs", "/api/agent/outline": "browser_outline",
                    "/api/agent/wait": "browser_wait", "/api/agent/screenshot": "browser_screenshot",
                    "/api/agent/schedule": "browser_schedule", "/api/agent/sequences": "browser_sequence_guard",
                    "/api/agent/vrt": "browser_vrt_isolation", "/api/agent/monitors": "browser_monitors",
                    "/api/agent/eval": "browser_search_eval",
                }
                tool_name = route_map.get(req_path)
                if not tool_name:
                    self.send_json({"error": f"Unknown endpoint {req_path}"}, status=404)
                    return
                if requires_human_ui_key_v31(tool_name, body) and not self._has_valid_ui_key(
                    (self.headers.get("X-Luminara-UI-Key") or "").strip()
                ):
                    self.send_json(
                        {"error": f"{tool_name} {body.get('action')} requires human UI authorization (X-Luminara-UI-Key)"},
                        status=403,
                    )
                    return
                self.send_json(runtime.dispatch_tool(tool_name, body))
            except CDPError as exc:
                self.send_json({"error": runtime.redactor.redact_text(str(exc)), "cdp_connected": runtime.cdp.is_alive()}, status=502)
            except Exception as exc:  # noqa: BLE001
                self.send_json({"error": runtime.redactor.redact_text(str(exc))}, status=400)

        def _mcp_call_context(self) -> tuple[str, str, str, bool]:
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            profile = (qs.get("profile") or ["full"])[0]
            tools_param = (qs.get("tools") or [""])[0]
            sid = (self.headers.get("Mcp-Session-Id") or (qs.get("session_id") or [""])[0] or "").strip()
            ui_ok = self._has_valid_ui_key((self.headers.get("X-Luminara-UI-Key") or "").strip())
            return profile, tools_param, sid, ui_ok

        def _handle_mcp(self, rpc: dict[str, Any]) -> None:
            profile, tools_param, sid, ui_ok = self._mcp_call_context()
            resp, out_sid = runtime.mcp_gateway.handle_rpc(
                rpc, profile=profile, tools_param=tools_param, has_ui_key=ui_ok, session_id=sid
            )
            if resp is None:
                self.send_response(204)
                self.write_cors_headers()
                if out_sid:
                    self.send_header("Mcp-Session-Id", out_sid)
                self.end_headers()
                return
            extra = {"Mcp-Session-Id": out_sid} if out_sid else None
            self.send_json(resp, extra_headers=extra)

        def _handle_mcp_sse_message(self, rpc: dict[str, Any]) -> None:
            profile, tools_param, sid, ui_ok = self._mcp_call_context()
            if not sid or runtime.mcp_gateway.get_sse_queue(sid) is None:
                self.send_json({"error": "Missing or expired SSE session_id"}, status=404)
                return
            resp, _ = runtime.mcp_gateway.handle_rpc(
                rpc, profile=profile, tools_param=tools_param, has_ui_key=ui_ok, session_id=sid
            )
            if resp is not None:
                if not runtime.mcp_gateway.push_sse_event(sid, resp):
                    self.send_json({"error": "SSE session queue full or closed", "session_id": sid}, status=503, extra_headers={"Mcp-Session-Id": sid})
                    return
            self.send_json({"ok": True, "accepted": True, "session_id": sid}, status=202, extra_headers={"Mcp-Session-Id": sid})

        def _serve_mcp_sse(self) -> None:
            import queue as _queue

            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            raw_max = (qs.get("max_events") or ["0"])[0] or "0"
            try:
                max_events = int(raw_max)
            except ValueError:
                self.send_json({"error": f"Invalid max_events parameter: {raw_max!r}"}, status=400)
                return
            if max_events < 0:
                self.send_json({"error": "max_events must be >= 0"}, status=400)
                return
            sid, q_obj = runtime.mcp_gateway.create_session(with_sse=True)
            self.send_response(200)
            self.write_cors_headers()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Mcp-Session-Id", sid)
            self.end_headers()
            try:
                ep_line = f"event: endpoint\ndata: /api/agent/mcp/messages?session_id={sid}\n\n"
                self.wfile.write(ep_line.encode(ENCODING))
                self.wfile.flush()
                sent = 0
                while not runtime.mcp_gateway.is_closing:
                    if max_events > 0 and sent >= max_events:
                        break
                    try:
                        item = q_obj.get(timeout=0.1)
                        msg = f"event: message\ndata: {json.dumps(item, ensure_ascii=False, allow_nan=False)}\n\n"
                        self.wfile.write(msg.encode(ENCODING))
                        self.wfile.flush()
                        sent += 1
                    except _queue.Empty:
                        continue
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                return
            finally:
                runtime.mcp_gateway.close_session(sid)

        def do_DELETE(self) -> None:  # noqa: N802
            if not self.check_loopback_security(is_post=False):
                return
            parsed = urllib.parse.urlparse(self.path)
            req_path = parsed.path.rstrip("/") or "/"
            if req_path != "/api/agent/mcp":
                self.send_json({"error": f"Unknown endpoint {req_path}"}, status=404)
                return
            qs = urllib.parse.parse_qs(parsed.query)
            sid = (self.headers.get("Mcp-Session-Id") or (qs.get("session_id") or [""])[0] or "").strip()
            if not sid:
                self.send_json({"error": "Missing Mcp-Session-Id"}, status=400)
                return
            closed = runtime.mcp_gateway.close_session(sid)
            self.send_json({"ok": True, "session_id": sid, "closed": bool(closed)})

    return LoopbackHTTPServer((host, port), Handler)


def run_agent_daemon(forge_root: Path, host: str = "127.0.0.1", port: int = 8796, cdp_port: int = 9229) -> None:
    runtime = LuminaraAgentRuntime(forge_root=forge_root, cdp_host="127.0.0.1", cdp_port=cdp_port)
    try:
        atomic_write_private(Path.home() / ".luminara-browser" / "local_ui_key.txt", runtime.local_ui_key + "\n")
    except OSError:
        pass
    srv = create_agent_http_server(runtime, host=host, port=port)
    runtime.scheduler.start()
    print(f"Luminara Browser Agent Daemon v{APP_VERSION} (REST + MCP v2) listening on http://{host}:{port} -> CDP 127.0.0.1:{cdp_port}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        runtime.close()
        srv.server_close()
