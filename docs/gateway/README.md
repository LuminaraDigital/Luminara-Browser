# Luminara tool gateway

Shared Cloudflare Worker for Luminara Browser, Luminara Suite, and LSI. The integration desk owns it. This directory is phases 2 to 5: catalogue, free quotes, free runs, paid approval, caps, and the usage ledger.

Staging only. The Wrangler file has no production environment and no routes. Do not deploy it from this repo state. A human turns staging on after the placeholder D1 id is replaced and the flag below is set. This document does not contain secret values.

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

`not_allowed` tools never appear. `risky` tools appear only when `reviewer_note` is non-empty.

### Auth header

`X-Luminara-App`: `suite`, `lsi`, or `browser`.

`X-Luminara-Signature`: `t=<unix seconds>,v1=<64 hex chars>`.

The hex is HMAC-SHA256 of `${unix}.${raw body}` using that app's secret. GET requests sign an empty body. The clock skew default is 300 seconds.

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

Non-secret vars (set in the staging Wrangler `vars` block, or overridden for a local process):

- `ENVIRONMENT`
- `LUMINARA_GATEWAY_ENABLED` (shipped as `0`; set to `1` only for a staging proof)
- `LUMINARA_SPEND_THRESHOLD_AMOUNT` (shipped as `0`)
- `LUMINARA_SPEND_THRESHOLD_CURRENCY`
- `LUMINARA_QUOTE_TTL_SECONDS`
- `LUMINARA_AUTH_MAX_SKEW_SECONDS`
- `LUMINARA_SIGNING_SCHEME`
- `LUMINARA_BROWSER_API_BASE` (not set in the committed file; point it at the staging Browser origin before free runs)
- `LUMINARA_PAYMENT_ADAPTER` (shipped as `ledger_hold`)
- `LUMINARA_APPROVAL_TTL_SECONDS`
- `LUMINARA_CAP_PER_CALL_AMOUNT` (unset until staging sets it; a paid approval then fails closed)
- `LUMINARA_CAP_DAILY_AMOUNT` (same, per app and tenant)
- `LUMINARA_CAP_MONTHLY_AMOUNT` (same, per app and tenant)
- `LUMINARA_CIRCUIT_FAILURES` (shipped as `3`)
- `LUMINARA_PROVIDER_INTERFACE_VERSION` (shipped as `v1`)

Secrets (set with Wrangler, never committed):

- `LUMINARA_GATEWAY_HMAC_SUITE`
- `LUMINARA_GATEWAY_HMAC_LSI`
- `LUMINARA_GATEWAY_HMAC_BROWSER`
- `LUMINARA_GATEWAY_SIGNING_SECRET`
- `LUMINARA_GATEWAY_BROWSER_SERVICE_KEY`
- `DATAFORSEO_LOGIN` (optional, for `dataforseo.*` tools)
- `DATAFORSEO_PASSWORD` (optional, for `dataforseo.*` tools)
- `GROQ_API_KEY` (optional, for `ai.answers.groq` fallback)
- `NVIDIA_API_KEY` (optional, for `ai.answers.nvidia` fallback)

Per-request tenant OAuth (never stored as a shared Worker secret):

- `x-tenant-oauth-token` request header for `gsc.search_analytics` (redacted from logs and responses)

Example, names only:

```sh
npx wrangler secret put LUMINARA_GATEWAY_HMAC_SUITE --env staging
npx wrangler secret put LUMINARA_GATEWAY_HMAC_LSI --env staging
npx wrangler secret put LUMINARA_GATEWAY_HMAC_BROWSER --env staging
npx wrangler secret put LUMINARA_GATEWAY_SIGNING_SECRET --env staging
npx wrangler secret put LUMINARA_GATEWAY_BROWSER_SERVICE_KEY --env staging
```

Run those from `gateway/` after the staging database exists. Do not paste secret values into the shell history of a shared log.

## Staging Worker

Config: `gateway/wrangler.jsonc`.

- Worker name: `luminara-gateway-staging`
- D1 binding: `DB`
- D1 name: `luminara-gateway-staging`
- `database_id` in the file is a placeholder (`00000000-0000-4000-8000-0000000000a1`). Replace it with the staging database id before any remote migration. Do not point it at a production database.
- Migrations: `gateway/migrations/` (`catalog_cache`, `runs`, `receipts`, `approvals`, `holds`, `usage_ledger`, `provider_health`, `response_cache`)
- Paid holds use a D1 `batch` transaction (one conditional insert). There is no Durable Object for caps.

Local migration and dev, from `gateway/`:

```sh
npx wrangler d1 migrations apply luminara-gateway-staging --env staging --local
npx wrangler dev --env staging
```

`wrangler dev` and `wrangler deploy` are not run by CI. Deploying needs an explicit decision from Tunji, and the command would be `npx wrangler deploy --env staging` only after the placeholder database id and the Browser base URL are real staging values. There is no production route to attach.

The catalogue is `gateway/catalog/tools.json`. The Worker copies it into D1 on each request. Edits belong in that JSON file, with a docs URL, a verified date, and a provenance row.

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
