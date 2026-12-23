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

## What Suite still needs

- Show an approval card for every proposal whose effect is not a safe read or annotate.
- Bind the human decision to `proposal_id`, `payload_sha256`, lease `epoch`, and expiry. Use the approval once.
- Apply SEO, AEO, and GEO edits only after that receipt. Then re-read the field and write `action-receipt.v1` with a checker that is not the actor.
- Sends and publishes wait the cancel window. Default 30 seconds.
- Keep Suite data in Suite. Share signed JSON only.

## What LSI still needs

- Issue `authority-lease.v1` only after a person consents.
- Carry `lease_id` and `epoch` on Crew Relay handoffs.
- External sends wait for the real-estate agent or their client.
- A stop or revoke must bump the epoch and cancel child handoffs.
- Guide mode can show steps. It must not click for the person.

## Gateway routes for staging

These routes exist only when `LUMINARA_SUPERVISED_ACTION_V1=1`, `LUMINARA_TEAM_LAYER_V1=1`, and `ENVIRONMENT` is `staging` or `test`. Production keeps both flags at `0`.

- `POST /gw/v1/leases`
- `POST /gw/v1/leases/:id/handoff|pause|stop|revoke`
- `POST /gw/v1/proposals`
- `POST /gw/v1/proposals/:id/approve|apply|cancel|verify`
- `GET /gw/v1/jobs/:id/receipts`
- `POST /gw/v1/stop`

Verify a copied file with `sha256sum`. If the digest differs, do not ship.
