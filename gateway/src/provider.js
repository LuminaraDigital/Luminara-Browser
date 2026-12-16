import library from "../fixtures/recorded/v1/library.json" with { type: "json" };
import { redactRecorded } from "./recorded.js";
import { secretValues } from "./redact.js";

export const PROVIDER_INTERFACE_VERSION = "v1";

const adaptersV1 = {
  browser: { id: "browser", call: callBrowser },
  dataforseo: { id: "dataforseo", call: callDataForSeo },
  gsc: { id: "gsc", call: callGoogleSearchConsole },
  "cloudflare-ai": { id: "cloudflare-ai", call: callCloudflareAi },
  groq: { id: "groq", call: callGroqAi },
  nvidia: { id: "nvidia", call: callNvidiaAi },
  test: { id: "test", call: callTestProvider },
  replay: { id: "replay", call: callReplay },
};

export function resolveProviderAdapter(env, tool) {
  const version = env?.LUMINARA_PROVIDER_INTERFACE_VERSION || PROVIDER_INTERFACE_VERSION;
  if (version !== PROVIDER_INTERFACE_VERSION) return null;
  if (!tool) return null;
  const name = String(tool.provider || "");
  if (name === "luminara-browser") return adaptersV1.browser;
  if (name in adaptersV1 && name !== "test") return adaptersV1[name];
  if (env?.ENVIRONMENT === "test" && (name === "test" || name.startsWith("test-"))) return adaptersV1.test;
  return null;
}

export async function callProvider(env, tool, input, secrets, callContext = {}) {
  const adapter = resolveProviderAdapter(env, tool);
  if (!adapter) return { called: false, ok: false, code: "unknown_provider_interface" };
  return adapter.call(env, tool, input, secrets, callContext);
}

function getFetch(env) {
  return env?.ENVIRONMENT === "test" ? env.FETCH : globalThis.fetch;
}

function signal10s() {
  return typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined;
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

function mapBrowserComplianceStop(status, body) {
  const code = String(body?.status || body?.error || "");
  if (status === 402) return "publisher_402";
  if (status === 403 && /^ROBOTS_/i.test(code)) return "robots_refused";
  if (status === 429 && /^(HOST_RATE_LIMITED|ROBOTS_CRAWL_DELAY|QUOTA_EXCEEDED)$/i.test(code)) return "rate_limited";
  return "provider_failed";
}

export async function callBrowser(env, tool, input, secrets) {
  const key = typeof env.LUMINARA_GATEWAY_BROWSER_SERVICE_KEY === "string"
    ? env.LUMINARA_GATEWAY_BROWSER_SERVICE_KEY
    : "";
  const upstream = tool.upstream;
  if (!key || !upstream || upstream.method !== "POST" || typeof upstream.path !== "string") {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  const binding = env?.LUMINARA_BROWSER && typeof env.LUMINARA_BROWSER.fetch === "function" ? env.LUMINARA_BROWSER : null;
  const base = typeof env.LUMINARA_BROWSER_API_BASE === "string" ? env.LUMINARA_BROWSER_API_BASE.trim() : "";
  if (!binding && !base) {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  const targetOrigin = base || "https://luminara-browser.internal";
  const url = new URL(upstream.path, targetOrigin.endsWith("/") ? targetOrigin : `${targetOrigin}/`).toString();
  const fetchImpl = binding ? (u, init) => binding.fetch(u, init) : getFetch(env);
  if (typeof fetchImpl !== "function") {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(input),
      signal: binding ? undefined : signal10s(),
    });
  } catch {
    return { called: true, ok: false, code: "provider_failed", status: 0 };
  }
  const body = await safeJson(response);
  const scrubbed = scrubUnknown(body, secrets);
  if (!response.ok) {
    return {
      called: true,
      ok: false,
      code: mapBrowserComplianceStop(response.status, scrubbed),
      status: response.status,
      body: scrubbed,
    };
  }
  return { called: true, ok: true, status: response.status, body: scrubbed };
}

function buildDataForSeoTask(tool, input) {
  const locationCode = Number.isInteger(input?.location_code) ? input.location_code : 2036;
  const languageCode = typeof input?.language_code === "string" && input.language_code ? input.language_code : "en";
  if (tool.id === "dataforseo.keyword_ideas") {
    const keywords = Array.isArray(input?.seeds) && input.seeds.length
      ? input.seeds
      : [String(input?.query || input?.domain || "").trim()].filter(Boolean);
    return [{ keywords, location_code: locationCode, language_code: languageCode }];
  }
  if (tool.id === "dataforseo.domain_overview" || tool.id === "dataforseo.backlinks_overview") {
    const target = String(input?.domain || input?.query || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    const task = { target };
    if (tool.id === "dataforseo.domain_overview") {
      task.location_code = locationCode;
      task.language_code = languageCode;
    }
    return [task];
  }
  const keyword = String(input?.query || (Array.isArray(input?.seeds) ? input.seeds[0] : "") || input?.domain || "").trim();
  const depth = Number.isInteger(input?.limit) ? Math.min(100, Math.max(1, input.limit)) : 10;
  return [{ keyword, location_code: locationCode, language_code: languageCode, depth }];
}

async function callDataForSeo(env, tool, input, secrets) {
  if (env?.ENVIRONMENT === "test" && !env.FETCH && (env.TEST_PROVIDER_MODES || env.TEST_PROVIDER_MODE)) {
    return callTestProvider(env, tool);
  }
  const login = typeof env?.DATAFORSEO_LOGIN === "string" ? env.DATAFORSEO_LOGIN.trim() : "";
  const password = typeof env?.DATAFORSEO_PASSWORD === "string" ? env.DATAFORSEO_PASSWORD.trim() : "";
  const upstream = tool.upstream;
  const fetchImpl = getFetch(env);
  if (!login || !password || !upstream?.path || typeof fetchImpl !== "function") {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  const auth = btoa(`${login}:${password}`);
  const url = `https://api.dataforseo.com${upstream.path}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Basic ${auth}` },
      body: JSON.stringify(buildDataForSeoTask(tool, input)),
      signal: signal10s(),
    });
  } catch {
    return { called: true, ok: false, code: "provider_failed", status: 0, cost: null };
  }
  const body = scrubUnknown(await safeJson(response), secrets);
  if (!response.ok) {
    const code = response.status === 429 ? "rate_limited" : response.status === 402 ? "publisher_402" : "provider_failed";
    return { called: true, ok: false, code, status: response.status, body, cost: null };
  }
  const reported = typeof body?.cost === "number" && Number.isFinite(body.cost) ? body.cost : tool.price?.amount ?? null;
  return {
    called: true,
    ok: true,
    status: response.status,
    body,
    cost: reported === null ? null : { amount: reported, currency: "USD" },
  };
}

async function callGoogleSearchConsole(env, tool, input, secrets, callContext = {}) {
  const headerTok = typeof callContext?.tenantOAuthToken === "string" ? callContext.tenantOAuthToken.trim() : "";
  const bodyTok = typeof input?.oauth_access_token === "string" ? input.oauth_access_token.trim() : "";
  const token = headerTok || bodyTok;
  const siteUrl = typeof input?.site_url === "string" ? input.site_url.trim() : "";
  if (!token) return { called: false, ok: false, code: "tenant_oauth_required" };
  if (!siteUrl) return { called: false, ok: false, code: "invalid_input" };
  const fetchImpl = getFetch(env);
  if (typeof fetchImpl !== "function") {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  const url = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
  const payload = {
    startDate: input.start_date,
    endDate: input.end_date,
    dimensions: Array.isArray(input.dimensions) && input.dimensions.length ? input.dimensions : ["query"],
    rowLimit: Number.isInteger(input.row_limit) ? input.row_limit : 100,
  };
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
      signal: signal10s(),
    });
  } catch {
    return { called: true, ok: false, code: "provider_failed", status: 0, cost: null };
  }
  const body = scrubUnknown(await safeJson(response), [...(secrets || []), token]);
  if (!response.ok) {
    return { called: true, ok: false, code: response.status === 429 ? "rate_limited" : "provider_failed", status: response.status, body, cost: null };
  }
  return { called: true, ok: true, status: response.status, body, cost: { amount: 0, currency: "USD" } };
}

function buildAiAnswerPrompt(input) {
  const queries = Array.isArray(input?.queries) && input.queries.length
    ? input.queries
    : [String(input?.query || input?.domain || input?.brand || "").trim()].filter(Boolean);
  const brand = String(input?.brand || input?.domain || "").trim();
  return {
    queries,
    brand,
    prompt: `Answer concisely for brand visibility check. Brand: ${brand || "unspecified"}. Queries: ${queries.join(" | ")}. State whether the brand is recognized and summarize factual positioning.`,
  };
}

function formatAiAnswerBody(provider, model, queries, brand, answerText) {
  const mentioned = Boolean(brand && answerText.toLowerCase().includes(brand.toLowerCase()));
  const rate = queries.length ? (mentioned ? 100 : 0) : 0;
  return {
    provider,
    model,
    answer: answerText,
    suite_measurement: {
      measurementStatus: "measured",
      summary: `${provider} (${model}) answered ${queries.length} visibility prompt(s).`,
      aggregateCitationRatePercent: rate,
      brandMentioned: mentioned,
      queries,
    },
    results: [{ url: "https://developers.cloudflare.com/workers-ai/platform/pricing/", title: `${provider} ${model}`, text: answerText.slice(0, 480) }],
  };
}

async function callCloudflareAi(env, tool, input, secrets) {
  if (env?.ENVIRONMENT === "test" && !env.AI && !env.FETCH && (env.TEST_PROVIDER_MODES || env.TEST_PROVIDER_MODE)) {
    return callTestProvider(env, tool);
  }
  const model = tool.upstream?.path || "@cf/qwen/qwen3.8-27b";
  if (!env?.AI || typeof env.AI.run !== "function") {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  const { queries, brand, prompt } = buildAiAnswerPrompt(input);
  try {
    const out = await env.AI.run(model, {
      messages: [
        { role: "system", content: "You are a concise, factual search visibility analyst." },
        { role: "user", content: prompt },
      ],
      max_tokens: 512,
    });
    const text = String(out?.response || out?.choices?.[0]?.message?.content || "").trim();
    if (!text) return { called: true, ok: false, code: "provider_failed", status: 502, body: null, cost: null };
    const inTokens = Number(out?.usage?.prompt_tokens || Math.ceil(prompt.length / 4));
    const outTokens = Number(out?.usage?.completion_tokens || Math.ceil(text.length / 4));
    const usd = Number(((inTokens * 0.45 + outTokens * 3.2) / 1_000_000).toFixed(6));
    const body = scrubUnknown(formatAiAnswerBody("cloudflare-ai", model, queries, brand, text), secrets);
    return { called: true, ok: true, status: 200, body, cost: { amount: usd, currency: "USD" } };
  } catch {
    return { called: true, ok: false, code: "provider_failed", status: 502, body: null, cost: null };
  }
}

async function callOpenAiCompat(env, tool, input, secrets, cfg) {
  if (env?.ENVIRONMENT === "test" && !env.FETCH && (env.TEST_PROVIDER_MODES || env.TEST_PROVIDER_MODE)) {
    return callTestProvider(env, tool);
  }
  const apiKey = typeof env?.[cfg.keyEnv] === "string" ? env[cfg.keyEnv].trim() : "";
  const fetchImpl = getFetch(env);
  if (!apiKey || typeof fetchImpl !== "function") {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  const { queries, brand, prompt } = buildAiAnswerPrompt(input);
  let response;
  try {
    response = await fetchImpl(cfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: "system", content: "You are a concise, factual search visibility analyst." },
          { role: "user", content: prompt },
        ],
        max_tokens: 512,
      }),
      signal: signal10s(),
    });
  } catch {
    return { called: true, ok: false, code: "provider_failed", status: 0, cost: null };
  }
  const raw = scrubUnknown(await safeJson(response), secrets);
  if (!response.ok) {
    return { called: true, ok: false, code: response.status === 429 ? "rate_limited" : "provider_failed", status: response.status, body: raw, cost: null };
  }
  const text = String(raw?.choices?.[0]?.message?.content || "").trim();
  if (!text) return { called: true, ok: false, code: "provider_failed", status: 502, body: raw, cost: null };
  const body = scrubUnknown(formatAiAnswerBody(cfg.provider, cfg.model, queries, brand, text), secrets);
  return { called: true, ok: true, status: 200, body, cost: { amount: tool.price?.amount ?? 0.01, currency: "USD" } };
}

function callGroqAi(env, tool, input, secrets) {
  return callOpenAiCompat(env, tool, input, secrets, {
    provider: "groq",
    keyEnv: "GROQ_API_KEY",
    url: "https://api.groq.com/openai/v1/chat/completions",
    model: env?.GROQ_AI_MODEL || "qwen/qwen3-32b",
  });
}

function callNvidiaAi(env, tool, input, secrets) {
  return callOpenAiCompat(env, tool, input, secrets, {
    provider: "nvidia",
    keyEnv: "NVIDIA_API_KEY",
    url: "https://integrate.api.nvidia.com/v1/chat/completions",
    model: env?.NVIDIA_AI_MODEL || "meta/llama-3.3-70b-instruct",
  });
}

async function safeJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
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
