import crypto from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { acceptLoopbackWebSocket, type LoopbackWebSocket } from "./rea-ws";
import { isAllowedStorageProbeParams, isRecord, PASSIVE_CDP_METHODS, PROBE_CDP_METHODS, sanitizeCdpEvent } from "./rea-cdp-policy";
import { scrubUrlQuery } from "./rea-redact";
export { sanitizeCdpEvent };

export interface CdpTargetAdapter {
  id: string;
  getUrl: () => string;
  getTitle: () => string;
  isDestroyed: () => boolean;
  isLoadingMainFrame: () => boolean;
  isDebuggerAttached: () => boolean;
  attachDebugger: (version: string) => void;
  detachDebugger: () => void;
  sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  onMessage: (cb: (method: string, params: unknown) => void) => () => void;
  onDetach: (cb: (reason: string) => void) => () => void;
  onMainFrameNavigate: (cb: (nextUrl: string) => void) => () => void;
  onClose: (cb: () => void) => () => void;
}

export interface ScopedCdpProxyOptions {
  allowProbes?: boolean;
  ttlMs?: number;
  userAgent?: string;
  chromeVersion?: string;
  v8Version?: string;
  onRevoked?: (reason: string) => void;
  isStillValid?: () => boolean;
}

export interface ScopedCdpProxy {
  wsUrl: string;
  token: string;
  targetId: string;
  origin: string;
  allowProbes: boolean;
  startedAt: number;
  expiresAt: number;
  /** Temporarily enable single-tab /json/{version,list} for REA tools that require http:// discovery. */
  acquireHttpDiscovery: (maxMs?: number) => { httpUrl: string; release: () => void };
  stop: (reason?: string) => void;
  isActive: () => boolean;
}

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const MAX_CLIENTS = 4;

function parseError(err: unknown): { code: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed) && typeof parsed.code === "number" && Number.isSafeInteger(parsed.code) && typeof parsed.message === "string") {
        return { code: parsed.code, message: parsed.message };
      }
    } catch { /* Fall through to plain error wrapper. */ }
  }
  return { code: -32000, message: raw.slice(0, 600) || "CDP command failed" };
}

function pathMatches(actual: string | undefined, expectedBuf: Buffer): boolean {
  if (!actual || actual.length > 256) return false;
  const actualBuf = Buffer.from(actual, "utf8");
  return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Start a loopback-only CDP WebSocket server bound strictly to one tab target.
 * Uses a 256-bit secret browser socket path (no HTTP /json discovery) and enforces
 * a passive command allowlist unless the user opts into probe commands.
 */
export async function startScopedCdpProxy(
  target: CdpTargetAdapter,
  opts: ScopedCdpProxyOptions = {}
): Promise<ScopedCdpProxy> {
  if (target.isDestroyed()) {
    throw new Error("Open a loaded web tab to inspect it.");
  }
  if (target.isDebuggerAttached()) {
    throw new Error("Close DevTools on this tab before attaching REA.");
  }
  if (target.isLoadingMainFrame()) {
    throw new Error("Wait for this tab to finish loading before attaching REA.");
  }
  let initialUrl: URL;
  try {
    initialUrl = new URL(target.getUrl());
  } catch {
    throw new Error("Only loaded http or https pages without URL credentials can be attached.");
  }
  if (!["http:", "https:"].includes(initialUrl.protocol) || initialUrl.username || initialUrl.password) {
    throw new Error("Only loaded http or https pages without URL credentials can be attached.");
  }

  const origin = initialUrl.origin;
  const allowProbes = Boolean(opts.allowProbes);
  const startedAt = Date.now();
  const ttlMs = Math.max(1000, Math.min(opts.ttlMs ?? DEFAULT_TTL_MS, 60 * 60 * 1000));
  const expiresAt = startedAt + ttlMs;
  const token = crypto.randomBytes(32).toString("hex");
  const targetId = crypto.randomBytes(16).toString("hex");
  const expectedPath = `/devtools/browser/${token}`;
  const expectedPathBuf = Buffer.from(expectedPath, "utf8");

  let active = true;
  let attachedByUs = false;
  let host = "";
  interface DiscoveryEntry { sawVersion: boolean; sawList: boolean; release: () => void; }
  const discoveryClosers = new Set<DiscoveryEntry>();
  const clients = new Set<LoopbackWebSocket>();
  const sessions = new Map<string, LoopbackWebSocket>();
  const requestOrigins = new Map<string, string>();
  const unsubs: Array<() => void> = [];

  const isValid = () =>
    active &&
    !target.isDestroyed() &&
    Date.now() < expiresAt &&
    (opts.isStillValid ? opts.isStillValid() : true);

  const stop = (reason = "stopped") => {
    if (!active) return;
    active = false;
    clearTimeout(ttlTimer);
    for (const entry of Array.from(discoveryClosers)) entry.release();
    discoveryClosers.clear();
    expectedPathBuf.fill(0);
    for (const off of unsubs.splice(0)) {
      try { off(); } catch { /* ignore cleanup error */ }
    }
    sessions.clear();
    for (const client of Array.from(clients)) {
      try { client.close(1000, reason); } catch { /* ignore */ }
    }
    clients.clear();
    if (attachedByUs) {
      attachedByUs = false;
      try {
        if (!target.isDestroyed() && target.isDebuggerAttached()) target.detachDebugger();
      } catch { /* ignore */ }
    }
    try { server.close(); } catch { /* ignore */ }
    try { server.closeAllConnections(); } catch { /* ignore */ }
    opts.onRevoked?.(reason);
  };

  const ensureAttached = () => {
    if (target.isDestroyed()) throw new Error("Tab was closed.");
    if (attachedByUs && target.isDebuggerAttached()) return;
    if (target.isDebuggerAttached()) {
      throw new Error("Close DevTools on this tab before attaching REA.");
    }
    target.attachDebugger("1.3");
    attachedByUs = true;
  };

  const ttlTimer = setTimeout(() => stop("expired"), ttlMs);
  ttlTimer.unref();

  unsubs.push(
    target.onMessage((method, params) => {
      if (!isValid() || sessions.size === 0) return;
      if (method === "Network.requestWillBeSent" && isRecord(params) && typeof params.requestId === "string" && isRecord(params.request) && typeof params.request.url === "string") {
        let reqOrigin = "null";
        try { reqOrigin = new URL(params.request.url).origin; } catch { /* opaque */ }
        requestOrigins.set(params.requestId, reqOrigin);
        if (requestOrigins.size > 2000) {
          const oldest = requestOrigins.keys().next().value;
          if (oldest !== undefined) requestOrigins.delete(oldest);
        }
      }
      const safeParams = sanitizeCdpEvent(method, params);
      for (const [sessionId, client] of sessions.entries()) {
        if (!client.closed) {
          client.sendText(JSON.stringify({ method, params: safeParams, sessionId }));
        }
      }
    }),
    target.onDetach(() => {
      attachedByUs = false;
      stop("debugger-detached");
    }),
    target.onMainFrameNavigate((nextUrl) => {
      try {
        const parsed = new URL(nextUrl);
        if (parsed.origin !== origin) stop("cross-origin-navigation");
      } catch {
        stop("cross-origin-navigation");
      }
    }),
    target.onClose(() => stop("tab-closed"))
  );

  const targetInfo = () => ({
    targetId,
    type: "page",
    title: target.isDestroyed() ? "" : target.getTitle().slice(0, 512),
    url: target.isDestroyed() ? "" : scrubUrlQuery(target.getUrl()),
    attached: sessions.size > 0,
    canAccessOpener: false
  });

  const sendReply = (client: LoopbackWebSocket, id: number, sessionId: string | undefined, result: unknown) => {
    const payload = isRecord(result) ? result : {};
    const msg = sessionId === undefined ? { id, result: payload } : { id, sessionId, result: payload };
    client.sendText(JSON.stringify(msg));
  };

  const sendErr = (client: LoopbackWebSocket, id: number, sessionId: string | undefined, code: number, message: string) => {
    const error = { code, message };
    const msg = sessionId === undefined ? { id, error } : { id, sessionId, error };
    client.sendText(JSON.stringify(msg));
  };

  const handleMessage = async (client: LoopbackWebSocket, raw: string) => {
    if (!isValid()) return stop("invalidated");
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return client.close(1003, "Invalid JSON"); }
    if (!isRecord(parsed)) return client.close(1003, "Invalid frame");
    const { id, method, params, sessionId } = parsed;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || typeof method !== "string" || !method) {
      return client.close(1003, "Invalid CDP message");
    }
    const sid = typeof sessionId === "string" ? sessionId : undefined;
    const cmdParams = isRecord(params) ? params : {};

    if (sid === undefined) {
      if (method === "Browser.getVersion") {
        return sendReply(client, id, undefined, {
          protocolVersion: "1.3",
          product: `Chrome/${opts.chromeVersion ?? process.versions.chrome ?? "130.0.0.0"}`,
          revision: "",
          userAgent: opts.userAgent ?? `LuminaraBrowser Chrome/${opts.chromeVersion ?? process.versions.chrome ?? "130.0.0.0"}`,
          jsVersion: opts.v8Version ?? process.versions.v8 ?? "13.0.0.0"
        });
      }
      if (method === "Target.getTargets") {
        return sendReply(client, id, undefined, { targetInfos: [targetInfo()] });
      }
      if (method === "Target.getTargetInfo") {
        if (cmdParams.targetId !== undefined && cmdParams.targetId !== targetId) {
          return sendErr(client, id, undefined, -32602, "Unknown targetId");
        }
        return sendReply(client, id, undefined, { targetInfo: targetInfo() });
      }
      if (method === "Target.attachToTarget") {
        if (cmdParams.targetId !== targetId) {
          return sendErr(client, id, undefined, -32602, "Target outside single-tab scope");
        }
        try {
          ensureAttached();
        } catch (err) {
          const e = parseError(err);
          return sendErr(client, id, undefined, e.code, e.message);
        }
        const newSid = crypto.randomBytes(12).toString("hex");
        sessions.set(newSid, client);
        return sendReply(client, id, undefined, { sessionId: newSid });
      }
      if (method === "Target.detachFromTarget") {
        const drop = typeof cmdParams.sessionId === "string" ? cmdParams.sessionId : "";
        if (sessions.get(drop) !== client) {
          return sendErr(client, id, undefined, -32001, "Session not found");
        }
        sessions.delete(drop);
        return sendReply(client, id, undefined, {});
      }
      if (method === "Target.setAutoAttach" || method === "Target.setDiscoverTargets") {
        return sendReply(client, id, undefined, {});
      }
      return sendErr(client, id, undefined, -32601, `Blocked outside single-tab scope: ${method}`);
    }

    if (sessions.get(sid) !== client) {
      return sendErr(client, id, sid, -32001, "Session not found");
    }
    if (method === "Target.setAutoAttach" || method === "Target.setDiscoverTargets") {
      return sendReply(client, id, sid, {});
    }
    if (method === "Target.getTargetInfo") {
      return sendReply(client, id, sid, { targetInfo: targetInfo() });
    }
    const allowed = PASSIVE_CDP_METHODS.has(method) || (allowProbes && PROBE_CDP_METHODS.has(method));
    if (!allowed) {
      return sendErr(client, id, sid, -32601, `Method blocked by passive tab inspection policy: ${method}`);
    }

    let forwardParams = cmdParams;
    if (method === "Network.getResponseBody") {
      const reqId = typeof cmdParams.requestId === "string" ? cmdParams.requestId : "";
      const reqOrigin = requestOrigins.get(reqId);
      if (!reqOrigin || reqOrigin !== origin) {
        return sendErr(client, id, sid, -32601, "Cross-origin or untracked response body blocked by single-origin policy");
      }
    }
    if (!isAllowedStorageProbeParams(method, cmdParams, origin)) {
      return sendErr(client, id, sid, -32602, "Storage query restricted to attached origin");
    }
    if (method === "Network.getCookies") {
      const urls = Array.isArray(cmdParams.urls) ? cmdParams.urls : [`${origin}/`];
      if (urls.length === 0 || !urls.every((u) => typeof u === "string" && (() => { try { return new URL(u).origin === origin; } catch { return false; } })())) {
        return sendErr(client, id, sid, -32602, "Cookie query restricted to attached origin");
      }
      forwardParams = { urls };
    }

    try {
      ensureAttached();
      const result = await target.sendCommand(method, forwardParams);
      if (!isValid() || sessions.get(sid) !== client || client.closed) return;
      sendReply(client, id, sid, result);
    } catch (err) {
      if (!active || client.closed) return;
      const e = parseError(err);
      sendErr(client, id, sid, e.code, e.message);
    }
  };

  const server = createServer({ maxHeaderSize: 8192 }, (req: IncomingMessage, res: ServerResponse) => {
    const deny = (code: number) => {
      res.writeHead(code, { "Content-Type": "text/plain", "Cache-Control": "no-store", Connection: "close" });
      res.end(code === 403 ? "Forbidden" : "Not found");
    };
    if (!isValid() || discoveryClosers.size === 0) return deny(404);
    if (req.method !== "GET" || req.headers.host !== host || req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
      return deny(403);
    }
    const chromeVer = opts.chromeVersion ?? process.versions.chrome ?? "130.0.0.0";
    const ua = opts.userAgent ?? `LuminaraBrowser Chrome/${chromeVer}`;
    const v8Ver = opts.v8Version ?? process.versions.v8 ?? "130.0.0.0";
    if (req.url === "/json/version") {
      for (const e of discoveryClosers) { if (!e.sawVersion) { e.sawVersion = true; break; } }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
      res.end(JSON.stringify({
        Browser: `Chrome/${chromeVer}`,
        "Protocol-Version": "1.3",
        "User-Agent": ua,
        "V8-Version": v8Ver,
        "WebKit-Version": "",
        webSocketDebuggerUrl: `ws://${host}${expectedPath}`
      }));
      return;
    }
    if (req.url === "/json/list" || req.url === "/json") {
      const pending = Array.from(discoveryClosers).find((e) => e.sawVersion && !e.sawList) ?? Array.from(discoveryClosers).find((e) => !e.sawList);
      if (pending) pending.sawList = true;
      const info = targetInfo();
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
      res.end(JSON.stringify([{ id: info.targetId, type: info.type, title: info.title, url: info.url, attached: info.attached }]));
      return;
    }
    return deny(404);
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (
      !isValid() ||
      clients.size >= MAX_CLIENTS ||
      req.headers.host !== host ||
      !pathMatches(req.url, expectedPathBuf)
    ) {
      try { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); } catch { /* ignore */ }
      return;
    }
    let ws: LoopbackWebSocket | null = null;
    ws = acceptLoopbackWebSocket(req, socket, head, {
      onMessage: (text) => {
        queueMicrotask(() => {
          if (ws && !ws.closed) void handleMessage(ws, text);
        });
      },
      onClose: () => {
        const closedWs = ws;
        if (!closedWs) return;
        clients.delete(closedWs);
        for (const [sid, owner] of sessions.entries()) {
          if (owner === closedWs) sessions.delete(sid);
        }
      }
    });
    if (ws && !ws.closed) {
      clients.add(ws);
      const ready = Array.from(discoveryClosers).find((e) => e.sawVersion && e.sawList);
      ready?.release();
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
  } catch (err) {
    stop("bind-failed");
    throw err;
  }
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    stop("bind-failed");
    throw new Error("Could not bind loopback CDP proxy.");
  }
  host = `127.0.0.1:${addr.port}`;

  const acquireHttpDiscovery = (maxMs = 15_000) => {
    if (!isValid()) throw new Error("Tab inspection grant is no longer active.");
    let released = false;
    const entry: DiscoveryEntry = { sawVersion: false, sawList: false, release: () => undefined };
    entry.release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      discoveryClosers.delete(entry);
    };
    const timer = setTimeout(entry.release, Math.max(500, Math.min(maxMs, 30_000)));
    timer.unref();
    discoveryClosers.add(entry);
    return { httpUrl: `http://${host}`, release: entry.release };
  };

  return {
    wsUrl: `ws://${host}${expectedPath}`,
    token,
    targetId,
    origin,
    allowProbes,
    startedAt,
    expiresAt,
    acquireHttpDiscovery,
    stop,
    isActive: () => isValid()
  };
}
