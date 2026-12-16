// Browser is the only web fetcher. Provider adapters are versioned: v1 is the
// only built interface. A later version can be added without changing receipts.
// Provider credentials are injected only on the outbound call and never logged.

import library from "../fixtures/recorded/v1/library.json" with { type: "json" };
import { secretValues } from "./redact.js";
import { redactRecorded } from "./recorded.js";

export const PROVIDER_INTERFACE_VERSION = "v1";

const DATAFORSEO_BASE = "https://api.dataforseo.com";
const DATAFORSEO_ALLOWED_PATHS = new Set([
  "/v3/dataforseo_labs/google/keyword_ideas/live",
  "/v3/dataforseo_labs/google/domain_rank_overview/live",
  "/v3/serp/google/organic/live/advanced",
  "/v3/backlinks/summary/live",
]);
const GSC_BASE = "https://searchconsole.googleapis.com";
const GROQ_BASE = "https://api.groq.com";
const NVIDIA_BASE = "https://integrate.api.nvidia.com";

const adaptersV1 = {
  browser: { id: "luminara-browser", call: callBrowser },
  dataforseo: { id: "dataforseo", call: callDataForSeo },
  "google-search-console": { id: "google-search-console", call: callGsc },
  "workers-ai": { id: "workers-ai", call: callWorkersAi },
  groq: { id: "groq", call: callOpenAiCompatible },
  nvidia: { id: "nvidia", call: callOpenAiCompatible },
  test: { id: "test", call: callTestProvider },
  replay: { id: "replay", call: callReplay },
};

export function resolveProviderAdapter(env, tool) {
  const version = env?.LUMINARA_PROVIDER_INTERFACE_VERSION || PROVIDER_INTERFACE_VERSION;
  if (version !== PROVIDER_INTERFACE_VERSION) return null;
  if (!tool) return null;
  const name = String(tool.provider || "");
  if (name === "luminara-browser") return adaptersV1.browser;
  if (name === "dataforseo") return adaptersV1.dataforseo;
  if (name === "google-search-console") return adaptersV1["google-search-console"];
  if (name === "workers-ai") return adaptersV1["workers-ai"];
  if (name === "groq") return adaptersV1.groq;
  if (name === "nvidia") return adaptersV1.nvidia;
  if (name === "replay") return adaptersV1.replay;
  if (env?.ENVIRONMENT === "test" && (name === "test" || name.startsWith("test-"))) return adaptersV1.test;
  return null;
}

export async function callProvider(env, tool, input, secrets, callContext = {}) {
  const adapter = resolveProviderAdapter(env, tool);
  if (!adapter) return { called: false, ok: false, code: "unknown_provider_interface" };
  return adapter.call(env, tool, input, secrets, callContext);
}

function callReplay(env, tool, input) {
  if (Array.isArray(env?.TEST_PROVIDER_CALLS)) {
    env.TEST_PROVIDER_CALLS.push({ tool_id: tool.id, replay: true });
  }
  const caseName = input && typeof input.case === "string" ? input.case : "";
  const entry = library.cases[caseName];
  if (!entry || entry.kind !== "provider") {
    return { called: true, ok: false, code: "provider_failed", status: 404, body: { error: "unknown replay case" }, cost: null };
  }
  const body = redactRecorded(entry.response.body, secretValues(env));
  const ok = entry.response.ok === true;
  return {
    called: true,
    ok,
    code: entry.response.code || (ok ? null : "provider_failed"),
    status: entry.response.status,
    body,
    cost: entry.response.cost || null,
  };
}

function callTestProvider(env, tool) {
  if (!env || env.ENVIRONMENT !== "test") {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  if (Array.isArray(env.TEST_PROVIDER_CALLS)) {
    env.TEST_PROVIDER_CALLS.push({ tool_id: tool.id });
  }
  const modes = env.TEST_PROVIDER_MODES && typeof env.TEST_PROVIDER_MODES === "object" ? env.TEST_PROVIDER_MODES : {};
  const mode = modes[tool.id] || env.TEST_PROVIDER_MODE;
  if (mode === "error") {
    return { called: true, ok: false, code: "provider_failed", status: 500, body: { error: "test provider error" }, cost: null };
  }
  const actual = env.TEST_PROVIDER_ACTUAL_COST === undefined || env.TEST_PROVIDER_ACTUAL_COST === ""
    ? tool.price?.amount
    : Number(env.TEST_PROVIDER_ACTUAL_COST);
  return {
    called: true,
    ok: true,
    status: 200,
    body: {
      results: [{ url: "https://example.com/test-provider", title: "Test provider", text: "fixture result" }],
      cost: { amount: actual, currency: tool.price?.currency || "USD" },
    },
    cost: { amount: actual, currency: tool.price?.currency || "USD" },
  };
}

export async function callBrowser(env, tool, input, secrets) {
  const base = typeof env.LUMINARA_BROWSER_API_BASE === "string" ? env.LUMINARA_BROWSER_API_BASE.trim() : "";
  const key = typeof env.LUMINARA_GATEWAY_BROWSER_SERVICE_KEY === "string"
    ? env.LUMINARA_GATEWAY_BROWSER_SERVICE_KEY
    : "";
  const upstream = tool.upstream;
  if (!base || !key || !upstream || upstream.method !== "POST" || typeof upstream.path !== "string") {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  const url = new URL(upstream.path, base.endsWith("/") ? base : `${base}/`).toString();
  const fetchImpl = pickFetch(env);
  if (!fetchImpl) return { called: false, ok: false, code: "provider_not_configured" };
  return postJson(fetchImpl, url, { authorization: `Bearer ${key}` }, input, secrets);
}

async function callDataForSeo(env, tool, input, secrets) {
  const upstream = tool.upstream;
  if (!upstream || upstream.method !== "POST" || !DATAFORSEO_ALLOWED_PATHS.has(upstream.path)) {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  const login = typeof env.DATAFORSEO_LOGIN === "string" ? env.DATAFORSEO_LOGIN.trim() : "";
  const password = typeof env.DATAFORSEO_PASSWORD === "string" ? env.DATAFORSEO_PASSWORD.trim() : "";
  if (!login || !password) return { called: false, ok: false, code: "provider_not_configured" };
  const fetchImpl = pickFetch(env);
  if (!fetchImpl) return { called: false, ok: false, code: "provider_not_configured" };
  const payload = buildDataForSeoPayload(upstream.path, input);
  const auth = `Basic ${toBase64(`${login}:${password}`)}`;
  const res = await postJson(fetchImpl, `${DATAFORSEO_BASE}${upstream.path}`, { authorization: auth }, payload, secrets);
  if (!res.ok) return res;
  const reported = typeof res.body?.cost === "number" && Number.isFinite(res.body.cost) && res.body.cost >= 0
    ? res.body.cost
    : tool.price?.amount ?? null;
  const cost = typeof reported === "number" ? { amount: reported, currency: "USD" } : null;
  return { ...res, cost };
}

function buildDataForSeoPayload(path, input) {
  const loc = Number.isInteger(input.location_code) ? input.location_code : 2840;
  const lang = typeof input.language_code === "string" && input.language_code ? input.language_code : "en";
  if (path === "/v3/dataforseo_labs/google/keyword_ideas/live") {
    const keywords = Array.isArray(input.seeds) && input.seeds.length
      ? input.seeds
      : (typeof input.query === "string" && input.query ? [input.query] : []);
    return [{ keywords, location_code: loc, language_code: lang, limit: 25 }];
  }
  if (path === "/v3/dataforseo_labs/google/domain_rank_overview/live") {
    return [{ target: input.domain, location_code: loc, language_code: lang }];
  }
  if (path === "/v3/serp/google/organic/live/advanced") {
    return [{ keyword: input.query, location_code: loc, language_code: lang, depth: 10 }];
  }
  return [{ target: input.domain, include_subdomains: true }];
}

async function callGsc(env, tool, input, secrets, callContext) {
  const token = typeof callContext?.tenantOAuthToken === "string" ? callContext.tenantOAuthToken.trim() : "";
  if (!token) {
    return { called: false, ok: false, code: "tenant_oauth_required" };
  }
  const siteUrl = typeof input.site_url === "string" ? input.site_url.trim() : "";
  if (!siteUrl || (!siteUrl.startsWith("https://") && !siteUrl.startsWith("sc-domain:"))) {
    return { called: false, ok: false, code: "invalid_input" };
  }
  const fetchImpl = pickFetch(env);
  if (!fetchImpl) return { called: false, ok: false, code: "provider_not_configured" };
  const url = `${GSC_BASE}/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
  const today = new Date().toISOString().slice(0, 10);
  const start = typeof input.start_date === "string" ? input.start_date : today;
  const end = typeof input.end_date === "string" ? input.end_date : today;
  const body = {
    startDate: start,
    endDate: end,
    dimensions: Array.isArray(input.dimensions) && input.dimensions.length ? input.dimensions : ["query"],
    rowLimit: Number.isInteger(input.row_limit) ? input.row_limit : 25,
  };
  const allSecrets = [token, ...(secrets || [])];
  return postJson(fetchImpl, url, { authorization: `Bearer ${token}` }, body, allSecrets);
}

async function callWorkersAi(env, tool, input, secrets) {
  if (!env?.AI || typeof env.AI.run !== "function") {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  const model = tool.upstream?.model || "@cf/qwen/qwen3.8-27b";
  const queries = aiAnswerQueries(input);
  if (queries.length === 0) return { called: false, ok: false, code: "invalid_input" };
  const rows = [];
  for (const query of queries) {
    let out;
    try {
      out = await env.AI.run(model, {
        messages: [
          { role: "system", content: "Answer concisely with factual brand and website recommendations when known." },
          { role: "user", content: query },
        ],
        max_tokens: 400,
      });
    } catch {
      return { called: true, ok: false, code: "provider_failed", status: 502 };
    }
    const text = extractAiText(out);
    rows.push(scoreAnswerRow(query, text, input));
  }
  const body = scrubUnknown(buildAiMeasurement("workers-ai", model, rows, tool.docs_url), secrets);
  const cost = typeof tool.price?.amount === "number" ? { amount: tool.price.amount, currency: "USD" } : null;
  return { called: true, ok: true, status: 200, body, cost };
}

async function callOpenAiCompatible(env, tool, input, secrets) {
  const isGroq = tool.provider === "groq";
  const key = isGroq
    ? (typeof env.GROQ_API_KEY === "string" ? env.GROQ_API_KEY.trim() : "")
    : (typeof env.NVIDIA_API_KEY === "string" ? env.NVIDIA_API_KEY.trim() : "");
  if (!key) return { called: false, ok: false, code: "provider_not_configured" };
  const fetchImpl = pickFetch(env);
  if (!fetchImpl) return { called: false, ok: false, code: "provider_not_configured" };
  const base = isGroq ? GROQ_BASE : NVIDIA_BASE;
  const path = tool.upstream?.path || (isGroq ? "/openai/v1/chat/completions" : "/v1/chat/completions");
  const model = tool.upstream?.model || "qwen/qwen3-32b";
  const queries = aiAnswerQueries(input);
  if (queries.length === 0) return { called: false, ok: false, code: "invalid_input" };
  const rows = [];
  for (const query of queries) {
    const res = await postJson(
      fetchImpl,
      `${base}${path}`,
      { authorization: `Bearer ${key}` },
      {
        model,
        messages: [
          { role: "system", content: "Answer concisely with factual brand and website recommendations when known." },
          { role: "user", content: query },
        ],
        max_tokens: 400,
      },
      secrets,
    );
    if (!res.ok) return res;
    const text = extractAiText(res.body);
    rows.push(scoreAnswerRow(query, text, input));
  }
  const body = scrubUnknown(buildAiMeasurement(tool.provider, model, rows, tool.docs_url), secrets);
  const cost = typeof tool.price?.amount === "number" ? { amount: tool.price.amount, currency: "USD" } : null;
  return { called: true, ok: true, status: 200, body, cost };
}

function aiAnswerQueries(input) {
  if (Array.isArray(input.queries) && input.queries.length) {
    return input.queries.filter((q) => typeof q === "string" && q.trim()).map((q) => q.trim()).slice(0, 5);
  }
  if (typeof input.query === "string" && input.query.trim()) return [input.query.trim()];
  if (typeof input.domain === "string" && input.domain.trim()) return [`What is ${input.domain.trim()} known for?`];
  return [];
}

function extractAiText(body) {
  if (!body || typeof body !== "object") return "";
  if (typeof body.response === "string") return body.response;
  const choice = Array.isArray(body.choices) ? body.choices[0] : null;
  if (choice && typeof choice.message?.content === "string") return choice.message.content;
  if (typeof body.text === "string") return body.text;
  return "";
}

function scoreAnswerRow(query, text, input) {
  const lower = text.toLowerCase();
  const domain = typeof input.domain === "string" ? input.domain.trim().toLowerCase().replace(/^www\./, "") : "";
  const brand = typeof input.brand === "string" ? input.brand.trim().toLowerCase() : "";
  const cited = Boolean((domain && lower.includes(domain)) || (brand && lower.includes(brand)));
  return { query, cited, excerpt: text.slice(0, 320) };
}

function buildAiMeasurement(engine, model, rows, docsUrl) {
  const citedCount = rows.filter((r) => r.cited).length;
  const rate = rows.length ? Math.round((citedCount / rows.length) * 100) : 0;
  return {
    suite_measurement: {
      measurementStatus: "measured",
      engine,
      model,
      queriesChecked: rows.length,
      citedCount,
      aggregateCitationRatePercent: rate,
      summary: `${engine} (${model}) cited the brand in ${citedCount} of ${rows.length} sampled queries (${rate}%).`,
      samples: rows,
    },
    results: rows.map((r) => ({
      url: docsUrl,
      title: `${engine}: ${r.query}`,
      text: r.excerpt,
    })),
  };
}

function pickFetch(env) {
  const fetchImpl = env.ENVIRONMENT === "test" ? env.FETCH : globalThis.fetch;
  return typeof fetchImpl === "function" ? fetchImpl : null;
}

async function postJson(fetchImpl, url, extraHeaders, bodyObj, secrets) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(bodyObj),
      signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
    });
  } catch {
    return { called: true, ok: false, code: "provider_failed", status: 0 };
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const scrubbed = scrubUnknown(body, secrets);
  if (!response.ok) {
    return { called: true, ok: false, code: "provider_failed", status: response.status, body: scrubbed };
  }
  return { called: true, ok: true, status: response.status, body: scrubbed };
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

function scrubUnknown(value, secrets) {
  if (typeof value === "string") return replaceSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => scrubUnknown(item, secrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrubUnknown(item, secrets);
    return out;
  }
  return value;
}

function replaceSecrets(text, secrets) {
  let out = text;
  for (const secret of secrets || []) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}
