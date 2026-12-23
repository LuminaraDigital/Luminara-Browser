import type {
  ActionProposal,
  ActionReceipt,
  AuthorityLease,
  HandoffAssignment,
  ProvenanceEnvelope,
  VerifyResult,
} from "./types";

export function contractVersions(): { provenance: string; handoff: string };
export function supervisedContractVersions(): { proposal: string; lease: string; actionReceipt: string };

export function validateProvenanceContract(envelope: unknown): VerifyResult;
export function validateHandoffContract(assignment: unknown): VerifyResult;
export function validateProposalContract(proposal: unknown): VerifyResult;
export function validateLeaseContract(lease: unknown): VerifyResult;
export function validateActionReceiptContract(receipt: unknown): VerifyResult;

export function verifyEnvelope(
  envelope: ProvenanceEnvelope,
  options: {
    secret: string;
    app: string;
    rawBody: string;
    nowUnix: number;
    maxSkewSeconds?: number;
  },
): Promise<VerifyResult>;

export function verifyProvenanceEnvelope(
  envelope: unknown,
  options: {
    secret: string;
    app: string;
    rawBody: string;
    nowUnix: number;
    maxSkewSeconds?: number;
  },
): Promise<VerifyResult>;

export function verifyHistory(history: unknown, secret: string): Promise<VerifyResult>;
export function verifyAssignment(assignment: HandoffAssignment, secret: string): Promise<VerifyResult>;
export function verifyHandoffAssignment(assignment: unknown, secret: string): Promise<VerifyResult>;
export function verifyHandoffReceipt(receipt: unknown, secret: string): Promise<VerifyResult>;
export function verifyProposal(proposal: ActionProposal, secret: string): Promise<VerifyResult>;
export function verifyActionProposal(proposal: unknown, secret: string): Promise<VerifyResult>;
export function verifyLease(lease: AuthorityLease, secret: string): Promise<VerifyResult>;
export function verifyAuthorityLease(lease: unknown, secret: string): Promise<VerifyResult>;
export function verifyActionReceipt(receipt: ActionReceipt, secret: string): Promise<VerifyResult>;
export function verifyActionReceiptChain(receipts: unknown, secret: string): Promise<VerifyResult>;
