import provenanceSchema from "../contract/provenance-envelope.v1.json" with { type: "json" };
import handoffSchema from "../contract/handoff-assignment.v1.json" with { type: "json" };
import { envelopeShapeOk, verifyEnvelope } from "./provenance.js";
import { assignmentShapeOk, verifyAssignment, verifyHistory, verifyHandoffReceipt } from "./handoff.js";

export { provenanceSchema, handoffSchema };
export { envelopeShapeOk, verifyEnvelope, assignmentShapeOk, verifyAssignment, verifyHistory, verifyHandoffReceipt };

export function contractVersions() {
  return {
    provenance: provenanceSchema.version,
    handoff: handoffSchema.version,
  };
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
