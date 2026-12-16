import test from "node:test";
import assert from "node:assert/strict";

import { approvalShapeOk, isHumanUserId } from "../src/approvals.js";
import { PAYMENT_ADAPTERS, getPaymentAdapter } from "../src/payments.js";
import { verifyReceipt } from "../src/index.js";
import { NOW, SECRETS, callGateway, createEnv } from "./helpers.mjs";

const FIXTURE = {
  id: "test.paid.fixture",
  job: "data.paid.test",
  description: "Test-only paid provider. The amount is a fixture, not a rate card.",
  apps: ["suite", "lsi", "browser"],
  inputs_schema: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: { query: { type: "string", minLength: 1, maxLength: 200 } },
  },
  limits: {},
  cost_class: "paid",
  price: { amount: 2, currency: "USD", verified: false },
  docs_url: "https://example.com/gateway-test-provider",
  verified_date: "2026-12-16",
  compliance_tag: "fine",
  reviewer_note: "Test fixture only. Not a live provider. Amount 2 is not a published price.",
  allowlisted: true,
  provider: "test",
  upstream: null,
};

function paidEnv(extra = {}) {
  const calls = [];
  const env = createEnv({
    LUMINARA_CAP_PER_CALL_AMOUNT: "2",
    LUMINARA_CAP_DAILY_AMOUNT: "2",
    LUMINARA_CAP_MONTHLY_AMOUNT: "10",
    LUMINARA_PAYMENT_ADAPTER: "ledger_hold",
    LUMINARA_APPROVAL_TTL_SECONDS: "900",
    CATALOG_JSON: JSON.stringify({ tools: [FIXTURE] }),
    TEST_PROVIDER_MODE: "ok",
    ...extra,
  });
  env.TEST_PROVIDER_CALLS = calls;
  return { env, calls };
}

function runBody(key, extra = {}) {
  return {
    input: { query: "fixture" },
    idempotency_key: key,
    caller: { tenant_id: "ten_1", actor_id: "agent_suite_1" },
    ...extra,
  };
}

async function requestPaid(env, key, extra = {}, app = "suite") {
  const secret = app === "lsi" ? SECRETS.lsi : app === "browser" ? SECRETS.browser : SECRETS.suite;
  return callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/test.paid.fixture/run",
    body: runBody(key, extra),
    app,
    secret,
  });
}

async function decide(env, id, body, unix = NOW, app = "suite") {
  const secret = app === "lsi" ? SECRETS.lsi : app === "browser" ? SECRETS.browser : SECRETS.suite;
  return callGateway(env, {
    method: "POST",
    path: `/gw/v1/approvals/${id}/decide`,
    body,
    app,
    secret,
    unix,
  });
}

async function reportedCents(env, tenantId = "ten_1", app = "suite") {
  const row = await env.DB.prepare(
    "SELECT COALESCE(SUM(reported_cents), 0) AS total FROM usage_ledger WHERE app = ? AND tenant_id = ?",
  ).bind(app, tenantId).first();
  return Number(row.total);
}

async function heldCount(env) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM holds WHERE status = 'held'",
  ).first();
  return Number(row.total);
}

test("payment adapters are swappable and only ledger_hold is built", () => {
  assert.deepEqual(PAYMENT_ADAPTERS, ["ledger_hold"]);
  assert.equal(getPaymentAdapter({}).id, "ledger_hold");
  assert.equal(getPaymentAdapter({ LUMINARA_PAYMENT_ADAPTER: "ledger_hold" }).id, "ledger_hold");
  assert.equal(getPaymentAdapter({ LUMINARA_PAYMENT_ADAPTER: "x402" }), null);
  assert.equal(isHumanUserId("user_1"), true);
  assert.equal(isHumanUserId("agent_1"), false);
  assert.equal(isHumanUserId("bot_1"), false);
});

test("an unapproved paid run never reaches the provider and returns an approval card", async () => {
  const { env, calls } = paidEnv();
  const pending = await requestPaid(env, "need-approval");
  assert.equal(pending.status, 202);
  assert.equal(approvalShapeOk(pending.json.approval), true);
  assert.equal(pending.json.approval.action_kind, "spend");
  assert.equal(pending.json.approval.cost_estimate.amount, 2);
  assert.equal(pending.json.approval.cost_estimate.currency, "USD");
  assert.equal(pending.json.approval.cost_estimate.verified, false);
  assert.equal(pending.json.approval.risk, "high");
  assert.equal(pending.json.approval.requested_by, "agent_suite_1");
  assert.ok(pending.json.approval.evidence[0].excerpt.includes("verified false"));
  assert.equal(pending.json.quote.tool, "test.paid.fixture");
  assert.equal(calls.length, 0);
  assert.equal(await reportedCents(env), 0);
});

test("a human approval holds the quote, settles to the actual cost, and signs a receipt", async () => {
  const { env, calls } = paidEnv({ TEST_PROVIDER_ACTUAL_COST: "1" });
  const pending = await requestPaid(env, "settle-1");
  const approved = await decide(env, pending.json.approval.id, {
    decision: "approve",
    decided_by_user_id: "user_owner",
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.receipt.action_kind, "spend");
  assert.equal(approved.json.receipt.outcome, "done");
  assert.equal(approved.json.receipt.request_id, pending.json.approval.id);
  assert.equal((await verifyReceipt(approved.json.receipt, SECRETS.signing)).ok, true);
  assert.equal(approved.json.receipt.evidence_sha256.length, 64);
  assert.equal(calls.length, 1);
  assert.equal(await reportedCents(env), 100);
  assert.equal(await heldCount(env), 0);
  const ledger = await env.DB.prepare(
    "SELECT estimated_cents, reported_cents, kind FROM usage_ledger",
  ).first();
  assert.equal(ledger.estimated_cents, 200);
  assert.equal(ledger.reported_cents, 100);
  assert.equal(ledger.kind, "settle");

  const again = await decide(env, pending.json.approval.id, {
    decision: "approve",
    decided_by_user_id: "user_owner",
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.receipt.id, approved.json.receipt.id);
  assert.equal(calls.length, 1);
  assert.equal(await reportedCents(env), 100);
});

test("a provider amount above the quote does not charge more than the hold", async () => {
  const { env } = paidEnv({
    TEST_PROVIDER_ACTUAL_COST: "9",
    LUMINARA_CAP_DAILY_AMOUNT: "10",
    LUMINARA_CAP_PER_CALL_AMOUNT: "2",
  });
  const pending = await requestPaid(env, "cap-charge");
  const approved = await decide(env, pending.json.approval.id, {
    decision: "approve",
    decided_by_user_id: "user_owner",
  });
  assert.equal(approved.status, 200);
  assert.equal(await reportedCents(env), 200);
});

test("a declined approval is never charged and never calls the provider", async () => {
  const { env, calls } = paidEnv();
  const pending = await requestPaid(env, "decline-1");
  const declined = await decide(env, pending.json.approval.id, {
    decision: "reject",
    decided_by_user_id: "user_owner",
  });
  assert.equal(declined.status, 200);
  assert.equal(declined.json.receipt.outcome, "skipped");
  assert.equal(declined.json.receipt.request_id, pending.json.approval.id);
  assert.equal((await verifyReceipt(declined.json.receipt, SECRETS.signing)).ok, true);
  assert.equal(calls.length, 0);
  assert.equal(await reportedCents(env), 0);
  assert.equal(await heldCount(env), 0);
});

test("an expired approval is never charged", async () => {
  const { env, calls } = paidEnv();
  const pending = await requestPaid(env, "expire-1");
  env.NOW_UNIX = String(NOW + 900);
  const expired = await decide(env, pending.json.approval.id, {
    decision: "approve",
    decided_by_user_id: "user_owner",
  }, NOW + 900);
  assert.equal(expired.status, 409);
  assert.equal(expired.json.error.code, "approval_expired");
  assert.equal(expired.json.receipt.outcome, "skipped");
  assert.equal((await verifyReceipt(expired.json.receipt, SECRETS.signing)).ok, true);
  assert.equal(calls.length, 0);
  assert.equal(await reportedCents(env), 0);
});

test("provider errors settle at zero and still sign a receipt", async () => {
  const { env, calls } = paidEnv({ TEST_PROVIDER_MODE: "error" });
  const pending = await requestPaid(env, "error-1");
  const failed = await decide(env, pending.json.approval.id, {
    decision: "approve",
    decided_by_user_id: "user_owner",
  });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.receipt.outcome, "failed");
  assert.equal((await verifyReceipt(failed.json.receipt, SECRETS.signing)).ok, true);
  assert.equal(calls.length, 1);
  assert.equal(await reportedCents(env), 0);
  assert.equal(await heldCount(env), 0);
  const again = await decide(env, pending.json.approval.id, {
    decision: "approve",
    decided_by_user_id: "user_owner",
  });
  assert.equal(again.json.receipt.id, failed.json.receipt.id);
  assert.equal(calls.length, 1);
});

test("agent and bot ids cannot approve", async () => {
  const { env, calls } = paidEnv();
  const pending = await requestPaid(env, "agent-decide");
  for (const id of ["agent_suite_1", "bot_worker"]) {
    const denied = await decide(env, pending.json.approval.id, {
      decision: "approve",
      decided_by_user_id: id,
    });
    assert.equal(denied.status, 403, id);
    assert.equal(denied.json.error.code, "agent_cannot_decide");
  }
  assert.equal(calls.length, 0);
  assert.equal(await reportedCents(env), 0);
  const approved = await decide(env, pending.json.approval.id, {
    decision: "approve",
    decided_by_user_id: "user_owner",
  });
  assert.equal(approved.status, 200);
  assert.equal(calls.length, 1);
});

test("caps refuse over-limit runs before the provider and hold under retries", async () => {
  const { env, calls } = paidEnv({ LUMINARA_CAP_DAILY_AMOUNT: "2", LUMINARA_CAP_MONTHLY_AMOUNT: "2" });
  const first = await requestPaid(env, "cap-a");
  const second = await requestPaid(env, "cap-b");
  const ok = await decide(env, first.json.approval.id, { decision: "approve", decided_by_user_id: "user_owner" });
  assert.equal(ok.status, 200);
  const blocked = await decide(env, second.json.approval.id, { decision: "approve", decided_by_user_id: "user_owner" });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error.code, "over_cap");
  assert.equal(blocked.json.receipt.outcome, "skipped");
  assert.equal((await verifyReceipt(blocked.json.receipt, SECRETS.signing)).ok, true);
  assert.equal(calls.length, 1);
  assert.equal(await reportedCents(env), 200);
  const retry = await decide(env, second.json.approval.id, { decision: "approve", decided_by_user_id: "user_owner" });
  assert.equal(retry.json.receipt.id, blocked.json.receipt.id);
  assert.equal(calls.length, 1);
});

test("caps are per tenant and per app", async () => {
  const { env, calls } = paidEnv({ LUMINARA_CAP_DAILY_AMOUNT: "2", LUMINARA_CAP_MONTHLY_AMOUNT: "10" });
  const suiteA = await requestPaid(env, "tenant-a", { caller: { tenant_id: "ten_a", actor_id: "agent_suite_1" } });
  const suiteB = await requestPaid(env, "tenant-b", { caller: { tenant_id: "ten_b", actor_id: "agent_suite_1" } });
  const lsiA = await requestPaid(env, "tenant-a-lsi", { caller: { tenant_id: "ten_a", actor_id: "agent_lsi_1" } }, "lsi");
  const a = await decide(env, suiteA.json.approval.id, { decision: "approve", decided_by_user_id: "user_owner" });
  const b = await decide(env, suiteB.json.approval.id, { decision: "approve", decided_by_user_id: "user_owner" });
  const c = await decide(env, lsiA.json.approval.id, { decision: "approve", decided_by_user_id: "user_owner" }, NOW, "lsi");
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(c.status, 200);
  assert.equal(calls.length, 3);
  assert.equal(await reportedCents(env, "ten_a", "suite"), 200);
  assert.equal(await reportedCents(env, "ten_b", "suite"), 200);
  assert.equal(await reportedCents(env, "ten_a", "lsi"), 200);
});

test("concurrent approvals cannot exceed the cap", async () => {
  const { env, calls } = paidEnv({ LUMINARA_CAP_DAILY_AMOUNT: "2", LUMINARA_CAP_MONTHLY_AMOUNT: "10" });
  const pending = [];
  for (let i = 0; i < 4; i += 1) {
    pending.push(await requestPaid(env, `race-${i}`));
  }
  const results = await Promise.all(pending.map((item) => decide(env, item.json.approval.id, {
    decision: "approve",
    decided_by_user_id: "user_owner",
  })));
  const succeeded = results.filter((item) => item.status === 200);
  const blocked = results.filter((item) => item.json.error && item.json.error.code === "over_cap");
  assert.equal(succeeded.length, 1);
  assert.equal(blocked.length, 3);
  assert.equal(calls.length, 1);
  assert.equal(await reportedCents(env), 200);
  for (const item of results) {
    assert.equal((await verifyReceipt(item.json.receipt, SECRETS.signing)).ok, true);
  }
});

test("a batch approval gives each request its own receipt", async () => {
  const { env, calls } = paidEnv({ LUMINARA_CAP_DAILY_AMOUNT: "4", LUMINARA_CAP_MONTHLY_AMOUNT: "10" });
  const one = await requestPaid(env, "batch-1", { batch_id: "batch_demo" });
  const two = await requestPaid(env, "batch-2", { batch_id: "batch_demo" });
  assert.equal(one.json.approval.batch_id, "batch_demo");
  assert.equal(two.json.approval.batch_id, "batch_demo");
  const batch = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/approvals/batch/batch_demo/decide",
    body: { decision: "approve", decided_by_user_id: "user_owner" },
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.results.length, 2);
  const receipts = batch.json.results.map((item) => item.body.receipt);
  assert.equal(receipts[0].id === receipts[1].id, false);
  const requestIds = receipts.map((receipt) => receipt.request_id).sort();
  assert.deepEqual(requestIds, [one.json.approval.id, two.json.approval.id].sort());
  for (const receipt of receipts) {
    assert.equal(receipt.outcome, "done");
    assert.equal((await verifyReceipt(receipt, SECRETS.signing)).ok, true);
  }
  assert.equal(calls.length, 2);
  assert.equal(await reportedCents(env), 400);
  const usage = await callGateway(env, { path: "/gw/v1/usage?tenant_id=ten_1" });
  assert.equal(usage.status, 200);
  assert.equal(usage.json.entries.length, 2);
  assert.equal(usage.json.reported_today, 4);
  assert.equal(usage.json.caps.daily, 4);
});

test("an unknown payment adapter never calls the provider", async () => {
  const { env, calls } = paidEnv({ LUMINARA_PAYMENT_ADAPTER: "x402" });
  const pending = await requestPaid(env, "adapter-1");
  const blocked = await decide(env, pending.json.approval.id, {
    decision: "approve",
    decided_by_user_id: "user_owner",
  });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.json.error.code, "unknown_payment_adapter");
  assert.equal(calls.length, 0);
  assert.equal(await reportedCents(env), 0);
});
