import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../src/canonical.js";
import { sha256Hex } from "../src/sign.js";
import { verifyReceipt } from "../src/index.js";
import { NOW, SECRETS, callGateway, createEnv } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function fixture(id, extra = {}) {
  return {
    id,
    job: "data.fallback.test",
    description: "Test fixture for fallback, health, and cache. Not a live provider.",
    apps: ["suite", "lsi", "browser"],
    inputs_schema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: { query: { type: "string", minLength: 1, maxLength: 200 } },
    },
    limits: {},
    cost_class: "free",
    price: { amount: 0, currency: "USD", verified: false },
    docs_url: "https://example.com/gateway-test-provider",
    verified_date: "2026-12-16",
    compliance_tag: "fine",
    reviewer_note: "Test fixture only. Not a live provider.",
    allowlisted: true,
    provider: `test-${id}`,
    cache_ttl_seconds: 0,
    fallback: [],
    ...extra,
  };
}

const PRIMARY = fixture("fallback.primary", {
  provider: "test-primary",
  cache_ttl_seconds: 60,
  fallback: ["fallback.banned", "fallback.backup", "fallback.pricey"],
});
const BACKUP = fixture("fallback.backup", { provider: "test-backup" });
const BANNED = fixture("fallback.banned", {
  provider: "test-banned",
  compliance_tag: "not_allowed",
  allowlisted: false,
  reviewer_note: "Blocked fixture. Must never be called.",
});
const PRICEY = fixture("fallback.pricey", {
  provider: "test-pricey",
  cost_class: "paid",
  price: { amount: 5, currency: "USD", verified: false },
});
const PAID = fixture("fallback.paid", {
  provider: "test",
  cost_class: "paid",
  price: { amount: 2, currency: "USD", verified: false },
  cache_ttl_seconds: 60,
  fallback: [],
});

function envWith(tools, extra = {}) {
  const calls = [];
  const env = createEnv({
    CATALOG_JSON: JSON.stringify({ tools }),
    LUMINARA_CIRCUIT_FAILURES: "2",
    LUMINARA_CIRCUIT_OPEN_SECONDS: "30",
    LUMINARA_CAP_PER_CALL_AMOUNT: "5",
    LUMINARA_CAP_DAILY_AMOUNT: "20",
    LUMINARA_CAP_MONTHLY_AMOUNT: "20",
    ...extra,
  });
  env.TEST_PROVIDER_CALLS = calls;
  return { env, calls };
}

function run(env, id, key, extra = {}) {
  return callGateway(env, {
    method: "POST",
    path: `/gw/v1/tools/${id}/run`,
    body: {
      input: { query: "fixture" },
      idempotency_key: key,
      caller: { tenant_id: "ten_1", actor_id: "agent_suite_1" },
      ...extra,
    },
    unix: Number(env.NOW_UNIX || NOW),
  });
}

test("wrangler config configures staging and production safely with zero default spend threshold", () => {
  const text = fs.readFileSync(path.join(ROOT, "gateway", "wrangler.jsonc"), "utf8");
  assert.equal(text.includes('"LUMINARA_SPEND_THRESHOLD_AMOUNT": "0"'), true);
  assert.equal(text.includes('"binding": "LUMINARA_BROWSER"'), true);
  assert.equal(text.includes("00000000-0000-4000-8000-0000000000a1"), false);
});

test("a failing provider falls back only to an allowlisted tool and the receipt names who answered", async () => {
  const { env, calls } = envWith([PRIMARY, BACKUP, BANNED, PRICEY], {
    TEST_PROVIDER_MODES: { "fallback.primary": "error" },
  });
  const result = await run(env, "fallback.primary", "fb-1");
  assert.equal(result.status, 200);
  assert.equal(result.json.run.answered_by, "fallback.backup");
  assert.equal(result.json.run.cached, false);
  assert.equal(calls.map((item) => item.tool_id).includes("fallback.banned"), false);
  assert.equal(calls.map((item) => item.tool_id).includes("fallback.pricey"), false);
  assert.deepEqual(calls.map((item) => item.tool_id), ["fallback.primary", "fallback.backup"]);
  assert.equal(result.json.evidence.some((item) => item.excerpt.includes("answered by fallback.backup")), true);
  assert.equal(result.json.evidence.some((item) => String(item.excerpt).includes("fallback.banned")), false);
  assert.equal(await sha256Hex(canonicalJson(result.json.evidence)), result.json.receipt.evidence_sha256);
  assert.equal((await verifyReceipt(result.json.receipt, SECRETS.signing)).ok, true);
  const skipped = result.json.attempts.map((item) => item.result);
  assert.equal(skipped.includes("skipped_not_allowed"), true, JSON.stringify(result.json.attempts));
  assert.equal(skipped.includes("ok"), true);
  assert.equal(calls.map((item) => item.tool_id).includes("fallback.pricey"), false);
});

test("fallback does not switch to a pricier provider without a fresh approval", async () => {
  const { env, calls } = envWith([PRIMARY, BANNED, PRICEY], {
    TEST_PROVIDER_MODES: { "fallback.primary": "error" },
  });
  const result = await run(env, "fallback.primary", "pricey-1");
  assert.equal(result.status, 202);
  assert.equal(result.json.approval.action_kind, "spend");
  assert.equal(result.json.approval.cost_estimate.amount, 5);
  assert.equal(result.json.approval.cost_estimate.verified, false);
  assert.equal(calls.map((item) => item.tool_id).includes("fallback.pricey"), false);
  assert.equal(calls.map((item) => item.tool_id).includes("fallback.banned"), false);
  assert.deepEqual(calls.map((item) => item.tool_id), ["fallback.primary"]);
});

test("health tracks success rate, latency, and recent errors, and the circuit breaker skips calls", async () => {
  const lonely = fixture("fallback.lonely", { provider: "test-lonely", fallback: [] });
  const { env, calls } = envWith([lonely], { TEST_PROVIDER_MODES: { "fallback.lonely": "error" } });
  const first = await run(env, "fallback.lonely", "c1");
  const second = await run(env, "fallback.lonely", "c2");
  assert.equal(first.status, 502);
  assert.equal(second.status, 502);
  assert.equal(calls.length, 2);
  const third = await run(env, "fallback.lonely", "c3");
  assert.equal(third.status, 502);
  assert.equal(calls.length, 2);
  assert.equal(third.json.attempts[0].result, "skipped_circuit");
  const health = await callGateway(env, { path: "/gw/v1/health" });
  assert.equal(health.status, 200);
  const row = health.json.providers.find((item) => item.provider === "test-lonely");
  assert.equal(row.failure_count, 2);
  assert.equal(row.success_count, 0);
  assert.equal(row.success_rate, 0);
  assert.equal(typeof row.latency_ms, "number");
  assert.equal(row.circuit, "open");
  assert.equal(row.recent_errors.length, 2);
  assert.equal(row.recent_errors[0].code, "provider_failed");

  env.NOW_UNIX = String(NOW + 30);
  env.TEST_PROVIDER_MODES = { "fallback.lonely": "ok" };
  const probe = await run(env, "fallback.lonely", "c4");
  assert.equal(probe.status, 200);
  assert.equal(calls.length, 3);
  assert.equal(probe.json.run.answered_by, "fallback.lonely");
  const after = await callGateway(env, { path: "/gw/v1/health", unix: NOW + 30 });
  const open = after.json.providers.find((item) => item.provider === "test-lonely");
  assert.equal(open.circuit, "closed");
  assert.equal(open.success_count, 1);
  assert.equal(open.success_rate, 1 / 3);
});

test("cache hits are free, tenant scoped, and the receipt says cached", async () => {
  const cachedTool = fixture("fallback.cached", { provider: "test-cached", cache_ttl_seconds: 60 });
  const { env, calls } = envWith([cachedTool]);
  const first = await run(env, "fallback.cached", "cache-1");
  assert.equal(first.status, 200);
  assert.equal(first.json.run.cached, false);
  assert.equal(calls.length, 1);
  const second = await run(env, "fallback.cached", "cache-2");
  assert.equal(second.status, 200);
  assert.equal(second.json.run.cached, true);
  assert.equal(calls.length, 1);
  assert.equal(second.json.evidence.some((item) => item.excerpt.includes("cached")), true);
  assert.equal(second.json.evidence.some((item) => item.excerpt.includes("answered by fallback.cached")), true);
  assert.equal(await sha256Hex(canonicalJson(second.json.evidence)), second.json.receipt.evidence_sha256);
  assert.equal((await verifyReceipt(second.json.receipt, SECRETS.signing)).ok, true);

  const otherTenant = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/fallback.cached/run",
    body: {
      input: { query: "fixture" },
      idempotency_key: "cache-other",
      caller: { tenant_id: "ten_2", actor_id: "agent_suite_1" },
    },
  });
  assert.equal(otherTenant.json.run.cached, false);
  assert.equal(calls.length, 2);

  env.NOW_UNIX = String(NOW + 60);
  const expired = await run(env, "fallback.cached", "cache-3");
  assert.equal(expired.json.run.cached, false);
  assert.equal(calls.length, 3);
});

test("a paid cache hit does not call the provider again and is not charged again", async () => {
  const { env, calls } = envWith([PAID], { TEST_PROVIDER_ACTUAL_COST: "2" });
  const pending = await run(env, "fallback.paid", "paid-cache-1");
  assert.equal(pending.status, 202);
  assert.equal(calls.length, 0);
  const approved = await callGateway(env, {
    method: "POST",
    path: `/gw/v1/approvals/${pending.json.approval.id}/decide`,
    body: { decision: "approve", decided_by_user_id: "user_owner" },
  });
  assert.equal(approved.status, 200);
  assert.equal(calls.length, 1);
  const again = await run(env, "fallback.paid", "paid-cache-2");
  assert.equal(again.status, 200);
  assert.equal(again.json.run.cached, true);
  assert.equal(calls.length, 1);
  assert.equal(again.json.evidence.some((item) => item.excerpt.includes("cached")), true);
  assert.equal(await sha256Hex(canonicalJson(again.json.evidence)), again.json.receipt.evidence_sha256);
  const row = await env.DB.prepare("SELECT COALESCE(SUM(reported_cents), 0) AS total FROM usage_ledger").first();
  assert.equal(Number(row.total), 200);
});

test("proxy parameters are refused before fallback and do not evade the block", async () => {
  const { env, calls } = envWith([PRIMARY, BACKUP, BANNED]);
  const blocked = await run(env, "fallback.primary", "proxy-1", { input: { query: "fixture", proxy: "on" } });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.json.error.code, "blocked_parameter");
  assert.equal(calls.length, 0);
});
