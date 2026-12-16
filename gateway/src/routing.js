import { callProvider } from "./provider.js";
import { isListed } from "./catalog.js";
import { toCents } from "./payments.js";

const CLOSED = "closed";
const OPEN = "open";
const HALF = "half_open";
const PROBING = "probing";
const STOP_CODES = new Set(["robots_refused", "rate_limited", "blocked_page", "publisher_402"]);
const CALLER_ERROR_CODES = new Set(["tenant_oauth_required", "invalid_input"]);

export async function executeTool(ctx) {
  const { db, env, tool, tools, input, app, tenantId, inputSha, clock, secrets } = ctx;
  const cached = await readCache(db, app, tenantId, tool.id, inputSha, clock);
  if (ctx.cacheOnly && !cached) {
    return { ok: false, cached: false, called: false, cacheMiss: true, body: null, cost: null, answered: null, attempts: [], pricier: null };
  }
  if (cached) {
    return {
      ok: true,
      cached: true,
      called: false,
      body: JSON.parse(cached.body_json),
      cost: { amount: 0, currency: tool.price?.currency || "USD" },
      answered: { id: cached.answered_tool_id, provider: cached.provider, docs_url: cached.docs_url },
      attempts: [{ tool_id: cached.answered_tool_id, provider: cached.provider, result: "cache" }],
      pricier: null,
    };
  }
  const attempts = [];
  let pricier = null;
  for (const candidate of chain(tool, tools)) {
    const skip = skipReason(candidate, tool, candidate.id === tool.id);
    if (skip) {
      attempts.push({ tool_id: candidate.id, provider: candidate.provider, result: skip });
      if (skip === "skipped_pricier") pricier = candidate;
      continue;
    }
    const allowed = await circuitAllows(db, candidate.provider, clock, env);
    if (!allowed) {
      attempts.push({ tool_id: candidate.id, provider: candidate.provider, result: "skipped_circuit" });
      continue;
    }
    const started = Date.now();
    let result;
    try {
      result = await callProvider(env, candidate, input, secrets, ctx.callContext);
    } catch {
      result = { called: true, ok: false, code: "provider_failed", status: 0, body: null, cost: null };
    }
    const latency = Math.max(0, Date.now() - started);
    if (!result.ok && CALLER_ERROR_CODES.has(result.code)) {
      attempts.push({
        tool_id: candidate.id,
        provider: candidate.provider,
        result: "failed",
        code: result.code,
      });
      return {
        ok: false,
        stopped: true,
        cached: false,
        called: false,
        body: null,
        cost: null,
        answered: null,
        attempts,
        pricier: null,
        status: result.code === "tenant_oauth_required" ? 401 : 400,
        code: result.code,
      };
    }
    await recordHealth(db, candidate, result.ok === true, result.code || (result.ok ? null : "provider_failed"), latency, clock, env);
    attempts.push({
      tool_id: candidate.id,
      provider: candidate.provider,
      result: result.ok ? "ok" : "failed",
      code: result.ok ? null : (result.code || "provider_failed"),
    });
    if (!result.ok && STOP_CODES.has(result.code)) {
      return {
        ok: false,
        stopped: true,
        cached: false,
        called: true,
        body: result.body,
        cost: null,
        answered: { id: candidate.id, provider: candidate.provider, docs_url: candidate.docs_url },
        attempts,
        pricier: null,
        status: result.status,
        code: result.code,
      };
    }
    if (result.ok) {
      await writeCache(db, app, tenantId, tool, candidate, inputSha, result.body, clock);
      return {
        ok: true,
        cached: false,
        called: true,
        body: result.body,
        cost: result.cost || null,
        answered: { id: candidate.id, provider: candidate.provider, docs_url: candidate.docs_url },
        attempts,
        pricier: null,
        status: result.status,
        code: null,
      };
    }
  }
  return { ok: false, stopped: false, cached: false, called: attempts.some((item) => item.result === "failed"), body: null, cost: null, answered: null, attempts, pricier, code: "provider_failed", status: 502 };
}

export async function healthReport(db) {
  const rows = await db.prepare(
    `SELECT provider, success_count, failure_count, consecutive_failures, latency_ms_total, latency_samples,
            circuit, opened_at, recent_errors, updated_at
     FROM provider_health ORDER BY provider`,
  ).all();
  return (rows.results || []).map((row) => {
    const samples = Number(row.success_count) + Number(row.failure_count);
    const latencySamples = Number(row.latency_samples) || 0;
    return {
      provider: row.provider,
      success_count: Number(row.success_count),
      failure_count: Number(row.failure_count),
      success_rate: samples === 0 ? null : Number(row.success_count) / samples,
      latency_ms: latencySamples === 0 ? null : Math.round(Number(row.latency_ms_total) / latencySamples),
      circuit: row.circuit,
      opened_at: row.opened_at,
      recent_errors: parseErrors(row.recent_errors),
      updated_at: row.updated_at,
    };
  });
}

export function answerExcerpt(answered, cached) {
  const cachedText = cached ? " cached" : "";
  return `answered by ${answered.id} provider ${answered.provider}${cachedText}`.slice(0, 500);
}

function chain(tool, tools) {
  const byId = new Map((tools || []).map((item) => [item.id, item]));
  const out = [tool];
  const seen = new Set([tool.id]);
  for (const id of Array.isArray(tool.fallback) ? tool.fallback : []) {
    if (seen.has(id)) continue;
    seen.add(id);
    const next = byId.get(id);
    if (next) out.push(next);
  }
  return out;
}

function skipReason(candidate, requested, isPrimary) {
  if (!isPrimary && candidate.compliance_tag === "not_allowed") return "skipped_not_allowed";
  if (!isPrimary && !isListed(candidate)) return "skipped_hidden";
  if (candidate.allowlisted !== true) return "skipped_not_allowlisted";
  if (!isPrimary && isPricier(candidate, requested)) return "skipped_pricier";
  return null;
}

export function isPricier(next, current) {
  const nextCents = priceCents(next);
  const currentCents = priceCents(current);
  if (nextCents === null) return true;
  if (currentCents === null) return true;
  return nextCents > currentCents;
}

function priceCents(tool) {
  return toCents(tool?.price?.amount);
}

async function circuitAllows(db, provider, clock, env) {
  const row = await db.prepare("SELECT circuit, opened_at FROM provider_health WHERE provider = ?").bind(provider).first();
  if (!row || row.circuit === CLOSED) return true;
  if (row.circuit === PROBING) return false;
  const openSeconds = positiveInt(env.LUMINARA_CIRCUIT_OPEN_SECONDS, 30);
  const ready = row.opened_at && Date.parse(row.opened_at) + openSeconds * 1000 <= clock * 1000;
  if (row.circuit === OPEN && !ready) return false;
  if (row.circuit === OPEN && ready) {
    const moved = await db.prepare(
      "UPDATE provider_health SET circuit = ? WHERE provider = ? AND circuit = ?",
    ).bind(HALF, provider, OPEN).run();
    if (!moved.meta || moved.meta.changes !== 1) return false;
  }
  const probe = await db.prepare(
    "UPDATE provider_health SET circuit = ? WHERE provider = ? AND circuit = ?",
  ).bind(PROBING, provider, HALF).run();
  return Boolean(probe.meta && probe.meta.changes === 1);
}

async function recordHealth(db, tool, ok, code, latencyMs, clock, env) {
  const existing = await db.prepare("SELECT * FROM provider_health WHERE provider = ?").bind(tool.provider).first();
  const recent = parseErrors(existing?.recent_errors);
  if (!ok) recent.push({ at: new Date(clock * 1000).toISOString(), code: code || "provider_failed", tool_id: tool.id });
  const trimmed = recent.slice(-5);
  const successCount = Number(existing?.success_count || 0) + (ok ? 1 : 0);
  const failureCount = Number(existing?.failure_count || 0) + (ok ? 0 : 1);
  const consecutive = ok ? 0 : Number(existing?.consecutive_failures || 0) + 1;
  const latencyTotal = Number(existing?.latency_ms_total || 0) + latencyMs;
  const latencySamples = Number(existing?.latency_samples || 0) + 1;
  const threshold = positiveInt(env.LUMINARA_CIRCUIT_FAILURES, 3);
  let circuit = CLOSED;
  let openedAt = null;
  if (!ok && consecutive >= threshold) {
    circuit = OPEN;
    openedAt = new Date(clock * 1000).toISOString();
  }
  const now = new Date(clock * 1000).toISOString();
  await db.prepare(
    `INSERT INTO provider_health (
       provider, success_count, failure_count, consecutive_failures, latency_ms_total, latency_samples,
       circuit, opened_at, recent_errors, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider) DO UPDATE SET
       success_count = excluded.success_count,
       failure_count = excluded.failure_count,
       consecutive_failures = excluded.consecutive_failures,
       latency_ms_total = excluded.latency_ms_total,
       latency_samples = excluded.latency_samples,
       circuit = excluded.circuit,
       opened_at = excluded.opened_at,
       recent_errors = excluded.recent_errors,
       updated_at = excluded.updated_at`,
  ).bind(
    tool.provider,
    successCount,
    failureCount,
    consecutive,
    latencyTotal,
    latencySamples,
    circuit,
    openedAt,
    JSON.stringify(trimmed),
    now,
  ).run();
}

async function readCache(db, app, tenantId, toolId, inputSha, clock) {
  const row = await db.prepare(
    `SELECT answered_tool_id, provider, docs_url, body_json, expires_at FROM response_cache
     WHERE app = ? AND tenant_id = ? AND tool_id = ? AND input_sha256 = ?`,
  ).bind(app, tenantId, toolId, inputSha).first();
  if (!row) return null;
  if (Date.parse(row.expires_at) <= clock * 1000) return null;
  return row;
}

async function writeCache(db, app, tenantId, requested, answered, inputSha, body, clock) {
  const ttl = Number(requested.cache_ttl_seconds);
  if (!Number.isFinite(ttl) || ttl <= 0) return;
  const now = new Date(clock * 1000).toISOString();
  const expires = new Date((clock + Math.floor(ttl)) * 1000).toISOString();
  await db.prepare(
    `INSERT INTO response_cache (
       app, tenant_id, tool_id, input_sha256, body_json, answered_tool_id, provider, docs_url, expires_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(app, tenant_id, tool_id, input_sha256) DO UPDATE SET
       body_json = excluded.body_json,
       answered_tool_id = excluded.answered_tool_id,
       provider = excluded.provider,
       docs_url = excluded.docs_url,
       expires_at = excluded.expires_at,
       created_at = excluded.created_at`,
  ).bind(
    app, tenantId, requested.id, inputSha, JSON.stringify(body ?? null),
    answered.id, answered.provider, answered.docs_url, expires, now,
  ).run();
}

function parseErrors(value) {
  if (!value) return [];
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return n;
}
