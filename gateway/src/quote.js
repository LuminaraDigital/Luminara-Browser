import { signPayload, verifyPayload } from "./sign.js";
import { approvalRequired } from "./catalog.js";

export function quoteView(tool, env) {
  const amount = tool.price?.amount ?? null;
  const currency = tool.price?.currency || env.LUMINARA_SPEND_THRESHOLD_CURRENCY || "USD";
  return {
    tool: tool.id,
    estimated_cost: {
      amount,
      currency,
      verified: tool.price?.verified === true,
    },
    currency,
    compliance_tag: tool.compliance_tag,
    approval_required: approvalRequired(tool, env),
    scheme: "v1",
  };
}

export async function createQuote(tool, env, nowUnix) {
  const ttl = positiveInt(env.LUMINARA_QUOTE_TTL_SECONDS, 900);
  const unsigned = {
    id: newId("qt_"),
    ...quoteView(tool, env),
    expires_at: new Date((nowUnix + ttl) * 1000).toISOString(),
  };
  const signature = await signPayload(env.LUMINARA_GATEWAY_SIGNING_SECRET, unsigned, nowUnix);
  return { ...unsigned, signature };
}

export async function verifyQuote(quote, secret, nowUnix) {
  const checked = await verifyPayload(secret, quote);
  if (!checked.ok) return checked;
  if (quote.scheme !== "v1") return { ok: false, reason: "bad_scheme" };
  const expires = Date.parse(quote.expires_at);
  if (!Number.isFinite(expires)) return { ok: false, reason: "malformed" };
  if (nowUnix * 1000 >= expires) return { ok: false, reason: "expired" };
  return { ok: true, unix: checked.unix };
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return n;
}

function newId(prefix) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}${hex}`;
}
