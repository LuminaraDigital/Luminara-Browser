# Behaviour notes: Luminara tool gateway

Written 16 Dec 2026 by the integration desk builder for this branch. The notes describe behaviour for people and agents. They are not a copy of another product's source. This builder did not open the Treg repository or the Monid repository.

Sources for these notes: the clean-room gateway spec (feature map, Monid patterns, 10-year lens, guardrails, phases), the shared approval receipt contract, and `chromium-forge/forge/compat_api.py` in this checkout. Provider price pages were not opened. Amounts below are not a rate card.

## What the gateway is

Browser, Suite, and LSI each keep their own product. They call one shared Worker when an agent needs a tool. The Worker can list tools, describe one tool, sign a price quote, and run a free allowlisted tool. It keeps provider keys on the server, adds them only on the outbound call, and returns a signed receipt. Luminara Browser stays the only component that fetches web pages.

## Discovery

An agent can search the catalogue by job. Each visible entry shows the job, which apps may use it, the input shape, a cost class (`free`, `paid`, or `unknown`), a price, a docs link, the date that entry was checked, a compliance tag, and a reviewer note when one exists.

Compliance tags:

- `fine`: the tool can be listed.
- `risky`: the tool stays hidden until a reviewer note is recorded. The note has to be non-empty text.
- `not_allowed`: the tool is never listed, described, quoted, or run. A reviewer note does not lift that block. The row can still sit in the catalogue cache so the block is deliberate.

The first three entries are Browser search, Browser contents, and Browser crawl.

- Search matches the local `POST /v1/exa/search` handler read on 16 Dec 2026. The input is a query string, with an optional result count from 1 to 20.
- Contents matches the local `POST /v1/exa/contents` handler. That handler accepts `urls` or `ids`. The gateway spec's Browser contract uses 1 to 10 urls, and the catalogue uses that stricter limit. A successful read returns a `results` list. Items can carry title, text, and a citation envelope.
- Crawl had no Browser handler in this checkout. The entry is visible so the job exists. It is not allowlisted, so a run stops before any outbound call.

Two policy stand-ins are in the file so the filters can be tested without pretending they are live providers. One is `not_allowed` (proxy or robots bypass). One is `risky` with an empty reviewer note, so it stays hidden. One is `risky` with a note and a paid cost class, with a null price, so a paid run can be refused without inventing a number.

## Quotes

Asking for a quote does not call a provider and does not cost the caller. The quote carries an id, the tool id, an estimated cost (amount, currency, and whether that amount was verified), the currency again, an expiry time, the compliance tag, whether a later run needs approval, the scheme name `v1`, and an HMAC signature.

Scheme `v1` is HMAC-SHA256 over the unix time, a period, and the canonical JSON of the quote without the signature. Object keys are sorted. There is no extra whitespace. The signature text is `t=<unix>,v1=<64 hex chars>`. A later scheme can be added without reusing this prefix.

A quote is valid until its expiry instant, then verification fails. Changing the amount or any other signed field breaks the signature.

Browser prices in this catalogue are amount 0 and `verified: false`. The spec records no third-party fee, and no public price page was read for this pass. Paid and unknown prices use a null amount, also unverified. A null amount is not a guess at a dollar figure.

The spend threshold defaults to 0. A free tool whose amount is 0 is not over that threshold. Any paid or unknown cost class, any missing amount, or any amount above the threshold needs approval.

## Paid approval, caps, and the ledger

A paid run whose cost is over the workspace threshold (the default is 0, so every paid run) returns an approval card. The card follows the shared ApprovalRequest: risk, evidence, expiry, the requesting agent id, and a cost estimate with a verified flag when the quote has a numeric amount. The attached quote is copied into the evidence excerpt. The provider is not called.

A person decides with ApprovalDecision. The user id must not start with `agent_` or `bot_`. Approve places a hold for the quoted amount inside one D1 batch transaction. The hold insert itself checks the per-call, daily, and monthly caps for that app and tenant, so overlapping approvals cannot all pass the same cap. There is no Durable Object for this. After the hold, the provider runs. Settlement writes the quoted amount as the estimate and the charged amount as the reported cost. The charge is the provider amount when it is lower than the quote, and it never exceeds the quote. A provider error releases the hold and reports zero. A decline, an edit, or an expiry never places a charge. Every terminal paid outcome gets its own signed receipt. Several cards can share a `batch_id`; one human decision closes the batch and each card still has its own receipt.

The payment method is an adapter. The only adapter built now is `ledger_hold`, which records the hold in D1. A later method can implement the same hold, settle, and release steps without changing the approval card or the receipt.

## Fallback, health, and cache

Each tool can list ordered fallbacks. A failed or open-circuit provider is skipped and the next allowlisted tool for that request is tried. A `not_allowed` tool is never called. A risky tool with no reviewer note is never called. A fallback that costs more than the requested tool is not called. The gateway instead returns a fresh approval card for that pricier tool. The receipt evidence names the tool and provider that answered. When the answer was served from cache, that evidence also says cached.

Provider health is stored in D1: success count, failure count, average latency, and the latest errors. After the configured run of consecutive failures the circuit opens and later calls skip that provider until the open window ends. One probe is then allowed. Success closes the circuit.

The response cache key is the tool id plus the canonical input, stored separately for each app and tenant. Each tool has its own TTL. A hit does not call a provider and is not charged. The caller still gets a signed receipt, and the evidence says cached. Inputs that ask for a proxy, a CAPTCHA solve, or a robots override are refused before any provider or fallback runs.

## Runs

`run_tool` accepts an idempotency key, a tenant id, and an actor id that starts with `agent_` or `bot_`. The same app, tenant, and key with the same inputs returns the original run, including the same receipt. The same key with different inputs is rejected and does not call a provider again.

Free allowlisted tools call Browser. The service key is sent as a bearer token on that call only. Search and contents are allowlisted. Crawl is not.

Paid tools, and free tools that sit over the threshold, stop with the error `needs approval, not built yet`. That path does not call a provider. The attempt is stored with a signed receipt whose outcome is `skipped` and whose action kind is `spend`. Approval cards and the decision endpoint are a later phase.

A provider error produces a receipt with outcome `failed`. The stored run replays that failure instead of calling Browser again.

Inputs that name a proxy, a CAPTCHA, or a robots override are refused before a call.

## Receipts

Every completed free run and every paid refusal carries a receipt that follows `approval-receipt.v1`. The receipt id starts with `rcpt_`. The request id starts with `apr_`. For a free run the action kind is `other`, because it is not a spend. The outcome is `done`, `failed`, or `skipped`. `inputs_sha256` is the hash of the canonical input. `evidence_sha256` is the hash of the canonical evidence list taken from result urls and short excerpts. An optional `prev_receipt_id` can point at an earlier receipt for a handoff chain.

The signature uses the same `t=<unix>,v1=<hex>` text as the quote. The signed bytes are the time, a period, and the canonical JSON of the receipt without the signature. Verification fails if any field changes. The actor id and the provider key are not fields on the receipt.

## Caller authentication

Each app (Suite, LSI, Browser) has its own HMAC secret. The caller sends `X-Luminara-App` and `X-Luminara-Signature`. The signature is HMAC-SHA256 of `${unix}.${raw body}` with that app's secret. A GET request signs an empty body. The time must be within the allowed skew (default 300 seconds). A signature from one app does not authenticate another app.

## Monid patterns, restated for this phase

These are the ideas we are rebuilding, in our own words, from the spec. No Monid code was read.

1. A catalogue an agent can search by the job, with a plain description, app tags, a compliance tag, a price basis, and a freshness date. Tools that are not allowed never show up. Ranking explanations beyond one short reason wait for a later phase.
2. Lookup and quotes are free. The quote is signed, says whether the price was verified, and expires.
3. When a provider errors, the customer is not charged. This phase has no paid settlement. The receipt still records `failed`, and a retry of the same key does not call the provider again.
4. Spend needs a person once it crosses the workspace threshold. The threshold starts at 0. Agents can request a paid run and cannot approve it. This phase refuses the paid run instead of building the approval card. Automatic top-ups and crypto payments are not part of the gateway.
5. Tests replay locally. They do not use the network and they do not need a live provider key. A receipt from a run still verifies, and an altered receipt does not.
6. One contract should later sit behind REST, MCP, a client, a staging CLI, and skill files. This phase is the REST surface only.

## Treg-shaped behaviour this phase covers

Also from the spec, in our own words. No Treg code was read.

The catalogue lives in the repo and is copied into D1 on use. Callers find and describe tools over HTTP instead of receiving every schema at once. The run endpoint is the HTTP call. Auth is per app and can be rotated by replacing that app's secret. The provider key is injected on the server. Price is shown on the quote before a run. Idempotency stops a retry from becoming a second call. Receipts are signed and can be fetched later.

Metering, caps beyond the threshold check, human approval, fallback, health, and response cache are later phases. The threshold value is present and defaults to 0 so the later approval rule has a place to attach.

## 10-year notes that change this phase

Signature text includes a version (`v1`) so a stronger scheme can be added later. Receipts can name a previous receipt. The payment method is not built, so a future payment standard would be a new adapter in front of the same approval and receipt records. Personal data stays off the receipt. Compliance changes are catalogue edits.

## Guardrails this phase enforces

Browser is the only outbound web tool, and only when the entry is free and allowlisted. `not_allowed` never leaves the cache. Risky entries need a reviewer note before they are visible. Paid runs do not reach a provider. Keys stay in Worker secrets. Logs and responses are scrubbed of those secret values. Staging is the only Wrangler environment, and it has no production route. The shipped staging flag is off until someone turns it on for a staging proof.
