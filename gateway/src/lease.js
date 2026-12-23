import { signPayload, verifyPayload } from "./sign.js";
import { isAgentId, isHumanOwnerId } from "./provenance.js";
import { EFFECT_CLASSES } from "./effect.js";

const APPS = new Set(["suite", "lsi", "browser"]);
const STATUSES = new Set(["active", "paused", "stopped", "revoked", "expired"]);
const FIELDS = [
  "version", "lease_id", "parent_lease_id", "grantor_id", "grantee", "scope",
  "max_supervision_loosening", "budget_hold_id", "job_id", "issued_at", "expires_at",
  "epoch", "status", "signature",
];

export const LEASE_VERSION = "1.0.0";

export function leaseShapeOk(lease) {
  if (!lease || typeof lease !== "object" || Array.isArray(lease)) return false;
  if (Object.keys(lease).some((key) => !FIELDS.includes(key))) return false;
  if (lease.version !== LEASE_VERSION) return false;
  if (!/^lea_.+$/.test(lease.lease_id || "")) return false;
  if (lease.parent_lease_id !== undefined && !/^lea_.+$/.test(lease.parent_lease_id)) return false;
  if (!isHumanOwnerId(lease.grantor_id)) return false;
  if (!lease.grantee || typeof lease.grantee !== "object") return false;
  if (Object.keys(lease.grantee).some((key) => !["app", "agent_id"].includes(key))) return false;
  if (!APPS.has(lease.grantee.app) || !isAgentId(lease.grantee.agent_id)) return false;
  if (!scopeOk(lease.scope)) return false;
  if (lease.max_supervision_loosening !== "none") return false;
  if (lease.budget_hold_id !== undefined && (typeof lease.budget_hold_id !== "string" || !lease.budget_hold_id)) return false;
  if (lease.job_id !== undefined && !/^job_.+$/.test(lease.job_id)) return false;
  if (!Number.isFinite(Date.parse(lease.issued_at || ""))) return false;
  if (!Number.isFinite(Date.parse(lease.expires_at || ""))) return false;
  if (!Number.isInteger(lease.epoch) || lease.epoch < 1) return false;
  if (!STATUSES.has(lease.status)) return false;
  if (!/^t=[0-9]+,v1=[0-9a-fA-F]{64}$/.test(lease.signature || "")) return false;
  return true;
}

export function scopeOk(scope) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return false;
  if (Object.keys(scope).some((key) => !["targets", "effect_classes"].includes(key))) return false;
  if (!Array.isArray(scope.targets) || scope.targets.length < 1) return false;
  if (!scope.targets.every((item) => typeof item === "string" && item.length >= 1 && item.length <= 500)) return false;
  if (!Array.isArray(scope.effect_classes) || scope.effect_classes.length < 1) return false;
  return scope.effect_classes.every((item) => EFFECT_CLASSES.includes(item));
}

export function scopeNarrows(parent, child) {
  if (!scopeOk(parent) || !scopeOk(child)) return false;
  const targets = new Set(parent.targets);
  const effects = new Set(parent.effect_classes);
  return child.targets.every((item) => targets.has(item))
    && child.effect_classes.every((item) => effects.has(item));
}

export function leaseAllows(lease, targetLocator, effectClass) {
  if (!leaseShapeOk(lease) && !(lease && lease.scope)) return false;
  if (!lease.scope.targets.includes(targetLocator) && !lease.scope.targets.includes("*")) return false;
  return lease.scope.effect_classes.includes(effectClass);
}

export async function signLease(unsigned, secret, nowUnix) {
  const signature = await signPayload(secret, unsigned, nowUnix);
  return { ...unsigned, signature };
}

export async function verifyLease(lease, secret) {
  if (!leaseShapeOk(lease)) return { ok: false, reason: "malformed" };
  const checked = await verifyPayload(secret, lease);
  if (!checked.ok) return { ok: false, reason: "forged" };
  return { ok: true };
}

export async function signLeaseEvent(unsigned, secret, nowUnix) {
  const signature = await signPayload(secret, unsigned, nowUnix);
  return { ...unsigned, signature };
}

export function newLeaseId() {
  return newId("lea_");
}

export function newJobId() {
  return newId("job_");
}

function newId(prefix) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return prefix + [...bytes].map((item) => item.toString(16).padStart(2, "0")).join("");
}
