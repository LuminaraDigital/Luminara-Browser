import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { approvalRequired, loadCatalog } from "../src/index.js";
import { SECRETS, callGateway, createEnv, sha256File } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("migrations create catalog, run, and receipt tables", async () => {
  const env = createEnv();
  const names = (await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all()).results.map((row) => row.name);
  assert.ok(names.includes("catalog_cache"));
  assert.ok(names.includes("runs"));
  assert.ok(names.includes("receipts"));
  assert.ok(names.includes("approvals"));
  assert.ok(names.includes("holds"));
  assert.ok(names.includes("usage_ledger"));
  assert.ok(names.includes("approval_decisions"));
});

test("approval receipt contract is the shared v1 file", () => {
  assert.equal(
    sha256File("docs/contracts/approval-receipt.v1.json"),
    "f72fcd970a9c3d7f9fc456d399297dc8c5f91a5ce2b548db66df3d2acc40f390",
  );
});

test("catalog leads with Browser search, contents, and crawl and keeps pricing honest", () => {
  const catalog = loadCatalog();
  assert.deepEqual(catalog.tools.slice(0, 3).map((tool) => tool.id), [
    "browser.search",
    "browser.contents",
    "browser.crawl",
  ]);
  for (const tool of catalog.tools) {
    assert.equal(typeof tool.price.verified, "boolean");
    assert.ok(tool.price.amount === null || (typeof tool.price.amount === "number" && tool.price.amount >= 0));
    if (tool.price.verified) assert.equal(typeof tool.price.amount, "number");
    assert.equal(tool.price.currency, "USD");
    assert.ok(["fine", "risky", "not_allowed"].includes(tool.compliance_tag));
    assert.ok(tool.docs_url.startsWith("https://"));
  }
  const byJob = new Map();
  for (const tool of catalog.tools) {
    if (!byJob.has(tool.job)) byJob.set(tool.job, []);
    byJob.get(tool.job).push(tool);
  }
  for (const job of ["web.search", "web.contents", "web.crawl", "web.extract", "web.similar", "keyword.ideas", "domain.overview", "organic.results", "backlinks", "search.console", "ai.answers"]) {
    assert.ok((byJob.get(job) || []).some((tool) => tool.allowlisted && tool.compliance_tag === "fine"), `missing allowlisted tool for ${job}`);
  }
});

test("spend threshold defaults to refusing anything above zero", () => {
  const env = { LUMINARA_SPEND_THRESHOLD_AMOUNT: "0" };
  assert.equal(approvalRequired({ cost_class: "free", price: { amount: 0 } }, env), false);
  assert.equal(approvalRequired({ cost_class: "free", price: { amount: 0.01 } }, env), true);
  assert.equal(approvalRequired({ cost_class: "paid", price: { amount: null } }, env), true);
  assert.equal(approvalRequired({ cost_class: "unknown", price: { amount: 0 } }, env), true);
  assert.equal(approvalRequired({ cost_class: "free", price: { amount: null } }, {}), true);
});

test("find_tools hides not_allowed and risky tools that have no reviewer note", async () => {
  const env = createEnv();
  const listed = await callGateway(env, { path: "/gw/v1/tools" });
  assert.equal(listed.status, 200);
  const ids = listed.json.tools.map((tool) => tool.id);
  for (const requiredId of [
    "browser.search",
    "browser.contents",
    "browser.crawl",
    "browser.extract",
    "browser.find_similar",
    "dataforseo.keyword_ideas",
    "dataforseo.domain_overview",
    "dataforseo.serp_organic",
    "dataforseo.backlinks_overview",
    "gsc.search_analytics",
    "cloudflare.ai_answers",
    "groq.ai_answers",
    "nvidia.ai_answers",
    "policy.paid.unpriced",
  ]) {
    assert.ok(ids.includes(requiredId), `expected ${requiredId} to be listed`);
  }
  assert.equal(listed.text.includes("policy.proxy_bypass"), false);
  assert.equal(listed.text.includes("policy.risky.unchecked"), false);
  assert.equal(listed.text.includes("not_allowed"), false);
  for (const tool of listed.json.tools) {
    assert.ok(tool.price);
    assert.ok(tool.compliance_tag === "fine" || tool.compliance_tag === "risky");
    assert.equal(typeof tool.why, "string");
  }
  const search = listed.json.tools.find((tool) => tool.id === "browser.search");
  assert.equal(search.job, "web.search");
  assert.equal(search.cost_class, "free");
  assert.equal(search.price.amount, 0);
  assert.equal(search.price.verified, false);
  assert.equal(search.compliance_tag, "fine");
  assert.equal(search.approval_required, false);

  const cached = await env.DB.prepare(
    "SELECT tool_id, compliance_tag FROM catalog_cache ORDER BY tool_id",
  ).all();
  const cachedIds = cached.results.map((row) => row.tool_id);
  assert.ok(cachedIds.includes("policy.proxy_bypass"));
  assert.ok(cached.results.some((row) => row.compliance_tag === "not_allowed"));
});

test("each app can list tools, and a job query returns that job only", async () => {
  const secrets = { suite: SECRETS.suite, lsi: SECRETS.lsi, browser: SECRETS.browser };
  for (const app of ["suite", "lsi", "browser"]) {
    const env = createEnv();
    const listed = await callGateway(env, { path: "/gw/v1/tools?job=web.search", app, secret: secrets[app] });
    assert.equal(listed.status, 200, app);
    assert.deepEqual(listed.json.tools.map((tool) => tool.id), ["browser.search"]);
    assert.equal(listed.json.tools[0].compliance_tag, "fine");
    assert.equal(listed.json.tools[0].price.amount, 0);
  }
});

test("describe_tool returns a visible tool and never a hidden one", async () => {
  const env = createEnv();
  const described = await callGateway(env, { path: "/gw/v1/tools/browser.contents" });
  assert.equal(described.status, 200);
  assert.equal(described.json.tool.id, "browser.contents");
  assert.equal(described.json.tool.inputs_schema.properties.urls.maxItems, 10);
  assert.equal(described.json.tool.compliance_tag, "fine");
  assert.equal(described.json.tool.price.verified, false);
  assert.equal(described.json.tool.upstream, undefined);
  assert.ok(described.json.tool.docs_url.startsWith("https://"));
  assert.ok(described.json.tool.reviewer_note.length > 0);

  for (const id of ["policy.proxy_bypass", "policy.risky.unchecked", "missing.tool"]) {
    const hidden = await callGateway(env, { path: `/gw/v1/tools/${id}` });
    assert.equal(hidden.status, 404, id);
    assert.equal(hidden.text.includes(id), false, id);
    assert.equal(hidden.text.includes("not_allowed"), false);
  }

  const risky = await callGateway(env, { path: "/gw/v1/tools/policy.paid.unpriced" });
  assert.equal(risky.status, 200);
  assert.equal(risky.json.tool.compliance_tag, "risky");
  assert.ok(risky.json.tool.reviewer_note.length > 0);
  assert.equal(risky.json.tool.price.amount, null);
});

test("wrangler config defines staging and production gateway workers with real D1 bindings", () => {
  const text = fs.readFileSync(path.join(ROOT, "gateway", "wrangler.jsonc"), "utf8");
  assert.equal(text.includes("luminara-gateway-staging"), true);
  assert.equal(text.includes("luminara-gateway"), true);
  assert.equal(text.includes('"binding": "DB"'), true);
});
