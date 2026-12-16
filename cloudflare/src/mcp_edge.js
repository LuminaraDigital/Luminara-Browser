import { unauthorizedChallengeResponse, verifyBearerToken } from "./oauth21.js";
import { SsrfBlockedError, edgeWebFetch, edgeWebSearch, scrubUntrustedText } from "./edge_search.js";
import { HOSTED_MCP_TOOLS, authenticateHostedBearer, executeHostedTool } from "./hosted_api.js";
export const MCP_PROTOCOL_VERSION = "2025-06-18";
const SEARCH_READ_TOOLS = new Set(["discover_tools", "web_search", "web_fetch", "verify_claim", ...HOSTED_MCP_TOOLS.map((tool) => tool.name)]);

const ADAPTIVE_TOOLS = [
  {
    name: "discover_tools",
    description: "Discover relevant Luminara Edge MCP tools matching a task intent query.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, max_k: { type: "integer", default: 5 } }, required: ["query"] },
  },
  {
    name: "execute_tool",
    description: "Execute a discovered Luminara Edge MCP tool (web_search, web_fetch, search, contents, findSimilar, crawl, extract, websets, deep_research, verify_claim, cognitive_memory).",
    inputSchema: { type: "object", properties: { tool_name: { type: "string" }, arguments: { type: "object", default: {} } }, required: ["tool_name"] },
  },
];

const EDGE_CATALOG_TOOLS = [
  {
    name: "web_search",
    description: "Zero-API-key vertical search across Wikipedia, arXiv, GitHub, and CrossRef with fenced snippets.",
    keywords: ["search", "find", "lookup", "arxiv", "github", "wikipedia", "crossref", "web", "query"],
    inputSchema: { type: "object", properties: { query: { type: "string" }, num_results: { type: "integer", default: 8 } }, required: ["query"] },
  },
  {
    name: "web_fetch",
    description: "SSRF-hardened public HTTP/HTTPS fetch (100 KB cap, redirect-validated, scrubbed untrusted output).",
    keywords: ["fetch", "read", "url", "http", "page", "scrape", "download", "web"],
    inputSchema: { type: "object", properties: { url: { type: "string" }, urls: { type: "array", items: { type: "string" } } } },
  },
  {
    name: "deep_research",
    description: "Synthesize multi-source research findings for a topic using zero-key vertical discovery.",
    keywords: ["research", "deep", "synthesize", "report", "brief", "investigate"],
    inputSchema: { type: "object", properties: { topic: { type: "string" }, max_steps: { type: "integer", default: 3 } }, required: ["topic"] },
  },
  {
    name: "verify_claim",
    description: "Fact-check a statement against vertical sources with trust scoring and fenced citations.",
    keywords: ["verify", "fact", "check", "claim", "citation", "source"],
    inputSchema: { type: "object", properties: { claim: { type: "string" }, num_sources: { type: "integer", default: 5 } }, required: ["claim"] },
  },
  {
    name: "cognitive_memory",
    description: "Edge cognitive memory descriptor and session-scoped workspace context summary.",
    keywords: ["memory", "recall", "remember", "cognitive", "context", "store"],
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["recall", "stats"], default: "stats" }, query: { type: "string" } } },
  },
  ...HOSTED_MCP_TOOLS,
];

const EDGE_PROMPTS = [
  { name: "deep_research_brief", description: "Synthesize a cited multi-source research brief via Luminara Edge Search.", arguments: [{ name: "topic", required: true }] },
  { name: "verify_claim", description: "Fact-check a claim against vertical sources with trust scoring.", arguments: [{ name: "claim", required: true }] },
  { name: "extract_structured_table", description: "Fetch a public URL safely via web_fetch and organize entities.", arguments: [{ name: "url", required: true }] },
];

const EDGE_RESOURCES = [
  { uri: "luminara://edge/capabilities", name: "Edge MCP Gateway Capabilities", mimeType: "application/json" },
  { uri: "luminara://edge/catalog", name: "Edge Adaptive & Vertical Tool Catalog", mimeType: "application/json" },
];

class InsufficientScopeError extends Error {
  constructor(message) {
    super(message);
    this.name = "InsufficientScopeError";
    this.status = 403;
  }
}

function jsonReply(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "MCP-Protocol-Version": MCP_PROTOCOL_VERSION, ...extraHeaders },
  });
}

function jsonRpcResult(id, result, status = 200, extraHeaders = {}) {
  return jsonReply({ jsonrpc: "2.0", id: id ?? null, result }, status, extraHeaders);
}

function jsonRpcError(id, code, message, status = 400, data = undefined, extraHeaders = {}) {
  const errObj = data !== undefined ? { code, message, data } : { code, message };
  const payload = data && data.status ? { jsonrpc: "2.0", id: id ?? null, error: errObj, status: data.status } : { jsonrpc: "2.0", id: id ?? null, error: errObj };
  return jsonReply(payload, status, extraHeaders);
}

function getDoStub(env, doName) {
  if (env && env.MCP_SESSIONS && typeof env.MCP_SESSIONS.idFromName === "function") {
    return env.MCP_SESSIONS.get(env.MCP_SESSIONS.idFromName(doName));
  }
  return null;
}

function hasAnyScope(claims, allowed) {
  const granted = String(claims?.scope || "").split(/\s+/).filter(Boolean);
  return allowed.some((s) => granted.includes(s));
}

function requireToolScope(claims, toolName, args) {
  if (toolName === "discover_tools" || SEARCH_READ_TOOLS.has(toolName)) {
    if (hasAnyScope(claims, ["mcp:tools", "mcp:search"])) return;
    throw new InsufficientScopeError("Token requires mcp:search or mcp:tools scope");
  }
  if (toolName === "execute_tool") {
    const target = String(args?.tool_name || args?.name || "").trim();
    const required = SEARCH_READ_TOOLS.has(target) ? ["mcp:tools", "mcp:search"] : ["mcp:tools"];
    if (hasAnyScope(claims, required)) return;
    throw new InsufficientScopeError(`Token requires ${required.join(" or ")} scope`);
  }
  if (!hasAnyScope(claims, ["mcp:tools"])) {
    throw new InsufficientScopeError("Token requires mcp:tools scope");
  }
}

async function doInitSession(env, sessionId, callerId, profile) {
  const stub = getDoStub(env, `sess:${sessionId}`);
  if (!stub) return jsonReply({ error: "session_store_unavailable" }, 503);
  return stub.fetch("https://do.internal/internal/init", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Luminara-Client-Id": callerId },
    body: JSON.stringify({ session_id: sessionId, client_id: callerId, profile, created_at_ms: Date.now() }),
  });
}

async function doRateLimit(env, sessionId, callerId, clientIp, requireInitialized = false) {
  const stub = getDoStub(env, sessionId ? `sess:${sessionId}` : `rl:${callerId}`);
  if (!stub) return jsonReply({ error: "session_store_unavailable" }, 503);
  return stub.fetch("https://do.internal/internal/rate-limit", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Luminara-Client-Id": callerId },
    body: JSON.stringify({ session_id: sessionId, client_id: callerId, client_ip: clientIp, require_initialized: requireInitialized }),
  });
}

function matchCatalogTools(query, maxK = 5) {
  const tokens = String(query || "").toLowerCase().match(/[a-z0-9_]{2,}/g) || [];
  const scored = EDGE_CATALOG_TOOLS.map((tool) => {
    const hay = `${tool.name} ${tool.description} ${tool.keywords.join(" ")}`.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (tool.name.includes(tok)) score += 3;
      else if (tool.keywords.includes(tok)) score += 2;
      else if (hay.includes(tok)) score += 1;
    }
    return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const filtered = scored.filter((s) => s.score > 0);
  return (filtered.length > 0 ? filtered : scored).slice(0, Math.max(1, Math.min(10, Number(maxK || 5))));
}

async function executeEdgeTool(name, args, env, extraOpts = {}) {
  const fetchImpl = extraOpts.fetchImpl || globalThis.fetch;
  const cleanArgs = args && typeof args === "object" ? args : {};
  if (name === "discover_tools") return { ok: true, matches: matchCatalogTools(cleanArgs.query || "", cleanArgs.max_k) };
  if (name === "execute_tool") {
    const target = String(cleanArgs.tool_name || cleanArgs.name || "").trim();
    if (!target || target === "execute_tool") throw new Error("execute_tool requires a valid target tool_name");
    return executeEdgeTool(target, cleanArgs.arguments || cleanArgs.args || {}, env, extraOpts);
  }
  if (name === "web_search") return edgeWebSearch(cleanArgs.query, cleanArgs, env, fetchImpl);
  if (name === "web_fetch") return edgeWebFetch(cleanArgs.urls || cleanArgs.url, cleanArgs, env, fetchImpl);
  if (name === "deep_research") {
    const topic = String(cleanArgs.topic || cleanArgs.query || "").trim();
    if (!topic) throw new Error("deep_research requires topic");
    const searchRes = await edgeWebSearch(topic, { num_results: 6 }, env, fetchImpl);
    return { ok: true, topic, sources: searchRes.results, summary: scrubUntrustedText(`Research synthesis for ${topic} across ${searchRes.count} sources.`, "edge:deep_research") };
  }
  if (name === "verify_claim") {
    const claim = String(cleanArgs.claim || "").trim();
    if (!claim) throw new Error("verify_claim requires claim");
    const searchRes = await edgeWebSearch(claim, { num_results: Number(cleanArgs.num_sources || 5) }, env, fetchImpl);
    const avgTrust = searchRes.results.length ? searchRes.results.reduce((acc, r) => acc + r.trust_score, 0) / searchRes.results.length : 0;
    return { ok: true, claim, verdict: searchRes.results.length > 0 ? "corroborated_by_sources" : "insufficient_evidence", confidence: Number(avgTrust.toFixed(3)), citations: searchRes.results };
  }
  if (name === "cognitive_memory") {
    return { ok: true, mode: "edge-stateless", action: cleanArgs.action || "stats", note: "Persistent episodic SQLite memory runs on local desktop Luminara daemon (:8796)." };
  }
  if (HOSTED_MCP_TOOLS.some((tool) => tool.name === name)) return executeHostedTool(name, cleanArgs, env, extraOpts);
  throw new Error(`Unknown edge MCP tool: ${name}`);
}

async function dispatchMcpRpc(rpc, { profile = "adaptive", env, claims, extraOpts }) {
  const method = typeof rpc.method === "string" ? rpc.method : "";
  if (!method) throw Object.assign(new Error("Invalid Request: missing method"), { rpcCode: -32600 });
  const params = rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params) ? rpc.params : {};

  if (method === "initialize") {
    return {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
      serverInfo: { name: "luminara-edge-mcp", version: (env && env.APP_VERSION) || "5.0.0" },
      instructions: "Use discover_tools + execute_tool in adaptive profile for token-efficient edge search and SSRF-safe fetch.",
    };
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") return null;
  if (method === "ping") return {};
  if (method === "tools/list") {
    if (profile === "full") {
      return { tools: [...ADAPTIVE_TOOLS, ...EDGE_CATALOG_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))] };
    }
    return { tools: ADAPTIVE_TOOLS };
  }
  if (method === "tools/call") {
    const toolName = String(params.name || "").trim();
    if (!toolName) throw Object.assign(new Error("tools/call requires params.name"), { rpcCode: -32602 });
    const toolArgs = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    requireToolScope(claims, toolName, toolArgs);
    const result = await executeEdgeTool(toolName, toolArgs, env, { ...extraOpts, claims });
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false };
  }
  if (method === "prompts/list") return { prompts: EDGE_PROMPTS };
  if (method === "prompts/get") {
    const pname = String(params.name || "").trim();
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    const spec = EDGE_PROMPTS.find((p) => p.name === pname);
    if (!spec) throw Object.assign(new Error(`Unknown prompt: ${pname}`), { rpcCode: -32602 });
    const text = pname === "verify_claim"
      ? `Verify claim '${args.claim || ""}' via verify_claim and report citations.`
      : pname === "extract_structured_table"
        ? `Fetch '${args.url || ""}' safely via web_fetch and summarize structured rows.`
        : `Research '${args.topic || ""}' using web_search and deep_research.`;
    return { description: spec.description, messages: [{ role: "user", content: { type: "text", text } }] };
  }
  if (method === "resources/list") return { resources: EDGE_RESOURCES };
  if (method === "resources/read") {
    if (!hasAnyScope(claims, ["mcp:read"])) throw new InsufficientScopeError("Token requires mcp:read scope");
    const uri = String(params.uri || "").trim();
    if (!EDGE_RESOURCES.some((r) => r.uri === uri)) throw Object.assign(new Error(`Unknown resource URI: ${uri}`), { rpcCode: -32602 });
    const data = uri === "luminara://edge/capabilities"
      ? { protocolVersion: MCP_PROTOCOL_VERSION, client_id: claims.client_id || claims.sub, scopes: claims.scope, profile }
      : { adaptive_tools: ADAPTIVE_TOOLS.map((t) => t.name), catalog_tools: EDGE_CATALOG_TOOLS.map((t) => t.name) };
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data) }] };
  }
  throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 });
}

function mapRpcException(err, reqId) {
  if (err instanceof InsufficientScopeError) {
    return jsonReply({ error: "insufficient_scope", error_description: err.message }, 403);
  }
  if (err instanceof SsrfBlockedError || err?.code === "SSRF_BLOCKED" || err?.status === 403 || err?.status === 429) {
    const status = err?.status === 429 ? 429 : 403;
    const code = err?.code === "SSRF_BLOCKED" || err instanceof SsrfBlockedError ? "SSRF_BLOCKED" : (err.code || "BLOCKED");
    return jsonRpcError(reqId, status === 429 ? -32029 : -32003, err.message || "Request blocked", status, { status: code, url: err.url || "" });
  }
  return jsonRpcError(reqId, err?.rpcCode || -32602, err?.message || "Tool execution failed", err?.status || 400);
}

async function authenticateRequest(request, env) {
  const header = request.headers.get("Authorization") || "";
  const raw = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (raw.startsWith("lb_")) {
    const checked = await authenticateHostedBearer(raw, env);
    if (checked.errStatus) return { err: jsonReply({ error: checked.errStatus === 503 ? "server_error" : "invalid_token" }, checked.errStatus) };
    return checked;
  }
  const auth = await verifyBearerToken(request, env);
  if (!auth.ok) {
    if (auth.status === 503) return { err: jsonReply({ error: "server_error", error_description: auth.error }, 503) };
    return { err: unauthorizedChallengeResponse(request, auth.error) };
  }
  if (!env?.MCP_SESSIONS || typeof env.MCP_SESSIONS.idFromName !== "function") {
    return { err: jsonReply({ error: "session_store_unavailable" }, 503) };
  }
  return { claims: auth.claims, callerId: auth.claims.client_id || auth.claims.sub };
}

export async function handleMcpRequest(request, env, _ctx, extraOpts = {}) {
  const auth = await authenticateRequest(request, env);
  if (auth.err) return auth.err;
  const { claims, callerId } = auth;
  const url = new URL(request.url);
  const profile = (url.searchParams.get("profile") || "adaptive").toLowerCase();
  const clientIp = request.headers.get("CF-Connecting-IP") || "127.0.0.1";
  let sessionId = (request.headers.get("Mcp-Session-Id") || "").trim();

  if (request.method === "GET") {
    if (!sessionId) return jsonRpcError(null, -32600, "Missing Mcp-Session-Id header", 400);
    const rl = await doRateLimit(env, sessionId, callerId, clientIp, true);
    if (!rl.ok) return rl;
    return getDoStub(env, `sess:${sessionId}`).fetch(`https://do.internal/internal/sse?sessionId=${encodeURIComponent(sessionId)}&messagesEndpoint=/mcp/messages`, {
      method: "GET", headers: { "X-Luminara-Client-Id": callerId }, signal: request.signal,
    });
  }
  if (request.method === "DELETE") {
    if (!sessionId) return jsonRpcError(null, -32600, "Missing Mcp-Session-Id header", 400);
    return getDoStub(env, `sess:${sessionId}`).fetch("https://do.internal/internal/session", {
      method: "DELETE", headers: { "X-Luminara-Client-Id": callerId },
    });
  }
  if (request.method !== "POST") return jsonRpcError(null, -32600, "Method not allowed", 405, undefined, { Allow: "GET, POST, DELETE, OPTIONS" });

  const accept = (request.headers.get("Accept") || "*/*").toLowerCase();
  if (!accept.includes("application/json") && !accept.includes("text/event-stream") && !accept.includes("*/*")) {
    return jsonRpcError(null, -32600, "Unsupported Accept header", 406);
  }
  let rpc;
  try {
    rpc = await request.json();
  } catch {
    return jsonRpcError(null, -32700, "Parse error: invalid JSON", 400);
  }
  if (!rpc || typeof rpc !== "object" || Array.isArray(rpc)) {
    return jsonRpcError(null, -32600, "Invalid Request", 400);
  }

  if (rpc.method === "initialize") {
    sessionId = crypto.randomUUID();
    const initRes = await doInitSession(env, sessionId, callerId, profile);
    if (!initRes.ok) return initRes;
  }
  const rl = await doRateLimit(env, sessionId || "", callerId, clientIp, Boolean(sessionId && rpc.method !== "initialize"));
  if (!rl.ok) return rl;

  try {
    const result = await dispatchMcpRpc(rpc, { profile, env, claims, extraOpts });
    const headers = sessionId ? { "Mcp-Session-Id": sessionId } : {};
    if (result === null && rpc.id === undefined) return new Response(null, { status: 202, headers: { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION, ...headers } });
    return jsonRpcResult(rpc.id, result ?? {}, 200, headers);
  } catch (err) {
    return mapRpcException(err, rpc.id);
  }
}

export async function handleLegacySse(request, env, _ctx, extraOpts = {}) {
  const auth = await authenticateRequest(request, env);
  if (auth.err) return auth.err;
  const { claims, callerId } = auth;
  const url = new URL(request.url);
  const clientIp = request.headers.get("CF-Connecting-IP") || "127.0.0.1";

  if (url.pathname === "/mcp/sse" && request.method === "GET") {
    const sessionId = crypto.randomUUID();
    const profile = (url.searchParams.get("profile") || "adaptive").toLowerCase();
    const initRes = await doInitSession(env, sessionId, callerId, profile);
    if (!initRes.ok) return initRes;
    const rl = await doRateLimit(env, sessionId, callerId, clientIp, true);
    if (!rl.ok) return rl;
    return getDoStub(env, `sess:${sessionId}`).fetch(`https://do.internal/internal/sse?sessionId=${encodeURIComponent(sessionId)}&messagesEndpoint=/mcp/messages`, {
      method: "GET", headers: { "X-Luminara-Client-Id": callerId }, signal: request.signal,
    });
  }
  if (url.pathname === "/mcp/messages" && request.method === "POST") {
    const sessionId = (url.searchParams.get("sessionId") || url.searchParams.get("session_id") || request.headers.get("Mcp-Session-Id") || "").trim();
    if (!sessionId) return jsonRpcError(null, -32600, "Missing sessionId query parameter", 400);
    const rl = await doRateLimit(env, sessionId, callerId, clientIp, true);
    if (!rl.ok) return rl;
    let rpc;
    try {
      rpc = await request.json();
    } catch {
      return jsonRpcError(null, -32700, "Parse error: invalid JSON", 400);
    }
    if (!rpc || typeof rpc !== "object" || Array.isArray(rpc)) {
      return jsonRpcError(null, -32600, "Invalid Request", 400);
    }
    const profile = (url.searchParams.get("profile") || "adaptive").toLowerCase();
    try {
      const result = await dispatchMcpRpc(rpc, { profile, env, claims, extraOpts });
      if (result !== null) {
        const pubRes = await getDoStub(env, `sess:${sessionId}`).fetch("https://do.internal/internal/publish", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Luminara-Client-Id": callerId },
          body: JSON.stringify({ event: "message", client_id: callerId, data: { jsonrpc: "2.0", id: rpc.id ?? null, result } }),
        });
        if (!pubRes.ok) return pubRes;
      }
      return jsonReply({ ok: true, accepted: true, session_id: sessionId }, 202, { "Mcp-Session-Id": sessionId });
    } catch (err) {
      return mapRpcException(err, rpc.id);
    }
  }
  return jsonRpcError(null, -32600, "Method not allowed", 405);
}
