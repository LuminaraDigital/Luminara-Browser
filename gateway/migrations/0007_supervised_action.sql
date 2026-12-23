CREATE TABLE IF NOT EXISTS authority_leases (
  lease_id TEXT PRIMARY KEY,
  parent_lease_id TEXT,
  grantor_id TEXT NOT NULL,
  grantee_app TEXT NOT NULL,
  grantee_agent_id TEXT NOT NULL,
  job_id TEXT,
  epoch INTEGER NOT NULL,
  status TEXT NOT NULL,
  lease_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_leases_job ON authority_leases (job_id);
CREATE INDEX IF NOT EXISTS idx_leases_parent ON authority_leases (parent_lease_id);

CREATE TABLE IF NOT EXISTS lease_events (
  lease_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (lease_id, seq)
);

CREATE TABLE IF NOT EXISTS supervised_jobs (
  job_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_app TEXT NOT NULL,
  supervision_level TEXT NOT NULL,
  status TEXT NOT NULL,
  last_payload_sha256 TEXT,
  last_after_hash TEXT,
  recording INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS action_proposals (
  proposal_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  app TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  status TEXT NOT NULL,
  proposal_json TEXT NOT NULL,
  approval_id TEXT,
  cancel_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_proposals_idempotency
  ON action_proposals (app, tenant_id, idempotency_key);

CREATE TABLE IF NOT EXISTS proposal_approvals (
  approval_id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  decided_by_user_id TEXT,
  decision TEXT,
  card_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS action_receipts (
  receipt_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  receipt_sha256 TEXT NOT NULL,
  prev_receipt_sha256 TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_action_receipts_job ON action_receipts (job_id, created_at);

CREATE TABLE IF NOT EXISTS destination_hits (
  host TEXT NOT NULL,
  hit_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS supervised_memory (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  note_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
