# Supervised Action Layer parity checklist

Draft for staging only. Written 23 Dec 2026 from `/cursor/stores/bot/specs/deskdive-blueprint.md` and this repository. No DeskDive clone was opened.

This checklist was written before the gateway code. Each safe capability named in the blueprint is marked as match, exceed, or later phase for this draft. Desktop mouse and keyboard control is out of scope. After the draft, local gateway tests confirmed the match and exceed rows that can be done at contract and gateway level.

The user task is: let LSI, Browser, and Suite agents act under a person's control, with signed proposals, leases, and receipts. The closest existing Luminara workflow is the Tool Gateway plus Team Layer Phase 1 (`provenance-envelope.v1`, `handoff-assignment.v1`, ask-by-default approvals). The gap is that those paths still lack effect-classed action proposals, revocable leases with epochs, and independent verify-after-acting receipts.

| Safe capability from the blueprint | This draft | Notes |
| --- | --- | --- |
| Human-only confirmation that remote callers cannot satisfy | exceed | Approvals bind to one proposal, one payload hash, one lease epoch, and one expiry, and are single use. Agent, bot, MCP, schedule, and outside envelopes cannot decide. |
| Input provenance | match | Every proposal carries a `provenance-envelope.v1`. Receivers verify the HMAC. Outside content stays information only. |
| Modes that can only get stricter | match | Supervision levels are observe, propose, ask (default), and step by step. Tightening needs no person. Loosening needs a signed human owner. |
| Dry run and guide modes | match | Dry-run proposals record a signed preview with zero side effects. Guide and annotate proposals do not apply a write. |
| Verify after acting | exceed | `action-receipt.v1` stores before and after evidence hashes. The verifier app and checker id must not be the actor. Verdict is verified, mismatch, or unknown. Receipts form a hash chain per job. |
| Repeat and no-progress guards | match | An identical payload retry, or a verify whose after hash equals the before hash, pauses the job and asks the person. |
| A cancel window | match | Sends and publishes wait a configurable window after approval. Default is 30 seconds. A person can cancel inside the window. |
| Revocable authority | exceed | `authority-lease.v1` is scoped and expiring. Pause, stop, and revoke are available. Revoke bumps the epoch so later proposals from the old grant are refused. A handed-on lease can only narrow. |
| Memory that refuses secrets | match | Secret-like keys and values are refused on proposals, receipts, and the memory write route. |
| Person-only recording | match | Evidence capture starts only from a signed human owner envelope. |
| Physical takeover and instant stop | match at contract level | A signed human stop pauses the lease and cascades cancel to child handoffs. Physical mouse and keyboard takeover is a later optional desktop adapter, off by default. |
| MCP tools | match | Action tools go through the gateway MCP adapter and the same proposal, lease, and approval path as REST. Remote MCP callers still cannot confirm. |
| Destination policy for web actions | match | Web proposals check robots.txt, a site-terms flag, and a rate limit. CAPTCHA, anti-bot, and proxy parameters are refused. A human-only check stops the job and asks the person. |
| Desktop mouse and keyboard control | later phase | Not built. Optional local adapter later, off by default. |
| Overlay annotations on a live desktop | later phase | Annotate is an effect class and a guide mode. Desktop overlays wait for the optional adapter. |
| Five model roles and router receipts | later phase | Receipts reserve optional quote and routing ids. Model routing stays with the existing Intelligent Router work. |

## Ten-year checks for this draft

- Contracts carry a version field. Additive fields can land inside v1. Breaking changes need a new version.
- Browser, Suite, and LSI keep their own data. They share signed JSON only.
- If a model provider disappears, proposals and receipts still verify offline with the HMAC secret.
- If a site redesigns, destination policy still fails closed on robots, terms, and rate limits, and a person sees the stop.
- A user can export proposals, leases, and receipts as signed JSON and move them to another store.
- Offline: verification of stored contracts works without the network. Live web reads still need Browser.
- Failures return a typed error code. They do not fall back to an unsigned path.
- Retention: staging stores hashes and signed records. Secret values are refused. A stop or revoke leaves the audit chain in place.
- Permissions stay narrow: a lease names targets and effect classes. A child lease can only shrink that set.
- Expand this draft when Suite and LSI copy the three contracts byte for byte and the staging chain test stays green. Retire a route if a later version replaces it without breaking stored receipts.

## What this draft will prove

Local gateway tests, including one three-app flow with fakes: LSI issues a lease after a person consents, hands research to Browser, hands an SEO edit to Suite, Suite proposes a dry-run diff, a person approves, Suite applies and verifies, an outbound send waits for approval, and a stop cancels child handoffs in all three.
