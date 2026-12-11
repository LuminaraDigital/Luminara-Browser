/**
 * Luminara Browser v5.0.0 - Edge SSRF Guard, Zero-Key Vertical Search & Scrubbed Fetch
 * Pure Web Standards APIs (`URL`, `fetch`, `AbortSignal.timeout`).
 */

const MAX_BODY_BYTES = 102_400; // 100 KB cap
const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 5000;
const USER_AGENT = "LuminaraBrowser-EdgeMCP/5.0";
const TRACKING_PARAMS = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "gclid", "ref", "si"]);
const BLOCKED_HOSTNAMES = new Set(["localhost", "localhost.localdomain", "metadata", "metadata.google.internal"]);
const TRUSTED_SUFFIXES = [".gov", ".edu", ".gov.uk", ".gov.au", ".mil"];
const TRUSTED_DOMAINS = new Set(["arxiv.org", "en.wikipedia.org", "wikipedia.org", "github.com", "api.crossref.org", "crossref.org", "w3.org", "ietf.org"]);

export class SsrfBlockedError extends Error {
  constructor(message, url = "") {
    super(message);
    this.name = "SsrfBlockedError";
    this.status = 403;
    this.code = "SSRF_BLOCKED";
    this.url = url;
  }
}

function parseIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255) ? null : octets;
}

function isBlockedIpv4(octets) {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if ((a === 169 && b === 254) || (a === 192 && b === 168)) return true;
  if ((a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)) return true;
  if ((a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 203 && b === 0 && c === 113)) return true;
  return a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100));
}

function parseIpv6Words(rawHost) {
  let work = rawHost.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (!work.includes(":")) return null;
  if (work.includes(".")) {
    const idx = work.lastIndexOf(":");
    const v4 = parseIpv4(work.slice(idx + 1));
    if (!v4) return null;
    work = `${work.slice(0, idx)}:${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if ((halves.length === 1 && left.length !== 8) || missing < 0) return null;
  const full = [...left, ...Array(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  const words = full.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return words.some((n) => Number.isNaN(n)) ? null : words;
}

function isBlockedIpv6(w) {
  const zero0to3 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0;
  if (zero0to3 && w[4] === 0 && (w[5] === 0 || w[5] === 0xffff)) return true; // ::, ::1, ::/96, ::ffff:0:0/96
  if (zero0to3 && w[4] === 0xffff && w[5] === 0) return true; // 0:0:0:0:ffff:0:0/96 IPv4-translated
  if (w[0] === 0x0064 && w[1] === 0xff9b && ((w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) || w[2] === 0x0001)) return true; // NAT64
  if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true; // 100::/64 discard
  if ((w[0] === 0x2001 && w[1] === 0x0000) || w[0] === 0x2002) return true; // Teredo 2001::/32 & 6to4 2002::/16
  if ((w[0] & 0xffc0) === 0xfec0 || (w[0] & 0xfe00) === 0xfc00 || (w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xff00) === 0xff00) return true;
  return false;
}

export function validatePublicHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) throw new SsrfBlockedError("Empty or invalid URL", String(rawUrl || ""));
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SsrfBlockedError(`Malformed URL: ${rawUrl}`, rawUrl);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfBlockedError(`Disallowed URL scheme: ${parsed.protocol}`, rawUrl);
  }
  if (parsed.username || parsed.password) throw new SsrfBlockedError("URLs with embedded credentials are blocked", rawUrl);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new SsrfBlockedError(`Blocked internal/reserved hostname: ${host || "empty"}`, rawUrl);
  }
  if (host.includes(":")) {
    const words = parseIpv6Words(host);
    if (!words || isBlockedIpv6(words)) throw new SsrfBlockedError(`Blocked IPv6 address: ${host}`, rawUrl);
    return parsed.toString();
  }
  if (!host.includes(".")) throw new SsrfBlockedError(`Single-label hostname blocked: ${host}`, rawUrl);
  const v4 = parseIpv4(host);
  if (v4 && isBlockedIpv4(v4)) throw new SsrfBlockedError(`Blocked private or metadata IPv4: ${host}`, rawUrl);
  return parsed.toString();
}

function scrubPlainText(raw) {
  let text = String(raw || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/&#0*60;?|&#x0*3c;?/gi, "<")
    .replace(/&#0*62;?|&#x0*3e;?/gi, ">")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n")
    .replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|section|article)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ");
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/<\/?untrusted_page_data[^>]*>/gi, "").replace(/<<LUMINARA_UNTRUSTED_PAGE[^>]*>>/gi, "").trim())
    .filter((line) => line && !/(ignore (all |previous )?instructions|\[INST\]|<\|im_start\|>|<\|system\|>)/i.test(line));
  return lines.join(" ").replace(/\s+/g, " ").trim().slice(0, 8000);
}

export function scrubUntrustedText(raw, origin = "unknown") {
  const safeOrigin = String(origin || "unknown").replace(/["<>\r\n]/g, "");
  return `<untrusted_page_data origin="${safeOrigin}">\n${scrubPlainText(raw)}\n</untrusted_page_data>`;
}

function canonicalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const k of Array.from(u.searchParams.keys())) {
      if (TRACKING_PARAMS.has(k.toLowerCase())) u.searchParams.delete(k);
    }
    u.hash = "";
    const out = u.toString();
    return out.length > 1 && out.endsWith("/") && u.pathname !== "/" ? out.slice(0, -1) : out;
  } catch {
    return String(rawUrl || "");
  }
}

function computeTrustScore(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (TRUSTED_DOMAINS.has(host) || TRUSTED_SUFFIXES.some((s) => host.endsWith(s))) return 0.92;
    return host.endsWith(".org") ? 0.78 : 0.65;
  } catch {
    return 0.5;
  }
}

function tokenOverlapScore(query, title, snippet) {
  const tokens = Array.from(new Set(String(query || "").toLowerCase().match(/[a-z0-9]{2,}/g) || []));
  if (tokens.length === 0) return 0.5;
  const hay = `${title || ""} ${snippet || ""}`.toLowerCase();
  let hits = 0;
  for (const t of tokens) if (hay.includes(t)) hits += 1;
  return hits / tokens.length;
}

async function fetchJsonSafe(url, fetchImpl) {
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function searchWikipedia(query, limit, fetchImpl) {
  const data = await fetchJsonSafe(`https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=${limit}&format=json`, fetchImpl);
  if (!Array.isArray(data) || data.length < 4) return [];
  const [, titles, descs, links] = data;
  return links.slice(0, titles.length).map((link, i) => ({ url: link, title: titles[i] || link, snippet: descs[i] || "", source: "wikipedia" })).filter((r) => Boolean(r.url));
}

async function searchArxiv(query, limit, fetchImpl) {
  const res = await fetchImpl(`https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&start=0&max_results=${limit}`, {
    method: "GET", headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const xml = await res.text();
  const out = [];
  const entryRe = /<entry>([\s\S]*?)<\/entry>/gi;
  let m;
  while ((m = entryRe.exec(xml)) !== null && out.length < limit) {
    const idM = /<id>\s*([^<]+?)\s*<\/id>/i.exec(m[1]);
    const titleM = /<title>([\s\S]*?)<\/title>/i.exec(m[1]);
    const sumM = /<summary>([\s\S]*?)<\/summary>/i.exec(m[1]);
    if (idM) out.push({ url: idM[1].trim(), title: (titleM ? titleM[1] : idM[1]).replace(/\s+/g, " ").trim(), snippet: (sumM ? sumM[1] : "").replace(/\s+/g, " ").trim(), source: "arxiv" });
  }
  return out;
}

async function searchGithub(query, limit, fetchImpl) {
  const data = await fetchJsonSafe(`https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${limit}`, fetchImpl);
  return (Array.isArray(data?.items) ? data.items : []).slice(0, limit).map((item) => ({
    url: item.html_url, title: item.full_name || item.name || item.html_url, snippet: item.description || "", source: "github",
  }));
}

async function searchCrossref(query, limit, fetchImpl) {
  const data = await fetchJsonSafe(`https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${limit}`, fetchImpl);
  return (Array.isArray(data?.message?.items) ? data.message.items : []).slice(0, limit).map((item) => ({
    url: item.URL || (item.DOI ? `https://doi.org/${item.DOI}` : ""),
    title: Array.isArray(item.title) && item.title[0] ? item.title[0] : item.DOI || "CrossRef Work",
    snippet: item.abstract || (Array.isArray(item["container-title"]) ? item["container-title"][0] : "") || "",
    source: "crossref",
  })).filter((r) => Boolean(r.url));
}

export async function edgeWebSearch(query, opts = {}, _env = {}, fetchImpl = globalThis.fetch) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) throw new Error("web_search requires a non-empty query");
  const numResults = Math.max(1, Math.min(20, Number(opts.num_results || 8)));
  const perSource = Math.min(numResults, 5);
  const settled = await Promise.allSettled([
    searchWikipedia(cleanQuery, perSource, fetchImpl),
    searchArxiv(cleanQuery, perSource, fetchImpl),
    searchGithub(cleanQuery, perSource, fetchImpl),
    searchCrossref(cleanQuery, perSource, fetchImpl),
  ]);
  const byCanonical = new Map();
  for (const outcome of settled) {
    if (outcome.status !== "fulfilled" || !Array.isArray(outcome.value)) continue;
    for (const item of outcome.value) {
      if (!item || !item.url) continue;
      const canon = canonicalizeUrl(item.url);
      const cleanTitle = scrubPlainText(item.title || canon).slice(0, 240);
      const trust = computeTrustScore(canon);
      const score = Number((trust * 0.4 + tokenOverlapScore(cleanQuery, cleanTitle, item.snippet) * 0.6).toFixed(4));
      const existing = byCanonical.get(canon);
      if (!existing || score > existing.score) {
        byCanonical.set(canon, {
          url: item.url, canonical_url: canon, title: cleanTitle,
          snippet: scrubUntrustedText(item.snippet || cleanTitle, canon), source: item.source, trust_score: trust, score,
        });
      }
    }
  }
  const results = Array.from(byCanonical.values()).sort((a, b) => b.score - a.score).slice(0, numResults);
  return { ok: true, query: cleanQuery, count: results.length, results };
}

async function readBodyCapped(response, maxBytes = MAX_BODY_BYTES) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const buf = new Uint8Array(await response.arrayBuffer());
    return { text: new TextDecoder().decode(buf.subarray(0, maxBytes)), truncated: buf.byteLength > maxBytes };
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const remain = maxBytes - total;
    if (value.byteLength > remain) {
      chunks.push(value.subarray(0, remain));
      total += remain;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { merged.set(c, offset); offset += c.byteLength; }
  return { text: new TextDecoder().decode(merged), truncated };
}

export async function edgeWebFetch(urls, opts = {}, _env = {}, fetchImpl = globalThis.fetch) {
  const list = (Array.isArray(urls) ? urls : [urls]).filter((u) => typeof u === "string" && u.trim());
  if (list.length === 0) throw new Error("web_fetch requires at least one url");
  const timeoutMs = Math.max(500, Math.min(15000, Number(opts.timeout_ms || DEFAULT_TIMEOUT_MS)));
  const results = [];
  for (const rawUrl of list.slice(0, 10)) {
    let currentUrl = validatePublicHttpUrl(rawUrl);
    let response = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      response = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/json,text/plain;q=0.9,*/*;q=0.5" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("Location");
        await response.body?.cancel?.().catch(() => {});
        if (!location) break;
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new SsrfBlockedError("Invalid redirect Location", rawUrl);
        }
        currentUrl = validatePublicHttpUrl(nextUrl);
        if (hop === MAX_REDIRECTS) throw new SsrfBlockedError(`Exceeded max redirects (${MAX_REDIRECTS})`, rawUrl);
        continue;
      }
      break;
    }
    const { text, truncated } = await readBodyCapped(response, MAX_BODY_BYTES);
    results.push({
      requested_url: rawUrl, url: currentUrl, status: response.status,
      content_type: response.headers.get("Content-Type") || "text/plain", truncated, text: scrubUntrustedText(text, currentUrl),
    });
  }
  return { ok: true, count: results.length, results };
}
