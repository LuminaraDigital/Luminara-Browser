/**
 * Luminara Browser v5.0.0 - Durable Object for MCP Session Affinity, Rate Limiting, JTI Replay Guard & SSE
 * Compatible with Cloudflare Durable Objects SQLite/KV storage (`ctx.storage`).
 */

const encoder = new TextEncoder();
const DEFAULT_RATE_LIMIT_MAX = 60;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_RATE_LIMIT_KEYS = 1024;
const MAX_SPENT_JTIS = 2000;
const MAX_SSE_STREAMS = 32;

function jsonReply(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function getCallerId(request, body = null, url = null) {
  return String(
    request.headers.get("X-Luminara-Client-Id") ||
      (body && body.client_id) ||
      (url && url.searchParams.get("client_id")) ||
      ""
  ).trim();
}

export class McpSessionDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.storage = ctx.storage;
    this.env = env || {};
    this.sseWriters = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "POST" && path === "/internal/consume-jti") return this._handleConsumeJti(request);
    if (request.method === "POST" && path === "/internal/init") return this._handleInit(request);
    if (request.method === "GET" && path === "/internal/session") return this._handleGetSession(request, url);
    if (request.method === "POST" && path === "/internal/rate-limit") return this._handleRateLimit(request);
    if (request.method === "GET" && path === "/internal/sse") return this._handleSse(request, url);
    if (request.method === "POST" && path === "/internal/publish") return this._handlePublish(request);
    if (request.method === "DELETE" && path === "/internal/session") return this._handleDelete(request, url);
    return jsonReply({ error: "not_found", path }, 404);
  }

  async _handleConsumeJti(request) {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return jsonReply({ ok: false, error: "invalid_json" }, 400);
    }
    const jti = String(body.jti || "").trim();
    if (!jti) return jsonReply({ ok: false, error: "invalid_jti" }, 400);
    const now = Date.now();
    const expMs = Number(body.exp_ms || now + 300_000);
    const rawMap = (await this.storage.get("spent_jtis")) || {};
    const spent = {};
    for (const [k, v] of Object.entries(rawMap)) {
      if (typeof v === "number" && v > now) spent[k] = v;
    }
    if (Object.prototype.hasOwnProperty.call(spent, jti)) {
      await this.storage.put("spent_jtis", spent);
      return jsonReply({ ok: false, error: "replay" }, 409);
    }
    spent[jti] = expMs;
    const keys = Object.keys(spent);
    if (keys.length > MAX_SPENT_JTIS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_SPENT_JTIS)) delete spent[oldKey];
    }
    await this.storage.put("spent_jtis", spent);
    return jsonReply({ ok: true }, 200);
  }

  async _handleInit(request) {
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const callerId = getCallerId(request, body);
    if (!callerId) return jsonReply({ error: "missing_client_id" }, 403);
    const existing = await this.storage.get("session");
    if (existing) {
      if (existing.client_id !== callerId) return jsonReply({ error: "session_owner_mismatch" }, 403);
      if (existing.closed) return jsonReply({ error: "session_closed", session_id: existing.session_id }, 410);
      existing.last_seen_ms = Date.now();
      await this.storage.put("session", existing);
      return jsonReply({ ok: true, session: existing }, 200);
    }
    const now = Date.now();
    const session = {
      session_id: String(body.session_id || crypto.randomUUID()),
      client_id: callerId,
      profile: String(body.profile || "adaptive"),
      created_at_ms: Number(body.created_at_ms || now),
      last_seen_ms: now,
      closed: false,
    };
    await this.storage.put("session", session);
    return jsonReply({ ok: true, session }, 200);
  }

  async _requireOwnedSession(request, url = null, body = null) {
    const callerId = getCallerId(request, body, url);
    const session = await this.storage.get("session");
    if (!session) return { err: jsonReply({ error: "session_not_found" }, 404) };
    if (!callerId || session.client_id !== callerId) return { err: jsonReply({ error: "session_owner_mismatch" }, 403) };
    if (session.closed) return { err: jsonReply({ error: "session_closed", session_id: session.session_id }, 410) };
    return { session, callerId };
  }

  async _handleGetSession(request, url) {
    const { session, err } = await this._requireOwnedSession(request, url);
    if (err) return err;
    return jsonReply({ ok: true, session }, 200);
  }

  async _handleRateLimit(request) {
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const callerId = getCallerId(request, body);
    const session = await this.storage.get("session");
    if (session) {
      if (!callerId || session.client_id !== callerId) return jsonReply({ error: "session_owner_mismatch" }, 403);
      if (session.closed) return jsonReply({ error: "session_closed", session_id: session.session_id }, 410);
    } else if (body.require_initialized) {
      return jsonReply({ error: "session_not_found" }, 404);
    }

    const headerLimit = Number(request.headers.get("X-RateLimit-Limit") || 0);
    const envLimit = Number(this.env.MCP_RATE_LIMIT_MAX || DEFAULT_RATE_LIMIT_MAX);
    const limit = Math.max(1, Number(body.limit || headerLimit || envLimit || DEFAULT_RATE_LIMIT_MAX));
    const windowMs = Math.max(1000, Number(body.window_ms || this.env.MCP_RATE_LIMIT_WINDOW_MS || DEFAULT_RATE_LIMIT_WINDOW_MS));
    const now = Date.now();
    const rawBuckets = (await this.storage.get("ratelimit_buckets")) || {};
    const buckets = {};
    for (const [k, arr] of Object.entries(rawBuckets)) {
      if (!Array.isArray(arr)) continue;
      const pruned = arr.filter((ts) => typeof ts === "number" && ts > now - windowMs);
      if (pruned.length > 0) buckets[k] = pruned;
    }

    const keys = [];
    if (body.session_id) keys.push(`sess:${String(body.session_id)}`);
    if (body.client_ip) keys.push(`ip:${String(body.client_ip)}`);
    if (keys.length === 0) keys.push("default");

    for (const key of keys) {
      const active = buckets[key] || [];
      if (active.length >= limit) {
        const retryAfter = Math.max(1, Math.ceil((active[0] + windowMs - now) / 1000));
        await this.storage.put("ratelimit_buckets", buckets);
        return jsonReply({ error: "rate_limit_exceeded", retry_after: retryAfter, limit, window_ms: windowMs }, 429, { "Retry-After": String(retryAfter) });
      }
    }

    for (const key of keys) {
      const next = [...(buckets[key] || []), now];
      delete buckets[key];
      buckets[key] = next;
    }
    const allKeys = Object.keys(buckets);
    if (allKeys.length > MAX_RATE_LIMIT_KEYS) {
      for (const oldKey of allKeys.slice(0, allKeys.length - MAX_RATE_LIMIT_KEYS)) delete buckets[oldKey];
    }
    if (session) {
      session.last_seen_ms = now;
      await this.storage.put("session", session);
    }
    await this.storage.put("ratelimit_buckets", buckets);
    const remaining = Math.max(0, limit - buckets[keys[0]].length);
    return jsonReply({ ok: true, limit, remaining }, 200);
  }

  async _handleSse(request, url) {
    const { session, err } = await this._requireOwnedSession(request, url);
    if (err) return err;
    if (this.sseWriters.size >= MAX_SSE_STREAMS) {
      return jsonReply({ error: "too_many_sse_streams" }, 429, { "Retry-After": "5" });
    }
    const sessionId = url.searchParams.get("sessionId") || session.session_id || "";
    const messagesEndpoint = url.searchParams.get("messagesEndpoint") || "/mcp/messages";
    const connId = crypto.randomUUID();
    const initialPayload = `:connected\n\nevent: endpoint\ndata: ${messagesEndpoint}?sessionId=${encodeURIComponent(sessionId)}\n\n`;

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      const ctrl = this.sseWriters.get(connId);
      this.sseWriters.delete(connId);
      if (ctrl) {
        try { ctrl.close(); } catch {}
      }
    };

    const readable = new ReadableStream({
      start: (controller) => {
        if (request.signal?.aborted) {
          closed = true;
          try { controller.close(); } catch {}
          return;
        }
        this.sseWriters.set(connId, controller);
        controller.enqueue(encoder.encode(initialPayload));
        if (request.signal) request.signal.addEventListener("abort", cleanup, { once: true });
      },
      cancel: () => {
        this.sseWriters.delete(connId);
        closed = true;
      },
    });

    return new Response(readable, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "Mcp-Session-Id": sessionId },
    });
  }

  async _handlePublish(request) {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return jsonReply({ error: "invalid_json" }, 400);
    }
    const { err } = await this._requireOwnedSession(request, null, body);
    if (err) return err;
    const eventName = String(body.event || "message").replace(/[\r\n]/g, "");
    const dataText = typeof body.data === "string" ? body.data : JSON.stringify(body.data ?? {});
    const frame = encoder.encode(`event: ${eventName}\ndata: ${dataText}\n\n`);
    let delivered = 0;
    const dead = [];
    for (const [connId, controller] of this.sseWriters.entries()) {
      try {
        controller.enqueue(frame);
        delivered += 1;
      } catch {
        dead.push(connId);
      }
    }
    for (const connId of dead) this.sseWriters.delete(connId);
    return jsonReply({ ok: true, delivered }, 200);
  }

  async _handleDelete(request, url) {
    const { session, err } = await this._requireOwnedSession(request, url);
    if (err) return err;
    await this.storage.put("session", { ...session, closed: true, closed_at_ms: Date.now() });
    for (const [connId, controller] of this.sseWriters.entries()) {
      this.sseWriters.delete(connId);
      try { controller.close(); } catch {}
    }
    return jsonReply({ ok: true, session_id: session.session_id, closed: true }, 200);
  }
}
