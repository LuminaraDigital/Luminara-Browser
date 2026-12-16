CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  app TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_receipts_run ON receipts (run_id);
