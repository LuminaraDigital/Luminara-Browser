# Supervised Action Layer proof report

Local gateway handler evidence, 23 Dec 2026. Fakes only. No network. No paid calls. HMAC secrets are not printed. Signatures below are public HMAC outputs from the test signing secret, not the secret itself.

Command used: in-process `worker.fetch` through the same helper as `gateway/tests/*.test.mjs`, with `ENVIRONMENT=test`, `LUMINARA_TEAM_LAYER_V1=1`, and `LUMINARA_SUPERVISED_ACTION_V1=1`.

Gateway tests after this draft: 90 passed, 0 failed.

## Three-app flow

### 1. LSI person issues a lease

Request: `POST /gw/v1/leases` as `lsi` / `user_owner`

```json
{
  "grantor_id": "user_owner",
  "grantee_app": "lsi",
  "grantee_agent_id": "agent_lsi_1",
  "scope": {
    "targets": ["listing:lst_1", "https://listings.example/lst_1", "suite:seo:lst_1", "lsi:mail:lst_1"],
    "effect_classes": ["read", "annotate", "write", "send", "publish"]
  }
}
```

Response: HTTP 200. `lease_id` `lea_33ab114309a9365425eab0a4c5a87f2b`, `status` `active`, `epoch` 1, `job_id` `job_d0b31d07661c7c9ec7918d27adbda847`, signature `t=1700000000,v1=c7ce33a6f2e0884013a9ccee74b1f913f8d42836230bf955cdc812da77b9b4ff`.

### 2. LSI hands research to Browser and an SEO edit to Suite

`POST /gw/v1/handoffs` research to Browser: HTTP 200, assignment `hnd_d9fd9c0e630dbebe3d2a93d534ab2c3d`.

Child handoff to Suite with that parent: HTTP 200, assignment `hnd_36d624a758cf3a2867f8f295dd95ca33`.

Browser lease handoff narrowed to read on `https://listings.example/lst_1`: HTTP 200.

Browser read proposal: HTTP 200, `effect_class` `read`, `status` `proposed`.

Suite lease handoff narrowed to read and write on `suite:seo:lst_1`: HTTP 200.

### 3. Suite dry-run diff, person approval, apply, verify

Dry-run request: `POST /gw/v1/proposals` as `suite` / `agent_suite_1`, `mode` `dry_run`, preview `meta_title: Old title -> Harbour flat for sale`.

Response: HTTP 200, `status` `preview`, `side_effects` 0, proposal `prp_2cd77a3653eb151e1c773e9dd2c18d5d`.

Live write: HTTP 202, `status` `awaiting_approval`, proposal `prp_a64fab4572c5987253b5482afc70f5b4`.

Person approve as `user_owner`: HTTP 200, `status` `approved`.

Apply with the approved payload: HTTP 200, `status` `applied`.

Independent verify by `agent_suite_checker` (not the actor): HTTP 200.

```json
{
  "receipt_id": "arc_dba62cfa0371383291b53bd4dc747a21",
  "proposal_id": "prp_a64fab4572c5987253b5482afc70f5b4",
  "verdict": "verified",
  "verifier": { "app": "suite", "checker_id": "agent_suite_checker" },
  "before_hash": "6a22708d79bbc352b62f58bd6907dd0a58da0cd547c4f76dbc930a768dcd4a1b",
  "after_hash": "87dfcf08205222e35a5d3af325b34c312896cd1db7f3698c520a884f79347d79",
  "prev_receipt_sha256": "0000000000000000000000000000000000000000000000000000000000000000",
  "receipt_sha256": "ed42a31bd123d9922f2921ab609293fe847b7f39038569e02d2e66bfa703fa8a",
  "approval_receipt_id": "apr_a64fab4572c5987253b5482afc70f5b4"
}
```

### 4. Outbound send waits for approval

`POST /gw/v1/proposals` send from LSI: HTTP 202, `status` `awaiting_approval`, `effect_class` `send`, proposal `prp_e1a584cf1dade817023de51fa47e8277`. No mail was sent.

## Failure cases

### Agent approver refused

Request: `POST /gw/v1/proposals/prp_a64fab4572c5987253b5482afc70f5b4/approve` as `agent_suite_1`

```json
{ "decision": "approve", "decided_by_user_id": "agent_suite_1" }
```

Response: HTTP 403

```json
{ "error": { "code": "human_authority_required", "message": "Only a signed human owner can approve." } }
```

### Payload changed after approval refused

Request: `POST /gw/v1/proposals/prp_a64fab4572c5987253b5482afc70f5b4/apply`

```json
{ "payload": { "meta_title": "Changed after approval" } }
```

Response: HTTP 409

```json
{ "error": { "code": "payload_changed", "message": "The payload changed after approval." } }
```

### Tampered receipt chain detected

After a verified receipt, the stored `verdict` was rewritten to `mismatch`. `GET /gw/v1/jobs/job_d0b31d07661c7c9ec7918d27adbda847/receipts` returned HTTP 409

```json
{ "error": { "code": "tampered_chain", "message": "The action receipt chain failed verification." } }
```

### Revoked lease refused

Person `POST /gw/v1/leases/lea_7014e8d07dfbb96e05a621cae6cb9062/revoke`: HTTP 200, `status` `revoked`, `epoch` 2.

Later proposal with epoch 1: HTTP 409

```json
{ "error": { "code": "lease_revoked", "message": "This lease was revoked." } }
```

### Stop cascade

Person `POST /gw/v1/stop` with the root lease and parent handoff: HTTP 200, lease `stopped`, epoch 2.

Then `GET /gw/v1/handoffs/hnd_d9fd9c0e630dbebe3d2a93d534ab2c3d` status `cancelled`.

`GET /gw/v1/handoffs/hnd_36d624a758cf3a2867f8f295dd95ca33` status `cancelled`.

The automated test `three fake apps complete the supervised listing flow and a stop cascades` also shows Browser and Suite proposals after the stop return HTTP 409.

## Judge follow-up fixes

Independent review: `/cursor/stores/bot/reviews/supervised-action-judge.md`. Canonical contract bytes were not changed.

- Stop cascade is limited to the stopped lease, its descendant leases, and handoffs bound to that job. An unrelated open handoff stays open.
- Browser remains the lease source of truth. LSI and Suite must send `X-Luminara-Provenance` and reuse the gateway `lease_id` and `epoch`. Missing provenance still returns HTTP 401 `provenance_required`.
- Verify uses the authenticated caller as checker. The actor cannot name another checker. The gateway re-reads stored target state and computes the hashes.
- Web policy fails closed when robots.txt cannot be checked. Loopback, link-local, and private locators are refused.
- A Suite caller cannot read an LSI lease. Tenant is bound to the signed provenance sender. A different same-app sender who supplies the victim `tenant_id` is refused on read, stop, and revoke.
- Lease issue requires a signed app tenant binding. A fresh sender without that binding cannot claim an existing tenant. The shared MCP sender is not pinned to one tenant.
- Apply, verify, and lease handoff bind the caller to the current grantee, except verify, which must be a different authenticated agent.

Local evidence for these cases is in the tests added on this branch and is repeated in the turn report.

## What remains speculative

LSI and Suite have copied the three contracts, but their gateway clients still need to send provenance and reuse the Browser lease id. Desktop control is not built. Staging deploy was not run. Live robots.txt fetches in this draft use the gateway fetch adapter and fail closed when that check cannot run.
