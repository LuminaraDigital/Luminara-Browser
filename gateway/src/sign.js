import { canonicalJson } from "./canonical.js";

const SIG_RE = /^t=([0-9]+),v1=([0-9a-fA-F]{64})$/;

export function hexFromBuffer(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function bytesFromHex(hex) {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function hmacSha256Hex(secret, message) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return hexFromBuffer(sig);
}

export async function hmacMatches(secret, message, hex) {
  const bytes = bytesFromHex(hex);
  if (!bytes || typeof secret !== "string" || secret.length === 0) return false;
  const key = await hmacKey(secret);
  return crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(message));
}

// Request bridge: t=<unix>,v1=<hex> over `${unix}.${rawBody}`.
export async function signRawBody(secret, rawBody, unix) {
  const hex = await hmacSha256Hex(secret, `${unix}.${rawBody}`);
  return `t=${unix},v1=${hex}`;
}

export async function verifyRawBody(secret, rawBody, header) {
  const parsed = parseSignature(header);
  if (!parsed) return { ok: false, reason: "malformed" };
  const ok = await hmacMatches(secret, `${parsed.unix}.${rawBody}`, parsed.hex);
  return ok ? { ok: true, unix: parsed.unix } : { ok: false, reason: "bad_signature" };
}

// Versioned payload scheme v1: HMAC-SHA256 over `${unix}.${canonical JSON}`
// of the object without its signature field. Keys are sorted.
export async function signPayload(secret, unsigned, unix) {
  const hex = await hmacSha256Hex(secret, `${unix}.${canonicalJson(unsigned)}`);
  return `t=${unix},v1=${hex}`;
}

export function parseSignature(header) {
  if (typeof header !== "string") return null;
  const match = SIG_RE.exec(header.trim());
  if (!match) return null;
  return { unix: Number(match[1]), hex: match[2].toLowerCase() };
}

export async function verifyPayload(secret, signed) {
  if (!signed || typeof signed !== "object" || Array.isArray(signed)) {
    return { ok: false, reason: "malformed" };
  }
  const parsed = parseSignature(signed.signature);
  if (!parsed) return { ok: false, reason: "malformed" };
  const unsigned = { ...signed };
  delete unsigned.signature;
  const ok = await hmacMatches(secret, `${parsed.unix}.${canonicalJson(unsigned)}`, parsed.hex);
  return ok ? { ok: true, unix: parsed.unix } : { ok: false, reason: "bad_signature" };
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return hexFromBuffer(digest);
}
