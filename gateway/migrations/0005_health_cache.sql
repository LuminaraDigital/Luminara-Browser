CREATE TABLE IF NOT EXISTS provider_health (
  provider TEXT PRIMARY KEY,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  latency_ms_total INTEGER NOT NULL DEFAULT 0,
  latency_samples INTEGER NOT NULL DEFAULT 0,
  circuit TEXT NOT NULL DEFAULT 'closed',
  opened_at TEXT,
  recent_errors TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS response_cache (
  app TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  body_json TEXT NOT NULL,
  answered_tool_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  docs_url TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (app, tenant_id, tool_id, input_sha256)
);
