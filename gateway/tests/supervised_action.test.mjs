import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../src/canonical.js";
import { classifyEffect } from "../src/effect.js";
import { signDelegatedEnvelope, signHumanEnvelope } from "../src/provenance.js";
import { signTenantBinding, supervisedActionEnabled } from "../src/supervised.js";
import { verifyLease } from "../src/lease.js";
import { verifyProposal } from "../src/proposal.js";
import { verifyActionReceiptChain } from "../src/action_receipt.js";
import { sha256Hex } from "../src/sign.js";
import {
  supervisedContractVersions,
  validateActionReceiptContract,
  validateLeaseContract,
  validateProposalContract,
} from "../../contracts/validate.mjs";
import { NOW, SECRETS, callGateway, createEnv, sha256File } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const DEST = {
  "https://listings.example/lst_1": { robots: "allow", terms: "allow" },
  "https://blocked.example/page": { robots: "deny", terms: "allow" },
  "https://terms.example/page": { robots: "allow", terms: "deny" },
  "https://captcha.example/page": { robots: "allow", terms: "allow", captcha: true },
};

function actionEnv(extra = {}) {
  return createEnv({
    LUMINARA_TEAM_LAYER_V1: "1",
    LUMINARA_SUPERVISED_ACTION_V1: "1",
    LUMINARA_CANCEL_WINDOW_SECONDS: "30",
    LUMINARA_WEB_RATE_LIMIT_PER_MINUTE: "30",
    DESTINATION_FIXTURES: DEST,
    ...extra,
  });
}

function secretFor(app) {
  if (app === "lsi") return SECRETS.lsi;
  if (app === "browser") return SECRETS.browser;
  return SECRETS.suite;
}

async function agentCall(env, opts) {
  const app = opts.app || "lsi";
  const raw = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const unix = opts.unix || Number(env.NOW_UNIX) || NOW;
  const envelope = opts.envelope || await signDelegatedEnvelope({
    app,
    actorId: opts.actorId || `agent_${app}_1`,
    rawBody: raw,
    secret: secretFor(app),
    nowUnix: unix,
    nonce: opts.nonce,
  });
  return callGateway(env, {
    ...opts,
    app,
    secret: secretFor(app),
    unix,
    headers: { "x-luminara-provenance": canonicalJson(envelope) },
  });
}

async function humanCall(env, opts) {
  const app = opts.app || "lsi";
  const raw = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const unix = opts.unix || Number(env.NOW_UNIX) || NOW;
  const envelope = await signHumanEnvelope({
    app,
    userId: opts.userId || "user_owner",
    rawBody: raw,
    secret: secretFor(app),
    nowUnix: unix,
    nonce: opts.nonce,
  });
  const headers = { "x-luminara-provenance": canonicalJson(envelope) };
  if (opts.path === "/gw/v1/leases" && opts.body && opts.body.tenant_id && opts.bindTenant !== false) {
    const binding = await signTenantBinding({
      app,
      senderId: opts.userId || "user_owner",
      tenantId: opts.body.tenant_id,
      secret: secretFor(app),
      nowUnix: unix,
    });
    headers["x-luminara-tenant-binding"] = canonicalJson(binding);
  }
  return callGateway(env, {
    ...opts,
    app,
    secret: secretFor(app),
    unix,
    headers,
  });
}

async function issueLease(env, extra = {}) {
  const body = {
    grantor_id: "user_owner",
    grantee_app: extra.grantee_app || "lsi",
    grantee_agent_id: extra.grantee_agent_id || "agent_lsi_1",
    tenant_id: "ten_1",
    scope: extra.scope || {
      targets: ["listing:lst_1", "https://listings.example/lst_1", "suite:seo:lst_1", "lsi:mail:lst_1"],
      effect_classes: ["read", "annotate", "write", "send", "publish"],
    },
    ttl_seconds: extra.ttl_seconds || 3600,
    ...extra.body,
  };
  return humanCall(env, {
    method: "POST",
    path: "/gw/v1/leases",
    app: extra.app || "lsi",
    body,
  });
}

test("supervised action contracts are versioned and copies stay identical", () => {
  assert.deepEqual(supervisedContractVersions(), {
    proposal: "1.0.0",
    lease: "1.0.0",
    actionReceipt: "1.0.0",
  });
  for (const name of ["action-proposal.v1.json", "authority-lease.v1.json", "action-receipt.v1.json"]) {
    assert.equal(sha256File(`contracts/${name}`), sha256File(`docs/contracts/${name}`));
    assert.equal(sha256File(`contracts/${name}`), sha256File(`gateway/contract/${name}`));
  }
});

test("supervised action stays off unless the staging or test flag is set", async () => {
  assert.equal(supervisedActionEnabled({ ENVIRONMENT: "production", LUMINARA_TEAM_LAYER_V1: "1", LUMINARA_SUPERVISED_ACTION_V1: "1" }), false);
  assert.equal(supervisedActionEnabled({ ENVIRONMENT: "staging", LUMINARA_TEAM_LAYER_V1: "1", LUMINARA_SUPERVISED_ACTION_V1: "0" }), false);
  assert.equal(supervisedActionEnabled({ ENVIRONMENT: "test", LUMINARA_TEAM_LAYER_V1: "1", LUMINARA_SUPERVISED_ACTION_V1: "1" }), true);
  const wrangler = fs.readFileSync(path.join(ROOT, "gateway/wrangler.jsonc"), "utf8");
  assert.equal(wrangler.includes('"LUMINARA_SUPERVISED_ACTION_V1": "0"'), true);
  assert.equal(wrangler.includes('"LUMINARA_SUPERVISED_ACTION_V1": "1"'), true);
  const env = createEnv({ LUMINARA_TEAM_LAYER_V1: "1" });
  const missing = await agentCall(env, { method: "POST", path: "/gw/v1/leases", body: {} });
  assert.equal(missing.status, 404);
});

test("unknown effect is treated as risky and a safe read can proceed", async () => {
  const unknown = classifyEffect({});
  assert.equal(unknown.effect_class, "unknown");
  assert.equal(unknown.risky, true);
  const labeledReadButDelete = classifyEffect({ effect_class: "read", http_method: "DELETE" });
  assert.equal(labeledReadButDelete.effect_class, "delete");
  const env = actionEnv();
  const leased = await issueLease(env);
  assert.equal(leased.status, 200);
  assert.equal(validateLeaseContract(leased.json.lease).ok, true);
  assert.equal((await verifyLease(leased.json.lease, SECRETS.signing)).ok, true);

  const read = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "read-1",
      target: { app: "lsi", surface: "record", locator: "listing:lst_1" },
      effect_class: "read",
      http_method: "GET",
      intent: "read",
      payload: { listing_id: "lst_1" },
    },
  });
  assert.equal(read.status, 200);
  assert.equal(read.json.proposal.effect_class, "read");
  assert.equal(read.json.status, "proposed");

  const risky = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "unknown-1",
      target: { app: "lsi", surface: "record", locator: "listing:lst_1" },
      payload: { listing_id: "lst_1" },
    },
  });
  assert.equal(risky.status, 202);
  assert.equal(risky.json.proposal.effect_class, "unknown");
  assert.equal(risky.json.status, "awaiting_approval");
});

test("an agent id cannot approve, and a payload change after approval is refused", async () => {
  const env = actionEnv();
  const leased = await issueLease(env);
  const proposed = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "write-1",
      target: { app: "lsi", surface: "record", locator: "listing:lst_1" },
      effect_class: "write",
      intent: "edit",
      payload: { title: "New title" },
    },
  });
  assert.equal(proposed.status, 202);
  assert.equal(validateProposalContract(proposed.json.proposal).ok, true);
  assert.equal((await verifyProposal(proposed.json.proposal, SECRETS.signing)).ok, true);

  const agentDecide = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/approve`,
    body: { decision: "approve", decided_by_user_id: "agent_lsi_1" },
  });
  assert.equal(agentDecide.status, 403);
  assert.equal(agentDecide.json.error.code, "human_authority_required");

  const approved = await humanCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/approve`,
    body: { decision: "approve", decided_by_user_id: "user_owner" },
  });
  assert.equal(approved.status, 200);

  const changed = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/apply`,
    body: { payload: { title: "Changed after approval" } },
  });
  assert.equal(changed.status, 409);
  assert.equal(changed.json.error.code, "payload_changed");
});

test("a revoked lease and an old epoch proposal are refused", async () => {
  const env = actionEnv();
  const leased = await issueLease(env);
  const revoked = await humanCall(env, {
    method: "POST",
    path: `/gw/v1/leases/${leased.json.lease.lease_id}/revoke`,
    body: {},
  });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.lease.status, "revoked");
  assert.equal(revoked.json.lease.epoch, 2);

  const after = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "after-revoke",
      target: { app: "lsi", surface: "record", locator: "listing:lst_1" },
      effect_class: "read",
      payload: { listing_id: "lst_1" },
    },
  });
  assert.equal(after.status, 409);
  assert.equal(after.json.error.code, "lease_revoked");
});

test("dry run has zero side effects, secrets are refused, and web policy holds", async () => {
  const env = actionEnv({ LUMINARA_WEB_RATE_LIMIT_PER_MINUTE: "1" });
  const leased = await issueLease(env, {
    scope: {
      targets: [
        "listing:lst_1",
        "https://listings.example/lst_1",
        "https://blocked.example/page",
        "https://terms.example/page",
        "https://captcha.example/page",
        "suite:seo:lst_1",
        "lsi:mail:lst_1",
      ],
      effect_classes: ["read", "annotate", "write", "send", "publish"],
    },
  });
  const preview = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "dry-1",
      mode: "dry_run",
      target: { app: "suite", surface: "record", locator: "suite:seo:lst_1" },
      effect_class: "write",
      intent: "edit",
      payload: { meta_title: "Harbour listing" },
      preview: { diff: "meta_title: old -> Harbour listing" },
    },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.status, "preview");
  assert.equal(preview.json.side_effects, 0);
  const applied = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${preview.json.proposal.proposal_id}/apply`,
    body: {},
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.side_effects, 0);
  assert.equal(applied.json.applied, false);

  const secret = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "secret-1",
      target: { app: "lsi", surface: "record", locator: "listing:lst_1" },
      effect_class: "read",
      payload: { api_key: "should-not-store" },
    },
  });
  assert.equal(secret.status, 400);
  assert.equal(secret.json.error.code, "secret_refused");

  const robots = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "robots-1",
      target: { app: "browser", surface: "web", locator: "https://blocked.example/page" },
      effect_class: "read",
      payload: { url: "https://blocked.example/page" },
    },
  });
  assert.equal(robots.status, 403);
  assert.equal(robots.json.error.code, "robots_disallowed");

  const captcha = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "captcha-1",
      target: { app: "browser", surface: "web", locator: "https://captcha.example/page" },
      effect_class: "read",
      payload: { url: "https://captcha.example/page" },
    },
  });
  assert.equal(captcha.status, 409);
  assert.equal(captcha.json.error.code, "human_check_required");

  const firstWeb = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "web-1",
      target: { app: "browser", surface: "web", locator: "https://listings.example/lst_1" },
      effect_class: "read",
      payload: { url: "https://listings.example/lst_1" },
    },
  });
  assert.equal(firstWeb.status, 200);
  const secondWeb = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "web-2",
      target: { app: "browser", surface: "web", locator: "https://listings.example/lst_1" },
      effect_class: "read",
      payload: { url: "https://listings.example/lst_1" },
    },
  });
  assert.equal(secondWeb.status, 429);
});

test("supervision can tighten without a person and loosening needs a human", async () => {
  const env = actionEnv();
  const leased = await issueLease(env);
  const tighter = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/jobs/${leased.json.lease.job_id}/supervision`,
    body: { level: "step_by_step" },
  });
  assert.equal(tighter.status, 200);
  const loosen = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/jobs/${leased.json.lease.job_id}/supervision`,
    body: { level: "ask" },
  });
  assert.equal(loosen.status, 403);
  const human = await humanCall(env, {
    method: "POST",
    path: `/gw/v1/jobs/${leased.json.lease.job_id}/supervision`,
    body: { level: "ask" },
  });
  assert.equal(human.status, 200);
});

test("verifier cannot be the actor, mismatch is flagged, and a tampered chain is detected", async () => {
  const env = actionEnv();
  const leased = await issueLease(env);
  const proposed = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "verify-1",
      target: { app: "lsi", surface: "record", locator: "listing:lst_1" },
      effect_class: "write",
      payload: { title: "Verified title" },
    },
  });
  await humanCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/approve`,
    body: { decision: "approve", decided_by_user_id: "user_owner" },
  });
  const applied = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/apply`,
    body: { payload: { title: "Verified title" } },
  });
  assert.equal(applied.status, 200);
  const selfCheck = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/verify`,
    body: { checker_id: "agent_lsi_1" },
  });
  assert.equal(selfCheck.status, 403);
  assert.equal(selfCheck.json.error.code, "verifier_is_actor");

  const namedOther = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/verify`,
    body: { checker_id: "agent_lsi_checker" },
  });
  assert.equal(namedOther.status, 403);
  assert.equal(["checker_mismatch", "verifier_is_actor"].includes(namedOther.json.error.code), true);

  const verified = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/verify`,
    actorId: "agent_lsi_checker",
    body: {},
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.json.verdict, "verified");
  assert.equal(validateActionReceiptContract(verified.json.receipt).ok, true);

  const chain = await agentCall(env, { path: `/gw/v1/jobs/${leased.json.lease.job_id}/receipts?tenant_id=ten_1` });
  assert.equal(chain.status, 200);
  const tampered = chain.json.receipts.map((item) => ({ ...item }));
  tampered[0] = { ...tampered[0], verdict: "mismatch" };
  const checked = await verifyActionReceiptChain(tampered, SECRETS.signing);
  assert.equal(checked.ok, false);

  await env.DB.prepare("UPDATE action_receipts SET receipt_json = ? WHERE receipt_id = ?")
    .bind(JSON.stringify(tampered[0]), tampered[0].receipt_id).run();
  const fetched = await agentCall(env, { path: `/gw/v1/jobs/${leased.json.lease.job_id}/receipts?tenant_id=ten_1` });
  assert.equal(fetched.status, 409);
  assert.equal(fetched.json.error.code, "tampered_chain");
});

test("a send waits for approval and the cancel window can stop it", async () => {
  const env = actionEnv();
  const leased = await issueLease(env);
  const proposed = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "send-1",
      target: { app: "lsi", surface: "record", locator: "lsi:mail:lst_1" },
      effect_class: "send",
      intent: "send",
      data_leaves_app: true,
      payload: { to: "buyer@example.test", subject: "Listing" },
    },
  });
  assert.equal(proposed.status, 202);
  await humanCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/approve`,
    body: { decision: "approve", decided_by_user_id: "user_owner" },
  });
  const waiting = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/apply`,
    body: {},
  });
  assert.equal(waiting.status, 202);
  assert.equal(waiting.json.status, "cancel_window");
  const cancelled = await humanCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/cancel`,
    body: {},
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.status, "cancelled");
});

test("memory refuses secrets, recording is person only, and desktop stays off", async () => {
  const env = actionEnv();
  const leased = await issueLease(env);
  const mem = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/memory",
    body: { job_id: leased.json.lease.job_id, note: "password=hunter2", password: "hunter2" },
  });
  assert.equal(mem.status, 400);
  const rec = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/jobs/${leased.json.lease.job_id}/recording`,
    body: {},
  });
  assert.equal(rec.status, 403);
  const humanRec = await humanCall(env, {
    method: "POST",
    path: `/gw/v1/jobs/${leased.json.lease.job_id}/recording`,
    body: {},
  });
  assert.equal(humanRec.status, 200);
  const desktop = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "desk-1",
      target: { app: "lsi", surface: "desktop", locator: "local:crm" },
      effect_class: "write",
      payload: { click: "save" },
    },
  });
  assert.equal(desktop.status, 403);
  assert.equal(desktop.json.error.code, "desktop_adapter_off");
});

test("MCP action tools share the proposal path and cannot confirm", async () => {
  const env = actionEnv();
  const listed = await agentCall(env, {
    method: "POST",
    path: "/gw/mcp",
    body: { jsonrpc: "2.0", id: "l", method: "tools/list" },
  });
  const names = listed.json.result.tools.map((item) => item.name);
  assert.equal(names.includes("action_propose"), true);
  const leased = await issueLease(env);
  const observed = await agentCall(env, {
    method: "POST",
    path: "/gw/mcp",
    body: {
      jsonrpc: "2.0",
      id: "o",
      method: "tools/call",
      params: { name: "action_observe", arguments: { lease_id: leased.json.lease.lease_id, tenant_id: "ten_1", actor_id: "agent_lsi_1" } },
    },
  });
  assert.equal(observed.json.result.rest_status, 200);
  const stop = await agentCall(env, {
    method: "POST",
    path: "/gw/mcp",
    body: {
      jsonrpc: "2.0",
      id: "s",
      method: "tools/call",
      params: { name: "action_stop", arguments: { lease_id: leased.json.lease.lease_id } },
    },
  });
  assert.equal(stop.json.result.rest_status, 403);
});

test("three fake apps complete the supervised listing flow and a stop cascades", async () => {
  const env = actionEnv();
  const lsi = {
    listings: { lst_1: { title: "Harbour flat", meta_title: "Old title" } },
    mail: [],
  };
  const browser = { pages: {} };
  const suite = { seo: { lst_1: { meta_title: "Old title" } } };

  const leased = await issueLease(env);
  assert.equal(leased.status, 200);
  const rootLease = leased.json.lease;

  const parent = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/handoffs",
    body: {
      tenant_id: "ten_1",
      idempotency_key: "handoff-research",
      from_agent_id: "agent_lsi_1",
      to_app: "browser",
      to_agent_id: "agent_browser_1",
      job: "research listing and competitors",
      payload: { listing_id: "lst_1" },
      approval_required: false,
    },
  });
  assert.equal(parent.status, 200);
  const child = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/handoffs",
    body: {
      tenant_id: "ten_1",
      idempotency_key: "handoff-seo",
      from_agent_id: "agent_lsi_1",
      to_app: "suite",
      to_agent_id: "agent_suite_1",
      job: "propose SEO edits",
      payload: { listing_id: "lst_1" },
      parent_id: parent.json.assignment.id,
      approval_required: false,
    },
  });
  assert.equal(child.status, 200);

  const browserLease = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/leases/${rootLease.lease_id}/handoff`,
    body: {
      grantee_app: "browser",
      grantee_agent_id: "agent_browser_1",
      scope: {
        targets: ["https://listings.example/lst_1"],
        effect_classes: ["read"],
      },
    },
  });
  assert.equal(browserLease.status, 200);

  const research = await agentCall(env, {
    app: "browser",
    actorId: "agent_browser_1",
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: browserLease.json.lease.lease_id,
      epoch: browserLease.json.lease.epoch,
      tenant_id: "ten_1",
      idempotency_key: "research-1",
      handoff_id: parent.json.assignment.id,
      target: { app: "browser", surface: "web", locator: "https://listings.example/lst_1" },
      effect_class: "read",
      http_method: "GET",
      payload: { url: "https://listings.example/lst_1" },
    },
  });
  assert.equal(research.status, 200);
  browser.pages.lst_1 = { title: lsi.listings.lst_1.title };

  const suiteLease = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/leases/${rootLease.lease_id}/handoff`,
    body: {
      grantee_app: "suite",
      grantee_agent_id: "agent_suite_1",
      scope: {
        targets: ["suite:seo:lst_1"],
        effect_classes: ["read", "write"],
      },
    },
  });
  assert.equal(suiteLease.status, 200);

  const dry = await agentCall(env, {
    app: "suite",
    actorId: "agent_suite_1",
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: suiteLease.json.lease.lease_id,
      epoch: suiteLease.json.lease.epoch,
      tenant_id: "ten_1",
      idempotency_key: "seo-dry",
      handoff_id: child.json.assignment.id,
      mode: "dry_run",
      target: { app: "suite", surface: "record", locator: "suite:seo:lst_1" },
      effect_class: "write",
      intent: "edit",
      payload: { meta_title: "Harbour flat for sale" },
      preview: { diff: "meta_title: Old title -> Harbour flat for sale" },
    },
  });
  assert.equal(dry.status, 200);
  assert.equal(dry.json.side_effects, 0);
  assert.equal(suite.seo.lst_1.meta_title, "Old title");

  const live = await agentCall(env, {
    app: "suite",
    actorId: "agent_suite_1",
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: suiteLease.json.lease.lease_id,
      epoch: suiteLease.json.lease.epoch,
      tenant_id: "ten_1",
      idempotency_key: "seo-live",
      handoff_id: child.json.assignment.id,
      target: { app: "suite", surface: "record", locator: "suite:seo:lst_1" },
      effect_class: "write",
      intent: "edit",
      payload: { meta_title: "Harbour flat for sale" },
    },
  });
  assert.equal(live.status, 202);
  const approved = await humanCall(env, {
    app: "suite",
    method: "POST",
    path: `/gw/v1/proposals/${live.json.proposal.proposal_id}/approve`,
    body: { decision: "approve", decided_by_user_id: "user_owner" },
  });
  assert.equal(approved.status, 200);
  const applied = await agentCall(env, {
    app: "suite",
    actorId: "agent_suite_1",
    method: "POST",
    path: `/gw/v1/proposals/${live.json.proposal.proposal_id}/apply`,
    body: { payload: { meta_title: "Harbour flat for sale" } },
  });
  assert.equal(applied.status, 200);
  suite.seo.lst_1.meta_title = "Harbour flat for sale";
  const verified = await agentCall(env, {
    app: "suite",
    actorId: "agent_suite_checker",
    method: "POST",
    path: `/gw/v1/proposals/${live.json.proposal.proposal_id}/verify`,
    body: {},
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.json.verdict, "verified");

  const send = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: rootLease.lease_id,
      epoch: rootLease.epoch,
      tenant_id: "ten_1",
      idempotency_key: "promo-send",
      target: { app: "lsi", surface: "record", locator: "lsi:mail:lst_1" },
      effect_class: "send",
      intent: "send",
      data_leaves_app: true,
      payload: { to: "buyer@example.test", subject: "Harbour flat" },
    },
  });
  assert.equal(send.status, 202);
  assert.equal(send.json.status, "awaiting_approval");
  assert.equal(lsi.mail.length, 0);

  const stopped = await humanCall(env, {
    method: "POST",
    path: "/gw/v1/stop",
    body: { lease_id: rootLease.lease_id, handoff_id: parent.json.assignment.id },
  });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.json.lease.status, "stopped");

  const parentView = await agentCall(env, { path: `/gw/v1/handoffs/${parent.json.assignment.id}` });
  const childView = await agentCall(env, { path: `/gw/v1/handoffs/${child.json.assignment.id}` });
  assert.equal(parentView.json.assignment.status, "cancelled");
  assert.equal(childView.json.assignment.status, "cancelled");

  const browserAfter = await agentCall(env, {
    app: "browser",
    actorId: "agent_browser_1",
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: browserLease.json.lease.lease_id,
      epoch: browserLease.json.lease.epoch,
      tenant_id: "ten_1",
      idempotency_key: "research-after-stop",
      target: { app: "browser", surface: "web", locator: "https://listings.example/lst_1" },
      effect_class: "read",
      payload: { url: "https://listings.example/lst_1" },
    },
  });
  assert.equal(browserAfter.status, 409);

  const suiteAfter = await agentCall(env, {
    app: "suite",
    actorId: "agent_suite_1",
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: suiteLease.json.lease.lease_id,
      epoch: suiteLease.json.lease.epoch,
      tenant_id: "ten_1",
      idempotency_key: "seo-after-stop",
      target: { app: "suite", surface: "record", locator: "suite:seo:lst_1" },
      effect_class: "write",
      payload: { meta_title: "Should not apply" },
    },
  });
  assert.equal(suiteAfter.status, 409);
});

test("stop leaves an unrelated open handoff alone", async () => {
  const env = actionEnv();
  const leased = await issueLease(env);
  const related = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/handoffs",
    body: {
      tenant_id: "ten_1",
      idempotency_key: "related-handoff",
      from_agent_id: "agent_lsi_1",
      to_app: "browser",
      to_agent_id: "agent_browser_1",
      job: "related research",
      payload: { listing_id: "lst_1" },
      approval_required: false,
    },
  });
  const unrelated = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/handoffs",
    body: {
      tenant_id: "ten_1",
      idempotency_key: "unrelated-handoff",
      from_agent_id: "agent_lsi_1",
      to_app: "suite",
      to_agent_id: "agent_suite_9",
      job: "unrelated work",
      payload: { listing_id: "lst_other" },
      approval_required: false,
    },
  });
  assert.equal(related.status, 200);
  assert.equal(unrelated.status, 200);
  await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "bind-related",
      handoff_id: related.json.assignment.id,
      target: { app: "lsi", surface: "record", locator: "listing:lst_1" },
      effect_class: "read",
      payload: { listing_id: "lst_1" },
    },
  });
  const stopped = await humanCall(env, {
    method: "POST",
    path: "/gw/v1/stop",
    body: { lease_id: leased.json.lease.lease_id, handoff_id: related.json.assignment.id },
  });
  assert.equal(stopped.status, 200);
  const relatedView = await agentCall(env, { path: `/gw/v1/handoffs/${related.json.assignment.id}` });
  const unrelatedView = await agentCall(env, { path: `/gw/v1/handoffs/${unrelated.json.assignment.id}` });
  assert.equal(relatedView.json.assignment.status, "cancelled");
  assert.equal(unrelatedView.json.assignment.status, "offered");
});

test("Suite cannot read an LSI lease, and apply binds the current grantee", async () => {
  const env = actionEnv();
  const leased = await issueLease(env);
  const stolen = await agentCall(env, {
    app: "suite",
    actorId: "agent_suite_1",
    path: `/gw/v1/leases/${leased.json.lease.lease_id}?tenant_id=ten_1`,
  });
  assert.equal(stolen.status, 404);

  const proposed = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "grantee-write",
      target: { app: "lsi", surface: "record", locator: "listing:lst_1" },
      effect_class: "write",
      payload: { title: "Bound" },
    },
  });
  await humanCall(env, {
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/approve`,
    body: { decision: "approve", decided_by_user_id: "user_owner" },
  });
  const otherAgent = await agentCall(env, {
    actorId: "agent_lsi_2",
    method: "POST",
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}/apply`,
    body: { payload: { title: "Bound" } },
  });
  assert.equal(otherAgent.status, 403);
  assert.equal(otherAgent.json.error.code, "lease_grantee_mismatch");
});

test("web policy fails closed without robots, refuses private locators, and can fetch robots", async () => {
  const env = actionEnv({
    DESTINATION_FIXTURES: {},
    SITE_TERMS: { "listings.example": "allow" },
  });
  env.FETCH = async (url) => {
    if (String(url).endsWith("/robots.txt")) {
      return new Response("User-agent: *\nAllow: /\n", { status: 200 });
    }
    throw new Error("network disabled");
  };
  const leased = await issueLease(env, {
    scope: {
      targets: ["https://listings.example/lst_1", "http://127.0.0.1/admin", "https://unknown.example/page"],
      effect_classes: ["read"],
    },
  });
  const loopback = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "loop-1",
      target: { app: "browser", surface: "web", locator: "http://127.0.0.1/admin" },
      effect_class: "read",
      payload: { url: "http://127.0.0.1/admin" },
    },
  });
  assert.equal(loopback.status, 403);
  assert.equal(loopback.json.error.code, "private_locator");

  const fetched = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "fetch-robots",
      target: { app: "browser", surface: "web", locator: "https://listings.example/lst_1" },
      effect_class: "read",
      payload: { url: "https://listings.example/lst_1" },
    },
  });
  assert.equal(fetched.status, 200);

  const closed = actionEnv({ DESTINATION_FIXTURES: {} });
  const leasedClosed = await issueLease(closed, {
    scope: {
      targets: ["https://unknown.example/page"],
      effect_classes: ["read"],
    },
  });
  const unchecked = await agentCall(closed, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leasedClosed.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "unchecked-1",
      target: { app: "browser", surface: "web", locator: "https://unknown.example/page" },
      effect_class: "read",
      payload: { url: "https://unknown.example/page" },
    },
  });
  assert.equal(unchecked.status, 403);
  assert.equal(unchecked.json.error.code, "robots_unchecked");
});

test("agent lease grant, expiry, unsigned calls, and production HTTP are refused", async () => {
  const env = actionEnv();
  const agentGrant = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/leases",
    body: {
      grantor_id: "user_owner",
      grantee_app: "lsi",
      grantee_agent_id: "agent_lsi_1",
      tenant_id: "ten_1",
      scope: { targets: ["listing:lst_1"], effect_classes: ["read"] },
    },
  });
  assert.equal(agentGrant.status, 403);
  assert.equal(agentGrant.json.error.code, "human_authority_required");

  const leased = await issueLease(env, { ttl_seconds: 10 });
  env.NOW_UNIX = String(NOW + 20);
  const expired = await agentCall(env, {
    unix: NOW + 20,
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "expired-1",
      target: { app: "lsi", surface: "record", locator: "listing:lst_1" },
      effect_class: "read",
      payload: { listing_id: "lst_1" },
    },
  });
  assert.equal(expired.status, 409);
  assert.equal(expired.json.error.code, "lease_expired");

  const unsigned = await callGateway(actionEnv(), {
    method: "POST",
    path: "/gw/v1/leases",
    body: { tenant_id: "ten_1" },
  });
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.json.error.code, "provenance_required");

  const production = actionEnv({ ENVIRONMENT: "production" });
  const refused = await humanCall(production, {
    unix: Math.floor(Date.now() / 1000),
    method: "POST",
    path: "/gw/v1/leases",
    body: {
      grantor_id: "user_owner",
      grantee_app: "lsi",
      grantee_agent_id: "agent_lsi_1",
      tenant_id: "ten_1",
      scope: { targets: ["listing:lst_1"], effect_classes: ["read"] },
    },
  });
  assert.equal(refused.status, 404);
});

test("same-app callers cannot read another tenant lease or proposal", async () => {
  const env = actionEnv();
  const leased = await issueLease(env, { body: { tenant_id: "ten_1" } });
  const proposed = await agentCall(env, {
    method: "POST",
    path: "/gw/v1/proposals",
    body: {
      lease_id: leased.json.lease.lease_id,
      epoch: 1,
      tenant_id: "ten_1",
      idempotency_key: "tenant-read-1",
      target: { app: "lsi", surface: "record", locator: "listing:lst_1" },
      effect_class: "read",
      payload: { listing_id: "lst_1" },
    },
  });
  assert.equal(proposed.status, 200);

  const ownLease = await agentCall(env, {
    path: `/gw/v1/leases/${leased.json.lease.lease_id}?tenant_id=ten_1`,
  });
  assert.equal(ownLease.status, 200);
  assert.equal(ownLease.json.tenant_id, "ten_1");

  const otherLease = await humanCall(env, {
    userId: "user_other",
    path: `/gw/v1/leases/${leased.json.lease.lease_id}?tenant_id=ten_other`,
  });
  assert.equal(otherLease.status, 404);
  assert.equal(otherLease.json.error.code, "not_found");

  const otherProposal = await agentCall(env, {
    path: `/gw/v1/proposals/${proposed.json.proposal.proposal_id}?tenant_id=ten_other`,
  });
  assert.equal(otherProposal.status, 403);
  assert.equal(otherProposal.json.error.code, "tenant_mismatch");
});

test("a different same-app sender cannot use the victim tenant on read, stop, or revoke", async () => {
  const env = actionEnv();
  const leased = await issueLease(env);
  const victim = leased.json.lease.lease_id;

  const stolenRead = await humanCall(env, {
    userId: "user_other",
    path: `/gw/v1/leases/${victim}?tenant_id=ten_1`,
  });
  assert.equal(stolenRead.status, 404);
  assert.equal(stolenRead.json.error.code, "not_found");

  const stolenStop = await humanCall(env, {
    userId: "user_other",
    method: "POST",
    path: `/gw/v1/leases/${victim}/stop`,
    body: { tenant_id: "ten_1" },
  });
  assert.equal(stolenStop.status, 404);
  assert.equal(stolenStop.json.error.code, "not_found");

  const stolenRevoke = await humanCall(env, {
    userId: "user_other",
    method: "POST",
    path: `/gw/v1/leases/${victim}/revoke`,
    body: { tenant_id: "ten_1" },
  });
  assert.equal(stolenRevoke.status, 404);
  assert.equal(stolenRevoke.json.error.code, "not_found");

  const still = await agentCall(env, {
    path: `/gw/v1/leases/${victim}?tenant_id=ten_1`,
  });
  assert.equal(still.status, 200);
  assert.equal(still.json.lease.status, "active");
});

test("stopping or revoking a parent lease stops child leases in other apps", async () => {
  const env = actionEnv();
  const leased = await issueLease(env);
  const browserLease = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/leases/${leased.json.lease.lease_id}/handoff`,
    body: {
      grantee_app: "browser",
      grantee_agent_id: "agent_browser_1",
      scope: { targets: ["https://listings.example/lst_1"], effect_classes: ["read"] },
    },
  });
  const suiteLease = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/leases/${leased.json.lease.lease_id}/handoff`,
    body: {
      grantee_app: "suite",
      grantee_agent_id: "agent_suite_1",
      scope: { targets: ["suite:seo:lst_1"], effect_classes: ["read", "write"] },
    },
  });
  assert.equal(browserLease.status, 200);
  assert.equal(suiteLease.status, 200);
  assert.equal(browserLease.json.lease.parent_lease_id, leased.json.lease.lease_id);
  assert.equal(suiteLease.json.lease.parent_lease_id, leased.json.lease.lease_id);
  assert.notEqual(browserLease.json.lease.lease_id, leased.json.lease.lease_id);
  assert.notEqual(suiteLease.json.lease.lease_id, leased.json.lease.lease_id);

  const stopped = await humanCall(env, {
    method: "POST",
    path: `/gw/v1/leases/${leased.json.lease.lease_id}/stop`,
    body: {},
  });
  assert.equal(stopped.status, 200);
  const browserView = await agentCall(env, {
    app: "browser",
    actorId: "agent_browser_1",
    path: `/gw/v1/leases/${browserLease.json.lease.lease_id}?tenant_id=ten_1`,
  });
  const suiteView = await agentCall(env, {
    app: "suite",
    actorId: "agent_suite_1",
    path: `/gw/v1/leases/${suiteLease.json.lease.lease_id}?tenant_id=ten_1`,
  });
  assert.equal(browserView.status, 200);
  assert.equal(suiteView.status, 200);
  assert.equal(browserView.json.lease.status, "stopped");
  assert.equal(suiteView.json.lease.status, "stopped");
  assert.equal(browserView.json.lease.parent_lease_id, leased.json.lease.lease_id);

  const leased2 = await issueLease(env, { body: { tenant_id: "ten_1" } });
  const suiteChild = await agentCall(env, {
    method: "POST",
    path: `/gw/v1/leases/${leased2.json.lease.lease_id}/handoff`,
    body: {
      grantee_app: "suite",
      grantee_agent_id: "agent_suite_1",
      scope: { targets: ["suite:seo:lst_1"], effect_classes: ["read", "write"] },
    },
  });
  const revoked = await humanCall(env, {
    method: "POST",
    path: `/gw/v1/leases/${leased2.json.lease.lease_id}/revoke`,
    body: {},
  });
  assert.equal(revoked.status, 200);
  const suiteAfter = await agentCall(env, {
    app: "suite",
    actorId: "agent_suite_1",
    path: `/gw/v1/leases/${suiteChild.json.lease.lease_id}?tenant_id=ten_1`,
  });
  assert.equal(suiteAfter.status, 200);
  assert.equal(suiteAfter.json.lease.status, "stopped");
});

test("a fresh sender cannot claim an existing tenant without a matching app binding", async () => {
  const env = actionEnv();
  const first = await issueLease(env);
  assert.equal(first.status, 200);

  const unbound = await humanCall(env, {
    userId: "user_fresh",
    method: "POST",
    path: "/gw/v1/leases",
    bindTenant: false,
    body: {
      grantor_id: "user_fresh",
      grantee_app: "lsi",
      grantee_agent_id: "agent_lsi_fresh",
      tenant_id: "ten_1",
      scope: { targets: ["listing:lst_1"], effect_classes: ["read"] },
    },
  });
  assert.equal(unbound.status, 403);
  assert.equal(unbound.json.error.code, "tenant_binding_required");

  const mismatched = await humanCall(env, {
    userId: "user_fresh",
    method: "POST",
    path: "/gw/v1/leases",
    bindTenant: false,
    body: {
      grantor_id: "user_fresh",
      grantee_app: "lsi",
      grantee_agent_id: "agent_lsi_fresh",
      tenant_id: "ten_1",
      scope: { targets: ["listing:lst_1"], effect_classes: ["read"] },
    },
  });
  assert.equal(mismatched.status, 403);

  const stolenHeader = await signTenantBinding({
    app: "lsi",
    senderId: "user_owner",
    tenantId: "ten_1",
    secret: SECRETS.lsi,
    nowUnix: NOW,
  });
  const raw = JSON.stringify({
    grantor_id: "user_fresh",
    grantee_app: "lsi",
    grantee_agent_id: "agent_lsi_fresh",
    tenant_id: "ten_1",
    scope: { targets: ["listing:lst_1"], effect_classes: ["read"] },
  });
  const envelope = await signHumanEnvelope({
    app: "lsi",
    userId: "user_fresh",
    rawBody: raw,
    secret: SECRETS.lsi,
    nowUnix: NOW,
  });
  const reused = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/leases",
    app: "lsi",
    secret: SECRETS.lsi,
    body: JSON.parse(raw),
    headers: {
      "x-luminara-provenance": canonicalJson(envelope),
      "x-luminara-tenant-binding": canonicalJson(stolenHeader),
    },
  });
  assert.equal(reused.status, 403);
  assert.equal(reused.json.error.code, "tenant_binding_rejected");
});

test("clean-room note records that the DeskDive clone was not opened", () => {
  const clean = fs.readFileSync(path.join(ROOT, "docs/provenance/deskdive-clean-room.md"), "utf8");
  const parity = fs.readFileSync(path.join(ROOT, "docs/gateway/supervised-action-parity.md"), "utf8");
  assert.equal(clean.includes("DeskDive clone opened: no"), true);
  assert.equal(clean.includes("/cursor/stores/bot/specs/deskdive-blueprint.md"), true);
  assert.equal(parity.includes("Human-only confirmation"), true);
});
