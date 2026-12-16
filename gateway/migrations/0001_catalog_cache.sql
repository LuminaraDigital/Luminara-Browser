CREATE TABLE IF NOT EXISTS catalog_cache (
  tool_id TEXT PRIMARY KEY,
  job TEXT NOT NULL,
  compliance_tag TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  loaded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_catalog_cache_job ON catalog_cache (job);
