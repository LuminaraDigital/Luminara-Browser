import test from "node:test";
import assert from "node:assert/strict";

import { NOW, SECRETS, callGateway, createEnv } from "./helpers.mjs";

test("HMAC auth accepts the matching app and rejects a bad signature, skew, and app swap", async () => {
  const env = createEnv();
  const ok = await callGateway(env, { path: "/gw/v1/tools?job=web.search" });
  assert.equal(ok.status, 200);

  const wrongKey = await callGateway(env, {
    path: "/gw/v1/tools",
    app: "suite",
    secret: SECRETS.lsi,
  });
  assert.equal(wrongKey.status, 401);

  const missing = await callGateway(env, { path: "/gw/v1/tools", secret: "" });
  assert.equal(missing.status, 401);

  const stale = await callGateway(env, { path: "/gw/v1/tools", unix: NOW - 301 });
  assert.equal(stale.status, 401);

  const edge = await callGateway(env, { path: "/gw/v1/tools", unix: NOW - 300 });
  assert.equal(edge.status, 200);

  const swapped = await callGateway(env, {
    path: "/gw/v1/tools",
    app: "lsi",
    secret: SECRETS.suite,
  });
  assert.equal(swapped.status, 401);

  const lsi = await callGateway(env, { path: "/gw/v1/tools", app: "lsi", secret: SECRETS.lsi });
  assert.equal(lsi.status, 200);

  const mismatch = await callGateway(env, { path: "/gw/v1/tools?app=lsi", app: "suite" });
  assert.equal(mismatch.status, 403);
});

test("a changed body fails HMAC auth", async () => {
  const env = createEnv();
  const signed = JSON.stringify({});
  const { createHmac } = await import("node:crypto");
  const mac = createHmac("sha256", SECRETS.suite).update(`${NOW}.${signed}`).digest("hex");
  const { default: worker } = await import("../src/index.js");
  const res = await worker.fetch(new Request("https://gateway.test/gw/v1/tools/browser.search/quote", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-luminara-app": "suite",
      "x-luminara-signature": `t=${NOW},v1=${mac}`,
    },
    body: JSON.stringify({ tampered: true }),
  }), env);
  assert.equal(res.status, 401);
});

test("the gateway stays off until the staging flag is enabled", async () => {
  const env = createEnv({ LUMINARA_GATEWAY_ENABLED: "0" });
  const listed = await callGateway(env, { path: "/gw/v1/tools" });
  assert.equal(listed.status, 403);
  assert.equal(listed.json.error.code, "gateway_disabled");
});
