import { canonicalJson } from "./canonical.js";
import { sha256Hex, signPayload, verifyPayload } from "./sign.js";

const APPS = new Set(["suite", "lsi", "browser"]);
const ORIGINS = new Set(["person", "schedule", "agent", "outside"]);
const TIERS = new Set(["owner", "app", "agent", "untrusted"]);
const CLASSES = new Set(["human_owner", "delegated_agent", "information_only"]);
const AGENT_ID = /^(agent_|bot_).+$/;
const HUMAN_BLOCK = /^(agent_|bot_)/;
const FIELDS = [
  "version", "id", "sender_app", "sender_id", "origin", "trust_tier",
  "authority_class", "carries_human_owner_authority", "issued_at", "expires_at",
  "nonce", "body_sha256", "signature",
];

export const PROVENANCE_HEADER = "x-luminara-provenance";
export const PROVENANCE_VERSION = "1.0.0";

export function isAgentId(id) {
  return typeof id === "string" && AGENT_ID.test(id);
}

export function isHumanOwnerId(id) {
  if (typeof id !== "string") return false;
  const value = id.trim();
  if (!value || value.length > 200) return false;
  return !HUMAN_BLOCK.test(value);
}

export function envelopeShapeOk(envelope) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return false;
  if (Object.keys(envelope).some((key) => !FIELDS.includes(key))) return false;
  if (envelope.version !== PROVENANCE_VERSION) return false;
  if (!/^prv_.+$/.test(envelope.id || "")) return false;
  if (!APPS.has(envelope.sender_app)) return false;
  if (typeof envelope.sender_id !== "string" || envelope.sender_id.length < 1 || envelope.sender_id.length > 200) return false;
  if (!ORIGINS.has(envelope.origin)) return false;
  if (!TIERS.has(envelope.trust_tier)) return false;
  if (!CLASSES.has(envelope.authority_class)) return false;
  if (typeof envelope.carries_human_owner_authority !== "boolean") return false;
  if (!Number.isFinite(Date.parse(envelope.issued_at || ""))) return false;
  if (!Number.isFinite(Date.parse(envelope.expires_at || ""))) return false;
  if (typeof envelope.nonce !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(envelope.nonce)) return false;
  if (!/^[0-9a-f]{64}$/.test(envelope.body_sha256 || "")) return false;
  if (!/^t=[0-9]+,v1=[0-9a-fA-F]{64}$/.test(envelope.signature || "")) return false;
  return authorityConsistent(envelope);
}

export function authorityConsistent(envelope) {
  if (!envelope) return false;
  if (envelope.carries_human_owner_authority === true) {
    return envelope.origin === "person"
      && envelope.trust_tier === "owner"
      && envelope.authority_class === "human_owner"
      && isHumanOwnerId(envelope.sender_id);
  }
  if (envelope.authority_class === "human_owner") return false;
  if (envelope.origin === "outside" || envelope.trust_tier === "untrusted") {
    return envelope.authority_class === "information_only"
      && envelope.carries_human_owner_authority === false;
  }
  if (envelope.authority_class === "delegated_agent") {
    return isAgentId(envelope.sender_id)
      && envelope.carries_human_owner_authority === false
      && (envelope.origin === "agent" || envelope.origin === "schedule")
      && (envelope.trust_tier === "agent" || envelope.trust_tier === "app");
  }
  if (envelope.authority_class === "information_only") {
    return envelope.carries_human_owner_authority === false;
  }
  return false;
}

export function envelopeCanApprove(envelope) {
  return envelopeShapeOk(envelope)
    && envelope.carries_human_owner_authority === true
    && envelope.authority_class === "human_owner"
    && envelope.origin === "person"
    && envelope.trust_tier === "owner"
    && isHumanOwnerId(envelope.sender_id);
}

export async function hashBody(rawBody) {
  return sha256Hex(typeof rawBody === "string" ? rawBody : "");
}

export async function buildEnvelope({
  senderApp,
  senderId,
  origin,
  trustTier,
  authorityClass,
  carriesHumanOwnerAuthority,
  rawBody,
  nonce,
  nowUnix,
  ttlSeconds,
  secret,
}) {
  const ttl = Number.isInteger(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : 300;
  const unsigned = {
    version: PROVENANCE_VERSION,
    id: newId("prv_"),
    sender_app: senderApp,
    sender_id: senderId,
    origin,
    trust_tier: trustTier,
    authority_class: authorityClass,
    carries_human_owner_authority: carriesHumanOwnerAuthority === true,
    issued_at: new Date(nowUnix * 1000).toISOString(),
    expires_at: new Date((nowUnix + ttl) * 1000).toISOString(),
    nonce: nonce || newId("n_"),
    body_sha256: await hashBody(rawBody),
  };
  const signature = await signPayload(secret, unsigned, nowUnix);
  const envelope = { ...unsigned, signature };
  if (!envelopeShapeOk(envelope)) {
    throw new Error("provenance envelope failed self check");
  }
  return envelope;
}

export async function signDelegatedEnvelope({ app, actorId, rawBody, secret, nowUnix, nonce }) {
  return buildEnvelope({
    senderApp: app,
    senderId: actorId,
    origin: "agent",
    trustTier: "agent",
    authorityClass: "delegated_agent",
    carriesHumanOwnerAuthority: false,
    rawBody,
    nonce,
    nowUnix,
    ttlSeconds: 300,
    secret,
  });
}

export async function signHumanEnvelope({ app, userId, rawBody, secret, nowUnix, nonce }) {
  return buildEnvelope({
    senderApp: app,
    senderId: userId,
    origin: "person",
    trustTier: "owner",
    authorityClass: "human_owner",
    carriesHumanOwnerAuthority: true,
    rawBody,
    nonce,
    nowUnix,
    ttlSeconds: 300,
    secret,
  });
}

export function parseProvenanceHeader(header) {
  if (typeof header !== "string" || !header.trim()) return null;
  try {
    const parsed = JSON.parse(header);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function verifyEnvelope(envelope, { secret, app, rawBody, nowUnix, maxSkewSeconds }) {
  if (!envelopeShapeOk(envelope)) return { ok: false, reason: "malformed" };
  if (envelope.sender_app !== app) return { ok: false, reason: "app_mismatch" };
  const checked = await verifyPayload(secret, envelope);
  if (!checked.ok) return { ok: false, reason: checked.reason === "malformed" ? "malformed" : "forged" };
  const skew = Number.isInteger(maxSkewSeconds) && maxSkewSeconds > 0 ? maxSkewSeconds : 300;
  if (Math.abs(nowUnix - checked.unix) > skew) return { ok: false, reason: "expired" };
  const issued = Math.floor(Date.parse(envelope.issued_at) / 1000);
  const expires = Date.parse(envelope.expires_at);
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) return { ok: false, reason: "malformed" };
  if (Math.abs(nowUnix - issued) > skew) return { ok: false, reason: "expired" };
  if (nowUnix * 1000 >= expires) return { ok: false, reason: "expired" };
  const bodyHash = await hashBody(rawBody);
  if (bodyHash !== envelope.body_sha256) return { ok: false, reason: "body_mismatch" };
  if (!authorityConsistent(envelope)) return { ok: false, reason: "forged_authority" };
  return { ok: true, unix: checked.unix, envelope };
}

export async function rememberNonce(db, { app, nonce, bodySha256, envelopeId, createdAt }) {
  const existing = await db.prepare(
    "SELECT body_sha256 FROM provenance_nonces WHERE app = ? AND nonce = ?",
  ).bind(app, nonce).first();
  if (existing) {
    if (existing.body_sha256 === bodySha256) return { ok: true, retry: true };
    return { ok: false, reason: "replayed" };
  }
  try {
    await db.prepare(
      `INSERT INTO provenance_nonces (app, nonce, body_sha256, envelope_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(app, nonce, bodySha256, envelopeId, createdAt).run();
    return { ok: true, retry: false };
  } catch (err) {
    if (!/UNIQUE/i.test(String(err && err.message ? err.message : err))) throw err;
    const raced = await db.prepare(
      "SELECT body_sha256 FROM provenance_nonces WHERE app = ? AND nonce = ?",
    ).bind(app, nonce).first();
    if (raced && raced.body_sha256 === bodySha256) return { ok: true, retry: true };
    return { ok: false, reason: "replayed" };
  }
}

export function encodeProvenanceHeader(envelope) {
  return canonicalJson(envelope);
}

function newId(prefix) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return prefix + [...bytes].map((item) => item.toString(16).padStart(2, "0")).join("");
}
