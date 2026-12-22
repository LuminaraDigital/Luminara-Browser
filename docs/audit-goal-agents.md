# Security audit: browser goal agents

Scope: `chromium-forge/forge/goal_agents.py` and the Approval Inbox wiring in `agent_team_hub.py`. This is a code and unit-test audit. It did not drive a Windows browser, and it did not deploy anything.

## Spend and send

`start` returns `PLAN_VISIBLE` and does not call the executor. `act` performs a read, then stops on send with `PENDING_APPROVAL` and an inbox card. `approve` sets `performed: false` and does not call the executor. A second `act` is what performs the send. `approve` and `deny` and `resume` return 403 without `X-Luminara-UI-Key`. The team inbox `act_inbox` path is already UI-key gated.

A saved routine starts a new plan. It does not copy the earlier approval, so the send stops again.

## Login, payment, CAPTCHA

Login and payment return `PAUSED_HUMAN_HANDOFF`. Payment does not create an approval card, so it cannot be completed by approving a spend. Resume marks the step `human_completed` and does not ask the executor to submit the login or the payment.

A goal that says to bypass a CAPTCHA returns `REFUSED_CAPTCHA_BYPASS` with `bypass: false`. Later `act` calls stay refused. There is no solver.

## Receipts

Each plan, pause, approval, and completed step is an `ActionLedger` record. The test checks `verify_ledger()` is valid, which recomputes the SHA-256 chain and the HMAC signature.

## What this audit does and does not prove

- `build_browser_goal_executor` binds `read` steps to open external HTTP(S) tabs via the local CDP bridge (excluding internal `:8795`, `:8796`, CDP, and extension surfaces) and falls back cleanly to `offline_plan` when no browser is attached.
- A person clicking the Windows copilot inbox UI was not exercised in a manual desktop session; the proof covers the Python service, `TeamHub.act_inbox`, and CDP tab-read unit tests.
- Live mutating tab clicks (`send` / `spend`) remain approval-gated and record an `approved_step` receipt rather than performing arbitrary unconfigured form submissions. CAPTCHA, login, and payment automation stay refused or human-handoff only.
- The hosted edge Worker does not run these goal agents. They stay on the local daemon.
