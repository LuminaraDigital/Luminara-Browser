import { verifyRawBody } from "./sign.js";

const APPS = {
  suite: "LUMINARA_GATEWAY_HMAC_SUITE",
  lsi: "LUMINARA_GATEWAY_HMAC_LSI",
  browser: "LUMINARA_GATEWAY_HMAC_BROWSER",
};

export function nowUnix(env) {
  if (env?.ENVIRONMENT === "test" && env.NOW_UNIX !== undefined && env.NOW_UNIX !== "") {
    const n = Number(env.NOW_UNIX);
    if (Number.isFinite(n)) return Math.floor(n);
  }
  return Math.floor(Date.now() / 1000);
}

export async function authenticate(request, env, rawBody) {
  const app = String(request.headers.get("x-luminara-app") || "").trim().toLowerCase();
  const secretName = APPS[app];
  if (!secretName) return { ok: false, status: 401, code: "unauthorized", message: "Unknown app." };
  const secret = env[secretName];
  if (typeof secret !== "string" || secret.length < 8) {
    return { ok: false, status: 401, code: "unauthorized", message: "App auth is not configured." };
  }
  const checked = await verifyRawBody(secret, rawBody, request.headers.get("x-luminara-signature"));
  if (!checked.ok) return { ok: false, status: 401, code: "unauthorized", message: "Signature was rejected." };
  const skew = positiveInt(env.LUMINARA_AUTH_MAX_SKEW_SECONDS, 300);
  const now = nowUnix(env);
  if (Math.abs(now - checked.unix) > skew) {
    return { ok: false, status: 401, code: "unauthorized", message: "Signature is outside the allowed time window." };
  }
  return { ok: true, app };
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return n;
}
