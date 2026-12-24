# Adopt the Supervised Action Layer contracts

Suite and LSI should copy these three files byte for byte. Do not rewrite field names, enums, or the signature scheme. HMAC-SHA256 stays over `t + "." + canonical sorted JSON`, same as the existing bridge.

## Canonical files in Luminara-Browser

| Contract | Canonical path | Copies that must match | sha256 |
| --- | --- | --- | --- |
| action-proposal.v1 | `contracts/action-proposal.v1.json` | `docs/contracts/action-proposal.v1.json`, `gateway/contract/action-proposal.v1.json` | `988a239b40a4e1337d7f19b17ea6eca6f6340880212621e6647ed5e7091b54ff` |
| authority-lease.v1 | `contracts/authority-lease.v1.json` | `docs/contracts/authority-lease.v1.json`, `gateway/contract/authority-lease.v1.json` | `127a668b14de23e64cea25889ac3a82ed15c80f678cdde8b4c0bd493006efcd1` |
| action-receipt.v1 | `contracts/action-receipt.v1.json` | `docs/contracts/action-receipt.v1.json`, `gateway/contract/action-receipt.v1.json` | `be3e47787a306e035d4829521fc79b1b9e7ea6052d3a9c5b7416284c99cc6ab7` |

Reuse without change:

- `contracts/provenance-envelope.v1.json`
- `contracts/handoff-assignment.v1.json`
- `docs/contracts/approval-receipt.v1.json`

## Browser gateway is the source of truth for leases

LSI and Suite must not mint their own `lease_id` values for cross-app work. A person grants the lease on the Browser gateway. LSI and Suite then use that same `lease_id` and `epoch`.

Every Browser gateway call, including supervised routes, needs all of these headers when the team layer and supervised action flags are on:

1. `X-Luminara-App`: `suite`, `lsi`, or `browser`
2. `X-Luminara-Signature`: `t=<unix seconds>,v1=<64 hex chars>`
3. `X-Luminara-Provenance`: canonical JSON of one `provenance-envelope.v1` object

`X-Luminara-Signature` is HMAC-SHA256 of `${unix}.${raw body}` using that app's gateway HMAC secret. GET requests sign an empty body.

`X-Luminara-Provenance` is the envelope itself, with sorted keys and no extra whitespace. Required fields:

```json
{
  "version": "1.0.0",
  "id": "prv_<hex>",
  "sender_app": "lsi",
  "sender_id": "agent_lsi_1",
  "origin": "agent",
  "trust_tier": "agent",
  "authority_class": "delegated_agent",
  "carries_human_owner_authority": false,
  "issued_at": "2026-12-23T00:00:00.000Z",
  "expires_at": "2026-12-23T00:05:00.000Z",
  "nonce": "n_<hex>",
  "body_sha256": "<sha256 of the raw request body>",
  "signature": "t=<unix>,v1=<hex>"
}
```

The envelope `signature` is HMAC-SHA256 over `${unix}.${canonical sorted JSON of the envelope without signature}`, using the same app HMAC secret. `sender_app` must match `X-Luminara-App`. `body_sha256` must match the raw body. A human grant, approve, stop, or revoke uses `sender_id` of the person, `origin` `person`, `trust_tier` `owner`, `authority_class` `human_owner`, and `carries_human_owner_authority` true.

A call that omits `X-Luminara-Provenance` stays refused with HTTP 401 `provenance_required`. Do not weaken that check.

Lease flow:

1. Person `POST /gw/v1/leases` on the Browser gateway, with a human envelope and a signed `X-Luminara-Tenant-Binding`. The binding is HMAC-SHA256 over `t + "." + canonical sorted JSON` using the app HMAC secret. Fields: `version`, `app`, `sender_id`, `tenant_id`, `issued_at`, `expires_at`, `signature`. The gateway cannot see a tenant directory of its own. It trusts the calling app to attest that this signed sender belongs to that tenant.
2. Read `lease.lease_id` and `lease.epoch` from that response.
3. Hand the lease on with `POST /gw/v1/leases/:id/handoff` as the current grantee.
4. Propose, apply, and verify with the gateway `lease_id` and `epoch`.
5. Tenant is bound to the signed provenance `sender_id` when the lease is issued, using the app-attested tenant binding. `GET /gw/v1/leases/:id` uses that bound tenant. A query `tenant_id` or `X-Luminara-Tenant` is ignored unless it matches the binding, and a mismatch is refused. The same rule applies to proposal reads, pause, stop, revoke, and handoff. The shared MCP sender `agent_<app>_mcp` is not pinned to one tenant. MCP reads must name a bound `actor_id`.

## What Suite still needs

- Copy the three contracts byte for byte. The independent review found those copies already match.
- Send `X-Luminara-Provenance` on every Browser gateway call.
- Use the Browser gateway `lease_id` and `epoch`. Do not issue a second lease id for the same job.
- Show an approval card for every proposal whose effect is not a safe read or annotate.
- Bind the human decision to `proposal_id`, `payload_sha256`, lease `epoch`, and expiry. Use the approval once.
- Apply SEO, AEO, and GEO edits only after that receipt. Ask the gateway to verify. The checker must be the authenticated caller and must not be the actor.
- Sends and publishes wait the cancel window. Default 30 seconds.
- Keep Suite data in Suite. Share signed JSON only.
- Turn the Suite staging supervised flag on in a later change before a deployed staging proof.

## What LSI still needs

- Copy the three contracts byte for byte. The independent review found those copies already match.
- Send `X-Luminara-Provenance` on every Browser gateway call.
- Ask the Browser gateway to issue `authority-lease.v1` after a person consents. Store the returned `lease_id` and `epoch`.
- Carry that gateway `lease_id` and `epoch` on Crew Relay handoffs.
- External sends wait for the real-estate agent or their client.
- A stop or revoke must bump the epoch and cancel child handoffs.
- Guide mode can show steps. It must not click for the person.

## Gateway routes for staging

These routes exist only when `LUMINARA_SUPERVISED_ACTION_V1=1`, `LUMINARA_TEAM_LAYER_V1=1`, and `ENVIRONMENT` is `staging` or `test`. Production keeps both flags at `0`.

- `POST /gw/v1/leases`
- `POST /gw/v1/leases/:id/handoff|pause|stop|revoke`
- `POST /gw/v1/proposals`
- `POST /gw/v1/proposals/:id/approve|apply|cancel|verify`
- `GET /gw/v1/leases/:id`
- `GET /gw/v1/proposals/:id`
- `GET /gw/v1/jobs/:id/receipts`
- `POST /gw/v1/stop`

Verify a copied file with `sha256sum`. If the digest differs, do not ship.
