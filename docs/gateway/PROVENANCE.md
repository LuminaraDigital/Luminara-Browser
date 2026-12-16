# Gateway provenance log

Phase 2 record for the Luminara tool gateway. Each row says who wrote the item, what they read, and whether a Treg or Monid repository was opened.

This branch was written on 16 Dec 2026. The builder is the integration desk cloud agent for `cursor/gateway-phases-2-4-5609`. No human reader of Treg or Monid is named here, because this change did not have one. The spec was already written. This builder did not open the Treg repository (`superdesigndev/treg`) or the Monid repository (`monid-ai/monid`).

| Item | Author role | Sources read | Treg source opened | Date and notes |
| --- | --- | --- | --- | --- |
| Gateway spec used as the behaviour source | builder | `/cursor/stores/bot/specs/gateway-spec.canvas.tsx`, read 16 Dec 2026. Sections used: summary, clean-room rules, feature map, Monid patterns, 10-year lens, architecture, interfaces, first providers, guardrails, phases 2 to 4, open questions. | No. Monid source opened: no. | 16 Dec 2026. Behaviour was restated in `docs/gateway/behaviour-notes.md`. Unclear items stay unverified instead of being filled in. |
| `docs/contracts/approval-receipt.v1.json` | builder | `/cursor/stores/bot/contracts/approval-receipt.v1.json`. Copied byte for byte. sha256 `f72fcd970a9c3d7f9fc456d399297dc8c5f91a5ce2b548db66df3d2acc40f390`. | No. Monid source opened: no. | 16 Dec 2026. Receipts emitted by the Worker use the Receipt definition in that file. |
| `docs/gateway/behaviour-notes.md` | builder | The spec above, the receipt contract, and `chromium-forge/forge/compat_api.py` (search and contents handlers and the route map). | No. Monid source opened: no. | 16 Dec 2026. Notes are behaviour, not pasted source. |
| `gateway/catalog/tools.json` entries `browser.search` and `browser.contents` | builder | `chromium-forge/forge/compat_api.py`, read 16 Dec 2026. Docs URL recorded on each entry. Local routes: `POST /v1/exa/search`, `POST /v1/exa/contents`. Contents batch size in that file is 20. Gateway contents limit is 1 to 10, from the spec's Browser contract note dated 15 Dec 2026. | No. Monid source opened: no. | 16 Dec 2026. Price amount 0, currency USD, verified false. No price page was read. Not a fabricated positive price. |
| `gateway/catalog/tools.json` entry `browser.crawl` | builder | Searched this checkout for a Browser crawl route. The only crawl helper found was Suite's probe in `chromium-forge/forge/suite_bridge.py`, which is not Browser `/v1`. | No. Monid source opened: no. | 16 Dec 2026. Entry is visible, not allowlisted, upstream empty. Run does not call out. Price amount 0, verified false. |
| `gateway/catalog/tools.json` policy stand-ins (`policy.paid.unpriced`, `policy.risky.unchecked`, `policy.proxy_bypass`) | builder | Gateway spec guardrails and the Monid compliance rule in the spec (fine, risky, not allowed). No provider docs. | No. Monid source opened: no. | 16 Dec 2026. These are not live integrations. Paid price amount is null. `not_allowed` stays in the D1 cache and is filtered out of every response. |
| `gateway/` Worker, Wrangler config, D1 migrations | builder | Spec interfaces and guardrails. Cloudflare docs read 16 Dec 2026: D1 migrations, D1 environments, Wrangler environments, Workers logs. Wrangler staging name pattern checked against those docs. | No. Monid source opened: no. | 16 Dec 2026. Staging environment only. Worker name `luminara-gateway-staging`. No routes. D1 id is a placeholder, not a created database. Secrets are names only. |
| Tests under `gateway/tests/` | builder | The same spec acceptance lines for phases 3 and 4, and the receipt contract. | No. Monid source opened: no. | 16 Dec 2026. `node --test` uses an in-memory SQLite stand-in for D1. No network. |

## Confirmation for the phase 2 acceptance line

The provenance log exists. The behaviour notes exist. The builder confirms they did not open the Treg or Monid clones or search those repositories.
