import type {
  HandoffAssignment,
  ProvenanceEnvelope,
  VerifyResult,
} from "./types";

export function contractVersions(): { provenance: string; handoff: string };

export function validateProvenanceContract(envelope: unknown): VerifyResult;
export function validateHandoffContract(assignment: unknown): VerifyResult;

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
