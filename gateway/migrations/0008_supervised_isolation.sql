ALTER TABLE authority_leases ADD COLUMN tenant_id TEXT;
ALTER TABLE authority_leases ADD COLUMN issuer_app TEXT;

CREATE TABLE IF NOT EXISTS supervised_targets (
  locator TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  state_json TEXT NOT NULL,
  state_sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (locator, tenant_id)
);

CREATE TABLE IF NOT EXISTS supervised_handoffs (
  job_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  handoff_id TEXT NOT NULL,
  PRIMARY KEY (job_id, handoff_id)
);

ALTER TABLE action_proposals ADD COLUMN before_hash TEXT;
