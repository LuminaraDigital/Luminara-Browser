# Luminara tool gateway

Shared Cloudflare Worker for Luminara Browser, Luminara Suite, and LSI. Supports both staging (`luminara-gateway-staging`) and production (`luminara-gateway`) with real D1 storage, Workers AI (`@cf/qwen/qwen3.8-27b`), signed price quotes, human-only approval cards, per-tenant and per-app spending caps, ordered fallback, circuit breakers, response caching, recorded compliance replays, and one v1 contract across REST, MCP, client, and CLI. This document does not contain secret values.

## Endpoints

All routes except the error for a missing signature require HMAC auth. See the header below.

| Method and path | What it does |
| --- | --- |
| `GET /gw/v1/tools?job=&app=` | `find_tools`. Search by exact job. `app` must match the signed caller when it is set. Hidden tools are omitted. |
| `GET /gw/v1/tools/:id` | `describe_tool`. Inputs, limits, price, docs URL, compliance tag, reviewer note. |
| `POST /gw/v1/tools/:id/quote` | Free signed price quote. Body may be `{}`. Does not call a provider. |
| `POST /gw/v1/tools/:id/run` | `run_tool`. Free allowlisted tools call Browser. A paid run over the spend threshold returns an approval card and does not call a provider. |
| `POST /gw/v1/approvals/:id/decide` | A human approves, rejects, or edits one card. `decided_by_user_id` must not start with `agent_` or `bot_`. |
| `POST /gw/v1/approvals/batch/:batch_id/decide` | The same human decision for every card in a batch. Each card gets its own receipt. |
| `GET /gw/v1/runs/:id/receipt` | Fetch a receipt that belongs to the calling app. |
| `GET /gw/v1/usage?tenant_id=` | Ledger rows for the caller app and that tenant, plus cap headroom. |
| `GET /gw/v1/health` | Per-provider success rate, average latency, recent errors, and circuit state. |
| `POST /gw/mcp` | Thin MCP adapter pinned to contract v1. `tools/call` uses the same quote, approval link, and receipt as REST. |
| `POST /gw/v1/handoffs` | Staging team layer only. Creates a signed `handoff-assignment.v1` record. A retry with the same idempotency key returns the same signed receipt. |
| `GET /gw/v1/handoffs/:id` | Staging team layer only. Returns the assignment after verifying the hash chain. |
| `POST /gw/v1/handoffs/:id/transition` | Staging team layer only. Appends a signed history event. Moving past `awaiting_approval` needs a human owner envelope. |
| `POST /gw/v1/handoffs/:id/cancel` | Staging team layer only. Cancels the handoff and cascades to open children. |
| `POST /gw/v1/leases` | Staging supervised action only. A person issues `authority-lease.v1`. |
| `POST /gw/v1/proposals` | Staging supervised action only. An agent submits `action-proposal.v1`. Non-read effects wait for a human. |
| `POST /gw/v1/proposals/:id/approve` | Staging supervised action only. Human decision bound to payload hash, epoch, and expiry. |
| `POST /gw/v1/stop` | Staging supervised action only. A person stops a lease and child handoffs. |

`not_allowed` tools never appear. `risky` tools appear only when `reviewer_note` is non-empty.

### Auth header

`X-Luminara-App`: `suite`, `lsi`, or `browser`.

`X-Luminara-Signature`: `t=<unix seconds>,v1=<64 hex chars>`.

The hex is HMAC-SHA256 of `${unix}.${raw body}` using that app's secret. GET requests sign an empty body. The clock skew default is 300 seconds.

When `LUMINARA_TEAM_LAYER_V1` is `1` and `ENVIRONMENT` is `staging` or `test`, every request also sends `X-Luminara-Provenance`: canonical JSON of `provenance-envelope.v1`. Production keeps the flag at `0`, so current callers stay unchanged.

### Quote signature

Scheme `v1`, also stored on the quote as `scheme`. HMAC-SHA256 of `${unix}.${canonical JSON}` using the gateway signing secret. Canonical JSON sorts object keys and has no extra whitespace. The `signature` field is left out of the signed JSON. The quote is valid until `expires_at`, then not after.

### Receipt signature

Same `t=<unix>,v1=<hex>` text and the same canonical JSON rule, over the receipt without `signature`. The shape is `docs/contracts/approval-receipt.v1.json`. Verification fails if a field changes.

### Run body

```json
{
  "input": {},
  "idempotency_key": "run_example_1",
  "caller": { "tenant_id": "ten_example", "actor_id": "agent_example" }
}
```

`idempotencyKey` is accepted as an alias. The actor id must start with `agent_` or `bot_`. Repeating the key with the same inputs returns the same run. A different input with that key is a conflict and does not call the provider again.

## Env var names

Non-secret vars (set in `gateway/wrangler.jsonc` for both production and staging):

- `ENVIRONMENT` (`production` or `staging`)
- `LUMINARA_GATEWAY_ENABLED` (`1` in staging and production)
- `LUMINARA_SPEND_THRESHOLD_AMOUNT` (`0`; every paid call requires human approval by default)
- `LUMINARA_SPEND_THRESHOLD_CURRENCY` (`USD`)
- `LUMINARA_QUOTE_TTL_SECONDS` (`900`)
- `LUMINARA_AUTH_MAX_SKEW_SECONDS` (`300`)
- `LUMINARA_SIGNING_SCHEME` (`v1`)
- `LUMINARA_BROWSER_API_BASE` (`https://browser.luminarasuite.com` in production; paired with Cloudflare Service Binding `LUMINARA_BROWSER`)
- `LUMINARA_PAYMENT_ADAPTER` (`ledger_hold`)
- `LUMINARA_APPROVAL_TTL_SECONDS` (`900`)
- `LUMINARA_CAP_PER_CALL_AMOUNT` (`1.00`)
- `LUMINARA_CAP_DAILY_AMOUNT` (`10.00`, per app and tenant)
- `LUMINARA_CAP_MONTHLY_AMOUNT` (`100.00`, per app and tenant)
- `LUMINARA_CIRCUIT_FAILURES` (`3`)
- `LUMINARA_PROVIDER_INTERFACE_VERSION` (`v1`)
- `LUMINARA_TEAM_LAYER_V1` (`0` in production, `1` in staging). The Worker still ignores the flag unless `ENVIRONMENT` is `staging` or `test`.
- `LUMINARA_SUPERVISED_ACTION_V1` (`0` in production, `1` in staging). Also ignored unless `ENVIRONMENT` is `staging` or `test`, and unless the team layer flag is on.
- `LUMINARA_CANCEL_WINDOW_SECONDS` (`30`). Sends and publishes wait this long after approval so a person can cancel.

Secrets (set with Wrangler, never committed):

- `LUMINARA_GATEWAY_HMAC_SUITE`
- `LUMINARA_GATEWAY_HMAC_LSI`
- `LUMINARA_GATEWAY_HMAC_BROWSER`
- `LUMINARA_GATEWAY_SIGNING_SECRET`
- `LUMINARA_GATEWAY_BROWSER_SERVICE_KEY`
- Optional paid upstream provider secrets: `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD`, `GROQ_API_KEY`, `NVIDIA_API_KEY` (Workers AI `@cf/qwen/qwen3.8-27b` runs via the `AI` binding)

Example, names only:

```sh
npx wrangler secret put LUMINARA_GATEWAY_HMAC_SUITE
npx wrangler secret put LUMINARA_GATEWAY_HMAC_LSI
npx wrangler secret put LUMINARA_GATEWAY_HMAC_BROWSER
npx wrangler secret put LUMINARA_GATEWAY_SIGNING_SECRET
npx wrangler secret put LUMINARA_GATEWAY_BROWSER_SERVICE_KEY
```

Pass `--env staging` when targeting `luminara-gateway-staging`. Do not paste secret values into shell history or shared logs.

## Workers and D1

Config: `gateway/wrangler.jsonc`.

- Production Worker: `luminara-gateway` (D1 `luminara-gateway`, Service Binding `LUMINARA_BROWSER -> luminara-browser`, Workers AI binding `AI`)
- Staging Worker: `luminara-gateway-staging` (D1 `luminara-gateway-staging`, Service Binding `LUMINARA_BROWSER -> luminara-browser-staging`, Workers AI binding `AI`)
- Migrations: `gateway/migrations/` (`catalog_cache`, `runs`, `receipts`, `approvals`, `holds`, `usage_ledger`, `provider_health`, `response_cache`)
- Paid holds use a D1 `batch` transaction (one conditional insert). There is no Durable Object for caps.

Local migration and dev, from `gateway/`:

```sh
npx wrangler d1 migrations apply luminara-gateway-staging --env staging --local
npx wrangler dev --env staging
```

The catalogue is `gateway/catalog/tools.json`. The Worker syncs it into D1 once per isolate warm-up using a single batch write. Edits belong in that JSON file, with a docs URL, a verified date, and a provenance row.

## Tests

From the repo root, with no network and no install:

```sh
node --disable-warning=ExperimentalWarning --test gateway/tests/*.test.mjs
```

The tests apply the SQL migrations to in-memory SQLite. Free Browser calls use a fake fetch. Paid calls use a test-only provider adapter and never place a real paid call. They cover catalogue filtering, quote signing and expiry, HMAC auth, idempotency, receipt sign / verify / tamper, approval, caps, holds, the ledger, batch receipts, and secret scrubbing.

## Related docs

- `docs/gateway/PROVENANCE.md`
- `docs/gateway/behaviour-notes.md`
- `docs/contracts/approval-receipt.v1.json`
- `docs/contracts/provenance-envelope.v1.json`
- `docs/contracts/handoff-assignment.v1.json`
- `docs/provenance/openmausbot-clean-room.md`
- `docs/provenance/deskdive-clean-room.md`
- `docs/gateway/supervised-action-parity.md`
- `docs/gateway/supervised-action-adoption.md`
- `docs/gateway/supervised-action-proof.md`
- `docs/contracts/action-proposal.v1.json`
- `docs/contracts/authority-lease.v1.json`
- `docs/contracts/action-receipt.v1.json`
- `contracts/` (canonical copies plus TypeScript types and the JS validator)
