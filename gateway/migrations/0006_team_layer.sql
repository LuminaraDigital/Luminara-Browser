CREATE TABLE IF NOT EXISTS provenance_nonces (
  app TEXT NOT NULL,
  nonce TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  envelope_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (app, nonce)
);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  from_app TEXT NOT NULL,
  to_app TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  inputs_sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  assignment_json TEXT NOT NULL,
  receipt_json TEXT,
  response_json TEXT,
  http_status INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_handoffs_idempotency
  ON handoffs (from_app, tenant_id, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_handoffs_parent
  ON handoffs (parent_id);

CREATE TABLE IF NOT EXISTS handoff_events (
  handoff_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  event_sha256 TEXT NOT NULL,
  prev_event_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (handoff_id, seq)
);
