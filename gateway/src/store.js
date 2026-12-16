const syncedCatalogByDb = new WeakMap();

export async function syncCatalog(db, tools, loadedAt) {
  const fingerprint = tools.map((t) => `${t.id}:${t.compliance_tag}:${t.allowlisted}:${t.price?.amount}`).join("|");
  if (syncedCatalogByDb.get(db) === fingerprint) return;
  const stmts = tools.map((tool) => db.prepare(
    `INSERT INTO catalog_cache (tool_id, job, compliance_tag, payload_json, loaded_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(tool_id) DO UPDATE SET
       job = excluded.job,
       compliance_tag = excluded.compliance_tag,
       payload_json = excluded.payload_json,
       loaded_at = excluded.loaded_at`,
  ).bind(tool.id, tool.job, tool.compliance_tag, JSON.stringify(tool), loadedAt));
  if (typeof db.batch === "function" && stmts.length > 0) {
    await db.batch(stmts);
  } else {
    for (const stmt of stmts) await stmt.run();
  }
  syncedCatalogByDb.set(db, fingerprint);
}

export async function readCatalog(db) {
  const rows = await db.prepare(
    "SELECT payload_json FROM catalog_cache ORDER BY tool_id",
  ).all();
  return (rows.results || []).map((row) => JSON.parse(row.payload_json));
}

export async function findRun(db, app, tenantId, idempotencyKey) {
  return db.prepare(
    `SELECT id, idempotency_key, app, tenant_id, tool_id, inputs_sha256, status,
            response_json, http_status, receipt_id
     FROM runs WHERE app = ? AND tenant_id = ? AND idempotency_key = ?`,
  ).bind(app, tenantId, idempotencyKey).first();
}

export async function insertStartedRun(db, row) {
  await db.prepare(
    `INSERT INTO runs (
       id, idempotency_key, app, tenant_id, tool_id, inputs_sha256, status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'started', ?)`,
  ).bind(row.id, row.idempotencyKey, row.app, row.tenantId, row.toolId, row.inputsSha256, row.createdAt).run();
}

export async function completeRun(db, row) {
  await db.prepare(
    `UPDATE runs
     SET status = ?, result_json = ?, response_json = ?, http_status = ?, receipt_id = ?
     WHERE id = ?`,
  ).bind(row.status, row.resultJson, row.responseJson, row.httpStatus, row.receiptId, row.id).run();
}

export async function insertReceipt(db, row) {
  await db.prepare(
    `INSERT INTO receipts (id, run_id, app, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(row.id, row.runId, row.app, row.payloadJson, row.createdAt).run();
}

export async function readReceipt(db, id, app) {
  return db.prepare(
    "SELECT payload_json FROM receipts WHERE id = ? AND app = ?",
  ).bind(id, app).first();
}

export function isUniqueError(err) {
  return /UNIQUE/i.test(String(err && err.message ? err.message : err));
}
