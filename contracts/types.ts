/** TypeScript types for Luminara team-layer contracts v1. Original clean-room definitions. */

export type LuminaraApp = "suite" | "lsi" | "browser";

export type ProvenanceOrigin = "person" | "schedule" | "agent" | "outside";
export type ProvenanceTrustTier = "owner" | "app" | "agent" | "untrusted";
export type ProvenanceAuthorityClass = "human_owner" | "delegated_agent" | "information_only";

export interface ProvenanceEnvelope {
  version: "1.0.0";
  id: string;
  sender_app: LuminaraApp;
  sender_id: string;
  origin: ProvenanceOrigin;
  trust_tier: ProvenanceTrustTier;
  authority_class: ProvenanceAuthorityClass;
  carries_human_owner_authority: boolean;
  issued_at: string;
  expires_at: string;
  nonce: string;
  body_sha256: string;
  signature: string;
}

export type HandoffStatus =
  | "offered"
  | "awaiting_approval"
  | "accepted"
  | "running"
  | "done"
  | "failed"
  | "cancelled";

export interface BudgetHold {
  amount: number;
  currency: string;
}

export interface HandoffEvent {
  seq: number;
  kind: HandoffStatus;
  at: string;
  actor_id: string;
  note?: string;
  prev_event_sha256: string;
  event_sha256: string;
  signature: string;
}

export interface HandoffReceipt {
  id: string;
  handoff_id: string;
  app: LuminaraApp;
  outcome: HandoffStatus;
  occurred_at: string;
  inputs_sha256: string;
  history_sha256: string;
  result_sha256?: string;
  evidence_sha256?: string;
  signature: string;
}

export interface HandoffAssignment {
  version: "1.0.0";
  id: string;
  parent_id?: string;
  from_app: LuminaraApp;
  to_app: LuminaraApp;
  from_agent_id: string;
  to_agent_id: string;
  job: string;
  payload_sha256: string;
  deadline_at: string;
  budget_hold?: BudgetHold;
  approval_required: boolean;
  status: HandoffStatus;
  result_sha256?: string;
  evidence_sha256?: string;
  created_at: string;
  updated_at: string;
  history: HandoffEvent[];
  signature: string;
}

export interface VerifyResult {
  ok: boolean;
  reason?: string;
}
