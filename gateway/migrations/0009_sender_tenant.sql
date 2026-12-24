CREATE TABLE IF NOT EXISTS sender_tenants (
  app TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  grantor_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (app, sender_id)
);
