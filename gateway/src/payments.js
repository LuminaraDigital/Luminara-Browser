// Payment methods sit behind this adapter. ledger_hold is the only one built:
// a D1 batch transaction places the hold, and a later batch settles or releases it.
// A later method (for example x402) can implement the same four statements
// without changing approvals or receipts.

export const PAYMENT_ADAPTERS = ["ledger_hold"];

export function getPaymentAdapter(env) {
  const name = env?.LUMINARA_PAYMENT_ADAPTER || "ledger_hold";
  if (name === "ledger_hold") return ledgerHoldAdapter;
  return null;
}

export function toCents(amount) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return null;
  if (amount > 0) return Math.max(1, Math.round(amount * 100));
  return Math.round(amount * 100);
}

export function fromCents(cents) {
  return cents / 100;
}

export function readCaps(env) {
  return {
    perCall: readCap(env?.LUMINARA_CAP_PER_CALL_AMOUNT),
    daily: readCap(env?.LUMINARA_CAP_DAILY_AMOUNT),
    monthly: readCap(env?.LUMINARA_CAP_MONTHLY_AMOUNT),
  };
}

export function capsReady(caps) {
  return caps.perCall !== null && caps.daily !== null && caps.monthly !== null;
}

function readCap(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

const HOLD_SQL = `
INSERT INTO holds (id, request_id, app, tenant_id, tool_id, currency, amount_cents, status, created_at)
SELECT ?, ?, ?, ?, ?, ?, ?, 'held', ?
WHERE (? IS NULL OR ? <= ?)
AND (? IS NULL OR (
  (SELECT COALESCE(SUM(amount_cents), 0) FROM holds WHERE app = ? AND tenant_id = ? AND status = 'held' AND currency = ?)
  + (SELECT COALESCE(SUM(reported_cents), 0) FROM usage_ledger WHERE app = ? AND tenant_id = ? AND currency = ? AND created_at >= ?)
  + ?
) <= ?)
AND (? IS NULL OR (
  (SELECT COALESCE(SUM(amount_cents), 0) FROM holds WHERE app = ? AND tenant_id = ? AND status = 'held' AND currency = ?)
  + (SELECT COALESCE(SUM(reported_cents), 0) FROM usage_ledger WHERE app = ? AND tenant_id = ? AND currency = ? AND created_at >= ?)
  + ?
) <= ?)
`;

export const ledgerHoldAdapter = {
  id: "ledger_hold",
  holdStatement(db, row) {
    return db.prepare(HOLD_SQL).bind(
      row.id,
      row.requestId,
      row.app,
      row.tenantId,
      row.toolId,
      row.currency,
      row.amountCents,
      row.createdAt,
      row.perCall,
      row.amountCents,
      row.perCall,
      row.daily,
      row.app,
      row.tenantId,
      row.currency,
      row.app,
      row.tenantId,
      row.currency,
      row.dayStart,
      row.amountCents,
      row.daily,
      row.monthly,
      row.app,
      row.tenantId,
      row.currency,
      row.app,
      row.tenantId,
      row.currency,
      row.monthStart,
      row.amountCents,
      row.monthly,
    );
  },
  settleStatement(db, row) {
    return db.prepare(
      `UPDATE holds SET status = 'settled', reported_cents = ?, settled_at = ?
       WHERE request_id = ? AND status = 'held'`,
    ).bind(row.reportedCents, row.settledAt, row.requestId);
  },
  releaseStatement(db, row) {
    return db.prepare(
      `UPDATE holds SET status = 'released', reported_cents = 0, settled_at = ?
       WHERE request_id = ? AND status = 'held'`,
    ).bind(row.settledAt, row.requestId);
  },
  ledgerStatement(db, row) {
    return db.prepare(
      `INSERT INTO usage_ledger (
         id, tenant_id, app, tool_id, currency, estimated_cents, reported_cents,
         run_id, receipt_id, request_id, kind, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      row.id,
      row.tenantId,
      row.app,
      row.toolId,
      row.currency,
      row.estimatedCents,
      row.reportedCents,
      row.runId,
      row.receiptId,
      row.requestId,
      row.kind,
      row.createdAt,
    );
  },
};
