import {
  contractVersions,
  validateHandoffContract,
  validateProvenanceContract,
  verifyAssignment,
  verifyEnvelope,
  verifyHandoffReceipt,
  verifyHistory,
} from "../gateway/src/contracts.js";

export {
  contractVersions,
  validateHandoffContract,
  validateProvenanceContract,
  verifyAssignment,
  verifyEnvelope,
  verifyHandoffReceipt,
  verifyHistory,
};

export async function verifyProvenanceEnvelope(envelope, options) {
  const shape = validateProvenanceContract(envelope);
  if (!shape.ok) return shape;
  return verifyEnvelope(envelope, options);
}

export async function verifyHandoffAssignment(assignment, secret) {
  const shape = validateHandoffContract(assignment);
  if (!shape.ok) return shape;
  return verifyAssignment(assignment, secret);
}
