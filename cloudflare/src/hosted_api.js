/**
 * Hosted Search, Crawl, and Extract API.
 * Exa-shaped /v1 routes plus the same operations for MCP tool calls.
 * User URLs are SSRF-checked, robots.txt gated, host-rate-limited, and cited.
 * Search uses the official public APIs already wired in edge_search.js.
 */

import { SsrfBlockedError, edgeWebSearch } from "./edge_search.js";
import {
  CRAWLER_UA,
  assertResolvedPublic,
  clampResults,
  decisionFromRobots,
  digestEqual,
  domainList,
  extractBySchema,
  extractLinks,
  extractTitle,
  hostAllowed,
  normalizeSearchType,
  plainSnippet,
  randomHex,
  sha256Hex,
  signCitation,
  verifyCitation,
  visibleText,
} from "./policy.js";

const SEARCH_HOSTS = new Set(["en.wikipedia.org", "export.arxiv.org", "api.github.com", "api.crossref.org"]);

export const HOSTED_MCP_TOOLS = [
  { name: "search", description: "Hosted Exa-shaped public search with signed citations. Uses official Wikipedia, arXiv, GitHub, and Crossref APIs.", keywords: ["search", "exa", "web", "query", "hosted"], inputSchema: { type: "object", properties: { query: { type: "string" }, numResults: { type: "integer" }, type: { type: "string" } }, required: ["query"] } },
  { name: "contents", description: "Fetch public URLs with SSRF checks, robots.txt, per-host rate limits, and signed citations.", keywords: ["contents", "fetch", "url", "robots"], inputSchema: { type: "object", properties: { urls: { type: "array", items: { type: "string" } } }, required: ["urls"] } },
  { name: "findSimilar", description: "Find public pages similar to a URL or query, excluding the source host by default.", keywords: ["similar", "findsimilar", "related", "url"], inputSchema: { type: "object", properties: { url: { type: "string" }, query: { type: "string" }, numResults: { type: "integer" } } } },
  { name: "crawl", description: "Start a same-origin crawl job. Respects robots.txt. Continue with the returned cursor.", keywords: ["crawl", "spider", "links", "cursor"], inputSchema: { type: "object", properties: { url: { type: "string" }, limit: { type: "integer" } }, required: ["url"] } },
  { name: "extract", description: "Extract JSON fields described by a schema from public pages. Does not bypass robots.txt.", keywords: ["extract", "schema", "json", "fields"], inputSchema: { type: "object", properties: { urls: { type: "array", items: { type: "string" } }, schema: { type: "object" } }, required: ["urls", "schema"] } },
  { name: "websets", description: "Create a tenant-scoped webset from a hosted search.", keywords: ["webset", "websets", "collection", "entities"], inputSchema: { type: "object", properties: { query: { type: "string" }, numResults: { type: "integer" } }, required: ["query"] } },
];

export async function authenticateHostedBearer(token, env) {
  try {
    const checked = await verifyHostedApiKey(token, env);
    if (!checked.ok) return { errStatus: checked.status || 401 };
    return { claims: checked.claims, callerId: checked.claims.client_id };
  } catch (err) {
    return { errStatus: err?.status === 503 ? 503 : 401 };
  }
}

function json(payload, status = 200, extra = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

function fail(status, code, message, extra = {}) {
  return json({ error: message, status: code, ...extra }, status, extra.retry_after_s ? { "Retry-After": String(extra.retry_after_s) } : {});
}

function requestId() {
  return `req-${randomHex(8)}`;
}

async function readJson(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (Number.isFinite(declared) && declared > 65_536) return { error: fail(413, "BODY_TOO_LARGE", "Request body exceeds 64KB") };
  const text = await request.text();
  if (text.length > 65_536) return { error: fail(413, "BODY_TOO_LARGE", "Request body exceeds 64KB") };
  if (!text.trim()) return { body: {} };
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) return { error: fail(400, "INVALID_JSON", "Request body must be a JSON object") };
    return { body };
  } catch {
    return { error: fail(400, "INVALID_JSON", "Request body must be JSON") };
  }
}

function bearer(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return (request.headers.get("X-Api-Key") || "").trim();
}

export async function hostedDo(env, payload) {
  if (!env?.HOSTED_API || typeof env.HOSTED_API.idFromName !== "function") {
    const err = new Error("hosted_store_unavailable");
    err.status = 503;
    throw err;
  }
  const stub = env.HOSTED_API.get(env.HOSTED_API.idFromName("hosted-api"));
  const res = await stub.fetch("https://do.internal/internal/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function defaultResolve(host, fetchImpl) {
  if (SEARCH_HOSTS.has(host)) return ["93.184.216.34"];
  const fetchFn = fetchImpl || globalThis.fetch;
  const ips = [];
  for (const type of ["A", "AAAA"]) {
    const res = await fetchFn(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { Accept: "application/dns-json" },
    });
    if (!res.ok) continue;
    const data = await res.json();
    for (const ans of data.Answer || []) {
      if (ans && typeof ans.data === "string") ips.push(ans.data.replace(/\.$/, ""));
    }
  }
  return ips;
}

function resolverFor(extraOpts) {
  const fetchImpl = extraOpts.fetchImpl || globalThis.fetch;
  if (extraOpts.resolveImpl) return (host) => extraOpts.resolveImpl(host, fetchImpl);
  return (host) => defaultResolve(host, fetchImpl);
}

async function requireTenant(request, env) {
  const token = bearer(request);
  if (!token) return { error: fail(401, "UNAUTHORIZED", "API key required") };
  const checked = await hostedDo(env, { op: "verify_key", token });
  if (checked.status !== 200 || !checked.data?.ok) return { error: fail(401, "UNAUTHORIZED", "Invalid API key") };
  const metered = await hostedDo(env, { op: "meter", tenant_id: checked.data.tenant_id });
  if (metered.status === 429) {
    return { error: fail(429, "QUOTA_EXCEEDED", "Tenant quota is exhausted for this window", { quota_used: metered.data.quota_used, quota_limit: metered.data.quota_limit }) };
  }
  return { tenantId: checked.data.tenant_id, keyId: checked.data.key_id };
}

export async function verifyHostedApiKey(token, env) {
  const checked = await hostedDo(env, { op: "verify_key", token });
  if (checked.status !== 200 || !checked.data?.ok) return { ok: false, status: 401, error: "invalid_api_key" };
  return {
    ok: true,
    claims: {
      client_id: checked.data.tenant_id,
      sub: checked.data.tenant_id,
      tenant_id: checked.data.tenant_id,
      scope: "mcp:tools mcp:search mcp:read",
      auth: "api_key",
    },
  };
}

async function requireAdmin(request, env) {
  const expected = env.LUMINARA_ADMIN_SECRET || "";
  if (!expected) return fail(503, "ADMIN_UNCONFIGURED", "Admin key issuance is not configured");
  const presented = bearer(request);
  if (!presented || !(await digestEqual(presented, expected))) return fail(401, "UNAUTHORIZED", "Admin authorization failed");
  return null;
}

async function logRobots(env, tenantId, url, decision, llmsTxt = "absent") {
  const entry = {
    at: new Date().toISOString(),
    tenant_id: tenantId,
    host: decision.host,
    path: String(decision.path || "").slice(0, 120),
    decision: decision.allowed ? "allow" : "disallow",
    status: decision.status,
    crawl_delay_s: decision.crawl_delay_s || 0,
    matched_path: decision.matched_path || "",
    llms_txt: llmsTxt,
  };
  console.log(JSON.stringify({ event: "robots_decision", ...entry }));
  await hostedDo(env, { op: "robots_log_append", tenant_id: tenantId, entry });
  return entry;
}

async function readCapped(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const buf = new Uint8Array(await response.arrayBuffer());
    return new TextDecoder().decode(buf.subarray(0, maxBytes));
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    const remain = maxBytes - total;
    const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
    chunks.push(slice);
    total += slice.byteLength;
    if (value.byteLength > remain) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function fetchPublic(rawUrl, extraOpts) {
  const fetchImpl = extraOpts.fetchImpl || globalThis.fetch;
  const resolve = resolverFor(extraOpts);
  let current = await assertResolvedPublic(rawUrl, resolve);
  for (let hop = 0; hop <= 3; hop += 1) {
    const response = await fetchImpl(current, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": CRAWLER_UA, Accept: "text/html,application/json,text/plain;q=0.9,*/*;q=0.5" },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("Location");
      await response.body?.cancel?.().catch(() => {});
      if (!location) throw new SsrfBlockedError("Invalid redirect Location", rawUrl);
      current = await assertResolvedPublic(new URL(location, current).toString(), resolve);
      if (hop === 3) throw new SsrfBlockedError("Exceeded max redirects", rawUrl);
      continue;
    }
    return { response, finalUrl: current };
  }
  throw new SsrfBlockedError("Exceeded max redirects", rawUrl);
}

async function probeLlmsTxt(origin, extraOpts) {
  try {
    const fetched = await fetchPublic(`${origin}/llms.txt`, extraOpts);
    if (fetched.response.status !== 200) {
      await fetched.response.body?.cancel?.().catch(() => {});
      return fetched.response.status === 404 ? "absent" : "unavailable";
    }
    const ct = String(fetched.response.headers.get("Content-Type") || "").toLowerCase();
    const snippet = (await readCapped(fetched.response, 4096)).trimStart();
    if (!snippet || ct.includes("text/html") || /^<(?:!doctype|html)\b/i.test(snippet)) return "absent";
    return "present";
  } catch (err) {
    if (err instanceof SsrfBlockedError) return "blocked";
    return "unavailable";
  }
}

async function loadRobots(pageUrl, env, extraOpts) {
  const origin = new URL(pageUrl).origin;
  const cached = await hostedDo(env, { op: "robots_cache_get", origin });
  if (cached.data?.hit) return cached.data.record;
  let record;
  try {
    const fetched = await fetchPublic(`${origin}/robots.txt`, extraOpts);
    record = { status: fetched.response.status, body: await readCapped(fetched.response, 65_536), fetched_at: Date.now() };
  } catch (err) {
    if (err instanceof SsrfBlockedError) throw err;
    record = { status: 0, body: "", fetched_at: Date.now() };
  }
  record.llms_txt = await probeLlmsTxt(origin, extraOpts);
  if (record.status === 200 || record.status === 404 || record.status === 401 || record.status === 403) {
    await hostedDo(env, { op: "robots_cache_put", origin, record });
  }
  return record;
}

async function gateUrl(rawUrl, env, extraOpts, tenantId) {
  const resolve = resolverFor(extraOpts);
  const normalized = await assertResolvedPublic(rawUrl, resolve);
  const record = await loadRobots(normalized, env, extraOpts);
  const decision = decisionFromRobots(normalized, record);
  const entry = await logRobots(env, tenantId, normalized, decision, record.llms_txt || "absent");
  if (!decision.allowed) {
    const err = new Error(decision.status === "ROBOTS_DISALLOWED" ? "Blocked by robots.txt" : "robots.txt could not be applied");
    err.status = 403;
    err.code = decision.status;
    err.logged = true;
    err.policy = entry;
    throw err;
  }
  const limited = await hostedDo(env, { op: "host_acquire", host: new URL(normalized).hostname, crawl_delay_s: decision.crawl_delay_s || 0 });
  if (limited.status === 429) {
    const err = new Error(limited.data.status === "ROBOTS_CRAWL_DELAY" ? "robots.txt crawl-delay" : "Per-host rate limit");
    err.status = 429;
    err.code = limited.data.status || "HOST_RATE_LIMITED";
    err.retry_after_s = limited.data.retry_after_s || 1;
    throw err;
  }
  return { normalized, decision, entry };
}

async function cite(env, url, text, trust = 0.65) {
  const content_sha256 = await sha256Hex(text || url);
  return signCitation(env.LUMINARA_CITATION_SECRET, {
    url,
    content_sha256,
    trust_score: trust,
    retrieved_at: new Date().toISOString(),
  });
}

async function fetchDocument(rawUrl, env, extraOpts, tenantId) {
  const gated = await gateUrl(rawUrl, env, extraOpts, tenantId);
  const fetched = await fetchPublic(gated.normalized, extraOpts);
  const html = await readCapped(fetched.response, 102_400);
  const title = extractTitle(html);
  const text = visibleText(html);
  const citation = await cite(env, fetched.finalUrl, `${title}\n${text}`, 0.7);
  return { ...gated, finalUrl: fetched.finalUrl, httpStatus: fetched.response.status, html, title, text, citation };
}

function policyError(err) {
  if (err instanceof SsrfBlockedError || err?.code === "SSRF_BLOCKED") {
    return fail(403, "SSRF_BLOCKED", err.message || "Blocked by SSRF policy");
  }
  if (err?.status === 403) return fail(403, err.code || "ROBOTS_DISALLOWED", err.message, { logged: true, policy: err.policy });
  if (err?.status === 429) return fail(429, err.code || "HOST_RATE_LIMITED", err.message, { retry_after_s: err.retry_after_s || 1 });
  if (err?.status === 400) return fail(400, "BAD_REQUEST", err.message);
  if (err?.status === 503) return fail(503, "UNAVAILABLE", err.message);
  return null;
}

async function runSearch(body, env, extraOpts) {
  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query || query.length > 2000) return fail(400, "BAD_REQUEST", "query must be a non-empty string up to 2000 characters");
  const resolvedSearchType = normalizeSearchType(body.type || body.search_type);
  const numResults = clampResults(body.numResults ?? body.num_results, 8);
  const includeDomains = domainList(body.includeDomains ?? body.include_domains, "includeDomains");
  const excludeDomains = domainList(body.excludeDomains ?? body.exclude_domains, "excludeDomains");
  const raw = await edgeWebSearch(query, { num_results: numResults }, env, extraOpts.fetchImpl || globalThis.fetch);
  const results = [];
  for (const item of raw.results || []) {
    if (!hostAllowed(item.url, includeDomains, excludeDomains)) continue;
    const text = plainSnippet(item.snippet || item.title || "");
    results.push({
      id: item.canonical_url || item.url,
      url: item.url,
      title: item.title || "",
      text,
      highlights: text ? [text.slice(0, 320)] : [],
      score: item.score,
      publishedDate: "",
      citation_envelope: await cite(env, item.url, text, item.trust_score),
    });
    if (results.length >= numResults) break;
  }
  return json({
    requestId: requestId(),
    autopromptString: query,
    resolvedSearchType,
    results,
    costDollars: { total: 0 },
  });
}

async function runContents(body, env, extraOpts, tenantId) {
  const urls = body.urls || body.ids;
  if (!Array.isArray(urls) || urls.length === 0 || urls.length > 10) return fail(400, "BAD_REQUEST", "urls must contain 1 to 10 strings");
  const results = [];
  const statuses = [];
  let sawSsrf = false;
  for (const rawUrl of urls) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return fail(400, "BAD_REQUEST", "each url must be a string");
    try {
      const doc = await fetchDocument(rawUrl, env, extraOpts, tenantId);
      results.push({ id: rawUrl, url: doc.finalUrl, title: doc.title, text: doc.text, citation_envelope: doc.citation });
      statuses.push({ id: rawUrl, status: "success" });
    } catch (err) {
      const mapped = policyError(err);
      if (!mapped) throw err;
      if (err instanceof SsrfBlockedError) sawSsrf = true;
      statuses.push({ id: rawUrl, status: "error", error: err.code || "SSRF_BLOCKED", retry_after_s: err.retry_after_s });
    }
  }
  if (!results.length && sawSsrf) return fail(403, "SSRF_BLOCKED", "All URLs blocked by SSRF policy");
  if (!results.length && statuses.some((row) => row.error === "ROBOTS_DISALLOWED" || row.error === "ROBOTS_UNAVAILABLE" || row.error === "ROBOTS_FORBIDDEN")) {
    return fail(403, statuses.find((row) => row.error !== "success").error, "Blocked by robots policy", { logged: true });
  }
  if (!results.length && statuses.some((row) => row.error === "HOST_RATE_LIMITED" || row.error === "ROBOTS_CRAWL_DELAY")) {
    return fail(429, statuses[0].error, "Per-host rate limit", { retry_after_s: statuses[0].retry_after_s || 1 });
  }
  return json({ requestId: requestId(), results, statuses });
}

function derivedQuery(text, pageUrl) {
  const stop = new Set(["the", "and", "for", "with", "that", "this", "from", "http", "https", "www", "com", "org"]);
  const words = (String(text || "").match(/[a-z0-9]{3,}/gi) || []).map((w) => w.toLowerCase()).filter((w) => !stop.has(w));
  const unique = [...new Set(words)].slice(0, 8);
  if (unique.length) return unique.join(" ");
  const pathWords = (new URL(pageUrl).pathname.match(/[a-z0-9]{3,}/gi) || []).slice(0, 6);
  return pathWords.join(" ") || new URL(pageUrl).hostname;
}

async function runFindSimilar(body, env, extraOpts, tenantId) {
  const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
  const rawQuery = typeof body.query === "string" ? body.query.trim() : "";
  if (!rawUrl && !rawQuery) return fail(400, "BAD_REQUEST", "findSimilar requires url or query");
  let sourceUrl = "";
  let query = rawQuery;
  if (rawUrl) {
    const doc = await fetchDocument(rawUrl, env, extraOpts, tenantId);
    sourceUrl = doc.finalUrl;
    if (!query) query = derivedQuery(`${doc.title} ${doc.text}`, sourceUrl);
  }
  const exclude = domainList(body.excludeDomains ?? body.exclude_domains, "excludeDomains");
  if (sourceUrl && body.excludeSourceDomain !== false) {
    const host = new URL(sourceUrl).hostname.toLowerCase();
    if (!exclude.includes(host)) exclude.push(host);
  }
  const searched = await runSearch({ ...body, query, excludeDomains: exclude, includeDomains: body.includeDomains ?? body.include_domains }, env, extraOpts);
  const payload = await searched.json();
  if (searched.status !== 200) return json(payload, searched.status);
  const sourceCanon = sourceUrl ? sourceUrl.replace(/\/$/, "") : "";
  payload.results = (payload.results || []).filter((row) => String(row.url || "").replace(/\/$/, "") !== sourceCanon);
  payload.sourceUrl = sourceUrl;
  return json(payload);
}

async function crawlTick(job, env, extraOpts, tenantId) {
  const batch = Math.max(1, Math.min(5, Number(env.HOSTED_CRAWL_BATCH || 2)));
  const limit = job.limit;
  const produced = [];
  while (produced.length < batch && job.queue.length && job.pages.length < limit) {
    const nextUrl = job.queue.shift();
    if (job.seen.includes(nextUrl)) continue;
    job.seen.push(nextUrl);
    try {
      const doc = await fetchDocument(nextUrl, env, extraOpts, tenantId);
      const crawledText = doc.text.slice(0, 2000);
      const citation = doc.text.length > 2000
        ? await cite(env, doc.finalUrl, `${doc.title}\n${crawledText}`, 0.7)
        : doc.citation;
      const page = { url: doc.finalUrl, title: doc.title, text: crawledText, citation_envelope: citation };
      job.pages.push(page);
      produced.push(page);
      for (const link of extractLinks(doc.html, doc.finalUrl)) {
        if (!job.seen.includes(link) && !job.queue.includes(link) && job.seen.length + job.queue.length < limit) job.queue.push(link);
      }
    } catch (err) {
      if (err instanceof SsrfBlockedError || err.status === 403) {
        job.skipped.push({ url: nextUrl, status: err.code || (err instanceof SsrfBlockedError ? "SSRF_BLOCKED" : "ROBOTS_DISALLOWED") });
        continue;
      }
      throw err;
    }
  }
  job.status = job.queue.length && job.pages.length < limit ? "running" : "completed";
  job.cursor = job.status === "running" ? `c:${job.pages.length}` : null;
  return produced;
}

async function runCrawl(body, env, extraOpts, tenantId) {
  if (typeof body.url !== "string" || !body.url.trim()) return fail(400, "BAD_REQUEST", "crawl requires url");
  const limit = clampResults(body.limit ?? 5, 5);
  const job = {
    id: `crawl_${randomHex(8)}`,
    tenant_id: tenantId,
    seed: body.url.trim(),
    status: "running",
    limit,
    queue: [body.url.trim()],
    seen: [],
    pages: [],
    skipped: [],
    cursor: null,
  };
  let produced = [];
  try {
    produced = await crawlTick(job, env, extraOpts, tenantId);
  } catch (err) {
    const mapped = policyError(err);
    if (mapped) return mapped;
    throw err;
  }
  if (!job.pages.length && job.skipped.length) {
    const code = job.skipped[0].status || "ROBOTS_DISALLOWED";
    if (code === "SSRF_BLOCKED") return fail(403, "SSRF_BLOCKED", "Blocked by SSRF policy");
    return fail(403, code, "Blocked by robots policy", { logged: true });
  }
  await hostedDo(env, { op: "job_save", job });
  return json({ id: job.id, object: "crawl", status: job.status, nextCursor: job.cursor, results: produced, skipped: job.skipped });
}

async function continueCrawl(id, cursor, env, extraOpts, tenantId) {
  const loaded = await hostedDo(env, { op: "job_get", tenant_id: tenantId, id });
  if (loaded.status === 404) return fail(404, "NOT_FOUND", "Crawl job not found");
  const job = loaded.data.job;
  if (job.status === "completed") return json({ id: job.id, object: "crawl", status: job.status, nextCursor: null, results: [] });
  if (!cursor || cursor !== job.cursor) return fail(409, "CURSOR_MISMATCH", "Pass the nextCursor from the previous response");
  const produced = await crawlTick(job, env, extraOpts, tenantId);
  await hostedDo(env, { op: "job_save", job });
  return json({ id: job.id, object: "crawl", status: job.status, nextCursor: job.cursor, results: produced, skipped: job.skipped });
}

async function runExtract(body, env, extraOpts, tenantId) {
  const urls = body.urls;
  if (!Array.isArray(urls) || urls.length === 0 || urls.length > 5) return fail(400, "BAD_REQUEST", "urls must contain 1 to 5 strings");
  const results = [];
  const statuses = [];
  for (const rawUrl of urls) {
    try {
      const doc = await fetchDocument(rawUrl, env, extraOpts, tenantId);
      const extracted = extractBySchema(doc.html, body.schema);
      results.push({ url: doc.finalUrl, data: extracted.data, missing: extracted.missing, citation_envelope: doc.citation });
      statuses.push({ id: rawUrl, status: "success" });
    } catch (err) {
      const mapped = policyError(err);
      if (mapped && urls.length === 1) return mapped;
      if (!mapped) throw err;
      statuses.push({ id: rawUrl, status: "error", error: err.code || err.message });
    }
  }
  return json({ requestId: requestId(), results, statuses });
}

async function runWebset(body, env, extraOpts, tenantId) {
  const searched = await runSearch(body, env, extraOpts);
  const payload = await searched.json();
  if (searched.status !== 200) return json(payload, searched.status);
  const webset = {
    id: `webset_${randomHex(8)}`,
    object: "webset",
    tenant_id: tenantId,
    query: payload.autopromptString,
    status: "idle",
    items: (payload.results || []).map((row, index) => ({
      id: `item_${index}`,
      url: row.url,
      title: row.title,
      score: row.score,
      citation_envelope: row.citation_envelope,
    })),
  };
  await hostedDo(env, { op: "webset_save", webset });
  const { tenant_id, ...publicWebset } = webset;
  return json(publicWebset);
}

export async function executeHostedTool(name, args, env, extraOpts = {}) {
  if (!env.LUMINARA_CITATION_SECRET) {
    const err = new Error("Citation signing secret is not configured");
    err.status = 503;
    throw err;
  }
  const claims = extraOpts.claims || {};
  let tenantId = claims.tenant_id || "";
  if (!tenantId) {
    const client = claims.client_id || claims.sub;
    if (!client) {
      const err = new Error("hosted tool requires an authenticated tenant");
      err.status = 401;
      throw err;
    }
    tenantId = `oauth:${client}`;
    await hostedDo(env, { op: "ensure_tenant", tenant_id: tenantId });
  }
  const metered = await hostedDo(env, { op: "meter", tenant_id: tenantId });
  if (metered.status === 429) {
    const err = new Error("Tenant quota is exhausted");
    err.status = 429;
    err.code = "QUOTA_EXCEEDED";
    throw err;
  }
  const body = args && typeof args === "object" ? args : {};
  const response = await dispatchHosted(name, body, env, extraOpts, tenantId);
  const payload = await response.json();
  if (response.status >= 400) {
    const err = new Error(payload.error || "hosted tool failed");
    err.status = response.status;
    err.code = payload.status;
    throw err;
  }
  return payload;
}

async function dispatchHosted(name, body, env, extraOpts, tenantId) {
  if (name === "search") return runSearch(body, env, extraOpts);
  if (name === "contents") return runContents(body, env, extraOpts, tenantId);
  if (name === "findSimilar") return runFindSimilar(body, env, extraOpts, tenantId);
  if (name === "crawl") return runCrawl(body, env, extraOpts, tenantId);
  if (name === "extract") return runExtract(body, env, extraOpts, tenantId);
  if (name === "websets") return runWebset(body, env, extraOpts, tenantId);
  return fail(404, "NOT_FOUND", `Unknown hosted tool: ${name}`);
}

export async function handleHostedRequest(request, env, _ctx, extraOpts = {}) {
  try {
    if (!env.LUMINARA_CITATION_SECRET) return fail(503, "CITATION_UNCONFIGURED", "Citation signing secret is not configured");
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const aliased = path.replace(/^\/v1\/exa\//, "/v1/");
    if (aliased === "/v1/admin/keys") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED", "POST required");
      const denied = await requireAdmin(request, env);
      if (denied) return denied;
      const parsed = await readJson(request);
      if (parsed.error) return parsed.error;
      const created = await hostedDo(env, { op: "create_key", label: String(parsed.body.label || "tenant").slice(0, 64) });
      return json({ api_key: created.data.api_key, key_id: created.data.key_id, tenant_id: created.data.tenant_id, label: created.data.label }, 201);
    }
    const auth = await requireTenant(request, env);
    if (auth.error) return auth.error;
    const tenantId = auth.tenantId;
    if (request.method === "GET" && aliased === "/v1/usage") {
      const usage = await hostedDo(env, { op: "usage", tenant_id: tenantId });
      return json(usage.data, usage.status);
    }
    if (request.method === "GET" && aliased === "/v1/policy/robots-log") {
      const logged = await hostedDo(env, { op: "robots_log_list", tenant_id: tenantId });
      return json({ logged: true, entries: logged.data.entries || [] });
    }
    if (request.method === "POST" && aliased === "/v1/citations/verify") {
      const parsed = await readJson(request);
      if (parsed.error) return parsed.error;
      const verdict = await verifyCitation(env.LUMINARA_CITATION_SECRET, parsed.body.citation_envelope || parsed.body);
      return json(verdict);
    }
    const crawlGet = /^\/v1\/crawl\/([A-Za-z0-9_-]+)$/.exec(aliased);
    if (request.method === "GET" && crawlGet) {
      return continueCrawl(crawlGet[1], url.searchParams.get("cursor") || "", env, extraOpts, tenantId);
    }
    const websetGet = /^\/v1\/websets\/([A-Za-z0-9_-]+)$/.exec(aliased);
    if (request.method === "GET" && websetGet) {
      const loaded = await hostedDo(env, { op: "webset_get", tenant_id: tenantId, id: websetGet[1] });
      if (loaded.status === 404) return fail(404, "NOT_FOUND", "Webset not found");
      const { tenant_id, ...publicWebset } = loaded.data.webset;
      return json(publicWebset);
    }
    if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED", "POST required");
    const parsed = await readJson(request);
    if (parsed.error) return parsed.error;
    const tool = aliased.slice("/v1/".length);
    return dispatchHosted(tool, parsed.body, env, extraOpts, tenantId);
  } catch (err) {
    const mapped = policyError(err);
    if (mapped) return mapped;
    if (err?.status === 503) return fail(503, "UNAVAILABLE", "Hosted store is unavailable");
    return fail(500, "INTERNAL", "internal_error");
  }
}
