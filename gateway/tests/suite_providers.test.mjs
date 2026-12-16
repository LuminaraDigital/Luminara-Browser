import test from "node:test";
import assert from "node:assert/strict";

import { verifyReceipt } from "../src/index.js";
import { SECRETS, callGateway, captureLogs, createEnv } from "./helpers.mjs";

function runBody(input, key, tenant = "ten_suite_1") {
  return {
    input,
    idempotency_key: key,
    caller: { tenant_id: tenant, actor_id: "agent_suite_seo" },
  };
}

test("browser.crawl, browser.extract, and browser.find_similar are allowlisted and call Browser /v1", async () => {
  const env = createEnv();
  const seen = [];
  env.FETCH = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    if (url.endsWith("/v1/crawl")) {
      return new Response(JSON.stringify({
        id: "crawl_1",
        status: "completed",
        results: [{ url: "https://example.com/start", title: "Start", text: "Seed body" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/v1/extract")) {
      return new Response(JSON.stringify({
        results: [{ url: "https://example.com/p", data: { price: "$10" }, missing: [] }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      results: [{ url: "https://similar.example/a", title: "Similar", text: "Match" }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const crawl = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.crawl/run",
    body: runBody({ url: "https://example.com/start", limit: 3 }, "crawl-ok-1"),
  });
  assert.equal(crawl.status, 200);
  assert.equal(crawl.json.receipt.outcome, "done");
  assert.equal((await verifyReceipt(crawl.json.receipt, SECRETS.signing)).ok, true);

  const extract = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.extract/run",
    body: runBody({ urls: ["https://example.com/p"], schema: { type: "object", properties: { price: { type: "string" } } } }, "extract-ok-1"),
  });
  assert.equal(extract.status, 200);
  assert.equal(extract.json.result.results[0].data.price, "$10");

  const similar = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.find_similar/run",
    body: runBody({ url: "https://example.com/p", numResults: 3 }, "similar-ok-1"),
  });
  assert.equal(similar.status, 200);
  assert.deepEqual(
    seen.map((c) => new URL(c.url).pathname),
    ["/v1/crawl", "/v1/extract", "/v1/findSimilar"],
  );
});

test("Suite SEO jobs require human approval, call DataForSEO after approval, and settle actual cost", async () => {
  const env = createEnv({
    DATAFORSEO_LOGIN: "dfs-test-login-0123456789",
    DATAFORSEO_PASSWORD: "dfs-test-password-0123456789",
    LUMINARA_CAP_PER_CALL_AMOUNT: "1.00",
    LUMINARA_CAP_DAILY_AMOUNT: "5.00",
    LUMINARA_CAP_MONTHLY_AMOUNT: "20.00",
  });
  const calls = [];
  env.FETCH = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      status_code: 20000,
      cost: 0.05,
      tasks: [{ status_code: 20000, result: [{ keyword: "melbourne seo", search_volume: 1200 }] }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  for (const job of ["keyword.ideas", "domain.overview", "organic.results", "backlinks", "ai.answers"]) {
    const listed = await callGateway(env, { path: `/gw/v1/tools?job=${encodeURIComponent(job)}` });
    assert.equal(listed.status, 200, job);
    assert.ok(listed.json.tools.some((t) => t.allowlisted), `job ${job} must return an allowlisted tool`);
  }

  const run = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/dataforseo.keyword_ideas/run",
    body: runBody({ seeds: ["melbourne seo"], query: "melbourne seo", domain: "luminarasuite.com" }, "dfs-kw-1"),
  });
  assert.equal(run.status, 202);
  assert.equal(calls.length, 0);
  assert.equal(run.json.approval.cost_estimate.amount, 0.09);
  assert.equal(run.json.approval.cost_estimate.verified, true);

  const agentTry = await callGateway(env, {
    method: "POST",
    path: `/gw/v1/approvals/${run.json.approval.id}/decide`,
    body: { decision: "approve", decided_by_user_id: "agent_suite" },
  });
  assert.equal(agentTry.status, 403);
  assert.equal(calls.length, 0);

  const humanOk = await callGateway(env, {
    method: "POST",
    path: `/gw/v1/approvals/${run.json.approval.id}/decide`,
    body: { decision: "approve", decided_by_user_id: "user_tunji" },
  });
  assert.equal(humanOk.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.dataforseo.com/v3/keywords_data/google_ads/keywords_for_keywords/live");
  assert.equal(humanOk.json.receipt.outcome, "done");
  assert.equal((await verifyReceipt(humanOk.json.receipt, SECRETS.signing)).ok, true);
  assert.equal(humanOk.text.includes("dfs-test-password-0123456789"), false);

  const usage = await callGateway(env, { path: "/gw/v1/usage?tenant_id=ten_suite_1" });
  assert.equal(usage.status, 200);
  assert.equal(usage.json.reported_today, 0.05);
});

test("ai.answers runs Workers AI @cf/qwen/qwen3.8-27b primary and falls back to Groq then NVIDIA", async () => {
  const env = createEnv({
    GROQ_API_KEY: "groq-test-secret-0123456789",
    NVIDIA_API_KEY: "nvapi-test-secret-0123456789",
    LUMINARA_CAP_PER_CALL_AMOUNT: "1.00",
    LUMINARA_CAP_DAILY_AMOUNT: "5.00",
    LUMINARA_CAP_MONTHLY_AMOUNT: "20.00",
  });
  const visited = [];
  env.AI = {
    async run(model) {
      visited.push(`cf:${model}`);
      throw new Error("workers ai transient outage");
    },
  };
  env.FETCH = async (url) => {
    visited.push(url);
    if (url.includes("api.groq.com")) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: "Luminara Suite is a verified AI visibility platform." } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("unexpected", { status: 500 });
  };

  const pending = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/cloudflare.ai_answers/run",
    body: runBody({ queries: ["best AEO tool"], query: "best AEO tool", brand: "Luminara Suite" }, "ai-vis-1"),
  });
  assert.equal(pending.status, 202);
  const approved = await callGateway(env, {
    method: "POST",
    path: `/gw/v1/approvals/${pending.json.approval.id}/decide`,
    body: { decision: "approve", decided_by_user_id: "user_tunji" },
  });
  assert.equal(approved.status, 200);
  assert.deepEqual(visited, [
    "cf:@cf/qwen/qwen3.8-27b",
    "https://api.groq.com/openai/v1/chat/completions",
  ]);
  assert.equal(approved.json.result.provider, "groq");
  assert.equal(approved.json.result.suite_measurement.measurementStatus, "measured");
  assert.equal(approved.json.result.suite_measurement.brandMentioned, true);
  assert.equal((await verifyReceipt(approved.json.receipt, SECRETS.signing)).ok, true);
});

test("gsc.search_analytics uses tenant OAuth token only and never leaks or persists it", async () => {
  const env = createEnv();
  const tenantToken = "ya29.tenant-oauth-token-must-never-persist-0123456789";
  const seenAuth = [];
  env.FETCH = async (url, init) => {
    seenAuth.push({ url, auth: init.headers.authorization });
    return new Response(JSON.stringify({
      rows: [{ keys: ["luminara browser"], clicks: 42, impressions: 300, echo: tenantToken }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const { value, lines } = await captureLogs(() => callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/gsc.search_analytics/run",
    body: runBody({
      site_url: "https://luminarasuite.com/",
      start_date: "2026-12-01",
      end_date: "2026-12-15",
      oauth_access_token: tenantToken,
    }, "gsc-run-1"),
  }));
  assert.equal(value.status, 200);
  assert.equal(seenAuth.length, 1);
  assert.equal(seenAuth[0].auth, `Bearer ${tenantToken}`);
  assert.equal(value.text.includes(tenantToken), false);
  assert.equal(lines.join("\n").includes(tenantToken), false);

  const runs = await env.DB.prepare("SELECT result_json, response_json FROM runs").all();
  const cache = await env.DB.prepare("SELECT body_json FROM response_cache").all();
  assert.equal(cache.results.length, 0);
  const dump = JSON.stringify(runs.results);
  assert.equal(dump.includes(tenantToken), false);
  assert.equal((await verifyReceipt(value.json.receipt, SECRETS.signing)).ok, true);
});

test("gsc.search_analytics fails closed with 401 when tenant OAuth is missing and does not trip the shared circuit breaker", async () => {
  const env = createEnv();
  let upstreamCalls = 0;
  env.FETCH = async () => {
    upstreamCalls += 1;
    return new Response(JSON.stringify({ rows: [{ keys: ["ok"], clicks: 1 }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  for (let i = 1; i <= 4; i += 1) {
    const missing = await callGateway(env, {
      method: "POST",
      path: "/gw/v1/tools/gsc.search_analytics/run",
      body: runBody({
        site_url: "https://luminarasuite.com/",
        start_date: "2026-12-01",
        end_date: "2026-12-15",
      }, `gsc-missing-${i}`, "ten_no_auth"),
    });
    assert.equal(missing.status, 401);
    assert.equal(missing.json.error.code, "tenant_oauth_required");
    assert.equal(upstreamCalls, 0);
  }

  const valid = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/gsc.search_analytics/run",
    body: runBody({
      site_url: "https://luminarasuite.com/",
      start_date: "2026-12-01",
      end_date: "2026-12-15",
      oauth_access_token: "ya29.valid-other-tenant-oauth-token-0123456789",
    }, "gsc-valid-after-missing", "ten_with_auth"),
  });
  assert.equal(valid.status, 200);
  assert.equal(upstreamCalls, 1);
});

test("browser adapter prefers LUMINARA_BROWSER Cloudflare Service Binding over public fetch", async () => {
  const env = createEnv({ LUMINARA_BROWSER_API_BASE: "" });
  const boundCalls = [];
  env.LUMINARA_BROWSER = {
    async fetch(url, init) {
      boundCalls.push({ url, auth: init.headers.authorization });
      return new Response(JSON.stringify({
        results: [{ url: "https://example.org/sb", title: "Service Binding", text: "Direct Worker binding result" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  env.FETCH = async () => {
    throw new Error("public fetch must not be called when LUMINARA_BROWSER binding exists");
  };
  const res = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.search/run",
    body: runBody({ query: "service binding" }, "sb-run-1"),
  });
  assert.equal(res.status, 200);
  assert.equal(boundCalls.length, 1);
  assert.equal(new URL(boundCalls[0].url).pathname, "/v1/exa/search");
  assert.equal((await verifyReceipt(res.json.receipt, SECRETS.signing)).ok, true);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.match(res.headers.get("strict-transport-security") || "", /max-age=63072000/);
  assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'");
  const replay = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.search/run",
    body: runBody({ query: "service binding" }, "sb-run-1"),
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("x-content-type-options"), "nosniff");
  assert.equal(replay.headers.get("x-frame-options"), "DENY");
});
