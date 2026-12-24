// Effect classification for supervised actions. Classify by what the action does,
// not only by a label. Unknown effect is treated as risky.

import { blockedParameter } from "./catalog.js";

export const EFFECT_CLASSES = [
  "read", "annotate", "write", "send", "spend", "publish", "delete", "permission", "production", "unknown",
];
export const SAFE_EFFECTS = new Set(["read", "annotate"]);
export const SUPERVISION_LEVELS = ["observe", "propose", "ask", "step_by_step"];
export const SUPERVISION_RANK = {
  ask: 1,
  step_by_step: 2,
  propose: 3,
  observe: 4,
};
export const CANCEL_WINDOW_EFFECTS = new Set(["send", "publish"]);
export const ACTION_MODES = new Set(["live", "dry_run", "guide"]);
export const SURFACES = new Set(["web", "api", "record", "desktop"]);

const SECRET_KEY = /authorization|secret|token|api[_-]?key|service[_-]?key|password|passwd|private[_-]?key|hmac/i;
const SECRET_VALUE = /(sk_live_|sk_test_|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;
const KIND_TO_EFFECT = {
  send: "send",
  delete: "delete",
  publish: "publish",
  spend: "spend",
  handoff: "write",
  other: "read",
};

export function isSafeEffect(effect) {
  return SAFE_EFFECTS.has(effect);
}

export function needsHumanApproval(effect, supervisionLevel) {
  if (supervisionLevel === "observe") return effect !== "read" && effect !== "annotate";
  if (supervisionLevel === "propose") return true;
  if (supervisionLevel === "step_by_step") return true;
  if (!isSafeEffect(effect)) return true;
  return false;
}

export function classifyEffect(input) {
  const signals = [];
  const declared = typeof input?.effect_class === "string" ? input.effect_class : "";
  if (EFFECT_CLASSES.includes(declared)) signals.push(declared);

  const method = String(input?.http_method || input?.method || "").toUpperCase();
  if (method === "GET" || method === "HEAD") signals.push("read");
  if (method === "POST" || method === "PUT" || method === "PATCH") signals.push("write");
  if (method === "DELETE") signals.push("delete");

  const intent = String(input?.intent || input?.ui_intent || "").toLowerCase();
  if (intent === "read" || intent === "extract" || intent === "navigate" || intent === "observe") signals.push("read");
  if (intent === "annotate" || intent === "highlight" || intent === "guide") signals.push("annotate");
  if (intent === "write" || intent === "fill" || intent === "click" || intent === "edit") signals.push("write");
  if (intent === "send" || intent === "email" || intent === "message") signals.push("send");
  if (intent === "spend" || intent === "purchase" || intent === "pay") signals.push("spend");
  if (intent === "publish") signals.push("publish");
  if (intent === "delete" || intent === "remove") signals.push("delete");
  if (intent === "permission" || intent === "grant" || intent === "share") signals.push("permission");
  if (intent === "production" || intent === "deploy") signals.push("production");
  if (intent === "submit") signals.push("write");

  if (input?.data_leaves_app === true) signals.push("send");
  if (input?.tool && typeof input.tool === "object") {
    const kind = input.tool.action_kind;
    if (typeof kind === "string" && KIND_TO_EFFECT[kind]) signals.push(KIND_TO_EFFECT[kind]);
    if (input.tool.cost_class && input.tool.cost_class !== "free") signals.push("spend");
    if (input.tool.compliance_tag === "not_allowed") signals.push("unknown");
    if (input.tool.compliance_tag === "risky") signals.push("unknown");
  }

  const unique = [...new Set(signals.filter((item) => EFFECT_CLASSES.includes(item)))];
  if (unique.length === 0) return { effect_class: "unknown", risky: true, signals: unique };
  if (unique.includes("unknown")) return { effect_class: "unknown", risky: true, signals: unique };

  const rank = {
    read: 1,
    annotate: 2,
    write: 3,
    permission: 4,
    production: 5,
    publish: 6,
    send: 7,
    spend: 8,
    delete: 9,
    unknown: 10,
  };
  unique.sort((a, b) => rank[b] - rank[a]);
  const effect = unique[0];
  return { effect_class: effect, risky: !isSafeEffect(effect), signals: unique };
}

export function containsSecret(value, secrets = []) {
  return walkSecret(value, secrets);
}

function walkSecret(value, secrets) {
  if (typeof value === "string") {
    if (SECRET_VALUE.test(value)) return true;
    for (const secret of secrets) {
      if (secret && value.includes(secret)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) return value.some((item) => walkSecret(item, secrets));
  if (!value || typeof value !== "object") return false;
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) return true;
    if (walkSecret(item, secrets)) return true;
  }
  return false;
}

export function destinationPolicy(target, payload, env, clock) {
  if (!target || target.surface !== "web") return { ok: true };
  const base = inspectWebTarget(target, payload, env);
  if (!base.ok) return base;
  const fixtures = parseFixtures(env);
  const rule = fixtures[base.locator] || fixtures[base.host] || fixtures[`${base.origin}`] || null;
  if (!rule) {
    return {
      ...base,
      ok: false,
      status: 403,
      code: "robots_unchecked",
      message: "robots.txt could not be checked.",
      pendingFetch: true,
      clock,
    };
  }
  return applyDestinationRule(rule, payload, env, clock, base);
}

export async function checkDestination(target, payload, env, clock) {
  const first = destinationPolicy(target, payload, env, clock);
  if (first.ok || !first.pendingFetch) return first;
  const fetched = await fetchRobotsTxt(env, first.origin);
  if (!fetched.ok) {
    return { ok: false, status: 403, code: "robots_unchecked", message: "robots.txt could not be checked." };
  }
  const path = first.path || "/";
  if (!robotsAllows(fetched.text, path)) {
    return { ok: false, status: 403, code: "robots_disallowed", message: "robots.txt disallows this web action." };
  }
  const terms = siteTermsStatus(env, first.host, first.locator);
  if (terms === "deny") {
    return { ok: false, status: 403, code: "terms_disallowed", message: "Site terms disallow this web action." };
  }
  if (terms !== "allow") {
    return { ok: false, status: 403, code: "terms_unchecked", message: "Site terms could not be checked." };
  }
  const limit = Number(env?.LUMINARA_WEB_RATE_LIMIT_PER_MINUTE);
  const maxHits = Number.isInteger(limit) && limit > 0 ? limit : 30;
  return { ok: true, host: first.host, maxHits, clock };
}

function inspectWebTarget(target, payload, env) {
  if (blockedParameter(payload) || blockedParameter(target)) {
    return { ok: false, status: 400, code: "blocked_parameter", message: "Proxy, CAPTCHA, or robots override parameters are refused." };
  }
  const locator = String(target.locator || "");
  let parsed;
  try {
    parsed = new URL(locator);
  } catch {
    return { ok: false, status: 400, code: "invalid_target", message: "Web locator must be a URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, status: 400, code: "invalid_target", message: "Web locator must be a URL." };
  }
  if (isPrivateHost(parsed.hostname)) {
    return { ok: false, status: 403, code: "private_locator", message: "Loopback, link-local, and private web locators are refused." };
  }
  if (payload && (payload.captcha || payload.human_check || payload.captcha_required)) {
    return { ok: false, status: 409, code: "human_check_required", message: "A human-only check stopped the job. Ask the person." };
  }
  return {
    ok: true,
    locator,
    host: parsed.host,
    hostname: parsed.hostname,
    origin: parsed.origin,
    path: parsed.pathname || "/",
  };
}

function applyDestinationRule(rule, payload, env, clock, base) {
  if (rule && rule.captcha === true) {
    return { ok: false, status: 409, code: "human_check_required", message: "A human-only check stopped the job. Ask the person." };
  }
  if (rule && rule.robots === "deny") {
    return { ok: false, status: 403, code: "robots_disallowed", message: "robots.txt disallows this web action." };
  }
  if (!rule || (rule.robots !== "allow" && rule.robots !== "deny")) {
    return { ok: false, status: 403, code: "robots_unchecked", message: "robots.txt could not be checked." };
  }
  if (rule && rule.terms === "deny") {
    return { ok: false, status: 403, code: "terms_disallowed", message: "Site terms disallow this web action." };
  }
  if (!rule || (rule.terms !== "allow" && rule.terms !== "deny")) {
    return { ok: false, status: 403, code: "terms_unchecked", message: "Site terms could not be checked." };
  }
  if (rule && rule.automation === "deny") {
    return { ok: false, status: 403, code: "automation_blocked", message: "This site forbids automated access." };
  }
  const limit = Number(env?.LUMINARA_WEB_RATE_LIMIT_PER_MINUTE);
  const maxHits = Number.isInteger(limit) && limit > 0 ? limit : 30;
  return { ok: true, host: base.host, maxHits, clock };
}

export function isPrivateHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0") return true;
  if (host === "::1" || host === "[::1]") return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const parts = ipv4.slice(1).map((item) => Number(item));
    if (parts.some((item) => item > 255)) return true;
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return false;
  }
  if (host.includes(":")) {
    if (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd") || host === "::1") return true;
  }
  return false;
}

export function robotsAllows(text, path) {
  const lines = String(text || "").split(/\r?\n/);
  let inStar = false;
  let sawAgent = false;
  const rules = [];
  for (const raw of lines) {
    const line = raw.split("#", 1)[0].trim();
    if (!line || !line.includes(":")) continue;
    const idx = line.indexOf(":");
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === "user-agent") {
      if (sawAgent && rules.length) break;
      inStar = value === "*";
      sawAgent = true;
      continue;
    }
    if (!inStar) continue;
    if (field === "allow" || field === "disallow") rules.push({ type: field, path: value });
  }
  const target = path || "/";
  let decision = true;
  let matched = -1;
  for (const rule of rules) {
    if (!rule.path) continue;
    if (target === rule.path || target.startsWith(rule.path)) {
      if (rule.path.length >= matched) {
        matched = rule.path.length;
        decision = rule.type === "allow";
      }
    }
  }
  return decision;
}

async function fetchRobotsTxt(env, origin) {
  const fetchImpl = env?.ENVIRONMENT === "test" ? env.FETCH : (env?.FETCH || globalThis.fetch);
  if (typeof fetchImpl !== "function") return { ok: false };
  try {
    const res = await fetchImpl(`${origin}/robots.txt`, { method: "GET" });
    if (!res) return { ok: false };
    if (res.status === 404) return { ok: true, text: "" };
    if (!res.ok) return { ok: false };
    const text = await res.text();
    return { ok: true, text };
  } catch {
    return { ok: false };
  }
}

function siteTermsStatus(env, host, locator) {
  const fixtures = parseFixtures(env);
  const rule = fixtures[locator] || fixtures[host] || null;
  if (rule && (rule.terms === "allow" || rule.terms === "deny")) return rule.terms;
  const terms = parseTerms(env);
  if (terms[locator] === "allow" || terms[locator] === "deny") return terms[locator];
  if (terms[host] === "allow" || terms[host] === "deny") return terms[host];
  return "unknown";
}

export function supervisionCanMove(fromLevel, toLevel, human) {
  if (!SUPERVISION_LEVELS.includes(fromLevel) || !SUPERVISION_LEVELS.includes(toLevel)) return false;
  if (fromLevel === toLevel) return true;
  const tighter = SUPERVISION_RANK[toLevel] > SUPERVISION_RANK[fromLevel];
  if (tighter) return true;
  return human === true;
}

function parseFixtures(env) {
  if (!env || env.DESTINATION_FIXTURES == null || env.DESTINATION_FIXTURES === "") return {};
  if (typeof env.DESTINATION_FIXTURES === "object") return env.DESTINATION_FIXTURES;
  try {
    const parsed = JSON.parse(env.DESTINATION_FIXTURES);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function parseTerms(env) {
  if (!env || env.SITE_TERMS == null || env.SITE_TERMS === "") return {};
  if (typeof env.SITE_TERMS === "object") return env.SITE_TERMS;
  try {
    const parsed = JSON.parse(env.SITE_TERMS);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
