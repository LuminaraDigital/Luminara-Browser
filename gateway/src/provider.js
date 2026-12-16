// Browser is the only web fetcher. The service key is added on the outbound
// request and is never returned to the caller or written to a log line.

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
