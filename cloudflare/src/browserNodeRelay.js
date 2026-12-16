import { DurableObject } from "cloudflare:workers";

const PAIR_TTL_MS = 10 * 60 * 1000;
const RPC_TIMEOUT_MS = 45 * 1000;
const REGISTRY_NAME = "__pairing_registry__";

function jsonRes(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function constantTimeEqual(a, b) {
  if (!a || !b) return false;
  const ha = await sha256Hex(a);
  const hb = await sha256Hex(b);
  let diff = 0;
  for (let i = 0; i < ha.length; i += 1) {
    diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  }
  return diff === 0;
}

function randomHex(byteCount = 24) {
  const arr = new Uint8Array(byteCount);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomSixDigitCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

function bearerFrom(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return "";
}

async function hasMeshSecret(request, env) {
  const expected = String(env.LUMINARA_MESH_SECRET || "").trim();
  const supplied = (request.headers.get("X-Luminara-Mesh-Secret") || "").trim();
  if (!expected || !supplied) return false;
  return constantTimeEqual(expected, supplied);
}

export class BrowserNodeRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.pendingRpc = new Map();
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async _getMeta() {
    return (await this.ctx.storage.get("meta")) || null;
  }

  async _saveMeta(meta) {
    await this.ctx.storage.put("meta", meta);
  }

  _broadcastViewers(payload) {
    const raw = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets("viewer")) {
      try {
        ws.send(raw);
      } catch {
        // Ignore stale viewer sockets; close handler cleans them up.
      }
    }
  }

  _notifyNodeViewerCount() {
    const viewers = this.ctx.getWebSockets("viewer").length;
    const msg = JSON.stringify({ type: "viewer_state", viewers });
    for (const ws of this.ctx.getWebSockets("node")) {
      try {
        ws.send(msg);
      } catch {
        // Ignore stale node socket.
      }
    }
  }

  async _callNodeRpc(method, params) {
    const meta = await this._getMeta();
    if (!meta || meta.revoked) {
      return { ok: false, status: 403, code: "NODE_REVOKED", error: "Browser node is revoked" };
    }
    const nodes = this.ctx.getWebSockets("node");
    if (!nodes.length) {
      return { ok: false, status: 503, code: "NODE_OFFLINE", error: "Browser node is offline" };
    }
    const reqId = `rpc_${randomHex(8)}`;
    const nodeWs = nodes[nodes.length - 1];
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(reqId);
        resolve({ ok: false, status: 504, code: "RPC_TIMEOUT", error: `RPC timed out: ${method}` });
      }, RPC_TIMEOUT_MS);

      this.pendingRpc.set(reqId, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });

      try {
        nodeWs.send(JSON.stringify({ type: "rpc_request", reqId, method, params: params || {} }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(reqId);
        resolve({
          ok: false,
          status: 503,
          code: "NODE_OFFLINE",
          error: err instanceof Error ? err.message : "Failed to send RPC to node",
        });
      }
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/pair/start" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const accountId = String(body.accountId || "").trim();
      if (!accountId) return jsonRes({ ok: false, error: "accountId is required" }, 400);
      const label = String(body.label || "Luminara Desktop").slice(0, 80);
      const code = randomSixDigitCode();
      const nodeId = `lbn_${randomHex(10)}`;
      const expiresAt = Date.now() + PAIR_TTL_MS;
      await this.ctx.storage.put(`pair:${code}`, { code, nodeId, accountId, label, expiresAt });
      return jsonRes({ ok: true, code, nodeId, accountId, expiresAt });
    }

    if (path === "/pair/claim" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const code = String(body.code || "").trim();
      if (!/^\d{6}$/.test(code)) {
        return jsonRes({ ok: false, error: "A 6-digit pairing code is required" }, 400);
      }
      const record = await this.ctx.storage.get(`pair:${code}`);
      await this.ctx.storage.delete(`pair:${code}`);
      if (!record || record.expiresAt < Date.now()) {
        return jsonRes({ ok: false, error: "Pairing code is invalid or expired" }, 404);
      }
      const nodeToken = randomHex(32);
      const tokenHash = await sha256Hex(nodeToken);
      const nodeStub = this.env.BROWSER_NODE_RELAY.get(this.env.BROWSER_NODE_RELAY.idFromName(record.nodeId));
      const initRes = await nodeStub.fetch("https://mesh.internal/internal/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          nodeId: record.nodeId,
          accountId: record.accountId,
          tokenHash,
          nodeName: String(body.nodeName || record.label || "Luminara Desktop").slice(0, 80),
          version: String(body.version || "4.1.0").slice(0, 32),
          capabilities: Array.isArray(body.capabilities) ? body.capabilities.slice(0, 24) : [],
        }),
      });
      if (!initRes.ok) {
        return jsonRes({ ok: false, error: "Failed to initialize node relay" }, 500);
      }
      const baseOrigin = (this.env.BROWSER_CUSTOM_DOMAIN || "https://browser.luminarasuite.com").replace(/\/+$/, "");
      const wsOrigin = baseOrigin.replace(/^http/, "ws");
      return jsonRes({
        ok: true,
        nodeId: record.nodeId,
        accountId: record.accountId,
        nodeToken,
        wsUrl: `${wsOrigin}/mesh/node/${record.nodeId}/ws`,
        suiteUrl: this.env.SUITE_URL || "https://luminarasuite.com",
      });
    }

    if (path === "/internal/init" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const meta = {
        nodeId: String(body.nodeId || ""),
        accountId: String(body.accountId || ""),
        tokenHash: String(body.tokenHash || ""),
        nodeName: String(body.nodeName || "Luminara Desktop"),
        version: String(body.version || "4.1.0"),
        capabilities: Array.isArray(body.capabilities) ? body.capabilities : [],
        bots: [],
        createdAt: Date.now(),
        connectedAt: null,
        lastSeenAt: null,
        lastFrameAt: null,
        revoked: false,
      };
      await this._saveMeta(meta);
      return jsonRes({ ok: true, nodeId: meta.nodeId });
    }

    const meta = await this._getMeta();
    if (!meta) {
      return jsonRes({ ok: false, code: "NODE_NOT_FOUND", error: "Browser node not initialized" }, 404);
    }

    const reqAcct = (request.headers.get("X-Luminara-Account-Id") || "").trim();
    const isServiceCaller = request.headers.get("X-Luminara-Service-Auth") === "verified";
    if (isServiceCaller && reqAcct && reqAcct !== meta.accountId) {
      return jsonRes({ ok: false, error: "Account mismatch for browser node" }, 403);
    }

    if (path === "/revoke" && request.method === "POST") {
      meta.revoked = true;
      await this._saveMeta(meta);
      for (const ws of [...this.ctx.getWebSockets("node"), ...this.ctx.getWebSockets("viewer")]) {
        try {
          ws.close(1000, "revoked");
        } catch {
          // Ignore already-closed sockets.
        }
      }
      return jsonRes({ ok: true, revoked: true, nodeId: meta.nodeId });
    }

    if (path === "/node/ws") {
      if (meta.revoked) return jsonRes({ ok: false, error: "Node token revoked" }, 403);
      const token = bearerFrom(request) || url.searchParams.get("token") || "";
      const suppliedHash = token ? await sha256Hex(token) : "";
      if (!suppliedHash || !(await constantTimeEqual(suppliedHash, meta.tokenHash))) {
        return jsonRes({ ok: false, error: "Unauthorized node connection" }, 401);
      }
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return jsonRes({ ok: false, error: "WebSocket upgrade required" }, 426);
      }
      for (const oldWs of this.ctx.getWebSockets("node")) {
        try {
          oldWs.close(1000, "replaced");
        } catch {
          // Ignore stale socket.
        }
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["node"]);
      meta.connectedAt = Date.now();
      meta.lastSeenAt = meta.connectedAt;
      await this._saveMeta(meta);
      this._broadcastViewers({ type: "node_status", online: true, nodeId: meta.nodeId, bots: meta.bots || [] });
      if (this.ctx.getWebSockets("viewer").length > 0) {
        try {
          server.send(JSON.stringify({ type: "viewer_state", viewers: this.ctx.getWebSockets("viewer").length }));
        } catch {
          // Ignore send failure before open.
        }
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    if (path === "/viewer/ws") {
      if (!isServiceCaller) return jsonRes({ ok: false, error: "Unauthorized viewer" }, 401);
      if (meta.revoked) return jsonRes({ ok: false, error: "Node revoked" }, 403);
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return jsonRes({ ok: false, error: "WebSocket upgrade required" }, 426);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["viewer"]);
      this._notifyNodeViewerCount();
      try {
        server.send(
          JSON.stringify({
            type: "node_status",
            online: this.ctx.getWebSockets("node").length > 0,
            nodeId: meta.nodeId,
            nodeName: meta.nodeName,
            bots: meta.bots || [],
          })
        );
      } catch {
        // Ignore initial frame errors.
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    if (!isServiceCaller) {
      const token = bearerFrom(request);
      const suppliedHash = token ? await sha256Hex(token) : "";
      if (!suppliedHash || !(await constantTimeEqual(suppliedHash, meta.tokenHash))) {
        return jsonRes({ ok: false, error: "Unauthorized" }, 401);
      }
    }

    if (path === "/status" && request.method === "GET") {
      const online = this.ctx.getWebSockets("node").length > 0 && !meta.revoked;
      return jsonRes({
        ok: true,
        nodeId: meta.nodeId,
        accountId: meta.accountId,
        online,
        revoked: Boolean(meta.revoked),
        nodeName: meta.nodeName,
        version: meta.version,
        capabilities: meta.capabilities || [],
        bots: meta.bots || [],
        activeViewers: this.ctx.getWebSockets("viewer").length,
        connectedAt: meta.connectedAt,
        lastSeenAt: meta.lastSeenAt,
        lastFrameAt: meta.lastFrameAt,
      });
    }

    if (path === "/health" && request.method === "GET") {
      const online = this.ctx.getWebSockets("node").length > 0 && !meta.revoked;
      if (!online) {
        return jsonRes({ ok: false, code: "NODE_OFFLINE", message: "Luminara Browser node is offline" }, 503);
      }
      return jsonRes({ ok: true, status: "ok", nodeId: meta.nodeId, message: "Luminara Browser Mesh ready", bots: meta.bots || [] });
    }

    if (path === "/rpc" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const method = String(body.method || "").trim();
      if (!method) return jsonRes({ ok: false, error: "method is required" }, 400);
      const res = await this._callNodeRpc(method, body.params || {});
      return jsonRes(res, res.ok === false && res.status ? res.status : 200);
    }

    if (path === "/session/open" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const res = await this._callNodeRpc("session_open", body);
      return jsonRes(res, res.ok === false && res.status ? res.status : 200);
    }

    const sessMatch = path.match(/^\/session\/([^/]+)\/(observe|act|close)$/);
    if (sessMatch && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const sessionId = decodeURIComponent(sessMatch[1]);
      const op = `session_${sessMatch[2]}`;
      const res = await this._callNodeRpc(op, { ...body, sessionId });
      return jsonRes(res, res.ok === false && res.status ? res.status : 200);
    }

    return jsonRes({ ok: false, error: "Unknown mesh node route", path }, 404);
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return;
    let parsed;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    const tags = this.ctx.getTags(ws);
    if (tags.includes("node")) {
      const meta = await this._getMeta();
      if (meta) {
        meta.lastSeenAt = Date.now();
        if (Array.isArray(parsed.bots)) meta.bots = parsed.bots;
        if (parsed.type === "frame") meta.lastFrameAt = meta.lastSeenAt;
        if (parsed.type === "hello" || Array.isArray(parsed.bots)) {
          await this._saveMeta(meta);
        }
      }
      if (parsed.type === "rpc_response" && parsed.reqId) {
        const pending = this.pendingRpc.get(parsed.reqId);
        if (pending) {
          this.pendingRpc.delete(parsed.reqId);
          pending.resolve(parsed.payload || { ok: false, error: "Empty node response" });
        }
        return;
      }
      if (parsed.type === "frame" || parsed.type === "bot_event" || parsed.type === "approval_needed" || parsed.type === "hello") {
        this._broadcastViewers(parsed);
      }
      return;
    }

    if (tags.includes("viewer")) {
      if (
        parsed.type === "input" ||
        parsed.type === "takeover" ||
        parsed.type === "resume_from_takeover" ||
        parsed.type === "approve_mutation" ||
        parsed.type === "select_bot"
      ) {
        for (const nodeWs of this.ctx.getWebSockets("node")) {
          try {
            nodeWs.send(JSON.stringify(parsed));
          } catch {
            // Ignore stale node socket.
          }
        }
      }
    }
  }

  async webSocketClose(ws) {
    const tags = this.ctx.getTags(ws);
    if (tags.includes("node")) {
      for (const [reqId, pending] of this.pendingRpc.entries()) {
        this.pendingRpc.delete(reqId);
        pending.resolve({ ok: false, status: 503, code: "NODE_OFFLINE", error: "Browser node disconnected" });
      }
      this._broadcastViewers({ type: "node_status", online: false });
    } else if (tags.includes("viewer")) {
      this._notifyNodeViewerCount();
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}

export async function handleMeshRoute(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!env.BROWSER_NODE_RELAY) {
    return jsonRes({ ok: false, error: "BROWSER_NODE_RELAY Durable Object not bound" }, 503);
  }

  if (path === "/mesh/pair/start" && request.method === "POST") {
    if (!(await hasMeshSecret(request, env))) {
      return jsonRes({ ok: false, error: "Unauthorized mesh control caller" }, 401);
    }
    const stub = env.BROWSER_NODE_RELAY.get(env.BROWSER_NODE_RELAY.idFromName(REGISTRY_NAME));
    return stub.fetch(new Request("https://mesh.internal/pair/start", request));
  }

  if (path === "/mesh/pair/claim" && request.method === "POST") {
    const stub = env.BROWSER_NODE_RELAY.get(env.BROWSER_NODE_RELAY.idFromName(REGISTRY_NAME));
    return stub.fetch(new Request("https://mesh.internal/pair/claim", request));
  }

  const nodeMatch = path.match(/^\/mesh\/node\/([^/]+)(\/.*)$/);
  if (nodeMatch) {
    const nodeId = decodeURIComponent(nodeMatch[1]);
    const subPath = nodeMatch[2];
    const isNodeWs = subPath === "/ws";
    const serviceOk = await hasMeshSecret(request, env);

    // Public/non-secret callers can only connect to /ws with a valid node Bearer token;
    // all /viewer/ws, /rpc, /revoke, /health, /session/* require either X-Luminara-Mesh-Secret or node Bearer.
    if (!isNodeWs && !serviceOk && !bearerFrom(request)) {
      return jsonRes({ ok: false, error: "Unauthorized mesh node access" }, 401);
    }

    const headers = new Headers(request.headers);
    if (serviceOk) {
      headers.set("X-Luminara-Service-Auth", "verified");
    } else {
      headers.delete("X-Luminara-Service-Auth");
    }

    const mapped = isNodeWs ? "/node/ws" : subPath === "/viewer/ws" ? "/viewer/ws" : subPath;
    const targetUrl = `https://mesh.internal${mapped}${url.search}`;
    const stub = env.BROWSER_NODE_RELAY.get(env.BROWSER_NODE_RELAY.idFromName(nodeId));
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    return stub.fetch(
      new Request(targetUrl, {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
      })
    );
  }

  return jsonRes({ ok: false, error: "Unknown mesh route", path }, 404);
}
