import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(
      'export async function resolve(s,c,n){return s==="cloudflare:workers"?{shortCircuit:true,url:"data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env;}}"}:n(s,c);}'
    )
);

const { startPreview, mockPublicFetch, resolveImpl } = await import("./hosted_preview.mjs");
const { default: worker } = await import("../src/worker.js");
const { runLoad } = await import("./hosted_load.mjs");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADMIN = "test-admin-secret-not-production";

async function mint(base, label) {
  const res = await fetch(`${base}/v1/admin/keys`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ label }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

function authHeaders(key) {
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
}

test("hosted Exa-shaped routes, policy gates, tenant isolation, and real local preview", async () => {
  const preview = await startPreview();
  const { base, close } = preview;
  try {
    const alpha = await mint(base, "lsi");
    const beta = await mint(base, "suite");
    assert.match(alpha.api_key, /^lb_[0-9a-f]{16}\.[0-9a-f]{64}$/);
    assert.notEqual(alpha.tenant_id, beta.tenant_id);

    const missing = await fetch(`${base}/v1/search`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"query":"x"}' });
    assert.equal(missing.status, 401);
    const badAdmin = await fetch(`${base}/v1/admin/keys`, { method: "POST", headers: { Authorization: "Bearer no", "Content-Type": "application/json" }, body: "{}" });
    assert.equal(badAdmin.status, 401);

    const search = await fetch(`${base}/v1/exa/search`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ query: "luminara edge", type: "auto", numResults: 4, contents: { text: true, highlights: true } }),
    });
    assert.equal(search.status, 200);
    const searchBody = await search.json();
    assert.equal(searchBody.resolvedSearchType, "auto");
    assert.ok(searchBody.requestId.startsWith("req-"));
    assert.ok(searchBody.results.length >= 1);
    const first = searchBody.results[0];
    for (const field of ["id", "url", "title", "text", "highlights", "score", "citation_envelope"]) assert.ok(field in first);
    assert.equal(first.citation_envelope.signature_scheme, "LUM-SIG-V2");
    assert.match(first.citation_envelope.signature, /^lum-hmac256:/);
    const verify = await fetch(`${base}/v1/citations/verify`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ citation_envelope: first.citation_envelope }),
    });
    assert.equal((await verify.json()).valid, true);
    const tampered = { ...first.citation_envelope, trust_score: 0.01 };
    const badSig = await fetch(`${base}/v1/citations/verify`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ citation_envelope: tampered }),
    });
    assert.equal((await badSig.json()).valid, false);
    assert.equal(JSON.stringify(searchBody).includes(ADMIN), false);
    assert.equal(JSON.stringify(searchBody).includes(alpha.api_key), false);

    const contents = await fetch(`${base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ urls: ["https://public.example.org/item"] }),
    });
    assert.equal(contents.status, 200);
    const contentsBody = await contents.json();
    assert.equal(contentsBody.results[0].title, "Widget");
    assert.match(contentsBody.results[0].text, /price: 12 USD/);
    assert.equal(contentsBody.statuses[0].status, "success");

    const similar = await fetch(`${base}/v1/findSimilar`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ url: "https://public.example.org/item", numResults: 4 }),
    });
    assert.equal(similar.status, 200);
    const similarBody = await similar.json();
    assert.ok(similarBody.autopromptString);
    assert.ok(similarBody.results.every((row) => !row.url.includes("public.example.org")));

    const extracted = await fetch(`${base}/v1/extract`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({
        urls: ["https://public.example.org/item"],
        schema: { type: "object", properties: { title: { type: "string" }, price: { type: "string" } }, required: ["title", "price"] },
      }),
    });
    assert.equal(extracted.status, 200);
    const extractBody = await extracted.json();
    assert.equal(extractBody.results[0].data.title, "Widget");
    assert.equal(extractBody.results[0].data.price, "12 USD");
    assert.deepEqual(extractBody.results[0].missing, []);

    const webset = await fetch(`${base}/v1/websets`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ query: "luminara", numResults: 3 }),
    });
    assert.equal(webset.status, 200);
    const websetBody = await webset.json();
    assert.equal(websetBody.object, "webset");
    assert.ok(websetBody.items.length >= 1);
    const hidden = await fetch(`${base}/v1/websets/${websetBody.id}`, { headers: authHeaders(beta.api_key) });
    assert.equal(hidden.status, 404);
    const own = await fetch(`${base}/v1/websets/${websetBody.id}`, { headers: authHeaders(alpha.api_key) });
    assert.equal(own.status, 200);

    const crawl = await fetch(`${base}/v1/crawl`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ url: "https://crawl.example/start", limit: 3 }),
    });
    assert.equal(crawl.status, 200);
    const crawlBody = await crawl.json();
    assert.equal(crawlBody.results[0].title, "Seed");
    assert.equal(crawlBody.status, "running");
    assert.ok(crawlBody.nextCursor);
    const otherJob = await fetch(`${base}/v1/crawl/${crawlBody.id}?cursor=${encodeURIComponent(crawlBody.nextCursor)}`, { headers: authHeaders(beta.api_key) });
    assert.equal(otherJob.status, 404);
    const badCursor = await fetch(`${base}/v1/crawl/${crawlBody.id}?cursor=nope`, { headers: authHeaders(alpha.api_key) });
    assert.equal(badCursor.status, 409);
    const pageA = await fetch(`${base}/v1/crawl/${crawlBody.id}?cursor=${encodeURIComponent(crawlBody.nextCursor)}`, { headers: authHeaders(alpha.api_key) });
    assert.equal(pageA.status, 200);
    const pageABody = await pageA.json();
    assert.equal(pageABody.results[0].title, "Page A");
    const pageB = await fetch(`${base}/v1/crawl/${crawlBody.id}?cursor=${encodeURIComponent(pageABody.nextCursor)}`, { headers: authHeaders(alpha.api_key) });
    const pageBBody = await pageB.json();
    assert.equal(pageB.status, 200);
    assert.equal(pageBBody.status, "completed");
    assert.equal(pageBBody.results[0].title, "Page B");
    assert.equal(pageBBody.nextCursor, null);

    const longCrawl = await fetch(`${base}/v1/crawl`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ url: "https://crawl.example/long", limit: 1 }),
    });
    assert.equal(longCrawl.status, 200);
    const longBody = await longCrawl.json();
    assert.equal(longBody.results.length, 1);
    assert.equal(longBody.results[0].text.length, 2000);
    const { sha256Hex } = await import("../src/policy.js");
    const expectedHash = await sha256Hex(`${longBody.results[0].title}\n${longBody.results[0].text}`);
    assert.equal(longBody.results[0].citation_envelope.content_sha256, expectedHash);
    const verifyLong = await fetch(`${base}/v1/citations/verify`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ citation_envelope: longBody.results[0].citation_envelope }),
    });
    assert.equal((await verifyLong.json()).valid, true);

    const rlog = await fetch(`${base}/v1/policy/robots-log`, { headers: authHeaders(alpha.api_key) });
    assert.equal(rlog.status, 200);
    const rlogEntries = (await rlog.json()).entries;
    const pubLog = rlogEntries.find((row) => row.host === "public.example.org");
    assert.equal(pubLog.llms_txt, "present");
    const crawlLog = rlogEntries.find((row) => row.host === "crawl.example");
    assert.equal(crawlLog.llms_txt, "absent");

    const ssrfTargets = [
      "http://127.0.0.1/",
      "http://10.1.2.3/",
      "http://169.254.169.254/latest/meta-data",
      "http://192.168.1.9/",
      "http://198.18.0.1/",
      "http://localhost/admin",
      "http://[::1]/",
      "https://user:pass@public.example.org/item",
      "https://rebind.example/path",
      "https://bench.example/path",
      "https://127.1/path",
      "file:///etc/passwd",
    ];
    for (const target of ssrfTargets) {
      const res = await fetch(`${base}/v1/contents`, {
        method: "POST",
        headers: authHeaders(alpha.api_key),
        body: JSON.stringify({ urls: [target] }),
      });
      assert.equal(res.status, 403, target);
      assert.equal((await res.json()).status, "SSRF_BLOCKED");
    }
    const redirected = await fetch(`${base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ urls: ["https://public.example.org/redir"] }),
    });
    assert.equal(redirected.status, 403);

    const closed = await fetch(`${base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ urls: ["https://closed.example/page"] }),
    });
    assert.equal(closed.status, 403);
    const closedBody = await closed.json();
    assert.equal(closedBody.status, "ROBOTS_DISALLOWED");
    assert.equal(closedBody.logged, true);
    const unavailable = await fetch(`${base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ urls: ["https://down.example/page"] }),
    });
    assert.equal(unavailable.status, 403);
    assert.equal((await unavailable.json()).status, "ROBOTS_UNAVAILABLE");
    const absent = await fetch(`${base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ urls: ["https://missing.example/page"] }),
    });
    assert.equal(absent.status, 200);
    const secretPage = await fetch(`${base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ urls: ["https://split.example/secret"] }),
    });
    assert.equal(secretPage.status, 403);
    const openPage = await fetch(`${base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(alpha.api_key),
      body: JSON.stringify({ urls: ["https://split.example/open"] }),
    });
    assert.equal(openPage.status, 200);
    const logRes = await fetch(`${base}/v1/policy/robots-log`, { headers: authHeaders(alpha.api_key) });
    const logBody = await logRes.json();
    assert.equal(logBody.logged, true);
    assert.ok(logBody.entries.some((entry) => entry.host === "closed.example" && entry.decision === "disallow"));
    const betaLog = await fetch(`${base}/v1/policy/robots-log`, { headers: authHeaders(beta.api_key) });
    const betaEntries = (await betaLog.json()).entries;
    assert.equal(betaEntries.some((entry) => entry.host === "closed.example"), false);

    const mcpDenied = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(mcpDenied.status, 401);
    const init = await fetch(`${base}/mcp?profile=full`, {
      method: "POST",
      headers: { ...authHeaders(alpha.api_key), Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(init.status, 200);
    const session = init.headers.get("Mcp-Session-Id");
    assert.ok(session);
    const listed = await fetch(`${base}/mcp?profile=full`, {
      method: "POST",
      headers: { ...authHeaders(alpha.api_key), Accept: "application/json", "Mcp-Session-Id": session },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const names = (await listed.json()).result.tools.map((tool) => tool.name);
    for (const name of ["search", "contents", "findSimilar", "crawl", "extract", "websets"]) assert.ok(names.includes(name));
    const called = await fetch(`${base}/mcp?profile=adaptive`, {
      method: "POST",
      headers: { ...authHeaders(alpha.api_key), Accept: "application/json", "Mcp-Session-Id": session },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "execute_tool", arguments: { tool_name: "search", arguments: { query: "luminara", numResults: 2 } } } }),
    });
    assert.equal(called.status, 200);
    const calledBody = await called.json();
    assert.ok(calledBody.result.structuredContent.results.length >= 1);

    const report = await runHarness(base, alpha.api_key);
    assert.equal(report.ok, true);
    assert.equal(report.checks.ssrf.status, 403);
    assert.equal(report.checks.mcp.status, 200);
    const refused = await runHarness("https://browser.luminarasuite.com", "lb_unused");
    assert.equal(refused.ok, false);
    assert.match(refused.error, /production/);

    const load = await runLoad({
      n: 12,
      requestFn: (i) =>
        fetch(`${base}/v1/search`, {
          method: "POST",
          headers: authHeaders(alpha.api_key),
          body: JSON.stringify({ query: `load sample ${i}`, numResults: 2, type: "keyword" }),
        }),
    });
    assert.equal(load.samples, 12);
    assert.ok(load.statuses.every((status) => status === 200));
    assert.equal(typeof load.p50_ms, "number");
    assert.equal(typeof load.p95_ms, "number");
    assert.match(load.note, /No latency target/);
    console.log(`HOSTED_LOAD_MEASUREMENT ${JSON.stringify({ samples: load.samples, p50_ms: load.p50_ms, p95_ms: load.p95_ms, min_ms: load.min_ms, max_ms: load.max_ms })}`);
  } finally {
    await close();
  }
});

test("per-host rate limit, crawl-delay, and tenant quota return 429", async () => {
  const limited = await startPreview({ HOSTED_HOST_RATE_MAX: "1", HOSTED_QUOTA_LIMIT: "100" });
  try {
    const key = (await mint(limited.base, "rate")).api_key;
    const first = await fetch(`${limited.base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(key),
      body: JSON.stringify({ urls: ["https://rate.example/one"] }),
    });
    assert.equal(first.status, 200);
    const second = await fetch(`${limited.base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(key),
      body: JSON.stringify({ urls: ["https://rate.example/two"] }),
    });
    assert.equal(second.status, 429);
    assert.equal((await second.json()).status, "HOST_RATE_LIMITED");
  } finally {
    await limited.close();
  }

  const delayedPreview = await startPreview({ HOSTED_HOST_RATE_MAX: "30" });
  try {
    const delayKey = (await mint(delayedPreview.base, "delay")).api_key;
    const delayed = await fetch(`${delayedPreview.base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(delayKey),
      body: JSON.stringify({ urls: ["https://delay.example/a"] }),
    });
    assert.equal(delayed.status, 200);
    const delayedAgain = await fetch(`${delayedPreview.base}/v1/contents`, {
      method: "POST",
      headers: authHeaders(delayKey),
      body: JSON.stringify({ urls: ["https://delay.example/b"] }),
    });
    assert.equal(delayedAgain.status, 429);
    assert.equal((await delayedAgain.json()).status, "ROBOTS_CRAWL_DELAY");
  } finally {
    await delayedPreview.close();
  }

  const quota = await startPreview({ HOSTED_QUOTA_LIMIT: "2", HOSTED_HOST_RATE_MAX: "30" });
  try {
    const key = (await mint(quota.base, "quota")).api_key;
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${quota.base}/v1/search`, {
        method: "POST",
        headers: authHeaders(key),
        body: JSON.stringify({ query: `quota ${i}` }),
      });
      assert.equal(res.status, 200);
    }
    const blocked = await fetch(`${quota.base}/v1/search`, {
      method: "POST",
      headers: authHeaders(key),
      body: JSON.stringify({ query: "quota overflow" }),
    });
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).status, "QUOTA_EXCEEDED");
  } finally {
    await quota.close();
  }
});

test("direct worker fetch rejects a missing citation secret", async () => {
  const env = {
    LUMINARA_ADMIN_SECRET: ADMIN,
    HOSTED_QUOTA_LIMIT: "10",
  };
  const res = await worker.fetch(new Request("https://preview.example/v1/search", { method: "POST", body: '{"query":"x"}' }), env, {}, { fetchImpl: mockPublicFetch, resolveImpl });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).status, "CITATION_UNCONFIGURED");
});

function runHarness(base, key) {
  const pyBin = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
  return new Promise((resolve) => {
    const child = spawn(pyBin, [path.join(ROOT, "integrations/lsi_suite_harness/harness.py")], {
      env: {
        ...process.env,
        LUMINARA_API_BASE: base,
        LUMINARA_API_KEY: key,
        LUMINARA_CONTENTS_URL: "https://public.example.org/item",
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (buf) => {
      out += buf;
    });
    child.stderr.on("data", (buf) => {
      err += buf;
    });
    child.on("close", (code) => {
      if (!out.trim()) {
        resolve({ ok: false, error: err || `exit ${code}` });
        return;
      }
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve({ ok: false, error: out || err });
      }
    });
  });
}

test("Pi uses only submitted text, fails over once and enforces a shared daily budget", async () => {
  const { base, env, close } = await startPreview({ GROQ_API_KEY: "groq-test", NVIDIA_API_KEY: "nim-test" });
  try {
    const calls = [];
    const send = (message, origin = base, ip = "192.0.2.1", client = "") => worker.fetch(
      new Request(base + "/api/pi", {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "CF-Connecting-IP": ip, "X-Luminara-Client": client },
        body: JSON.stringify({ message, history: "private" }),
      }), env, {}, {
        fetchImpl: async (url, init) => {
          calls.push([new URL(url).host, init.headers.Authorization, init.body, init.redirect]);
          if (url.includes("groq")) return new Response("groq-test", { status: 429 });
          const content = JSON.stringify({ answer: "Done", searches: [null, "one", "two", "three", "four"], extra: "secret" });
          return Response.json({ choices: [{ message: { content } }] });
        },
      });
    assert.equal((await send("hello", "https://other.test")).status, 403);
    const extension = "chrome-extension://" + "a".repeat(32);
    assert.equal((await send("hello", extension)).status, 403);
    assert.equal((await send(" ")).status, 400);
    assert.equal((await send("x".repeat(4001))).status, 400);
    assert.equal(calls.length, 0);
    const response = await send("hello", extension, "192.0.2.1", "newtab");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { provider: "NVIDIA NIM", answer: "Done", searches: ["one", "two", "three"] });
    assert.deepEqual(calls.map(row => row.slice(0, 2)), [
      ["api.groq.com", "Bearer groq-test"], ["integrate.api.nvidia.com", "Bearer nim-test"],
    ]);
    for (const [, , body, redirect] of calls) {
      assert.doesNotMatch(body, /"private"|groq-test|nim-test/);
      assert.equal(redirect, "manual");
    }
    delete env.NVIDIA_API_KEY;
    const failure = await send("hello");
    assert.equal(failure.status, 502);
    assert.doesNotMatch(await failure.text(), /groq-test/);
    for (let i = 2; i < 10; i++) await send("hello");
    assert.equal((await send("hello")).status, 429);
    assert.equal(calls.length, 11);
    for (let i = 0; i < 90; i++) await send("hello", base, "198.51.100." + i);
    assert.equal((await send("hello", base, "203.0.113.1")).status, 429);
    delete env.GROQ_API_KEY;
    assert.equal((await send("hello")).status, 503);
  } finally {
    await close();
  }
});

test("desktop Pi rotates primary providers, keeps web defaults and recovers from NIM outage", async () => {
  const { base, env, close } = await startPreview({ GROQ_API_KEY: "groq-test", NVIDIA_API_KEY: "nim-test" });
  const calls = [];
  const ask = async (desktop, failNim = false) => {
    const origin = desktop ? "chrome-extension://" + "a".repeat(32) : base;
    const res = await worker.fetch(new Request(base + "/api/pi", {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Luminara-Client": "newtab" },
      body: JSON.stringify({ message: "test" }),
    }), env, {}, {
      fetchImpl: async url => {
        const nim = new URL(url).hostname === "integrate.api.nvidia.com";
        calls.push(nim ? "NVIDIA NIM" : "Groq");
        if (nim && failNim) return new Response(null, { status: 503 });
        return Response.json({ choices: [{ message: { content: "OK" } }] });
      },
    });
    assert.equal(res.status, 200);
    return (await res.json()).provider;
  };
  try {
    assert.equal(await ask(true), "Groq");
    assert.equal(await ask(true), "NVIDIA NIM");
    assert.equal(await ask(true), "Groq");
    assert.equal(await ask(true, true), "Groq");
    assert.deepEqual(calls, ["Groq", "NVIDIA NIM", "Groq", "NVIDIA NIM", "Groq"]);
    assert.equal(await ask(false), "Groq");
    assert.equal(await ask(false), "Groq");
  } finally {
    await close();
  }
});
