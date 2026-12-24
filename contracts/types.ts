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

export type EffectClass =
  | "read"
  | "annotate"
  | "write"
  | "send"
  | "spend"
  | "publish"
  | "delete"
  | "permission"
  | "production"
  | "unknown";

export type SupervisionLevel = "observe" | "propose" | "ask" | "step_by_step";
export type ActionMode = "live" | "dry_run" | "guide";
export type ActionSurface = "web" | "api" | "record" | "desktop";
export type LeaseStatus = "active" | "paused" | "stopped" | "revoked" | "expired";
export type ActionVerdict = "verified" | "mismatch" | "unknown";

export interface ActionProposal {
  version: "1.0.0";
  proposal_id: string;
  idempotency_key: string;
  job_id: string;
  handoff_id?: string;
  actor: { app: LuminaraApp; agent_id: string; provenance: ProvenanceEnvelope };
  target: { app: LuminaraApp; surface: ActionSurface; locator: string };
  effect_class: EffectClass;
  supervision_level: SupervisionLevel;
  mode: ActionMode;
  payload_sha256: string;
  evidence_sha256: string[];
  lease_id: string;
  epoch: number;
  expires_at: string;
  approval_request_id?: string;
  signature: string;
}

export interface AuthorityLease {
  version: "1.0.0";
  lease_id: string;
  parent_lease_id?: string;
  grantor_id: string;
  grantee: { app: LuminaraApp; agent_id: string };
  scope: { targets: string[]; effect_classes: EffectClass[] };
  max_supervision_loosening: "none";
  budget_hold_id?: string;
  job_id?: string;
  issued_at: string;
  expires_at: string;
  epoch: number;
  status: LeaseStatus;
  signature: string;
}

export interface ActionReceipt {
  version: "1.0.0";
  receipt_id: string;
  proposal_id: string;
  lease_id: string;
  epoch: number;
  job_id: string;
  approval_receipt_id?: string;
  before_hash: string;
  after_hash: string;
  verifier: { app: LuminaraApp; checker_id: string };
  verdict: ActionVerdict;
  cost?: { amount: number; currency: string };
  quote_id?: string;
  routing_receipt_id?: string;
  prev_receipt_sha256: string;
  receipt_sha256: string;
  occurred_at: string;
  signature: string;
}

export interface VerifyResult {
  ok: boolean;
  reason?: string;
}
