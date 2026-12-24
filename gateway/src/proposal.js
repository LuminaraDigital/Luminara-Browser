import { signPayload, verifyPayload } from "./sign.js";
import { envelopeShapeOk, isAgentId } from "./provenance.js";
import { ACTION_MODES, EFFECT_CLASSES, SUPERVISION_LEVELS, SURFACES } from "./effect.js";

const APPS = new Set(["suite", "lsi", "browser"]);
const FIELDS = [
  "version", "proposal_id", "idempotency_key", "job_id", "handoff_id", "actor", "target",
  "effect_class", "supervision_level", "mode", "payload_sha256", "evidence_sha256",
  "lease_id", "epoch", "expires_at", "approval_request_id", "signature",
];

export const PROPOSAL_VERSION = "1.0.0";

export function proposalShapeOk(proposal) {
  if (!proposal || typeof proposal !== "object" || Array.isArray(proposal)) return false;
  if (Object.keys(proposal).some((key) => !FIELDS.includes(key))) return false;
  if (proposal.version !== PROPOSAL_VERSION) return false;
  if (!/^prp_.+$/.test(proposal.proposal_id || "")) return false;
  if (typeof proposal.idempotency_key !== "string" || !proposal.idempotency_key || proposal.idempotency_key.length > 200) return false;
  if (!/^job_.+$/.test(proposal.job_id || "")) return false;
  if (proposal.handoff_id !== undefined && !/^hnd_.+$/.test(proposal.handoff_id)) return false;
  if (!actorOk(proposal.actor)) return false;
  if (!targetOk(proposal.target)) return false;
  if (!EFFECT_CLASSES.includes(proposal.effect_class)) return false;
  if (!SUPERVISION_LEVELS.includes(proposal.supervision_level)) return false;
  if (!ACTION_MODES.has(proposal.mode)) return false;
  if (!/^[0-9a-f]{64}$/.test(proposal.payload_sha256 || "")) return false;
  if (!Array.isArray(proposal.evidence_sha256) || proposal.evidence_sha256.length < 1) return false;
  if (!proposal.evidence_sha256.every((item) => /^[0-9a-f]{64}$/.test(item))) return false;
  if (!/^lea_.+$/.test(proposal.lease_id || "")) return false;
  if (!Number.isInteger(proposal.epoch) || proposal.epoch < 1) return false;
  if (!Number.isFinite(Date.parse(proposal.expires_at || ""))) return false;
  if (proposal.approval_request_id !== undefined && !/^apr_.+$/.test(proposal.approval_request_id)) return false;
  if (!/^t=[0-9]+,v1=[0-9a-fA-F]{64}$/.test(proposal.signature || "")) return false;
  return true;
}

function actorOk(actor) {
  if (!actor || typeof actor !== "object" || Array.isArray(actor)) return false;
  if (Object.keys(actor).some((key) => !["app", "agent_id", "provenance"].includes(key))) return false;
  if (!APPS.has(actor.app) || !isAgentId(actor.agent_id)) return false;
  return envelopeShapeOk(actor.provenance);
}

function targetOk(target) {
  if (!target || typeof target !== "object" || Array.isArray(target)) return false;
  if (Object.keys(target).some((key) => !["app", "surface", "locator"].includes(key))) return false;
  if (!APPS.has(target.app) || !SURFACES.has(target.surface)) return false;
  return typeof target.locator === "string" && target.locator.length >= 1 && target.locator.length <= 500;
}

export async function signProposal(unsigned, secret, nowUnix) {
  const signature = await signPayload(secret, unsigned, nowUnix);
  return { ...unsigned, signature };
}

export async function verifyProposal(proposal, secret) {
  if (!proposalShapeOk(proposal)) return { ok: false, reason: "malformed" };
  const checked = await verifyPayload(secret, proposal);
  if (!checked.ok) return { ok: false, reason: "forged" };
  return { ok: true };
}

export function newProposalId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return "prp_" + [...bytes].map((item) => item.toString(16).padStart(2, "0")).join("");
}
