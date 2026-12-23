import provenanceSchema from "../contract/provenance-envelope.v1.json" with { type: "json" };
import handoffSchema from "../contract/handoff-assignment.v1.json" with { type: "json" };
import proposalSchema from "../contract/action-proposal.v1.json" with { type: "json" };
import leaseSchema from "../contract/authority-lease.v1.json" with { type: "json" };
import actionReceiptSchema from "../contract/action-receipt.v1.json" with { type: "json" };
import { envelopeShapeOk, verifyEnvelope } from "./provenance.js";
import { assignmentShapeOk, verifyAssignment, verifyHistory, verifyHandoffReceipt } from "./handoff.js";
import { proposalShapeOk, verifyProposal } from "./proposal.js";
import { leaseShapeOk, verifyLease } from "./lease.js";
import { actionReceiptShapeOk, verifyActionReceipt, verifyActionReceiptChain } from "./action_receipt.js";

export { provenanceSchema, handoffSchema, proposalSchema, leaseSchema, actionReceiptSchema };
export { envelopeShapeOk, verifyEnvelope, assignmentShapeOk, verifyAssignment, verifyHistory, verifyHandoffReceipt };
export { proposalShapeOk, verifyProposal, leaseShapeOk, verifyLease, actionReceiptShapeOk, verifyActionReceipt, verifyActionReceiptChain };

export function contractVersions() {
  return {
    provenance: provenanceSchema.version,
    handoff: handoffSchema.version,
  };
}

export function supervisedContractVersions() {
  return {
    proposal: proposalSchema.version,
    lease: leaseSchema.version,
    actionReceipt: actionReceiptSchema.version,
  };
}

export function validateProposalContract(proposal) {
  if (proposalSchema.version !== "1.0.0") return { ok: false, reason: "bad_version" };
  if (!proposalShapeOk(proposal)) return { ok: false, reason: "malformed" };
  return { ok: true };
}

export function validateLeaseContract(lease) {
  if (leaseSchema.version !== "1.0.0") return { ok: false, reason: "bad_version" };
  if (!leaseShapeOk(lease)) return { ok: false, reason: "malformed" };
  return { ok: true };
}

export function validateActionReceiptContract(receipt) {
  if (actionReceiptSchema.version !== "1.0.0") return { ok: false, reason: "bad_version" };
  if (!actionReceiptShapeOk(receipt)) return { ok: false, reason: "malformed" };
  return { ok: true };
}

export function validateProvenanceContract(envelope) {
  if (provenanceSchema.version !== "1.0.0") return { ok: false, reason: "bad_version" };
  if (!envelopeShapeOk(envelope)) return { ok: false, reason: "malformed" };
  return { ok: true };
}

export function validateHandoffContract(assignment) {
  if (handoffSchema.version !== "1.0.0") return { ok: false, reason: "bad_version" };
  if (!assignmentShapeOk(assignment)) return { ok: false, reason: "malformed" };
  return { ok: true };
}
