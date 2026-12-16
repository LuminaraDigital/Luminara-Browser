import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import { canonicalJson } from "../src/canonical.js";
import { verifyQuote } from "../src/index.js";
import { NOW, SECRETS, callGateway, createEnv } from "./helpers.mjs";

function independentMac(secret, unsigned, unix) {
  const body = canonicalJson(unsigned);
  return createHmac("sha256", secret).update(`${unix}.${body}`).digest("hex");
}

test("a quote is free, signed with scheme v1, and expires", async () => {
  const env = createEnv({ LUMINARA_QUOTE_TTL_SECONDS: "60" });
  const calls = [];
  env.FETCH = async () => {
    calls.push("network");
    throw new Error("network disabled");
  };
  const quoted = await callGateway(env, { method: "POST", path: "/gw/v1/tools/browser.search/quote", body: {} });
  assert.equal(quoted.status, 200);
  assert.equal(calls.length, 0);
  const quote = quoted.json.quote;
  assert.match(quote.id, /^qt_[0-9a-f]{32}$/);
  assert.equal(quote.tool, "browser.search");
  assert.equal(quote.estimated_cost.amount, 0);
  assert.equal(quote.estimated_cost.currency, "USD");
  assert.equal(quote.estimated_cost.verified, false);
  assert.equal(quote.currency, "USD");
  assert.equal(quote.scheme, "v1");
  assert.equal(quote.approval_required, false);
  assert.equal(quote.expires_at, new Date((NOW + 60) * 1000).toISOString());
  assert.match(quote.signature, /^t=1700000000,v1=[0-9a-f]{64}$/);

  const unsigned = { ...quote };
  delete unsigned.signature;
  const expected = independentMac(SECRETS.signing, unsigned, NOW);
  assert.equal(quote.signature, `t=${NOW},v1=${expected}`);

  assert.equal((await verifyQuote(quote, SECRETS.signing, NOW)).ok, true);
  assert.equal((await verifyQuote(quote, SECRETS.signing, NOW + 59)).ok, true);
  assert.equal((await verifyQuote(quote, SECRETS.signing, NOW + 60)).reason, "expired");

  const tampered = { ...quote, estimated_cost: { ...quote.estimated_cost, amount: 5 } };
  assert.equal((await verifyQuote(tampered, SECRETS.signing, NOW)).ok, false);
});

test("a paid quote shows an unverified null amount and asks for approval", async () => {
  const env = createEnv();
  const quoted = await callGateway(env, { method: "POST", path: "/gw/v1/tools/policy.paid.unpriced/quote", body: {} });
  assert.equal(quoted.status, 200);
  assert.equal(quoted.json.quote.estimated_cost.amount, null);
  assert.equal(quoted.json.quote.estimated_cost.verified, false);
  assert.equal(quoted.json.quote.approval_required, true);
  assert.equal((await verifyQuote(quoted.json.quote, SECRETS.signing, NOW)).ok, true);
});

test("quotes for hidden tools do not exist", async () => {
  const env = createEnv();
  for (const id of ["policy.proxy_bypass", "policy.risky.unchecked"]) {
    const quoted = await callGateway(env, { method: "POST", path: `/gw/v1/tools/${id}/quote`, body: {} });
    assert.equal(quoted.status, 404, id);
    assert.equal(quoted.text.includes(id), false);
    assert.equal(quoted.text.includes("not_allowed"), false);
  }
});
