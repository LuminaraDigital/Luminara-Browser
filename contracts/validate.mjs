import {
  contractVersions,
  supervisedContractVersions,
  validateActionReceiptContract,
  validateHandoffContract,
  validateLeaseContract,
  validateProposalContract,
  validateProvenanceContract,
  verifyActionReceipt,
  verifyActionReceiptChain,
  verifyAssignment,
  verifyEnvelope,
  verifyHandoffReceipt,
  verifyHistory,
  verifyLease,
  verifyProposal,
} from "../gateway/src/contracts.js";

export {
  contractVersions,
  supervisedContractVersions,
  validateActionReceiptContract,
  validateHandoffContract,
  validateLeaseContract,
  validateProposalContract,
  validateProvenanceContract,
  verifyActionReceipt,
  verifyActionReceiptChain,
  verifyAssignment,
  verifyEnvelope,
  verifyHandoffReceipt,
  verifyHistory,
  verifyLease,
  verifyProposal,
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

export async function verifyActionProposal(proposal, secret) {
  const shape = validateProposalContract(proposal);
  if (!shape.ok) return shape;
  return verifyProposal(proposal, secret);
}

export async function verifyAuthorityLease(lease, secret) {
  const shape = validateLeaseContract(lease);
  if (!shape.ok) return shape;
  return verifyLease(lease, secret);
}
