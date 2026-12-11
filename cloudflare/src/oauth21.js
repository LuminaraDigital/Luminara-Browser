/**
 * Luminara Browser v5.0.0 - Cloudflare Edge OAuth 2.1 + PKCE + Dynamic Client Registration
 * Implements RFC 9728, RFC 8414, RFC 7591, and RFC 7636 (S256 only) using Web Crypto APIs.
 */

const SCOPES_SUPPORTED = ["mcp:read", "mcp:search", "mcp:tools"];
const AUTH_CODE_TTL_SEC = 300;
const ACCESS_TOKEN_TTL_SEC = 3600;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let isolateFallbackSecret = null;

function getSecretMaterial(env) {
  const configured = env && typeof env.LUMINARA_OAUTH_SECRET === "string" ? env.LUMINARA_OAUTH_SECRET.trim() : "";
  if (configured.length >= 16) return encoder.encode(configured);
  if (env && env.LUMINARA_ALLOW_EPHEMERAL_OAUTH === "1") {
    if (!isolateFallbackSecret) {
      isolateFallbackSecret = new Uint8Array(32);
      crypto.getRandomValues(isolateFallbackSecret);
    }
    return isolateFallbackSecret;
  }
  return null;
}

function base64UrlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < arr.length; i += 1) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(str) {
  const padded = String(str || "").replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(str || "").length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function constantTimeEqual(a, b) {
  const ba = typeof a === "string" ? encoder.encode(a) : a;
  const bb = typeof b === "string" ? encoder.encode(b) : b;
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i += 1) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

async function sha256Hex(str) {
  const buf = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(str)));
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function importHmacKey(secretMaterial) {
  return crypto.subtle.importKey("raw", secretMaterial, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function signPayload(payload, secretMaterial, prefix = "") {
  const input = `${base64UrlEncode(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })))}.${base64UrlEncode(encoder.encode(JSON.stringify(payload)))}`;
  const sig = await crypto.subtle.sign("HMAC", await importHmacKey(secretMaterial), encoder.encode(input));
  return `${prefix}${input}.${base64UrlEncode(sig)}`;
}

async function verifySignedPayload(token, secretMaterial, prefix = "") {
  if (typeof token !== "string" || !secretMaterial) return null;
  const raw = prefix ? (token.startsWith(prefix) ? token.slice(prefix.length) : "") : token;
  const parts = raw.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  const expectedSig = new Uint8Array(await crypto.subtle.sign("HMAC", await importHmacKey(secretMaterial), encoder.encode(`${parts[0]}.${parts[1]}`)));
  try {
    return constantTimeEqual(expectedSig, base64UrlDecode(parts[2])) ? JSON.parse(decoder.decode(base64UrlDecode(parts[1]))) : null;
  } catch {
    return null;
  }
}

function isValidRedirectUri(rawUri) {
  if (typeof rawUri !== "string" || !rawUri.trim()) return false;
  try {
    const parsed = new URL(rawUri.trim());
    if (parsed.hash || parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") return Boolean(parsed.hostname);
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
    }
    return false;
  } catch {
    return false;
  }
}

const parseScopeTokens = (raw) => Array.from(new Set(String(raw || "").trim().split(/\s+/).filter(Boolean)));
const oauthJson = (payload, status = 200, extraHeaders = {}) => new Response(JSON.stringify(payload, null, 2), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", Pragma: "no-cache", ...extraHeaders },
});
const oauthError = (error, description, status = 400, extraHeaders = {}) => oauthJson({ error, error_description: description }, status, extraHeaders);

export function unauthorizedChallengeResponse(request, reason = "missing_bearer_token") {
  const origin = new URL(request.url).origin;
  const hadBearer = /^Bearer\s+/i.test((request.headers.get("Authorization") || "").trim());
  const errAttr = hadBearer || reason === "invalid_token" || reason === "token_expired" ? 'error="invalid_token", ' : "";
  return oauthJson({ error: "unauthorized", error_description: reason }, 401, {
    "WWW-Authenticate": `Bearer ${errAttr}resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="${SCOPES_SUPPORTED.join(" ")}"`,
  });
}

export async function verifyBearerToken(request, env) {
  const secret = getSecretMaterial(env);
  if (!secret) return { ok: false, status: 503, error: "OAuth signing secret not configured" };
  const match = /^Bearer\s+([^\s]+)$/i.exec((request.headers.get("Authorization") || "").trim());
  if (!match) return { ok: false, status: 401, error: "missing_bearer_token" };
  const claims = await verifySignedPayload(match[1], secret);
  if (!claims || claims.typ !== "access") return { ok: false, status: 401, error: "invalid_token" };
  if (typeof claims.exp !== "number" || claims.exp <= Math.floor(Date.now() / 1000)) return { ok: false, status: 401, error: "token_expired" };
  return { ok: true, claims };
}

async function parseRequestParams(request, includeQuery = true) {
  const params = new URLSearchParams(includeQuery ? new URL(request.url).search : "");
  if (request.method === "POST") {
    const ctype = (request.headers.get("Content-Type") || "").toLowerCase();
    const rawBody = await request.text();
    if (ctype.includes("application/json")) {
      const obj = rawBody ? JSON.parse(rawBody) : {};
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("invalid_json_body");
      for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) params.set(k, String(v));
    } else if (rawBody) {
      for (const [k, v] of new URLSearchParams(rawBody).entries()) params.set(k, v);
    }
  }
  return params;
}

async function verifyClientAndSecret(clientId, params, secret) {
  if (!clientId || !clientId.startsWith("lumc_")) return { ok: false, res: oauthError("invalid_client", "Valid registered client_id required", 400) };
  const clientClaims = await verifySignedPayload(clientId, secret, "lumc_");
  if (!clientClaims || clientClaims.typ !== "client") return { ok: false, res: oauthError("invalid_client", "Unknown or invalid client_id", 400) };
  if (clientClaims.auth_method === "client_secret_post") {
    const providedSecret = params.get("client_secret") || "";
    if (!providedSecret || !clientClaims.secret_hash) return { ok: false, res: oauthError("invalid_client", "Missing client_secret", 401) };
    if (!constantTimeEqual(await sha256Hex(providedSecret), clientClaims.secret_hash)) return { ok: false, res: oauthError("invalid_client", "Invalid client_secret", 401) };
  }
  return { ok: true, clientClaims };
}

async function handleRegister(request, env) {
  if (request.method !== "POST") return oauthError("invalid_request", "POST required", 405, { Allow: "POST, OPTIONS" });
  const secret = getSecretMaterial(env);
  if (!secret) return oauthError("server_error", "OAuth signing secret not configured", 503);
  let body;
  try {
    body = await request.json();
  } catch {
    return oauthError("invalid_client_metadata", "Malformed JSON body", 400);
  }
  if (!body || !Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) return oauthError("invalid_redirect_uri", "redirect_uris must be a non-empty array", 400);
  for (const uri of body.redirect_uris) {
    if (!isValidRedirectUri(uri)) return oauthError("invalid_redirect_uri", `Invalid redirect_uri: ${String(uri)}`, 400);
  }
  const reqScopes = body.scope ? parseScopeTokens(body.scope) : SCOPES_SUPPORTED;
  if (reqScopes.length === 0 || reqScopes.some((s) => !SCOPES_SUPPORTED.includes(s))) return oauthError("invalid_client_metadata", "Unsupported scope", 400);
  const authMethod = body.token_endpoint_auth_method === "client_secret_post" ? "client_secret_post" : "none";
  const nowSec = Math.floor(Date.now() / 1000);
  const clientPayload = {
    typ: "client", cid: crypto.randomUUID(), redirect_uris: body.redirect_uris.map((u) => new URL(u.trim()).toString()),
    auth_method: authMethod, scope: reqScopes.join(" "), iat: nowSec,
  };
  let rawSecret = "";
  if (authMethod === "client_secret_post") {
    rawSecret = `lums_${base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)))}`;
    clientPayload.secret_hash = await sha256Hex(rawSecret);
  }
  const resp = {
    client_id: await signPayload(clientPayload, secret, "lumc_"), client_id_issued_at: nowSec,
    client_name: typeof body.client_name === "string" ? body.client_name : "Luminara MCP Client",
    redirect_uris: clientPayload.redirect_uris, grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"], token_endpoint_auth_method: authMethod, scope: clientPayload.scope,
  };
  if (authMethod === "client_secret_post") {
    resp.client_secret = rawSecret;
    resp.client_secret_expires_at = 0;
  }
  return oauthJson(resp, 201);
}

async function handleAuthorize(request, env) {
  if (request.method !== "GET" && request.method !== "POST") return oauthError("invalid_request", "GET or POST required", 405, { Allow: "GET, POST, OPTIONS" });
  const secret = getSecretMaterial(env);
  if (!secret) return oauthError("server_error", "OAuth signing secret not configured", 503);
  let params;
  try {
    params = await parseRequestParams(request, true);
  } catch {
    return oauthError("invalid_request", "Malformed authorization parameters", 400);
  }
  const clientId = (params.get("client_id") || "").trim();
  const redirectUri = (params.get("redirect_uri") || "").trim();
  const codeChallenge = params.get("code_challenge") || "";
  const challengeMethod = (params.get("code_challenge_method") || "").trim();
  const state = params.get("state") || "";
  if ((params.get("response_type") || "").trim() !== "code") return oauthError("invalid_request", "response_type must be 'code'", 400);
  if (!clientId.startsWith("lumc_")) return oauthError("invalid_client", "Registered client_id required", 400);
  const clientClaims = await verifySignedPayload(clientId, secret, "lumc_");
  if (!clientClaims || clientClaims.typ !== "client") return oauthError("invalid_client", "Invalid registered client_id", 400);
  if (!redirectUri || !isValidRedirectUri(redirectUri)) return oauthError("invalid_request", "Valid redirect_uri required", 400);
  const normalizedRedirect = new URL(redirectUri).toString();
  if (!Array.isArray(clientClaims.redirect_uris) || !clientClaims.redirect_uris.includes(normalizedRedirect)) {
    return oauthError("invalid_request", "redirect_uri is not registered for this client", 400);
  }
  if (challengeMethod !== "S256" || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
    return oauthError("invalid_request", "PKCE with 43-char S256 code_challenge is mandatory", 400);
  }
  const allowedScopes = parseScopeTokens(clientClaims.scope);
  const reqScopes = params.has("scope") && params.get("scope") ? parseScopeTokens(params.get("scope")) : allowedScopes;
  if (reqScopes.length === 0 || reqScopes.some((s) => !allowedScopes.includes(s))) return oauthError("invalid_scope", "Requested scope exceeds registered client scope", 400);
  const scope = reqScopes.join(" ");
  const code = await signPayload(
    { typ: "auth_code", client_id: clientId, redirect_uri: normalizedRedirect, code_challenge: codeChallenge, code_challenge_method: "S256", scope, jti: crypto.randomUUID(), exp: Math.floor(Date.now() / 1000) + AUTH_CODE_TTL_SEC },
    secret, "lumcode_"
  );
  const wantRedirect = params.get("redirect") === "1" || (request.method === "GET" && (request.headers.get("Accept") || "").includes("text/html") && params.get("redirect") !== "0");
  if (wantRedirect) {
    const dest = new URL(redirectUri);
    dest.searchParams.set("code", code);
    if (state) dest.searchParams.set("state", state);
    return new Response(null, { status: 302, headers: { Location: dest.toString(), "Cache-Control": "no-store" } });
  }
  return oauthJson({ code, state, redirect_uri: redirectUri, expires_in: AUTH_CODE_TTL_SEC, scope }, 200);
}

async function handleToken(request, env) {
  if (request.method !== "POST") return oauthError("invalid_request", "POST required", 405, { Allow: "POST, OPTIONS" });
  const secret = getSecretMaterial(env);
  if (!secret) return oauthError("server_error", "OAuth signing secret not configured", 503);
  let params;
  try {
    params = await parseRequestParams(request, false);
  } catch {
    return oauthError("invalid_request", "Malformed token request body", 400);
  }
  const grantType = (params.get("grant_type") || "").trim();
  const clientId = (params.get("client_id") || "").trim();
  if (!clientId) return oauthError("invalid_request", "client_id is required", 400);
  const clientCheck = await verifyClientAndSecret(clientId, params, secret);
  if (!clientCheck.ok) return clientCheck.res;
  const nowSec = Math.floor(Date.now() / 1000);

  if (grantType === "refresh_token") {
    const refresh = await verifySignedPayload((params.get("refresh_token") || "").trim(), secret, "lumrt_");
    if (!refresh || refresh.typ !== "refresh" || refresh.exp <= nowSec || refresh.client_id !== clientId) return oauthError("invalid_grant", "Invalid or expired refresh_token", 400);
    const granted = parseScopeTokens(refresh.scope);
    const reqScopes = params.has("scope") && params.get("scope") ? parseScopeTokens(params.get("scope")) : granted;
    if (reqScopes.length === 0 || reqScopes.some((s) => !granted.includes(s))) return oauthError("invalid_scope", "Requested scope exceeds refresh token scope", 400);
    const scope = reqScopes.join(" ");
    const accessToken = await signPayload({ typ: "access", sub: clientId, client_id: clientId, scope, iat: nowSec, exp: nowSec + ACCESS_TOKEN_TTL_SEC }, secret);
    return oauthJson({ access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SEC, scope });
  }
  if (grantType !== "authorization_code") return oauthError("unsupported_grant_type", "Unsupported grant_type", 400);

  const code = (params.get("code") || "").trim();
  const redirectUri = (params.get("redirect_uri") || "").trim();
  const codeVerifier = params.get("code_verifier") || "";
  if (!code || !redirectUri || !PKCE_VERIFIER_RE.test(codeVerifier)) return oauthError("invalid_grant", "Missing code/redirect_uri or invalid PKCE code_verifier", 400);
  const codeClaims = await verifySignedPayload(code, secret, "lumcode_");
  if (!codeClaims || codeClaims.typ !== "auth_code" || typeof codeClaims.exp !== "number" || codeClaims.exp <= nowSec) return oauthError("invalid_grant", "Authorization code is invalid or expired", 400);
  let normalizedRedirect = "";
  try {
    normalizedRedirect = new URL(redirectUri).toString();
  } catch {
    return oauthError("invalid_grant", "Invalid redirect_uri", 400);
  }
  if (codeClaims.client_id !== clientId || codeClaims.redirect_uri !== normalizedRedirect) return oauthError("invalid_grant", "client_id or redirect_uri mismatch", 400);
  const computedChallenge = base64UrlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(codeVerifier))));
  if (!constantTimeEqual(computedChallenge, String(codeClaims.code_challenge || ""))) return oauthError("invalid_grant", "PKCE code_verifier verification failed", 400);
  if (!env?.MCP_SESSIONS || typeof env.MCP_SESSIONS.idFromName !== "function") return oauthError("server_error", "Session store unavailable for jti replay protection", 503);
  const jtiRes = await env.MCP_SESSIONS.get(env.MCP_SESSIONS.idFromName(`jti:${codeClaims.jti}`)).fetch("https://do.internal/internal/consume-jti", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jti: codeClaims.jti, exp_ms: codeClaims.exp * 1000 }),
  });
  if (jtiRes.status === 409) return oauthError("invalid_grant", "Authorization code already used", 400);
  if (!jtiRes.ok) return oauthError("server_error", "Failed to consume authorization code", 503);

  const accessToken = await signPayload({ typ: "access", sub: clientId, client_id: clientId, scope: codeClaims.scope, iat: nowSec, exp: nowSec + ACCESS_TOKEN_TTL_SEC }, secret);
  const refreshToken = await signPayload({ typ: "refresh", client_id: clientId, scope: codeClaims.scope, iat: nowSec, exp: nowSec + 86400 }, secret, "lumrt_");
  return oauthJson({ access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SEC, scope: codeClaims.scope, refresh_token: refreshToken });
}

export async function handleOAuthRoute(request, env, url) {
  const path = url.pathname;
  if (path === "/.well-known/oauth-protected-resource") {
    return oauthJson({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin], bearer_methods_supported: ["header"], scopes_supported: SCOPES_SUPPORTED });
  }
  if (path === "/.well-known/oauth-authorization-server") {
    return oauthJson({
      issuer: url.origin, authorization_endpoint: `${url.origin}/oauth/authorize`, token_endpoint: `${url.origin}/oauth/token`,
      registration_endpoint: `${url.origin}/oauth/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none", "client_secret_post"], scopes_supported: SCOPES_SUPPORTED,
    });
  }
  if (path === "/oauth/register") return handleRegister(request, env);
  if (path === "/oauth/authorize") return handleAuthorize(request, env);
  if (path === "/oauth/token") return handleToken(request, env);
  return null;
}
