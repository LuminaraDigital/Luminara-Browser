// Browser is the only web fetcher. The service key is added on the outbound
// request and is never returned to the caller or written to a log line.

export async function callProvider(env, tool, input, secrets) {
  if (env && env.ENVIRONMENT === "test" && tool && (tool.provider === "test" || String(tool.provider).startsWith("test-"))) {
    return callTestProvider(env, tool);
  }
  if (tool && tool.provider === "luminara-browser") return callBrowser(env, tool, input, secrets);
  return { called: false, ok: false, code: "provider_not_configured" };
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
  const fetchImpl = env.ENVIRONMENT === "test" ? env.FETCH : globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { called: false, ok: false, code: "provider_not_configured" };
  }
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(input),
      signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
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
