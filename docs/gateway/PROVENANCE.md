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
| Tests under `gateway/tests/` | builder | The same spec acceptance lines for phases 3, 4, and 5, and the receipt contract. | No. Monid source opened: no. | 16 Dec 2026. `node --test` uses an in-memory SQLite stand-in for D1. No network. Paid runs use a test-only provider adapter. |
| Phase 5 approvals, caps, holds, and ledger (`gateway/src/approvals.js`, `gateway/src/payments.js`, `gateway/migrations/0004_approvals_ledger.sql`) | builder | Gateway spec phase 5, the 10-year payment-adapter note, and `docs/contracts/approval-receipt.v1.json` ApprovalRequest, ApprovalDecision, and Receipt. | No. Monid source opened: no. | 16 Dec 2026. Holds use a D1 batch transaction, not a Durable Object. The only payment adapter is `ledger_hold`. No live paid call. |
| Phase 8 fallback, health, and cache (`gateway/src/routing.js`, `gateway/migrations/0005_health_cache.sql`) | builder | Gateway spec phase 8, the feature-map rows for routing, provider health, and response cache, and the guardrail against proxy or robots bypass. | No. Monid source opened: no. | 16 Dec 2026. Health and cache are in D1. Tests use fake providers only. Receipts stay inside approval-receipt.v1, so "cached" and the answering provider are written in the evidence excerpt. |
| Phase 10 recorded responses and one interface (`gateway/contract/gateway.v1.json`, `gateway/fixtures/recorded/v1/library.json`, `gateway/src/mcp.js`, `gateway/client/v1.mjs`, `gateway/cli/staging.mjs`) | builder | Gateway spec phase 10 and the 10-year notes on a versioned signature, a replaceable payment adapter, and a pinned MCP version. Fixtures were written by hand for this test library. | No. Monid source opened: no. | 16 Dec 2026. No scraped pages and no personal data in the fixtures. Provider interface v1 is swappable. The full MCP OAuth session transport is not this surface. |
| Unified Browser `/v1` tools (`browser.crawl`, `browser.extract`, `browser.find_similar`) and Suite SEO/AEO providers (`dataforseo.*`, `gsc.search_analytics`, `cloudflare.ai_answers`, `groq.ai_answers`, `nvidia.ai_answers`) | integration engineer | Unified `cloudflare/src/hosted_api.js`, Suite PR #560 (`services/gateway/suiteSeoAeo.ts`), LSI PR #51 (`packages/shared/src/tool-gateway.ts`), DataForSEO v3 public pricing (`https://docs.dataforseo.com/v3/`), Google Search Console API docs (`https://developers.google.com/webmaster-tools/v1/searchanalytics/query`), Cloudflare Workers AI pricing (`https://developers.cloudflare.com/workers-ai/platform/pricing/`, `@cf/qwen/qwen3.8-27b` $0.45/1M in, $3.20/1M out), Groq docs (`https://console.groq.com/docs/models`), NVIDIA NIM docs (`https://docs.api.nvidia.com/nim/reference/llm-apis`). | No. Monid source opened: no. | 16 Dec 2026. `dataforseo.keyword_ideas` ($0.09 live task) and `gsc.search_analytics` ($0 official API, tenant OAuth only) are verified; variable per-item/per-token tools carry conservative hold ceilings (`verified: false`) that settle to reported cost. |

## Team layer Phase 1 (21 Dec 2026)

This section records the clean-room team-layer draft. The builder is the integration desk cloud agent for `cursor/openmausbot-phase1-team-layer-a3b3`.

| Item | Author role | Sources read | OpenMausBot clone opened | Date and notes |
| --- | --- | --- | --- | --- |
| Blueprint used as the behaviour source | builder | `/cursor/stores/bot/specs/openmausbot-blueprint.md`, read 21 Dec 2026. Sections used: simplest 3 features, idea-to-upgrade table, safety gates, phased plan, clean-room rules. | no | 21 Dec 2026. Behaviour was restated. No OpenMausBot names, text, or structure were reused. |
| `/cursor/stores/bot/contracts/approval-receipt.v1.json` | builder | The shared approval receipt contract already in this repo as `docs/contracts/approval-receipt.v1.json`. | no | 21 Dec 2026. Human decide rules stay: `agent_` and `bot_` ids cannot decide. |
| `contracts/provenance-envelope.v1.json` and `gateway/src/provenance.js` | builder | Blueprint provenance envelope row and the existing HMAC bridge in `gateway/src/sign.js`. | no | 21 Dec 2026. Signed sender, trust tier, and human-owner flag. Outside text cannot approve. |
| `contracts/handoff-assignment.v1.json` and `gateway/src/handoff.js` | builder | Blueprint assignment record row. Existing idempotent run receipts in this gateway. | no | 21 Dec 2026. Hash-chained events, signed receipts, retry returns the same receipt. |
| Ask-by-default enforcement in `gateway/src/team_layer.js` and `gateway/src/index.js` | builder | Blueprint safety gates and the inversion of full-access default. Existing spend approval path. | no | 21 Dec 2026. Sends, spend, deletes, publishes, and new tools ask. Flag is staging and test only. |
| `docs/provenance/openmausbot-clean-room.md` | builder | The blueprint clean-room rules. | no | 21 Dec 2026. Dedicated clean-room note for this spec. |

## Supervised Action Layer draft (23 Dec 2026)

This section records the clean-room supervised-action draft. The builder is the integration desk cloud agent for `cursor/supervised-action-layer-04ef`.

| Item | Author role | Sources read | DeskDive clone opened | Date and notes |
| --- | --- | --- | --- | --- |
| Blueprint used as the behaviour source | builder | `/cursor/stores/bot/specs/deskdive-blueprint.md`, read 23 Dec 2026. Sections used: safest capabilities, simplest 3 features, idea-to-upgrade table, safety gates, phased plan, clean-room rules. | no | 23 Dec 2026. Behaviour was restated. No DeskDive names, text, or structure were reused. |
| `contracts/action-proposal.v1.json`, `authority-lease.v1.json`, `action-receipt.v1.json` | builder | Blueprint section 3.4 and this repo's HMAC scheme. | no | 23 Dec 2026. Original schemas. Existing Team Layer contracts were not changed. |
| Gateway modules and tests | builder | Same blueprint and Team Layer Phase 1 in this repo. | no | 23 Dec 2026. Staging and test only. |
| `docs/provenance/deskdive-clean-room.md` | builder | The blueprint clean-room rules. | no | 23 Dec 2026. Dedicated clean-room note for this spec. |

## Confirmation for the phase 2 acceptance line

The provenance log exists. The behaviour notes exist. The builder confirms they did not open the Treg or Monid clones or search those repositories.

## Confirmation for the team layer Phase 1 clean-room line

The builder confirms they did not open the OpenMausBot clone or any research copy of that product. Sources were the blueprint, the approval receipt contract, and this repository.

## Confirmation for the Supervised Action Layer clean-room line

The builder confirms they did not open the DeskDive clone or any research copy of that product. Sources were the DeskDive blueprint, the OpenMausBot blueprint for reused Team Layer contracts, and this repository.

