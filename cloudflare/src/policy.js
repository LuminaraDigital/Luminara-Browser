/**
 * Hosted API policy: robots.txt, citation signatures, Exa-shaped helpers, SSRF extras.
 * Official search connectors are called by the worker. User-supplied URLs go through
 * assertHostedUrl plus a DNS resolver before any fetch.
 */

import { SsrfBlockedError, validatePublicHttpUrl } from "./edge_search.js";

export const CRAWLER_UA = "LuminaraBrowser/5.0 (+https://browser.luminarasuite.com; public research; respects robots.txt)";
const UA_TOKEN = "luminarabrowser";

export function randomHex(byteLength) {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function digestEqual(left, right) {
  const a = await sha256Hex(left);
  const b = await sha256Hex(right);
  return timingSafeEqualHex(a, b);
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signCitation(secret, fields) {
  if (!secret) {
    const err = new Error("citation_signing_unavailable");
    err.status = 503;
    throw err;
  }
  const core = {
    url: String(fields.url || ""),
    content_sha256: String(fields.content_sha256 || ""),
    trust_score: Number(fields.trust_score || 0),
    retrieved_at: String(fields.retrieved_at || ""),
  };
  const digest = await sha256Hex(JSON.stringify(core));
  const keyId = (await sha256Hex(secret)).slice(0, 12);
  const mac = await hmacHex(secret, `LUM-SIG-V2:${digest}`);
  return { signature_scheme: "LUM-SIG-V2", digest, signature: `lum-hmac256:${keyId}:${mac.slice(0, 40)}`, ...core };
}

export async function verifyCitation(secret, envelope) {
  if (!envelope || typeof envelope !== "object") return { valid: false, reason: "missing_envelope" };
  const recomputed = await signCitation(secret, envelope);
  const digestOk = timingSafeEqualHex(recomputed.digest, String(envelope.digest || ""));
  const sigOk = recomputed.signature === envelope.signature && envelope.signature_scheme === "LUM-SIG-V2";
  return { valid: digestOk && sigOk, reason: digestOk && sigOk ? "ok" : "mismatch" };
}

function looksNumericHost(host) {
  const labels = host.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => /^0x[0-9a-f]+$/i.test(label) || /^\d+$/.test(label));
}

export function assertHostedUrl(rawUrl) {
  const normalized = validatePublicHttpUrl(rawUrl);
  const host = new URL(normalized).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (looksNumericHost(host) && !/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    throw new SsrfBlockedError(`Blocked abbreviated numeric host: ${host}`, rawUrl);
  }
  return normalized;
}

export async function assertResolvedPublic(rawUrl, resolveImpl) {
  const normalized = assertHostedUrl(rawUrl);
  const host = new URL(normalized).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return normalized;
  const ips = await resolveImpl(host);
  if (!Array.isArray(ips) || ips.length === 0) {
    throw new SsrfBlockedError(`DNS resolution failed closed for ${host}`, rawUrl);
  }
  for (const ip of ips) {
    const literal = String(ip).includes(":") ? `https://[${ip}]/` : `https://${ip}/`;
    assertHostedUrl(literal);
  }
  return normalized;
}

export function parseRobots(text) {
  const groups = [];
  let agents = [];
  let rules = [];
  let crawlDelay = null;
  const flush = () => {
    if (agents.length) groups.push({ agents, rules, crawlDelay });
    agents = [];
    rules = [];
    crawlDelay = null;
  };
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === "user-agent") {
      if (rules.length || crawlDelay !== null) flush();
      agents.push(value.toLowerCase());
    } else if (field === "allow" || field === "disallow") {
      if (!agents.length) agents.push("*");
      rules.push({ type: field, path: value });
    } else if (field === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0 && n <= 300) crawlDelay = n;
    }
  }
  flush();
  return groups;
}

function uaMatches(agent) {
  if (agent === "*") return false;
  return UA_TOKEN.includes(agent) || agent.includes(UA_TOKEN);
}

export function robotsAllows(groups, path) {
  const specific = groups.filter((g) => g.agents.some((a) => uaMatches(a)));
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes("*"));
  let crawlDelay = 0;
  let bestLen = -1;
  let allowed = true;
  let matchedPath = "";
  for (const group of chosen) {
    if (typeof group.crawlDelay === "number") crawlDelay = group.crawlDelay;
    for (const rule of group.rules) {
      if (!rule.path) continue;
      const endAnchor = rule.path.endsWith("$");
      const prefix = endAnchor ? rule.path.slice(0, -1) : rule.path;
      const hit = endAnchor ? path === prefix : path.startsWith(prefix);
      if (hit && prefix.length >= bestLen) {
        bestLen = prefix.length;
        allowed = rule.type === "allow";
        matchedPath = rule.path;
      }
    }
  }
  return { allowed, crawlDelay, matchedPath };
}

export function decisionFromRobots(url, record) {
  const path = new URL(url).pathname || "/";
  const base = { path, host: new URL(url).hostname, crawl_delay_s: 0, matched_path: "" };
  if (!record || record.status === 0) return { ...base, allowed: false, status: "ROBOTS_UNAVAILABLE" };
  if (record.status === 404) return { ...base, allowed: true, status: "ROBOTS_ABSENT" };
  if (record.status === 401 || record.status === 403) return { ...base, allowed: false, status: "ROBOTS_FORBIDDEN" };
  if (record.status < 200 || record.status >= 300) return { ...base, allowed: false, status: "ROBOTS_UNAVAILABLE" };
  const parsed = robotsAllows(parseRobots(record.body || ""), path);
  return {
    ...base,
    allowed: parsed.allowed,
    crawl_delay_s: parsed.crawlDelay || 0,
    matched_path: parsed.matchedPath,
    status: parsed.allowed ? "ROBOTS_ALLOWED" : "ROBOTS_DISALLOWED",
  };
}

export function extractLinks(html, baseUrl) {
  const out = [];
  const seen = new Set();
  const base = new URL(baseUrl);
  const re = /href\s*=\s*["']([^"']+)["']/gi;
  let match = re.exec(String(html || ""));
  while (match) {
    try {
      const next = new URL(match[1], base);
      next.hash = "";
      if (next.origin === base.origin && (next.protocol === "http:" || next.protocol === "https:")) {
        const href = next.toString();
        if (!seen.has(href)) {
          seen.add(href);
          out.push(href);
        }
      }
    } catch {
      /* skip malformed hrefs */
    }
    match = re.exec(String(html || ""));
  }
  return out;
}

export function extractTitle(html) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ""));
  return match ? match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 240) : "";
}

export function visibleText(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 8000);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractBySchema(html, schema) {
  if (!schema || schema.type !== "object" || !schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) {
    const err = new Error("schema must be a JSON object schema with properties");
    err.status = 400;
    throw err;
  }
  const names = Object.keys(schema.properties);
  if (names.length === 0 || names.length > 24) {
    const err = new Error("schema.properties must contain 1 to 24 fields");
    err.status = 400;
    throw err;
  }
  const text = visibleText(html);
  const title = extractTitle(html);
  const data = {};
  const missing = [];
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  for (const name of names) {
    const spec = schema.properties[name] || {};
    const typ = spec.type || "string";
    let value = null;
    if (name.toLowerCase() === "title" && title) value = title;
    else {
      const re = new RegExp(`(?:^|\\s)${escapeRegExp(name)}\\s*[:=]\\s*([^\\n]{1,160})`, "i");
      const found = re.exec(text);
      if (found) value = found[1].trim();
    }
    if (value != null && typ === "number") {
      const n = Number(String(value).replace(/[^0-9.-]/g, ""));
      value = Number.isFinite(n) ? n : null;
    } else if (value != null && typ === "boolean") {
      value = /^(true|yes|1)$/i.test(String(value));
    } else if (value != null) {
      value = String(value).slice(0, 500);
    }
    if ((value == null || value === "") && required.has(name)) missing.push(name);
    data[name] = value == null || value === "" ? null : value;
  }
  return { data, missing };
}

export function plainSnippet(value) {
  return String(value || "")
    .replace(/<\/?untrusted_page_data[^>]*>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function hostAllowed(url, includeDomains, excludeDomains) {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  const hit = (list) => list.some((domain) => host === domain || host.endsWith(`.${domain}`));
  if (hit(excludeDomains)) return false;
  if (includeDomains.length && !hit(includeDomains)) return false;
  return true;
}

const SEARCH_TYPES = new Set(["auto", "neural", "keyword", "fast", "lite", "deep", "deep-reasoning"]);

export function normalizeSearchType(raw) {
  const value = String(raw || "auto").trim().toLowerCase();
  if (!SEARCH_TYPES.has(value)) {
    const err = new Error(`Unsupported search type: ${value}`);
    err.status = 400;
    throw err;
  }
  if (value === "keyword" || value === "fast" || value === "lite") return "keyword";
  if (value === "deep" || value === "deep-reasoning") return "deep";
  return "auto";
}

export function clampResults(value, fallback = 8) {
  const n = value == null ? fallback : Number(value);
  if (!Number.isInteger(n)) {
    const err = new Error("numResults must be an integer");
    err.status = 400;
    throw err;
  }
  if (n < 1 || n > 20) {
    const err = new Error("numResults must be between 1 and 20");
    err.status = 400;
    throw err;
  }
  return n;
}

export function domainList(value, field) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    const err = new Error(`${field} must be a list of hostnames`);
    err.status = 400;
    throw err;
  }
  if (value.length > 20) {
    const err = new Error(`${field} accepts at most 20 hosts`);
    err.status = 400;
    throw err;
  }
  return value.map((item) => {
    if (typeof item !== "string" || !item.trim() || /[/\s]/.test(item)) {
      const err = new Error(`${field} entries must be bare hostnames`);
      err.status = 400;
      throw err;
    }
    return item.trim().toLowerCase();
  });
}
