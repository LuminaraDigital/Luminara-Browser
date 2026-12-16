CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  batch_id TEXT,
  status TEXT NOT NULL,
  request_json TEXT NOT NULL,
  quote_json TEXT NOT NULL,
  input_json TEXT NOT NULL,
  prev_receipt_id TEXT,
  amount_cents INTEGER,
  currency TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  result_json TEXT,
  http_status INTEGER
);

CREATE INDEX IF NOT EXISTS idx_approvals_batch ON approvals (app, batch_id);
CREATE INDEX IF NOT EXISTS idx_approvals_run ON approvals (run_id);

CREATE TABLE IF NOT EXISTS approval_decisions (
  request_id TEXT PRIMARY KEY,
  decision TEXT NOT NULL,
  decided_by_user_id TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  edited_payload_sha256 TEXT
);

CREATE TABLE IF NOT EXISTS holds (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  app TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  reported_cents INTEGER,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  settled_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_holds_scope ON holds (app, tenant_id, status, currency);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  app TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  estimated_cents INTEGER,
  reported_cents INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  receipt_id TEXT,
  request_id TEXT,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_scope ON usage_ledger (app, tenant_id, tool_id, created_at);
