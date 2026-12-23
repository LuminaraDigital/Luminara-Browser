/**
 * Durable Object store for hosted API keys, quotas, crawl jobs, websets,
 * robots decisions, and per-host rate windows. One shard for the staging
 * preview. Tenant records are keyed by tenant id so callers cannot read
 * another tenant's jobs or websets.
 */

import { DurableObject } from "cloudflare:workers";
import { randomHex, sha256Hex, timingSafeEqualHex } from "./policy.js";

function json(payload, status = 200, extra = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

export class HostedApiDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.storage = ctx.storage;
    this.env = env || {};
  }

  async fetch(request) {
    if (new URL(request.url).pathname !== "/internal/rpc" || request.method !== "POST") {
      return json({ error: "not_found" }, 404);
    }
    let body = {};
    try {
      body = await request.json();
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    try {
      return await this._op(body || {});
    } catch (err) {
      return json({ error: "store_error" }, 500);
    }
  }

  async _op(body) {
    switch (body.op) {
      case "pi_budget":
        return this._piBudget(body);
      case "create_key":
        return this._createKey(body);
      case "verify_key":
        return this._verifyKey(body);
      case "ensure_tenant":
        return this._ensureTenant(body);
      case "meter":
        return this._meter(body);
      case "usage":
        return this._usage(body);
      case "host_acquire":
        return this._hostAcquire(body);
      case "robots_cache_get":
        return this._robotsGet(body);
      case "robots_cache_put":
        return this._robotsPut(body);
      case "robots_log_append":
        return this._robotsLog(body);
      case "robots_log_list":
        return json({ entries: (await this.storage.get(`rlog:${body.tenant_id}`)) || [] });
      case "job_save":
        return this._jobSave(body);
      case "job_get":
        return this._jobGet(body);
      case "webset_save":
        return this._websetSave(body);
      case "webset_get":
        return this._websetGet(body);
      default:
        return json({ error: "unknown_op" }, 400);
    }
  }

  async _piBudget({ day, client }) {
    // A single bounded record. No messages or raw IP addresses.
    const stored = await this.storage.get("pi:daily");
    const usage = stored?.day === day ? stored : { day, total: 0, clients: {} };
    const used = usage.clients[client] || 0;
    if (usage.total >= 100 || used >= 10) return json({ ok: false }, 429);
    usage.total++;
    usage.clients[client] = used + 1;
    await this.storage.put("pi:daily", usage);
    // Reuse the daily counter without persisting any new client information.
    return json({ ok: true, preferNvidia: used % 2 === 1 });
  }

  _limit() {
    const n = Number(this.env.HOSTED_QUOTA_LIMIT || 1000);
    return Number.isFinite(n) && n > 0 ? n : 1000;
  }

  _windowMs() {
    const n = Number(this.env.HOSTED_QUOTA_WINDOW_MS || 86_400_000);
    return Number.isFinite(n) && n > 0 ? n : 86_400_000;
  }

  async _createKey(body) {
    const label = String(body.label || "tenant").trim().slice(0, 64) || "tenant";
    const tenantId = String(body.tenant_id || "").trim() || `ten_${randomHex(8)}`;
    if (!/^ten_[0-9a-f]{16}$/.test(tenantId) && body.tenant_id) {
      return json({ error: "invalid_tenant_id" }, 400);
    }
    const keyId = randomHex(8);
    const secret = randomHex(32);
    const token = `lb_${keyId}.${secret}`;
    const now = Date.now();
    await this.storage.put(`key:${keyId}`, {
      tenant_id: tenantId,
      secret_hash: await sha256Hex(secret),
      label,
      created_at: now,
      revoked: false,
    });
    await this._ensureTenant({ tenant_id: tenantId, label });
    return json({ api_key: token, key_id: keyId, tenant_id: tenantId, label });
  }

  async _ensureTenant(body) {
    const tenantId = String(body.tenant_id || "");
    const existing = await this.storage.get(`tenant:${tenantId}`);
    if (existing) return json({ ok: true, tenant_id: tenantId, created: false });
    await this.storage.put(`tenant:${tenantId}`, {
      tenant_id: tenantId,
      label: String(body.label || ""),
      quota_limit: this._limit(),
      quota_used: 0,
      window_start_ms: Date.now(),
    });
    return json({ ok: true, tenant_id: tenantId, created: true });
  }

  async _verifyKey(body) {
    const token = String(body.token || "");
    const match = /^lb_([0-9a-f]{16})\.([0-9a-f]{64})$/.exec(token);
    const dummy = "0".repeat(64);
    const rec = match ? await this.storage.get(`key:${match[1]}`) : null;
    const presented = match ? await sha256Hex(match[2]) : dummy;
    const stored = rec && typeof rec.secret_hash === "string" ? rec.secret_hash : dummy;
    const ok = Boolean(rec) && !rec.revoked && timingSafeEqualHex(presented, stored);
    if (!ok) return json({ ok: false, error: "invalid_api_key" }, 401);
    return json({
      ok: true,
      tenant_id: rec.tenant_id,
      key_id: match[1],
      label: rec.label || "",
    });
  }

  async _meter(body) {
    const tenantId = String(body.tenant_id || "");
    const key = `tenant:${tenantId}`;
    let row = await this.storage.get(key);
    const now = Date.now();
    if (!row || now - Number(row.window_start_ms || 0) >= this._windowMs()) {
      row = {
        tenant_id: tenantId,
        label: row?.label || "",
        quota_limit: this._limit(),
        quota_used: 0,
        window_start_ms: now,
      };
    }
    if (row.quota_used >= row.quota_limit) {
      return json({ ok: false, status: "QUOTA_EXCEEDED", quota_used: row.quota_used, quota_limit: row.quota_limit }, 429);
    }
    row.quota_used += 1;
    await this.storage.put(key, row);
    return json({ ok: true, quota_used: row.quota_used, quota_limit: row.quota_limit });
  }

  async _usage(body) {
    const row = (await this.storage.get(`tenant:${body.tenant_id}`)) || null;
    if (!row) return json({ error: "not_found" }, 404);
    return json({
      tenant_id: row.tenant_id,
      quota_used: row.quota_used,
      quota_limit: row.quota_limit,
      window_start_ms: row.window_start_ms,
    });
  }

  async _hostAcquire(body) {
    const host = String(body.host || "").toLowerCase();
    const now = Date.now();
    const windowMs = Number(this.env.HOSTED_HOST_RATE_WINDOW_MS || 60_000);
    const max = Number(this.env.HOSTED_HOST_RATE_MAX || 30);
    const delayMs = Math.max(0, Number(body.crawl_delay_s || 0) * 1000);
    const key = `host:${host}`;
    const row = (await this.storage.get(key)) || { stamps: [], last_ms: 0 };
    const stamps = (row.stamps || []).filter((ts) => now - ts < windowMs);
    if (stamps.length >= max) {
      const retry = Math.ceil((stamps[0] + windowMs - now) / 1000);
      return json({ ok: false, status: "HOST_RATE_LIMITED", retry_after_s: Math.max(1, retry) }, 429);
    }
    if (delayMs > 0 && row.last_ms && now - row.last_ms < delayMs) {
      const retry = Math.ceil((row.last_ms + delayMs - now) / 1000);
      return json({ ok: false, status: "ROBOTS_CRAWL_DELAY", retry_after_s: Math.max(1, retry) }, 429);
    }
    stamps.push(now);
    await this.storage.put(key, { stamps, last_ms: now });
    return json({ ok: true });
  }

  async _robotsGet(body) {
    const record = await this.storage.get(`robots:${body.origin}`);
    if (!record || Date.now() - Number(record.fetched_at || 0) > 600_000) return json({ hit: false });
    return json({ hit: true, record });
  }

  async _robotsPut(body) {
    await this.storage.put(`robots:${body.origin}`, body.record);
    return json({ ok: true });
  }

  async _robotsLog(body) {
    const key = `rlog:${body.tenant_id}`;
    const entries = (await this.storage.get(key)) || [];
    entries.push(body.entry);
    await this.storage.put(key, entries.slice(-200));
    return json({ ok: true, logged: true });
  }

  async _jobSave(body) {
    const job = body.job;
    if (!job?.id || !job?.tenant_id) return json({ error: "invalid_job" }, 400);
    await this.storage.put(`job:${job.tenant_id}:${job.id}`, job);
    return json({ ok: true, id: job.id });
  }

  async _jobGet(body) {
    const job = await this.storage.get(`job:${body.tenant_id}:${body.id}`);
    if (!job) return json({ error: "not_found" }, 404);
    return json({ job });
  }

  async _websetSave(body) {
    const webset = body.webset;
    if (!webset?.id || !webset?.tenant_id) return json({ error: "invalid_webset" }, 400);
    await this.storage.put(`webset:${webset.tenant_id}:${webset.id}`, webset);
    return json({ ok: true, id: webset.id });
  }

  async _websetGet(body) {
    const webset = await this.storage.get(`webset:${body.tenant_id}:${body.id}`);
    if (!webset) return json({ error: "not_found" }, 404);
    return json({ webset });
  }
}
