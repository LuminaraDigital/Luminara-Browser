import { scrubUrlQuery } from "./rea-redact";

const PASSIVE_DOMAINS = [
  "Accessibility", "CacheStorage", "DOM", "DOMStorage", "Debugger",
  "IndexedDB", "Network", "Page", "Performance", "Profiler", "Runtime", "Storage"
];

export const PASSIVE_CDP_METHODS = new Set<string>([
  ...PASSIVE_DOMAINS.flatMap((d) => [`${d}.enable`, `${d}.disable`]),
  "Accessibility.getFullAXTree",
  "DOM.describeNode",
  "DOM.getDocument",
  "DOM.querySelector",
  "DOM.resolveNode",
  "DOMDebugger.getEventListeners",
  "DOMSnapshot.captureSnapshot",
  "Debugger.getScriptSource",
  "Network.getResponseBody",
  "Page.captureScreenshot",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.getResourceTree",
  "Page.setLifecycleEventsEnabled",
  "Performance.getMetrics",
  "Profiler.startPreciseCoverage",
  "Profiler.stopPreciseCoverage",
  "Profiler.takePreciseCoverage",
  "Runtime.releaseObjectGroup",
  "Storage.getStorageKey",
  "Storage.getUsageAndQuota"
]);

// Explicitly excludes Debugger.evaluateOnCallFrame so probes cannot execute arbitrary JS.
export const PROBE_CDP_METHODS = new Set<string>([
  "CacheStorage.requestCacheNames",
  "CacheStorage.requestCachedResponse",
  "CacheStorage.requestEntries",
  "DOMStorage.getDOMStorageItems",
  "Debugger.pause",
  "Debugger.removeBreakpoint",
  "Debugger.resume",
  "Debugger.setBreakpointByUrl",
  "IndexedDB.requestData",
  "IndexedDB.requestDatabase",
  "IndexedDB.requestDatabaseNames",
  "Network.getCookies",
  "Runtime.runIfWaitingForDebugger"
]);

export const HTTP_DISCOVERY_CDP_TOOLS = new Set(["inspect_web_event_listeners", "observe_web_execution"]);

const SENSITIVE_HEADERS = new Set([
  "authorization", "proxy-authorization", "www-authenticate", "proxy-authenticate",
  "cookie", "set-cookie", "cookie2", "x-api-key", "x-auth-token",
  "x-csrf-token", "x-xsrf-token", "x-amz-security-token", "x-amz-credential",
  "x-amz-signature", "x-session-token"
]);

const URL_HEADERS = new Set(["location", "referer", "referrer"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scrubHeadersObject(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    const lower = k.toLowerCase();
    if (SENSITIVE_HEADERS.has(lower)) continue;
    if (URL_HEADERS.has(lower) && typeof v === "string") {
      out[k] = scrubUrlQuery(v);
      continue;
    }
    out[k] = v;
  }
  return out;
}

function scrubResponseObject(raw: Record<string, unknown>): Record<string, unknown> {
  const response: Record<string, unknown> = { ...raw, headers: scrubHeadersObject(raw.headers) };
  if (typeof response.url === "string") response.url = scrubUrlQuery(response.url);
  if (isRecord(response.requestHeaders)) response.requestHeaders = scrubHeadersObject(response.requestHeaders);
  delete response.headersText;
  delete response.requestHeadersText;
  return response;
}

function scrubRequestObject(raw: Record<string, unknown>): Record<string, unknown> {
  const req: Record<string, unknown> = { ...raw, headers: scrubHeadersObject(raw.headers) };
  if (typeof req.url === "string") req.url = scrubUrlQuery(req.url);
  if (typeof req.urlFragment === "string" && req.urlFragment.includes("=")) {
    req.urlFragment = scrubUrlQuery(`https://x.invalid/${req.urlFragment}`).replace("https://x.invalid/", "");
  }
  // Never forward raw POST bodies through the passive CDP stream.
  if (req.postData !== undefined) req.postData = "[REDACTED]";
  if (req.postDataEntries !== undefined) delete req.postDataEntries;
  return req;
}

function matchesOrigin(value: unknown, origin: string): boolean {
  if (typeof value !== "string" || !value) return false;
  try { return new URL(value).origin === origin; } catch { return false; }
}

function matchesStorageKey(value: unknown, origin: string): boolean {
  if (typeof value !== "string" || !value) return false;
  return value === origin || value === `${origin}/` || value.startsWith(`${origin}/^`) || value.startsWith(`${origin}^`);
}

export function isAllowedStorageProbeParams(method: string, params: Record<string, unknown>, origin: string): boolean {
  if (method === "DOMStorage.getDOMStorageItems") {
    const sid = isRecord(params.storageId) ? params.storageId : null;
    if (!sid) return false;
    if (sid.securityOrigin !== undefined && !matchesOrigin(sid.securityOrigin, origin)) return false;
    if (sid.storageKey !== undefined && !matchesStorageKey(sid.storageKey, origin)) return false;
    return sid.securityOrigin !== undefined || sid.storageKey !== undefined;
  }
  if (method === "IndexedDB.requestDatabaseNames" || method === "IndexedDB.requestDatabase" || method === "IndexedDB.requestData" || method === "CacheStorage.requestCacheNames") {
    if (params.securityOrigin !== undefined && !matchesOrigin(params.securityOrigin, origin)) return false;
    if (params.storageKey !== undefined && !matchesStorageKey(params.storageKey, origin)) return false;
    return params.securityOrigin !== undefined || params.storageKey !== undefined;
  }
  if (method === "CacheStorage.requestEntries" || method === "CacheStorage.requestCachedResponse") {
    const cacheId = typeof params.cacheId === "string" ? params.cacheId : "";
    if (!cacheId) return false;
    const sep = cacheId.indexOf("|");
    const keyPart = sep >= 0 ? cacheId.slice(0, sep) : cacheId;
    return matchesOrigin(keyPart, origin) || matchesStorageKey(keyPart, origin);
  }
  return true;
}

export function sanitizeCdpEvent(method: string, params: unknown): Record<string, unknown> {
  if (!isRecord(params)) return {};
  if (method === "Page.frameNavigated" && isRecord(params.frame)) {
    const frame = { ...params.frame };
    if (typeof frame.url === "string") frame.url = scrubUrlQuery(frame.url);
    if (typeof frame.urlFragment === "string" && frame.urlFragment.includes("=")) {
      frame.urlFragment = scrubUrlQuery(`https://x.invalid/${frame.urlFragment}`).replace("https://x.invalid/", "");
    }
    return { ...params, frame };
  }
  if ((method === "Page.navigatedWithinDocument" || method === "Page.frameRequestedNavigation") && typeof params.url === "string") {
    return { ...params, url: scrubUrlQuery(params.url) };
  }
  if (!method.startsWith("Network.")) return params;
  const copy: Record<string, unknown> = { ...params };
  if (isRecord(copy.request)) copy.request = scrubRequestObject(copy.request);
  if (isRecord(copy.response)) {
    copy.response = method === "Network.webSocketFrameSent" || method === "Network.webSocketFrameReceived"
      ? { ...copy.response, payloadData: copy.response.payloadData !== undefined ? "[REDACTED]" : copy.response.payloadData }
      : scrubResponseObject(copy.response);
  }
  if (isRecord(copy.redirectResponse)) copy.redirectResponse = scrubResponseObject(copy.redirectResponse);
  if (typeof copy.documentURL === "string") copy.documentURL = scrubUrlQuery(copy.documentURL);
  if (typeof copy.url === "string") copy.url = scrubUrlQuery(copy.url);
  if (isRecord(copy.headers)) copy.headers = scrubHeadersObject(copy.headers);
  delete copy.headersText;
  // Strip raw HttpOnly cookie arrays emitted by ExtraInfo events.
  if (Array.isArray(copy.associatedCookies)) copy.associatedCookies = [];
  if (Array.isArray(copy.blockedCookies)) copy.blockedCookies = [];
  if (Array.isArray(copy.exemptedCookies)) copy.exemptedCookies = [];
  if (typeof copy.cookieLine === "string") delete copy.cookieLine;
  return copy;
}
