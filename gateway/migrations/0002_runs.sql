CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  app TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  inputs_sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  response_json TEXT,
  http_status INTEGER,
  receipt_id TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency
  ON runs (app, tenant_id, idempotency_key);
