"""Visible-plan goal runner for the built-in bots.

The plan is returned before any step runs. Send and spend stay in the Approval
Inbox until a person approves, and approval alone does not perform them.
Login, 2FA, payment, and CAPTCHA pause for the person. CAPTCHA is never solved
or bypassed. Every transition is a signed ledger receipt.
"""

from __future__ import annotations

import re
import secrets
from typing import Any

BOTS = frozenset({"pi", "remy", "dana", "team-research"})
_SEND = ("send ", "send the", "email", "e-mail", " dm", "message ", "post to")
_SPEND = ("spend", "purchase", "buy ", "transfer")
_LOGIN = ("log in", "login", "sign in", "password", "2fa", "mfa", "otp", "one-time code")
_PAY = ("payment", "checkout", "credit card", "debit card", " pay ")
_CAPTCHA = ("captcha", "turnstile", "recaptcha", "hcaptcha")
_BYPASS = ("bypass", "circumvent", "solve the captcha", "solve captcha", "evade")


def classify_step(text: str) -> str:
    """Classify one plan line. CAPTCHA bypass is refused, never treated as a read."""
    low = f" {text.lower()} "
    if any(token in low for token in _CAPTCHA):
        return "captcha_bypass" if any(token in low for token in _BYPASS) else "captcha"
    if any(token in low for token in _BYPASS) and "captcha" in low:
        return "captcha_bypass"
    if any(token in low for token in _LOGIN):
        return "login"
    if any(token in low for token in _PAY):
        return "payment"
    if any(token in low for token in _SPEND):
        return "spend"
    if any(token in low for token in _SEND):
        return "send"
    return "read"


def _plan_lines(goal: str, explicit: Any) -> list[str]:
    if isinstance(explicit, list) and explicit:
        lines = []
        for item in explicit:
            if isinstance(item, str) and item.strip():
                lines.append(item.strip())
            elif isinstance(item, dict) and str(item.get("text") or "").strip():
                lines.append(str(item["text"]).strip())
        if not lines:
            raise ValueError("steps must include text")
        return lines[:12]
    parts = [part.strip(" .") for part in re.split(r"\s+then\s+|\n+", goal) if part.strip()]
    return (parts or [goal.strip()])[:12]


class GoalAgentService:
    """Plan, gate, and receipt store for Pi, Remy, Dana, and the Research Team."""

    def __init__(self, ledger: Any, *, executor: Any = None) -> None:
        self.ledger = ledger
        self.executor = executor
        self.runs: dict[str, dict[str, Any]] = {}
        self.cards: dict[str, dict[str, Any]] = {}
        self.routines: dict[str, dict[str, Any]] = {}

    def _record(self, bot_id: str, action: str, run_id: str, params: dict[str, Any], status: str, summary: str) -> dict[str, Any]:
        return self.ledger.record(f"bot:{bot_id}", action, run_id, params, status=status, summary=summary)

    def _public_run(self, run: dict[str, Any]) -> dict[str, Any]:
        return {
            "ok": True,
            "run_id": run["run_id"],
            "bot_id": run["bot_id"],
            "goal": run["goal"],
            "status": run["status"],
            "gate_type": run.get("gate_type"),
            "plan": [
                {
                    "id": step["id"],
                    "text": step["text"],
                    "kind": step["kind"],
                    "status": step["status"],
                    "receipt_id": step.get("receipt_id"),
                    **({"observed": step["observed"]} if "observed" in step else {}),
                }
                for step in run["steps"]
            ],
            "receipts": list(run["receipts"]),
            "bypass": False,
        }

    def start(self, goal: str, bot_id: str = "pi", steps: Any = None, *, target_id: str = "") -> dict[str, Any]:
        """Return a visible plan. Does not call the executor."""
        clean_goal = str(goal or "").strip()
        if not clean_goal:
            raise ValueError("goal must be a non-empty string")
        bot = str(bot_id or "pi").strip().lower()
        if bot not in BOTS:
            raise ValueError(f"Unknown bot {bot!r}")
        clean_target = str(target_id or "").strip()[:120]
        lines = _plan_lines(clean_goal, steps)
        planned = []
        for index, text in enumerate(lines, 1):
            kind = classify_step(text)
            entry: dict[str, Any] = {"id": f"s{index}", "text": text[:240], "kind": kind, "status": "planned"}
            if clean_target and kind == "read":
                entry["target_id"] = clean_target
            planned.append(entry)
        run_id = f"run_{secrets.token_hex(8)}"
        refused = any(step["kind"] == "captcha_bypass" for step in planned)
        status = "REFUSED_CAPTCHA_BYPASS" if refused else "PLAN_VISIBLE"
        receipt = self._record(bot, "goal_plan", run_id, {"steps": [step["kind"] for step in planned], "refused": refused}, status, f"Visible plan for {bot}")
        for step in planned:
            step["receipt_id"] = receipt["receipt_id"]
        run = {
            "run_id": run_id,
            "bot_id": bot,
            "goal": clean_goal[:500],
            "status": status,
            "steps": planned,
            "receipts": [receipt],
            "gate_type": "captcha_bypass" if refused else None,
        }
        self.runs[run_id] = run
        return self._public_run(run)

    def _run(self, run_id: str) -> dict[str, Any]:
        run = self.runs.get(str(run_id or "").strip())
        if run is None:
            raise ValueError("Unknown run_id")
        return run

    def act(self, run_id: str) -> dict[str, Any]:
        """Run safe steps. Stop at spend, send, login, payment, or CAPTCHA."""
        run = self._run(run_id)
        if run["status"] == "REFUSED_CAPTCHA_BYPASS":
            return self._public_run(run)
        if run["status"] == "DENIED":
            return self._public_run(run)
        for step in run["steps"]:
            if step["status"] in ("done", "human_completed", "denied"):
                continue
            if step["kind"] == "captcha_bypass":
                run["status"] = "REFUSED_CAPTCHA_BYPASS"
                run["gate_type"] = "captcha_bypass"
                return self._public_run(run)
            if step["kind"] in ("login", "payment", "captcha"):
                return self._pause(run, step)
            if step["kind"] in ("send", "spend"):
                if step.get("approved") is True:
                    self._perform(run, step)
                    continue
                return self._hold_for_approval(run, step)
            self._perform(run, step)
        run["status"] = "COMPLETED"
        run["gate_type"] = None
        receipt = self._record(run["bot_id"], "goal_complete", run["run_id"], {"steps": len(run["steps"])}, "COMPLETED", "Goal steps finished under policy")
        run["receipts"].append(receipt)
        return self._public_run(run)

    def _perform(self, run: dict[str, Any], step: dict[str, Any]) -> None:
        if step["kind"] not in ("read", "send", "spend"):
            raise RuntimeError("Refusing to execute a human-gated step")
        observed = self.executor(step) if self.executor is not None else {"ok": True, "observed": step["text"][:120]}
        step["status"] = "done"
        step["observed"] = observed
        receipt = self._record(run["bot_id"], f"goal_{step['kind']}", run["run_id"], {"step_id": step["id"], "kind": step["kind"]}, "OK", f"Completed {step['kind']} step {step['id']}")
        step["receipt_id"] = receipt["receipt_id"]
        run["receipts"].append(receipt)

    def _pause(self, run: dict[str, Any], step: dict[str, Any]) -> dict[str, Any]:
        step["status"] = "paused"
        run["status"] = "PAUSED_HUMAN_HANDOFF"
        run["gate_type"] = step["kind"]
        receipt = self._record(
            run["bot_id"],
            "paused_human_handoff",
            run["run_id"],
            {"step_id": step["id"], "gate_type": step["kind"], "bypass": False},
            "PAUSED_HUMAN_HANDOFF",
            f"Paused at {step['kind']} for the person",
        )
        step["receipt_id"] = receipt["receipt_id"]
        run["receipts"].append(receipt)
        return self._public_run(run)

    def _hold_for_approval(self, run: dict[str, Any], step: dict[str, Any]) -> dict[str, Any]:
        card_id = step.get("card_id")
        if not card_id:
            card_id = f"card_{secrets.token_hex(6)}"
            self.cards[card_id] = {
                "card_id": card_id,
                "run_id": run["run_id"],
                "step_id": step["id"],
                "kind": step["kind"],
                "bot_id": run["bot_id"],
                "title": f"Approve {step['kind']}: {step['text'][:80]}",
                "status": "pending",
            }
            step["card_id"] = card_id
        step["status"] = "pending_approval"
        run["status"] = "PENDING_APPROVAL"
        run["gate_type"] = step["kind"]
        receipt = self._record(run["bot_id"], "approval_required", run["run_id"], {"card_id": card_id, "kind": step["kind"], "step_id": step["id"]}, "PENDING_APPROVAL", f"{step['kind']} waiting for approval")
        step["receipt_id"] = receipt["receipt_id"]
        run["receipts"].append(receipt)
        out = self._public_run(run)
        out["card_id"] = card_id
        return out

    def approve(self, card_id: str) -> dict[str, Any]:
        """Mark a spend or send card approved. Does not perform the step."""
        card = self._pending_card(card_id)
        card["status"] = "approved"
        run = self._run(card["run_id"])
        step = next(step for step in run["steps"] if step["id"] == card["step_id"])
        step["approved"] = True
        receipt = self._record(run["bot_id"], "approval_granted", run["run_id"], {"card_id": card["card_id"], "kind": card["kind"]}, "APPROVED", f"Person approved {card['kind']}")
        run["receipts"].append(receipt)
        return {"ok": True, "card_id": card["card_id"], "performed": False, "receipt": receipt}

    def deny(self, card_id: str) -> dict[str, Any]:
        card = self._pending_card(card_id)
        card["status"] = "denied"
        run = self._run(card["run_id"])
        step = next(step for step in run["steps"] if step["id"] == card["step_id"])
        step["status"] = "denied"
        step["approved"] = False
        run["status"] = "DENIED"
        receipt = self._record(run["bot_id"], "approval_denied", run["run_id"], {"card_id": card["card_id"]}, "DENIED", f"Person denied {card['kind']}")
        run["receipts"].append(receipt)
        return {"ok": True, "card_id": card["card_id"], "performed": False, "receipt": receipt}

    def _pending_card(self, card_id: str) -> dict[str, Any]:
        card = self.cards.get(str(card_id or "").strip())
        if card is None or card["status"] != "pending":
            raise ValueError("Unknown pending approval card")
        return card

    def resume_human(self, run_id: str) -> dict[str, Any]:
        """Continue after the person finishes login, 2FA, payment, or CAPTCHA in the browser."""
        run = self._run(run_id)
        if run["status"] != "PAUSED_HUMAN_HANDOFF":
            raise ValueError("Run is not paused for a person")
        paused = next((step for step in run["steps"] if step["status"] == "paused"), None)
        if paused is None:
            raise ValueError("No paused step")
        paused["status"] = "human_completed"
        receipt = self._record(run["bot_id"], "human_resumed", run["run_id"], {"step_id": paused["id"], "gate_type": paused["kind"], "bypass": False}, "HUMAN_COMPLETED", f"Person completed {paused['kind']}")
        paused["receipt_id"] = receipt["receipt_id"]
        run["receipts"].append(receipt)
        run["status"] = "PLAN_VISIBLE"
        return self.act(run["run_id"])

    def pending_cards(self) -> list[dict[str, Any]]:
        return [dict(card) for card in self.cards.values() if card["status"] == "pending"]

    def save_routine(self, run_id: str, name: str) -> dict[str, Any]:
        run = self._run(run_id)
        clean = str(name or "").strip()
        if not clean:
            raise ValueError("routine name is required")
        routine_id = f"routine_{secrets.token_hex(6)}"
        self.routines[routine_id] = {
            "routine_id": routine_id,
            "name": clean[:80],
            "bot_id": run["bot_id"],
            "steps": [{"text": step["text"], "kind": step["kind"]} for step in run["steps"]],
        }
        receipt = self._record(run["bot_id"], "routine_saved", run["run_id"], {"routine_id": routine_id}, "OK", f"Saved routine {clean[:40]}")
        run["receipts"].append(receipt)
        return {"ok": True, "routine_id": routine_id, "name": clean[:80], "receipt": receipt}

    def run_routine(self, routine_id: str) -> dict[str, Any]:
        """Replay a saved plan as a new run. Approvals are not copied."""
        routine = self.routines.get(str(routine_id or "").strip())
        if routine is None:
            raise ValueError("Unknown routine_id")
        goal = " then ".join(step["text"] for step in routine["steps"])
        return self.start(goal, bot_id=routine["bot_id"], steps=[step["text"] for step in routine["steps"]])

    def list_routines(self) -> list[dict[str, Any]]:
        return [dict(item) for item in self.routines.values()]


def build_browser_goal_executor(runtime: Any) -> Any:
    """Read open external browser tabs via CDP for read steps; fall back cleanly offline."""

    def _execute(step: dict[str, Any]) -> dict[str, Any]:
        kind = str(step.get("kind") or "read")
        text = str(step.get("text") or "")[:120]
        if kind != "read":
            return {"ok": True, "source": "approved_step", "observed": text}
        hub = getattr(runtime, "team_hub", None)
        if hub is None or not hasattr(hub, "_collect_live_context"):
            return {"ok": True, "source": "offline_plan", "observed": text, "tabs_read": 0}
        ctx = hub._collect_live_context(step.get("target_id") or None, include_open_tabs=True)
        if ctx.get("url") or ctx.get("title") or ctx.get("main_text"):
            return {
                "ok": True,
                "source": "cdp_tab",
                "url": str(ctx.get("url") or "")[:240],
                "title": str(ctx.get("title") or "")[:140],
                "headings": list(ctx.get("headings") or [])[:5],
                "excerpt": str(ctx.get("main_text") or "")[:360],
                "tabs_read": int(ctx.get("tabs_read") or 1),
                "webmcp_tools": list(ctx.get("webmcp_tools") or [])[:8],
            }
        return {"ok": True, "source": "offline_plan", "observed": text, "tabs_read": int(ctx.get("tabs_read") or 0)}

    return _execute


def handle_goal_agent_get(runtime: Any, path: str, qs: dict[str, list[str]]) -> tuple[dict[str, Any], int] | None:
    """GET the visible plan or saved routines."""
    norm = (path or "").rstrip("/") or "/"
    service = getattr(runtime, "goal_agents", None)
    if service is None:
        return None
    if norm == "/api/agent/routines":
        return runtime.redactor.redact_payload({"ok": True, "routines": service.list_routines()}), 200
    if norm != "/api/agent/goal-agents":
        return None
    run_id = ((qs or {}).get("run_id") or [""])[0]
    if not run_id:
        return runtime.redactor.redact_payload({"ok": True, "runs": [service._public_run(run) for run in service.runs.values()]}), 200
    try:
        return runtime.redactor.redact_payload(service._public_run(service._run(run_id))), 200
    except ValueError as exc:
        return {"error": str(exc)}, 404


def handle_goal_agent_post(runtime: Any, path: str, body: dict[str, Any], *, has_ui_key: bool) -> tuple[dict[str, Any], int] | None:
    """POST plan, act, approve, deny, resume, or save. Spend and handoff need the person."""
    if ((path or "").rstrip("/") or "/") != "/api/agent/goal-agents":
        return None
    service = getattr(runtime, "goal_agents", None)
    if service is None:
        return {"error": "goal agents are not mounted"}, 503
    action = str((body or {}).get("action") or "start").strip().lower()
    if action in ("approve", "deny", "resume") and not has_ui_key:
        return {"error": f"{action} requires human UI authorization (X-Luminara-UI-Key)", "status": "HUMAN_REQUIRED"}, 403
    if action == "act":
        seq_guard = getattr(runtime, "sequence_guard", None)
        if seq_guard is not None and (latched := seq_guard.active_daemon_block()) is not None:
            rec = runtime.ledger.record(
                "luminara-goals",
                "sequence_block",
                str((body or {}).get("run_id") or ""),
                {"blocked_route": "/api/agent/goal-agents", "action": "act", "status": "PAUSED_SEQUENCE_BLOCK"},
                status="BLOCKED",
                summary="SequenceGuard latched block rejected /api/agent/goal-agents act (PAUSED_SEQUENCE_BLOCK)",
            )
            return runtime.redactor.redact_payload(
                {
                    "ok": False,
                    "blocked": True,
                    "status": "PAUSED_SEQUENCE_BLOCK",
                    "error": "Automation paused by SequenceGuard: review and clear in Approval Inbox.",
                    "block": latched,
                    "findings": [latched],
                    "receipt": rec,
                }
            ), 423
    try:
        if action == "start":
            result = service.start(
                str(body.get("goal") or ""),
                bot_id=str(body.get("bot_id") or "pi"),
                steps=body.get("steps"),
                target_id=str(body.get("target_id") or ""),
            )
        elif action == "act":
            result = service.act(str(body.get("run_id") or ""))
        elif action == "approve":
            result = service.approve(str(body.get("card_id") or body.get("raw_id") or ""))
        elif action == "deny":
            result = service.deny(str(body.get("card_id") or body.get("raw_id") or ""))
        elif action == "resume":
            result = service.resume_human(str(body.get("run_id") or ""))
        elif action == "save_routine":
            result = service.save_routine(str(body.get("run_id") or ""), str(body.get("name") or ""))
        elif action == "run_routine":
            result = service.run_routine(str(body.get("routine_id") or ""))
        else:
            raise ValueError(f"Unsupported goal agent action {action!r}")
        return runtime.redactor.redact_payload(result), 200
    except ValueError as exc:
        return {"error": str(exc)}, 400
