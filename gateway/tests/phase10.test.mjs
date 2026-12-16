import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/index.js";
import library from "../fixtures/recorded/v1/library.json" with { type: "json" };
import { containsPersonalData, redactRecorded } from "../src/recorded.js";
import { approvalLink, GATEWAY_CONTRACT } from "../src/contract.js";
import { createGatewayClient } from "../client/v1.mjs";
import { main as cliMain } from "../cli/staging.mjs";
import { verifyReceipt } from "../src/index.js";
import { NOW, SECRETS, callGateway, createEnv } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function replayTool(extra = {}) {
  return {
    id: "replay.compliance",
    job: "data.replay.test",
    description: "Replay fixture tool. Not a live provider.",
    apps: ["suite", "lsi", "browser"],
    inputs_schema: {
      type: "object",
      additionalProperties: false,
      required: ["case"],
      properties: { case: { type: "string", minLength: 1, maxLength: 80 } },
    },
    limits: {},
    cost_class: "free",
    price: { amount: 0, currency: "USD", verified: false },
    docs_url: "https://example.com/gateway-test-provider",
    verified_date: "2026-12-16",
    compliance_tag: "fine",
    reviewer_note: "Recorded fixture only.",
    allowlisted: true,
    provider: "replay",
    cache_ttl_seconds: 0,
    fallback: ["replay.backup"],
    ...extra,
  };
}

const BACKUP = {
  id: "replay.backup",
  job: "data.replay.test",
  description: "Backup that must not run after a compliance stop.",
  apps: ["suite", "lsi", "browser"],
  inputs_schema: { type: "object", additionalProperties: true },
  cost_class: "free",
  price: { amount: 0, currency: "USD", verified: false },
  docs_url: "https://example.com/gateway-test-provider",
  verified_date: "2026-12-16",
  compliance_tag: "fine",
  reviewer_note: "Test backup.",
  allowlisted: true,
  provider: "test-backup",
  cache_ttl_seconds: 0,
  fallback: [],
};

function replayEnv() {
  const calls = [];
  const env = createEnv({
    CATALOG_JSON: JSON.stringify({ tools: [replayTool(), BACKUP] }),
    LUMINARA_CAP_PER_CALL_AMOUNT: "1",
    LUMINARA_CAP_DAILY_AMOUNT: "1",
    LUMINARA_CAP_MONTHLY_AMOUNT: "1",
  });
  env.TEST_PROVIDER_CALLS = calls;
  return { env, calls };
}

function runCase(env, name, key) {
  return callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/replay.compliance/run",
    body: {
      input: { case: name },
      idempotency_key: key,
      caller: { tenant_id: "ten_1", actor_id: "agent_suite_1" },
    },
  });
}

test("recorded fixtures are fake, redacted, and free of personal data", () => {
  const raw = fs.readFileSync(path.join(ROOT, "gateway/fixtures/recorded/v1/library.json"), "utf8");
  assert.equal(raw.includes("scraped"), false);
  assert.equal(containsPersonalData(raw), false);
  assert.equal(library.recorded_from, "fake");
  assert.equal(library.redacted, true);
  const dirty = redactRecorded({
    note: "reach me at person@example.com or 415-555-1212",
    api_key: "browser-service-key-do-not-log-0123456789",
    text: "prefix browser-service-key-do-not-log-0123456789 suffix",
  }, ["browser-service-key-do-not-log-0123456789"]);
  assert.equal(JSON.stringify(dirty).includes("person@example.com"), false);
  assert.equal(JSON.stringify(dirty).includes("415-555-1212"), false);
  assert.equal(JSON.stringify(dirty).includes("browser-service-key-do-not-log-0123456789"), false);
  assert.equal(dirty.api_key, "[redacted]");
});

test("compliance replays stop and do not fall back", async () => {
  for (const name of ["robots_refusal", "rate_limit", "blocked_page"]) {
    const { env, calls } = replayEnv();
    const result = await runCase(env, name, `stop-${name}`);
    assert.equal(result.status, 502, name);
    assert.equal(result.json.receipt.outcome, "failed", name);
    assert.equal((await verifyReceipt(result.json.receipt, SECRETS.signing)).ok, true, name);
    assert.deepEqual(calls.map((item) => item.tool_id), ["replay.compliance"], name);
    assert.equal(result.json.attempts.some((item) => item.tool_id === "replay.backup"), false, name);
  }
});

test("a publisher 402 becomes an approval and does not route around the block", async () => {
  const { env, calls } = replayEnv();
  const result = await runCase(env, "publisher_402", "pay-402");
  assert.equal(result.status, 202);
  assert.equal(result.json.approval_link, approvalLink(result.json.approval.id));
  assert.equal(calls.map((item) => item.tool_id).includes("replay.backup"), false);
  assert.deepEqual(calls.map((item) => item.tool_id), ["replay.compliance"]);
});

test("recorded success, empty, and error replays verify without a network call", async () => {
  const successEnv = replayEnv();
  const success = await runCase(successEnv.env, "success", "rec-success");
  assert.equal(success.status, 200);
  assert.equal(success.json.result.results[0].url, "https://example.com/recorded");
  assert.equal((await verifyReceipt(success.json.receipt, SECRETS.signing)).ok, true);

  const emptyEnv = replayEnv();
  const empty = await runCase(emptyEnv.env, "empty", "rec-empty");
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.result.results, []);
  assert.equal((await verifyReceipt(empty.json.receipt, SECRETS.signing)).ok, true);

  const errorTool = replayTool({ fallback: [] });
  const calls = [];
  const env = createEnv({ CATALOG_JSON: JSON.stringify({ tools: [errorTool] }) });
  env.TEST_PROVIDER_CALLS = calls;
  const error = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/replay.compliance/run",
    body: {
      input: { case: "error" },
      idempotency_key: "rec-error",
      caller: { tenant_id: "ten_1", actor_id: "agent_suite_1" },
    },
  });
  assert.equal(error.status, 502);
  assert.equal(error.json.receipt.outcome, "failed");
  assert.equal((await verifyReceipt(error.json.receipt, SECRETS.signing)).ok, true);
  assert.equal(calls.length, 1);
});

test("an over-cap replay matches the recorded gateway shape", async () => {
  const paid = replayTool({
    id: "replay.paid",
    cost_class: "paid",
    price: { amount: 5, currency: "USD", verified: false },
    fallback: [],
    inputs_schema: {
      type: "object",
      additionalProperties: false,
      properties: { query: { type: "string", minLength: 1 } },
    },
  });
  const env = createEnv({
    CATALOG_JSON: JSON.stringify({ tools: [paid] }),
    LUMINARA_CAP_PER_CALL_AMOUNT: "1",
    LUMINARA_CAP_DAILY_AMOUNT: "1",
    LUMINARA_CAP_MONTHLY_AMOUNT: "1",
  });
  env.TEST_PROVIDER_CALLS = [];
  const pending = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/replay.paid/run",
    body: {
      input: { query: "cap" },
      idempotency_key: "cap-replay",
      caller: { tenant_id: "ten_1", actor_id: "agent_suite_1" },
    },
  });
  const decided = await callGateway(env, {
    method: "POST",
    path: `/gw/v1/approvals/${pending.json.approval.id}/decide`,
    body: { decision: "approve", decided_by_user_id: "user_owner" },
  });
  assert.equal(decided.json.error.code, library.cases.over_cap.error_code);
  assert.equal(decided.json.receipt.outcome, library.cases.over_cap.receipt_outcome);
  assert.equal((await verifyReceipt(decided.json.receipt, SECRETS.signing)).ok, true);
  assert.equal(env.TEST_PROVIDER_CALLS.length, 0);
});

test("REST, MCP, client, and CLI return the same quote, approval link, and receipt", async () => {
  const env = createEnv();
  const fetchImpl = (url, init) => worker.fetch(new Request(url, init), env);
  const client = await createGatewayClient({
    baseUrl: "https://gateway.test",
    app: "suite",
    secret: SECRETS.suite,
    fetchImpl,
    now: () => Number(env.NOW_UNIX),
  });
  const cliDeps = {
    baseUrl: "https://gateway.test",
    app: "suite",
    secret: SECRETS.suite,
    fetchImpl,
    now: () => Number(env.NOW_UNIX),
  };
  const price = (json) => ({
    tool: json.quote.tool,
    estimated_cost: json.quote.estimated_cost,
    currency: json.quote.currency,
    scheme: json.quote.scheme,
  });
  const restQuote = await callGateway(env, { method: "POST", path: "/gw/v1/tools/browser.search/quote", body: {} });
  const clientQuote = await client.quote("browser.search");
  const cliQuote = await cliMain(["quote", "--tool", "browser.search"], cliDeps);
  const mcpQuote = await callGateway(env, {
    method: "POST",
    path: "/gw/mcp",
    body: { jsonrpc: "2.0", id: "q", method: "tools/call", params: { name: "quote_tool", arguments: { tool_id: "browser.search" } } },
  });
  const mcpPrice = price(mcpQuote.json.result.content[0].json);
  assert.deepEqual(price(clientQuote.json), price(restQuote.json));
  assert.deepEqual(price(cliQuote.json), price(restQuote.json));
  assert.deepEqual(mcpPrice, price(restQuote.json));
  assert.equal(clientQuote.contract_version, GATEWAY_CONTRACT.version);
  assert.equal(mcpQuote.json.result.mcp_version, GATEWAY_CONTRACT.mcp_version);

  const runBody = {
    input: { query: "keywords" },
    idempotency_key: "surface-1",
    caller: { tenant_id: "ten_1", actor_id: "agent_suite_1" },
  };
  const restRun = await callGateway(env, { method: "POST", path: "/gw/v1/tools/policy.paid.unpriced/run", body: runBody });
  const mcpRun = await callGateway(env, {
    method: "POST",
    path: "/gw/mcp",
    body: {
      jsonrpc: "2.0",
      id: "r",
      method: "tools/call",
      params: { name: "run_tool", arguments: { tool_id: "policy.paid.unpriced", ...runBody } },
    },
  });
  const cliRun = await cliMain([
    "run",
    "--tool", "policy.paid.unpriced",
    "--idempotency-key", "surface-1",
    "--input", JSON.stringify({ query: "keywords" }),
    "--caller", JSON.stringify({ tenant_id: "ten_1", actor_id: "agent_suite_1" }),
  ], cliDeps);
  const mcpBody = mcpRun.json.result.content[0].json;
  assert.equal(restRun.json.approval_link, approvalLink(restRun.json.approval.id));
  assert.equal(mcpBody.approval_link, restRun.json.approval_link);
  assert.equal(cliRun.json.approval_link, restRun.json.approval_link);

  const decided = await callGateway(env, {
    method: "POST",
    path: restRun.json.approval_link,
    body: { decision: "approve", decided_by_user_id: "user_owner" },
  });
  assert.equal((await verifyReceipt(decided.json.receipt, SECRETS.signing)).ok, true);
  const mcpAgain = await callGateway(env, {
    method: "POST",
    path: "/gw/mcp",
    body: {
      jsonrpc: "2.0",
      id: "r2",
      method: "tools/call",
      params: { name: "run_tool", arguments: { tool_id: "policy.paid.unpriced", ...runBody } },
    },
  });
  const clientAgain = await client.run("policy.paid.unpriced", runBody);
  assert.equal(mcpAgain.json.result.content[0].json.receipt.id, decided.json.receipt.id);
  assert.equal(clientAgain.json.receipt.id, decided.json.receipt.id);
});

test("an unknown provider interface version does not call a provider", async () => {
  const env = createEnv({ LUMINARA_PROVIDER_INTERFACE_VERSION: "v2" });
  let fetched = 0;
  env.FETCH = async () => {
    fetched += 1;
    throw new Error("network disabled");
  };
  const result = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.search/run",
    body: {
      input: { query: "offline" },
      idempotency_key: "iface-1",
      caller: { tenant_id: "ten_1", actor_id: "agent_suite_1" },
    },
  });
  assert.equal(result.status, 502);
  assert.equal(fetched, 0);
});

test("the skill and llms file point at contract v1", () => {
  const skill = fs.readFileSync(path.join(ROOT, "gateway/skill/SKILL.md"), "utf8");
  const llms = fs.readFileSync(path.join(ROOT, "gateway/llms.txt"), "utf8");
  const wrangler = fs.readFileSync(path.join(ROOT, "gateway/wrangler.jsonc"), "utf8");
  for (const text of [skill, llms]) {
    assert.equal(text.includes(GATEWAY_CONTRACT.version), true);
    assert.equal(text.includes("approval"), true);
    assert.equal(text.includes("receipt"), true);
    assert.equal(containsPersonalData(text), false);
    assert.equal(text.includes("\u2014"), false);
    assert.equal(text.includes("\u2013"), false);
  }
  assert.equal(wrangler.includes('"LUMINARA_GATEWAY_ENABLED": "1"'), true);
  assert.equal(wrangler.includes('"LUMINARA_PROVIDER_INTERFACE_VERSION": "v1"'), true);
});
