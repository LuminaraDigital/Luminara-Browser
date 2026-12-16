import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import { canonicalJson } from "../src/canonical.js";
import { verifyReceipt } from "../src/index.js";
import { NOW, SECRETS, callGateway, captureLogs, createEnv } from "./helpers.mjs";

function runBody(input, key = "run-1") {
  return {
    input,
    idempotency_key: key,
    caller: { tenant_id: "ten_1", actor_id: "agent_suite_1" },
  };
}

function browserOk(env, calls) {
  env.FETCH = async (url, init) => {
    calls.push({ url, authorization: init.headers.authorization });
    return new Response(JSON.stringify({
      results: [{
        url: "https://example.com/a",
        title: "Example",
        text: `quoted page ${env.LUMINARA_GATEWAY_BROWSER_SERVICE_KEY}`,
      }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

test("a free browser search runs once, replays the same run, and signs a receipt", async () => {
  const env = createEnv();
  const calls = [];
  browserOk(env, calls);
  const first = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.search/run",
    body: runBody({ query: "luminara" }),
  });
  assert.equal(first.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://browser.test.invalid/v1/exa/search");
  assert.ok(calls[0].authorization === `Bearer ${SECRETS.browserService}`, "provider authorization did not match the service key");
  assert.equal(first.json.run.tool_id, "browser.search");
  assert.equal(first.json.run.status, "done");
  assert.equal(first.json.receipt.outcome, "done");
  assert.equal(first.json.receipt.action_kind, "other");
  assert.equal(first.json.receipt.app, "suite");
  assert.match(first.json.receipt.id, /^rcpt_[0-9a-f]{32}$/);
  assert.match(first.json.receipt.request_id, /^apr_[0-9a-f]{32}$/);
  assert.match(first.json.receipt.inputs_sha256, /^[0-9a-f]{64}$/);
  assert.match(first.json.receipt.evidence_sha256, /^[0-9a-f]{64}$/);
  assert.match(first.json.receipt.signature, /^t=1700000000,v1=[0-9a-f]{64}$/);
  assert.equal(first.text.includes(SECRETS.browserService), false);

  const unsigned = { ...first.json.receipt };
  delete unsigned.signature;
  const mac = createHmac("sha256", SECRETS.signing).update(`${NOW}.${canonicalJson(unsigned)}`).digest("hex");
  assert.equal(first.json.receipt.signature, `t=${NOW},v1=${mac}`);
  assert.equal((await verifyReceipt(first.json.receipt, SECRETS.signing)).ok, true);

  const altered = { ...first.json.receipt, outcome: "failed" };
  assert.equal((await verifyReceipt(altered, SECRETS.signing)).ok, false);
  const flipped = {
    ...first.json.receipt,
    signature: first.json.receipt.signature.replace(/[0-9a-f]$/, (digit) => (digit === "0" ? "1" : "0")),
  };
  assert.equal((await verifyReceipt(flipped, SECRETS.signing)).ok, false);

  const second = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.search/run",
    body: runBody({ query: "luminara" }),
  });
  assert.equal(second.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(second.json.run.id, first.json.run.id);
  assert.equal(second.json.receipt.id, first.json.receipt.id);
  assert.equal(second.json.receipt.signature, first.json.receipt.signature);

  const conflict = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.search/run",
    body: runBody({ query: "different" }),
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "idempotency_conflict");
  assert.equal(calls.length, 1);

  const fetched = await callGateway(env, { path: `/gw/v1/runs/${first.json.receipt.id}/receipt` });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.json.receipt.signature, first.json.receipt.signature);
});

test("contents calls Browser with the urls array and does not accept an 11th url", async () => {
  const env = createEnv();
  const calls = [];
  env.FETCH = async (url, init) => {
    calls.push({ url, body: init.body });
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  };
  const urls = ["https://example.com/a"];
  const ok = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.contents/run",
    body: runBody({ urls }, "contents-1"),
  });
  assert.equal(ok.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://browser.test.invalid/v1/exa/contents");
  assert.equal(calls[0].body, JSON.stringify({ urls }));
  assert.equal(ok.json.receipt.outcome, "done");

  const tooMany = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.contents/run",
    body: runBody({ urls: Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`) }, "contents-2"),
  });
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.json.error.code, "invalid_input");
  assert.equal(calls.length, 1);
});

test("an unapproved paid run returns an approval card and does not call a provider", async () => {
  const env = createEnv();
  const calls = [];
  env.FETCH = async () => {
    calls.push("called");
    throw new Error("provider must not be called");
  };
  env.TEST_PROVIDER_CALLS = calls;
  const first = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/policy.paid.unpriced/run",
    body: runBody({ query: "keywords" }, "paid-1"),
  });
  assert.equal(first.status, 202);
  assert.equal(first.json.run.status, "pending_approval");
  assert.match(first.json.approval.id, /^apr_/);
  assert.equal(first.json.approval.action_kind, "spend");
  assert.equal(first.json.approval.risk, "high");
  assert.ok(first.json.approval.evidence.length > 0);
  assert.ok(first.json.approval.expires_at);
  assert.equal(first.json.approval.cost_estimate, undefined);
  assert.equal(calls.length, 0);

  const second = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/policy.paid.unpriced/run",
    body: runBody({ query: "keywords" }, "paid-1"),
  });
  assert.equal(second.status, 202);
  assert.equal(second.json.approval.id, first.json.approval.id);
  assert.equal(calls.length, 0);
});

test("unallowlisted and hidden tools cannot run", async () => {
  const env = createEnv();
  const calls = [];
  env.FETCH = async () => {
    calls.push("called");
    throw new Error("provider must not be called");
  };
  const unallowlisted = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/policy.free.unallowlisted/run",
    body: runBody({ url: "https://example.com" }, "unallowlisted-1"),
  });
  assert.equal(unallowlisted.status, 403);
  assert.equal(unallowlisted.json.error.code, "tool_not_allowlisted");
  assert.equal(calls.length, 0);

  for (const id of ["policy.proxy_bypass", "policy.risky.unchecked"]) {
    const hidden = await callGateway(env, {
      method: "POST",
      path: `/gw/v1/tools/${id}/run`,
      body: runBody({}, `hide-${id}`),
    });
    assert.equal(hidden.status, 404, id);
    assert.equal(hidden.text.includes("not_allowed"), false);
    assert.equal(hidden.text.includes(id), false);
  }
  assert.equal(calls.length, 0);
});

test("blocked parameters and provider failures do not keep calling out", async () => {
  const env = createEnv();
  const calls = [];
  env.FETCH = async () => {
    calls.push("called");
    return new Response(JSON.stringify({ error: "upstream" }), { status: 503 });
  };
  const blocked = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.search/run",
    body: runBody({ query: "luminara", proxy: "on" }, "blocked-1"),
  });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.json.error.code, "blocked_parameter");
  assert.equal(calls.length, 0);

  const failed = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.search/run",
    body: runBody({ query: "luminara" }, "fail-1"),
  });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.receipt.outcome, "failed");
  assert.equal((await verifyReceipt(failed.json.receipt, SECRETS.signing)).ok, true);
  assert.equal(calls.length, 1);
  const replay = await callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.search/run",
    body: runBody({ query: "luminara" }, "fail-1"),
  });
  assert.equal(replay.status, 502);
  assert.equal(replay.json.receipt.id, failed.json.receipt.id);
  assert.equal(calls.length, 1);
});

test("logs and stored results do not contain secrets", async () => {
  const env = createEnv();
  const calls = [];
  browserOk(env, calls);
  const { value, lines } = await captureLogs(() => callGateway(env, {
    method: "POST",
    path: "/gw/v1/tools/browser.search/run",
    body: runBody({ query: "luminara" }, "secret-1"),
  }));
  assert.equal(value.status, 200);
  const stored = await env.DB.prepare("SELECT result_json, response_json FROM runs").all();
  const blob = [
    value.text,
    lines.join("\n"),
    ...stored.results.flatMap((row) => [row.result_json, row.response_json]),
  ].join("\n");
  for (const secret of [SECRETS.browserService, SECRETS.signing, SECRETS.suite, SECRETS.lsi, SECRETS.browser]) {
    assert.equal(blob.includes(secret), false, "a secret appeared in logs, the response, or stored rows");
  }
  assert.equal(blob.includes("Bearer "), false);
  assert.equal((await verifyReceipt(value.json.receipt, SECRETS.signing)).ok, true);
});
