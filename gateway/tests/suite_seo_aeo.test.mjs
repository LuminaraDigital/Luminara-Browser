import test from "node:test";
import assert from "node:assert/strict";

import { verifyQuote, verifyReceipt } from "../src/index.js";
import { NOW, SECRETS, callGateway, createEnv } from "./helpers.mjs";

const SUITE_JOBS = [
  ["keyword.ideas", "dataforseo.keyword_ideas"],
  ["domain.overview", "dataforseo.domain_overview"],
  ["organic.results", "dataforseo.serp_organic"],
  ["backlinks", "dataforseo.backlinks_summary"],
  ["search.analytics", "gsc.search_analytics"],
  ["ai.answers", "ai.answers.workers_qwen38"],
];

test("find_tools resolves every Suite SEO and AEO job with an allowlisted fine tool", async () => {
  const env = createEnv();
  for (const [job, expectedId] of SUITE_JOBS) {
    const res = await callGateway(env, { path: `/gw/v1/tools?job=${encodeURIComponent(job)}` });
    assert.equal(res.status, 200, job);
    const match = res.json.tools.find((tool) => tool.id === expectedId);
    assert.ok(match, `expected ${expectedId} for ${job}`);
    assert.equal(match.allowlisted, true, expectedId);
    assert.equal(match.compliance_tag, "fine", expectedId);
    const quoted = await callGateway(env, { method: "POST", path: `/gw/v1/tools/${expectedId}/quote` });
    assert.equal(quoted.status, 200, expectedId);
    const checked = await verifyQuote(quoted.json.quote, SECRETS.signing, NOW + 5);
    assert.equal(checked.ok, true, expectedId);
  }
});

test("DataForSEO paid run requires human approval, settles reported cost, and scrubs secrets", async () => {
  const dfsLogin = "dfs-secret-login-012345";
  const dfsPass = "dfs-secret-password-987654";
  const calls = [];
  const env = createEnv({
    DATAFORSEO_LOGIN: dfsLogin,
    DATAFORSEO_PASSWORD: dfsPass,
    LUMINARA_CAP_PER_CALL_AMOUNT: "1.00",
    LUMINARA_CAP_DAILY_AMOUNT: "10.00",
    LUMINARA_CAP_MONTHLY_AMOUNT: "50.00",
    FETCH: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({
        status_code: 20000,
        cost: 0.002,
        tasks: [{ status_code: 20000, result: [{ keyword: "sydney plumber", items: [{ title: "Acme Plumbing", url: "https://acme.example" }] }] }],
        echo: `${dfsLogin}:${dfsPass}`,
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  const run = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/dataforseo.serp_organic/run",
    body: {
      input: { query: "sydney plumber" },
      idempotency_key: "run_dfs_serp_1",
      caller: { tenant_id: "ten_suite", actor_id: "agent_auditor" },
    },
  });
  assert.equal(run.status, 202);
  assert.equal(calls.length, 0);
  const approvalId = run.json.approval.id;
  assert.equal(run.json.approval.cost_estimate.amount, 0.002);
  assert.equal(run.json.approval.cost_estimate.verified, true);

  const botAttempt = await callGateway(env, {
    method: "POST",
    path: `/gw/v1/approvals/${approvalId}/decide`,
    body: { decision: "approve", decided_by_user_id: "agent_auditor" },
  });
  assert.equal(botAttempt.status, 403);
  assert.equal(calls.length, 0);

  const approved = await callGateway(env, {
    method: "POST",
    path: `/gw/v1/approvals/${approvalId}/decide`,
    body: { decision: "approve", decided_by_user_id: "user_tunji_1" },
  });
  assert.equal(approved.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.dataforseo.com/v3/serp/google/organic/live/advanced");
  assert.equal(approved.text.includes(dfsLogin), false);
  assert.equal(approved.text.includes(dfsPass), false);
  const verified = await verifyReceipt(approved.json.receipt, SECRETS.signing, NOW + 5, 300);
  assert.equal(verified.ok, true);
});

test("ai.answers falls back from Workers AI to Groq when Workers AI fails and signs receipt", async () => {
  const groqKey = "groq-secret-key-do-not-leak-012345";
  const fetchCalls = [];
  const env = createEnv({
    GROQ_API_KEY: groqKey,
    LUMINARA_CAP_PER_CALL_AMOUNT: "1.00",
    LUMINARA_CAP_DAILY_AMOUNT: "10.00",
    LUMINARA_CAP_MONTHLY_AMOUNT: "50.00",
    AI: {
      async run() {
        throw new Error("workers ai transient failure");
      },
    },
    FETCH: async (url) => {
      fetchCalls.push(url);
      return new Response(JSON.stringify({
        choices: [{ message: { content: "Luminara Suite (luminarasuite.com) helps with SEO and AEO." } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  const run = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/ai.answers.workers_qwen38/run",
    body: {
      input: { queries: ["best AEO audit tool"], domain: "luminarasuite.com", brand: "Luminara Suite" },
      idempotency_key: "run_ai_ans_1",
      caller: { tenant_id: "ten_suite", actor_id: "agent_auditor" },
    },
  });
  assert.equal(run.status, 202);

  const decided = await callGateway(env, {
    method: "POST",
    path: `/gw/v1/approvals/${run.json.approval.id}/decide`,
    body: { decision: "approve", decided_by_user_id: "user_tunji_1" },
  });
  assert.equal(decided.status, 200);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0], "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(decided.json.result.suite_measurement.measurementStatus, "measured");
  assert.equal(decided.json.result.suite_measurement.engine, "groq");
  assert.equal(decided.json.result.suite_measurement.aggregateCitationRatePercent, 100);
  assert.equal(decided.text.includes(groqKey), false);
  const verified = await verifyReceipt(decided.json.receipt, SECRETS.signing, NOW + 5, 300);
  assert.equal(verified.ok, true);
});

test("Google Search Console requires tenant OAuth header and never leaks the token", async () => {
  const oauthToken = "ya29-tenant-oauth-secret-token-99999";
  const calls = [];
  const env = createEnv({
    FETCH: async (url, init) => {
      calls.push({ url, auth: init.headers.authorization });
      return new Response(JSON.stringify({
        rows: [{ keys: ["luminara suite"], clicks: 42, impressions: 500 }],
        leaked: oauthToken,
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  const noToken = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/gsc.search_analytics/run",
    body: {
      input: { site_url: "https://www.luminarasuite.com/" },
      idempotency_key: "run_gsc_no_token",
      caller: { tenant_id: "ten_suite", actor_id: "agent_auditor" },
    },
  });
  assert.equal(noToken.status, 502);
  assert.equal(calls.length, 0);

  const rawBody = JSON.stringify({
    input: { site_url: "https://www.luminarasuite.com/" },
    idempotency_key: "run_gsc_with_token",
    caller: { tenant_id: "ten_suite", actor_id: "agent_auditor" },
  });
  const { createHmac } = await import("node:crypto");
  const mac = createHmac("sha256", SECRETS.suite).update(`${NOW}.${rawBody}`).digest("hex");
  const worker = (await import("../src/index.js")).default;
  const res = await worker.fetch(new Request("https://gateway.test/gw/v1/tools/gsc.search_analytics/run", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-luminara-app": "suite",
      "x-luminara-signature": `t=${NOW},v1=${mac}`,
      "x-tenant-oauth-token": oauthToken,
    },
    body: rawBody,
  }), env);
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].auth, `Bearer ${oauthToken}`);
  assert.equal(text.includes(oauthToken), false);
});
