import catalogFile from "../catalog/tools.json" with { type: "json" };

const BLOCKED_KEY = /^(proxy|proxies|captcha|captcha_token|robots|robots_txt|ignore_robots|robots_override|override_robots|stealth|anti_bot)$/i;

const COMPLIANCE = new Set(["fine", "risky", "not_allowed"]);
const COST = new Set(["free", "paid", "unknown"]);
const ACTION_KINDS = new Set(["send", "delete", "publish", "spend", "handoff", "other"]);

export function loadCatalog() {
  assertCatalog(catalogFile);
  return catalogFile;
}

export function catalogForEnv(env) {
  const base = loadCatalog();
  if (!env || env.ENVIRONMENT !== "test" || env.CATALOG_JSON == null || env.CATALOG_JSON === "") return base;
  const parsed = typeof env.CATALOG_JSON === "string" ? JSON.parse(env.CATALOG_JSON) : env.CATALOG_JSON;
  const extra = Array.isArray(parsed) ? parsed : parsed.tools;
  if (!Array.isArray(extra)) return base;
  const known = new Set(base.tools.map((tool) => tool.id));
  const added = extra.filter((tool) => tool && typeof tool.provider === "string" && (tool.provider === "test" || tool.provider === "replay" || tool.provider.startsWith("test-")) && typeof tool.id === "string" && !known.has(tool.id));
  return { version: base.version, tools: base.tools.concat(added) };
}

export function assertCatalog(catalog) {
  if (!catalog || !Array.isArray(catalog.tools) || catalog.tools.length === 0) {
    throw new Error("catalog tools missing");
  }
  const ids = new Set();
  for (const tool of catalog.tools) {
    if (!tool || typeof tool.id !== "string" || !tool.id || ids.has(tool.id)) {
      throw new Error("catalog tool id invalid");
    }
    ids.add(tool.id);
    if (typeof tool.job !== "string" || !tool.job) throw new Error("catalog job invalid");
    if (!Array.isArray(tool.apps) || tool.apps.length === 0) throw new Error("catalog apps invalid");
    if (!COMPLIANCE.has(tool.compliance_tag)) throw new Error("catalog compliance invalid");
    if (!COST.has(tool.cost_class)) throw new Error("catalog cost class invalid");
    if (!tool.price || typeof tool.price !== "object") throw new Error("catalog price invalid");
    if (typeof tool.price.verified !== "boolean") throw new Error("catalog price verified must be boolean");
    if (tool.price.amount !== null && (typeof tool.price.amount !== "number" || !Number.isFinite(tool.price.amount) || tool.price.amount < 0)) {
      throw new Error("catalog price amount must be null or a non-negative number");
    }
    if (tool.price.verified && tool.price.amount === null) {
      throw new Error("verified catalog price requires a numeric amount");
    }
    if (typeof tool.price.currency !== "string" || tool.price.currency.length !== 3) {
      throw new Error("catalog price currency must be a 3-letter code");
    }
    if (typeof tool.docs_url !== "string" || !tool.docs_url.startsWith("https://")) {
      throw new Error("catalog docs url invalid");
    }
    if (typeof tool.verified_date !== "string") throw new Error("catalog verified date invalid");
    if (typeof tool.reviewer_note !== "string") throw new Error("catalog reviewer note invalid");
    if (tool.action_kind !== undefined && !ACTION_KINDS.has(tool.action_kind)) {
      throw new Error("catalog action kind invalid");
    }
  }
}

export function isListed(tool) {
  if (!tool || tool.compliance_tag === "not_allowed") return false;
  if (tool.compliance_tag === "risky" && !String(tool.reviewer_note || "").trim()) return false;
  return true;
}

export function approvalRequired(tool, env) {
  const threshold = Number(env?.LUMINARA_SPEND_THRESHOLD_AMOUNT ?? "0");
  const limit = Number.isFinite(threshold) ? threshold : 0;
  if (!tool || tool.cost_class !== "free") return true;
  const amount = tool.price?.amount;
  if (typeof amount !== "number") return true;
  return amount > limit;
}

export function whyListed(tool, env) {
  if (tool.compliance_tag === "risky") return "Risky, and a reviewer note is recorded.";
  if (approvalRequired(tool, env)) return "Free only when the price is a number at or under the spend threshold.";
  if (tool.cost_class === "free") return "Compliant and free.";
  return "Listed with its compliance tag and price.";
}

export function filterTools(tools, { job, app } = {}) {
  const wantedJob = typeof job === "string" ? job.trim().toLowerCase() : "";
  const wantedApp = typeof app === "string" ? app.trim().toLowerCase() : "";
  return tools
    .filter((tool) => isListed(tool))
    .filter((tool) => !wantedJob || String(tool.job).toLowerCase() === wantedJob)
    .filter((tool) => !wantedApp || tool.apps.map((item) => String(item).toLowerCase()).includes(wantedApp))
    .slice()
    .sort((a, b) => String(a.job).localeCompare(String(b.job)) || String(a.id).localeCompare(String(b.id)));
}

export function publicSummary(tool, env) {
  return {
    id: tool.id,
    job: tool.job,
    description: tool.description,
    apps: tool.apps,
    cost_class: tool.cost_class,
    price: tool.price,
    compliance_tag: tool.compliance_tag,
    approval_required: approvalRequired(tool, env),
    allowlisted: tool.allowlisted === true,
    why: whyListed(tool, env),
  };
}

export function publicDetail(tool, env) {
  return {
    ...publicSummary(tool, env),
    inputs_schema: tool.inputs_schema,
    limits: tool.limits || {},
    docs_url: tool.docs_url,
    verified_date: tool.verified_date,
    reviewer_note: tool.reviewer_note,
    provider: tool.provider,
    cache_ttl_seconds: Number(tool.cache_ttl_seconds) > 0 ? Number(tool.cache_ttl_seconds) : 0,
    fallback: Array.isArray(tool.fallback) ? tool.fallback : [],
  };
}

export function blockedParameter(value) {
  const found = [];
  walk(value, found);
  return found.length > 0;
}

function walk(value, found) {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, found);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (BLOCKED_KEY.test(key)) found.push(key);
    walk(item, found);
  }
}

export function validateInput(schema, value) {
  const error = checkSchema(schema, value, "input");
  return error ? { ok: false, message: error } : { ok: true };
}

function checkSchema(schema, value, path) {
  if (!schema || typeof schema !== "object") return null;
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return `${path} must be an object`;
    const props = schema.properties || {};
    for (const key of schema.required || []) {
      if (value[key] === undefined || value[key] === null) return `${path}.${key} is required`;
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) return `${path}.${key} is not allowed`;
      }
    }
    for (const [key, child] of Object.entries(props)) {
      if (value[key] === undefined) continue;
      const problem = checkSchema(child, value[key], `${path}.${key}`);
      if (problem) return problem;
    }
    return null;
  }
  if (schema.type === "string") {
    if (typeof value !== "string") return `${path} must be a string`;
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} is too short`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} is too long`;
    return null;
  }
  if (schema.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) return `${path} must be an integer`;
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} is below the minimum`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} is above the maximum`;
    return null;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return `${path} must be an array`;
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path} has too few items`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} has too many items`;
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        const problem = checkSchema(schema.items, value[i], `${path}[${i}]`);
        if (problem) return problem;
      }
    }
    return null;
  }
  return null;
}
