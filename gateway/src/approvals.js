import { approvalLink } from "./contract.js";
import { canonicalJson } from "./canonical.js";
import { sha256Hex } from "./sign.js";
import { createQuote } from "./quote.js";
import { buildReceipt } from "./receipt.js";
import { executeTool } from "./routing.js";
import { completeRun, insertReceipt, isUniqueError } from "./store.js";
import { actionKindForTool } from "./team_layer.js";
import {
  capsReady,
  fromCents,
  getPaymentAdapter,
  readCaps,
  toCents,
} from "./payments.js";

const APPS = new Set(["suite", "lsi", "browser"]);
const HUMAN_BLOCK = /^(agent_|bot_)/;

export function approvalShapeOk(card) {
  if (!card || typeof card !== "object" || Array.isArray(card)) return false;
  const allowed = new Set([
    "id", "app", "action_kind", "title", "summary", "evidence", "risk",
    "cost_estimate", "batch_id", "requested_by", "created_at", "expires_at",
  ]);
  if (Object.keys(card).some((key) => !allowed.has(key))) return false;
  if (!/^apr_.+$/.test(card.id || "")) return false;
  if (!APPS.has(card.app)) return false;
  if (card.action_kind !== "spend") return false;
  if (typeof card.title !== "string" || card.title.length < 1 || card.title.length > 120) return false;
  if (/[<>]/.test(card.title)) return false;
  if (typeof card.summary !== "string" || card.summary.length > 600) return false;
  if (!Array.isArray(card.evidence) || card.evidence.length < 1) return false;
  for (const item of card.evidence) {
    if (!item || typeof item.source_url !== "string" || !/^https?:\/\//.test(item.source_url)) return false;
    if (typeof item.excerpt !== "string" || item.excerpt.length > 500) return false;
    if (Object.keys(item).some((key) => !["source_url", "excerpt", "citation_envelope"].includes(key))) return false;
  }
  if (!["low", "medium", "high"].includes(card.risk)) return false;
  if (card.cost_estimate !== undefined) {
    const cost = card.cost_estimate;
    if (!cost || typeof cost.amount !== "number" || !Number.isFinite(cost.amount)) return false;
    if (typeof cost.currency !== "string" || cost.currency.length !== 3) return false;
    if (typeof cost.verified !== "boolean") return false;
    if (Object.keys(cost).some((key) => !["amount", "currency", "verified"].includes(key))) return false;
  }
  if (card.batch_id !== undefined && (typeof card.batch_id !== "string" || !card.batch_id)) return false;
  if (typeof card.requested_by !== "string" || !/^(agent_|bot_).+$/.test(card.requested_by)) return false;
  if (!Number.isFinite(Date.parse(card.created_at || ""))) return false;
  if (!Number.isFinite(Date.parse(card.expires_at || ""))) return false;
  return true;
}

const ASK_KINDS = new Set(["send", "delete", "publish", "spend", "handoff", "other"]);

export function highImpactCardOk(card) {
  if (!card || typeof card !== "object" || Array.isArray(card)) return false;
  const copy = { ...card, action_kind: "spend" };
  if (!approvalShapeOk(copy)) return false;
  return ASK_KINDS.has(card.action_kind);
}

export function isHumanUserId(id) {
  if (typeof id !== "string") return false;
  const value = id.trim();
  if (!value || value.length > 200) return false;
  if (HUMAN_BLOCK.test(value)) return false;
  return true;
}

export async function createPaidApproval(ctx) {
  const { db, env, app, tenantId, actorId, tool, input, runId, idempotencyKey, batchId, clock } = ctx;
  const quote = await createQuote(tool, env, clock);
  const amountCents = toCents(quote.estimated_cost.amount);
  const currency = quote.currency || "USD";
  const verified = quote.estimated_cost.verified === true;
  const expiresUnix = Math.min(clock + positiveInt(env.LUMINARA_APPROVAL_TTL_SECONDS, 900), Math.floor(Date.parse(quote.expires_at) / 1000));
  const card = {
    id: newId("apr_"),
    app,
    action_kind: "spend",
    title: `Approve spend for ${tool.id}`.slice(0, 120),
    summary: summaryFor(quote, amountCents, currency, verified),
    evidence: [evidenceFor(tool, quote, amountCents, currency, verified)],
    risk: verified ? "medium" : "high",
    requested_by: actorId,
    created_at: new Date(clock * 1000).toISOString(),
    expires_at: new Date(expiresUnix * 1000).toISOString(),
  };
  if (amountCents !== null) {
    card.cost_estimate = { amount: quote.estimated_cost.amount, currency, verified };
  }
  if (batchId) card.batch_id = batchId;
  const body = {
    run: { id: runId, tool_id: tool.id, status: "pending_approval", idempotency_key: idempotencyKey },
    approval: card,
    quote,
    approval_link: approvalLink(card.id),
    ...(ctx.extra || {}),
  };
  await db.prepare(
    `INSERT INTO approvals (
       id, app, tenant_id, tool_id, run_id, batch_id, status, request_json, quote_json,
       input_json, prev_receipt_id, amount_cents, currency, expires_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    card.id,
    app,
    tenantId,
    tool.id,
    runId,
    batchId,
    JSON.stringify(card),
    JSON.stringify(quote),
    JSON.stringify(input ?? {}),
    ctx.prevReceiptId || null,
    amountCents,
    currency,
    card.expires_at,
    card.created_at,
  ).run();
  await completeRun(db, {
    id: runId,
    status: "pending_approval",
    resultJson: null,
    responseJson: JSON.stringify(body),
    httpStatus: 202,
    receiptId: null,
  });
  ctx.log.info({ event: "approval_created", app, tool_id: tool.id, request_id: card.id, run_id: runId });
  return { status: 202, body };
}

export async function createAskApproval(ctx) {
  const { db, env, app, tenantId, actorId, tool, input, runId, idempotencyKey, batchId, clock } = ctx;
  const kind = actionKindForTool(tool);
  const expiresUnix = clock + positiveInt(env.LUMINARA_APPROVAL_TTL_SECONDS, 900);
  const card = {
    id: newId("apr_"),
    app,
    action_kind: ASK_KINDS.has(kind) ? kind : "other",
    title: `Approve ${kind} for ${tool.id}`.slice(0, 120),
    summary: `A person must approve this ${kind} action before it runs. Default access is ask.`.slice(0, 600),
    evidence: [{
      source_url: tool.docs_url,
      excerpt: `tool ${tool.id} action ${kind} default ask`.slice(0, 500),
    }],
    risk: "high",
    requested_by: actorId,
    created_at: new Date(clock * 1000).toISOString(),
    expires_at: new Date(expiresUnix * 1000).toISOString(),
  };
  if (batchId) card.batch_id = batchId;
  const quote = await createQuote(tool, env, clock);
  const body = {
    run: { id: runId, tool_id: tool.id, status: "pending_approval", idempotency_key: idempotencyKey },
    approval: card,
    quote,
    approval_link: approvalLink(card.id),
  };
  await db.prepare(
    `INSERT INTO approvals (
       id, app, tenant_id, tool_id, run_id, batch_id, status, request_json, quote_json,
       input_json, prev_receipt_id, amount_cents, currency, expires_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    card.id,
    app,
    tenantId,
    tool.id,
    runId,
    batchId,
    JSON.stringify(card),
    JSON.stringify(quote),
    JSON.stringify(input ?? {}),
    ctx.prevReceiptId || null,
    0,
    quote.currency || "USD",
    card.expires_at,
    card.created_at,
  ).run();
  await completeRun(db, {
    id: runId,
    status: "pending_approval",
    resultJson: null,
    responseJson: JSON.stringify(body),
    httpStatus: 202,
    receiptId: null,
  });
  ctx.log.info({ event: "ask_approval_created", app, tool_id: tool.id, request_id: card.id, run_id: runId, action_kind: card.action_kind });
  return { status: 202, body };
}

export async function applyDecision(ctx) {
  const row = await readApproval(ctx.db, ctx.requestId, ctx.app);
  if (!row) return { status: 404, body: { error: { code: "not_found", message: "Approval not found." } } };
  if (row.status !== "pending") return stored(row);
  if (Date.parse(row.expires_at) <= ctx.clock * 1000) return finishWithoutHold(ctx, row, "expired", "approval_expired", 409, "skipped");
  if (!isHumanUserId(ctx.decision.decided_by_user_id)) {
    return { status: 403, body: { error: { code: "agent_cannot_decide", message: "An agent cannot decide a spend." } } };
  }
  if (ctx.decision.decision === "reject" || ctx.decision.decision === "edit") {
    return finishWithoutHold(ctx, row, ctx.decision.decision === "edit" ? "edited" : "rejected", "approval_declined", 200, "skipped");
  }
  if (ctx.decision.decision !== "approve") {
    return { status: 400, body: { error: { code: "invalid_decision", message: "Decision must be approve, reject, or edit." } } };
  }
  const card = JSON.parse(row.request_json);
  if (card.action_kind && card.action_kind !== "spend") {
    return applyAskApproval(ctx, row, card);
  }
  if (row.amount_cents === null || row.amount_cents === undefined) {
    return finishWithoutHold(ctx, row, "unpriced", "quote_amount_required", 409, "skipped");
  }
  const tool = ctx.tools.find((item) => item.id === row.tool_id);
  if (!tool || tool.allowlisted !== true) {
    return finishWithoutHold(ctx, row, "not_allowlisted", "tool_not_allowlisted", 403, "skipped");
  }
  const adapter = getPaymentAdapter(ctx.env);
  if (!adapter) {
    return { status: 503, body: { error: { code: "unknown_payment_adapter", message: "The payment adapter is not available." } } };
  }
  const caps = readCaps(ctx.env);
  if (!capsReady(caps)) {
    return finishWithoutHold(ctx, row, "caps_blocked", "caps_not_configured", 403, "skipped");
  }
  const windows = capWindows(ctx.clock);
  const holdId = newId("hold_");
  try {
    const results = await ctx.db.batch([
      ctx.db.prepare(
        `INSERT INTO approval_decisions (request_id, decision, decided_by_user_id, decided_at, edited_payload_sha256)
         VALUES (?, 'approve', ?, ?, ?)`,
      ).bind(row.id, ctx.decision.decided_by_user_id.trim(), new Date(ctx.clock * 1000).toISOString(), ctx.decision.edited_payload_sha256 || null),
      adapter.holdStatement(ctx.db, {
        id: holdId,
        requestId: row.id,
        app: row.app,
        tenantId: row.tenant_id,
        toolId: row.tool_id,
        currency: row.currency,
        amountCents: row.amount_cents,
        createdAt: new Date(ctx.clock * 1000).toISOString(),
        perCall: caps.perCall,
        daily: caps.daily,
        monthly: caps.monthly,
        dayStart: windows.dayStart,
        monthStart: windows.monthStart,
      }),
    ]);
    const held = results[1] && results[1].meta && results[1].meta.changes === 1;
    if (!held) return finishWithoutHold(ctx, row, "over_cap", "over_cap", 403, "skipped");
  } catch (err) {
    if (!isUniqueError(err)) throw err;
    return reread(ctx.db, row.id, ctx.app);
  }
  ctx.log.info({ event: "hold_placed", app: row.app, request_id: row.id, adapter: adapter.id });
  const input = JSON.parse(row.input_json);
  const inputSha = await sha256Hex(canonicalJson(input));
  let routed;
  try {
    routed = await executeTool({
      db: ctx.db,
      env: ctx.env,
      tool,
      tools: ctx.tools,
      input,
      app: row.app,
      tenantId: row.tenant_id,
      inputSha,
      clock: ctx.clock,
      secrets: ctx.secrets,
    });
  } catch {
    routed = { ok: false, called: true, body: null, cost: null, answered: null, attempts: [], pricier: null };
  }
  ctx.answered = routed.answered;
  ctx.attempts = routed.attempts;
  ctx.log.info({
    event: "provider_call",
    app: row.app,
    tool_id: row.tool_id,
    request_id: row.id,
    called: routed.called === true,
    ok: routed.ok === true,
    answered_by: routed.answered ? routed.answered.id : null,
  });
  if (!routed.ok) return finishAfterHold(ctx, row, adapter, { body: null, called: routed.called }, 0, "failed", "provider_failed", routed.called ? 502 : 503);
  const actual = toCents(routed.cost && routed.cost.amount);
  const charged = actual === null ? row.amount_cents : Math.min(Math.max(actual, 0), row.amount_cents);
  return finishAfterHold(ctx, row, adapter, { body: routed.body, called: true }, charged, "done", null, 200);
}

export async function applyBatchDecision(ctx) {
  if (!isHumanUserId(ctx.decision.decided_by_user_id)) {
    return { status: 403, body: { error: { code: "agent_cannot_decide", message: "An agent cannot decide a spend." } } };
  }
  if (!["approve", "reject", "edit"].includes(ctx.decision.decision)) {
    return { status: 400, body: { error: { code: "invalid_decision", message: "Decision must be approve, reject, or edit." } } };
  }
  const rows = await ctx.db.prepare(
    "SELECT id FROM approvals WHERE app = ? AND batch_id = ? ORDER BY created_at, rowid",
  ).bind(ctx.app, ctx.batchId).all();
  const ids = (rows.results || []).map((item) => item.id);
  if (ids.length === 0) {
    return { status: 404, body: { error: { code: "not_found", message: "No approvals in this batch." } } };
  }
  const results = [];
  for (const requestId of ids) {
    const one = await applyDecision({ ...ctx, requestId });
    results.push({ request_id: requestId, http_status: one.status, body: one.body });
  }
  return { status: 200, body: { batch_id: ctx.batchId, results } };
}

export async function usageFor(db, app, tenantId, env, clock) {
  const rows = await db.prepare(
    `SELECT tool_id, currency, estimated_cents, reported_cents, kind, created_at
     FROM usage_ledger WHERE app = ? AND tenant_id = ? ORDER BY created_at, id`,
  ).bind(app, tenantId).all();
  const caps = readCaps(env);
  const windows = capWindows(clock);
  const held = await sumHeld(db, app, tenantId);
  const today = await sumReported(db, app, tenantId, windows.dayStart);
  const month = await sumReported(db, app, tenantId, windows.monthStart);
  return {
    tenant_id: tenantId,
    app,
    caps: {
      per_call: caps.perCall === null ? null : fromCents(caps.perCall),
      daily: caps.daily === null ? null : fromCents(caps.daily),
      monthly: caps.monthly === null ? null : fromCents(caps.monthly),
      currency: env.LUMINARA_SPEND_THRESHOLD_CURRENCY || "USD",
    },
    held: fromCents(held),
    reported_today: fromCents(today),
    reported_month: fromCents(month),
    entries: (rows.results || []).map((item) => ({
      tool_id: item.tool_id,
      currency: item.currency,
      estimated_cost: item.estimated_cents === null ? null : fromCents(item.estimated_cents),
      reported_cost: fromCents(item.reported_cents),
      kind: item.kind,
      created_at: item.created_at,
    })),
  };
}

async function applyAskApproval(ctx, row, card) {
  const tool = ctx.tools.find((item) => item.id === row.tool_id);
  if (!tool || tool.allowlisted !== true) {
    return finishWithoutHold(ctx, row, "not_allowlisted", "tool_not_allowlisted", 403, "skipped");
  }
  try {
    await ctx.db.prepare(
      `INSERT INTO approval_decisions (request_id, decision, decided_by_user_id, decided_at, edited_payload_sha256)
       VALUES (?, 'approve', ?, ?, ?)`,
    ).bind(row.id, ctx.decision.decided_by_user_id.trim(), new Date(ctx.clock * 1000).toISOString(), ctx.decision.edited_payload_sha256 || null).run();
  } catch (err) {
    if (!isUniqueError(err)) throw err;
    return reread(ctx.db, row.id, ctx.app);
  }
  const input = JSON.parse(row.input_json);
  const inputSha = await sha256Hex(canonicalJson(input));
  let routed;
  try {
    routed = await executeTool({
      db: ctx.db,
      env: ctx.env,
      tool,
      tools: ctx.tools,
      input,
      app: row.app,
      tenantId: row.tenant_id,
      inputSha,
      clock: ctx.clock,
      secrets: ctx.secrets,
    });
  } catch {
    routed = { ok: false, called: true, body: null, answered: null, attempts: [] };
  }
  const outcome = routed.ok ? "done" : "failed";
  const evidence = [{
    source_url: card.evidence[0].source_url,
    excerpt: `approved ${card.action_kind} for ${tool.id}`.slice(0, 500),
  }];
  const receipt = await buildReceipt({
    app: row.app,
    actionKind: card.action_kind,
    outcome,
    input,
    evidence,
    requestId: row.id,
    prevReceiptId: row.prev_receipt_id || undefined,
    nowUnix: ctx.clock,
    secret: ctx.env.LUMINARA_GATEWAY_SIGNING_SECRET,
  });
  const httpStatus = routed.ok ? 200 : 502;
  const body = routed.ok
    ? { run: runView(row, "done"), result: routed.body || null, receipt, decision: decisionView(ctx, row) }
    : { error: { code: "provider_failed", message: "The provider did not return a successful result." }, run: runView(row, "failed"), receipt };
  const text = JSON.stringify(body);
  const updated = await ctx.db.prepare(
    `UPDATE approvals SET status = ?, result_json = ?, http_status = ? WHERE id = ? AND status = 'pending'`,
  ).bind(outcome === "done" ? "approved" : "failed", text, httpStatus, row.id).run();
  if (!updated.meta || updated.meta.changes !== 1) return reread(ctx.db, row.id, row.app);
  await insertReceipt(ctx.db, {
    id: receipt.id, runId: row.run_id, app: row.app, payloadJson: JSON.stringify(receipt), createdAt: receipt.occurred_at,
  });
  await completeRun(ctx.db, {
    id: row.run_id,
    status: outcome === "done" ? "done" : "failed",
    resultJson: routed.body ? JSON.stringify(routed.body) : null,
    responseJson: text,
    httpStatus,
    receiptId: receipt.id,
  });
  ctx.log.info({ event: "ask_approval_closed", app: row.app, request_id: row.id, outcome });
  return { status: httpStatus, body };
}

async function finishWithoutHold(ctx, row, status, code, httpStatus, outcome) {
  const receipt = await buildPaidReceipt(ctx, row, outcome, 0);
  const message = messageFor(code);
  const body = httpStatus === 200
    ? { run: runView(row, outcome === "done" ? "done" : "skipped"), receipt, decision: decisionView(ctx, row) }
    : { error: { code, message }, run: runView(row, "skipped"), receipt };
  const text = JSON.stringify(body);
  const updated = await ctx.db.prepare(
    `UPDATE approvals SET status = ?, result_json = ?, http_status = ? WHERE id = ? AND status = 'pending'`,
  ).bind(status, text, httpStatus, row.id).run();
  if (!updated.meta || updated.meta.changes !== 1) return reread(ctx.db, row.id, row.app);
  if (ctx.decision && isHumanUserId(ctx.decision.decided_by_user_id) && ctx.decision.decision !== "approve") {
    await insertDecision(ctx, row);
  }
  await writeLedger(ctx, row, receipt, 0, status === "expired" ? "expire" : status === "over_cap" ? "over_cap" : "release");
  await insertReceipt(ctx.db, {
    id: receipt.id, runId: row.run_id, app: row.app, payloadJson: JSON.stringify(receipt), createdAt: receipt.occurred_at,
  });
  await completeRun(ctx.db, {
    id: row.run_id, status, resultJson: null, responseJson: text, httpStatus, receiptId: receipt.id,
  });
  ctx.log.info({ event: "approval_closed", app: row.app, request_id: row.id, status });
  return { status: httpStatus, body };
}

async function finishAfterHold(ctx, row, adapter, provider, chargedCents, outcome, errorCode, httpStatus) {
  const receipt = await buildPaidReceipt(ctx, row, outcome, chargedCents);
  const body = outcome === "done"
    ? { run: runView(row, "done"), result: provider.body || null, receipt, decision: decisionView(ctx, row) }
    : {
      error: { code: errorCode, message: messageFor(errorCode) },
      run: runView(row, "failed"),
      receipt,
    };
  const text = JSON.stringify(body);
  const at = new Date(ctx.clock * 1000).toISOString();
  const statements = [
    outcome === "done"
      ? adapter.settleStatement(ctx.db, { requestId: row.id, reportedCents: chargedCents, settledAt: at })
      : adapter.releaseStatement(ctx.db, { requestId: row.id, settledAt: at }),
    adapter.ledgerStatement(ctx.db, ledgerRow(ctx, row, receipt, chargedCents, outcome === "done" ? "settle" : "release")),
    ctx.db.prepare(
      `UPDATE approvals SET status = ?, result_json = ?, http_status = ? WHERE id = ? AND status = 'pending'`,
    ).bind(outcome === "done" ? "approved" : "failed", text, httpStatus, row.id),
    ctx.db.prepare(
      `UPDATE runs SET status = ?, result_json = ?, response_json = ?, http_status = ?, receipt_id = ? WHERE id = ?`,
    ).bind(outcome === "done" ? "done" : "failed", provider.body ? JSON.stringify(provider.body) : null, text, httpStatus, receipt.id, row.run_id),
    ctx.db.prepare(
      `INSERT INTO receipts (id, run_id, app, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`,
    ).bind(receipt.id, row.run_id, row.app, JSON.stringify(receipt), receipt.occurred_at),
  ];
  await ctx.db.batch(statements);
  ctx.log.info({ event: outcome === "done" ? "hold_settled" : "hold_released", app: row.app, request_id: row.id, outcome });
  return { status: httpStatus, body };
}

async function buildPaidReceipt(ctx, row, outcome, chargedCents) {
  const card = JSON.parse(row.request_json);
  const kind = card.action_kind && card.action_kind !== "spend" ? card.action_kind : "spend";
  const quoted = row.amount_cents === null || row.amount_cents === undefined ? "unknown" : String(fromCents(row.amount_cents));
  const evidence = [{
    source_url: card.evidence[0].source_url,
    excerpt: kind === "spend"
      ? `quoted ${quoted} ${row.currency} reported ${fromCents(chargedCents)} ${row.currency} verified ${card.cost_estimate ? card.cost_estimate.verified : false}${ctx.answered ? ` answered by ${ctx.answered.id} provider ${ctx.answered.provider}` : ""}`.slice(0, 500)
      : `closed ${kind} for ${row.tool_id} outcome ${outcome}`.slice(0, 500),
  }];
  return buildReceipt({
    app: row.app,
    actionKind: kind,
    outcome,
    input: JSON.parse(row.input_json),
    evidence,
    requestId: row.id,
    prevReceiptId: row.prev_receipt_id || undefined,
    nowUnix: ctx.clock,
    secret: ctx.env.LUMINARA_GATEWAY_SIGNING_SECRET,
  });
}

function ledgerRow(ctx, row, receipt, reportedCents, kind) {
  return {
    id: newId("led_"),
    tenantId: row.tenant_id,
    app: row.app,
    toolId: row.tool_id,
    currency: row.currency,
    estimatedCents: row.amount_cents,
    reportedCents,
    runId: row.run_id,
    receiptId: receipt.id,
    requestId: row.id,
    kind,
    createdAt: new Date(ctx.clock * 1000).toISOString(),
  };
}

async function writeLedger(ctx, row, receipt, reportedCents, kind) {
  const adapter = getPaymentAdapter(ctx.env) || ledgerFallback();
  await adapter.ledgerStatement(ctx.db, ledgerRow(ctx, row, receipt, reportedCents, kind)).run();
}

function ledgerFallback() {
  return getPaymentAdapter({ LUMINARA_PAYMENT_ADAPTER: "ledger_hold" });
}

async function insertDecision(ctx, row) {
  const edited = ctx.decision.edited_payload_sha256 || null;
  try {
    await ctx.db.prepare(
      `INSERT INTO approval_decisions (request_id, decision, decided_by_user_id, decided_at, edited_payload_sha256)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(
      row.id,
      ctx.decision.decision,
      ctx.decision.decided_by_user_id.trim(),
      new Date(ctx.clock * 1000).toISOString(),
      edited,
    ).run();
  } catch (err) {
    if (!isUniqueError(err)) throw err;
  }
}

async function readApproval(db, id, app) {
  return db.prepare(
    `SELECT id, app, tenant_id, tool_id, run_id, batch_id, status, request_json, quote_json,
            input_json, prev_receipt_id, amount_cents, currency, expires_at, created_at, result_json, http_status
     FROM approvals WHERE id = ? AND app = ?`,
  ).bind(id, app).first();
}

function stored(row) {
  if (row.result_json) return { status: Number(row.http_status) || 200, body: JSON.parse(row.result_json) };
  return { status: 409, body: { error: { code: "run_in_progress", message: "This approval is already being decided." } } };
}

async function reread(db, id, app) {
  const again = await readApproval(db, id, app);
  if (!again) return { status: 404, body: { error: { code: "not_found", message: "Approval not found." } } };
  return stored(again);
}

async function sumHeld(db, app, tenantId) {
  const row = await db.prepare(
    `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM holds
     WHERE app = ? AND tenant_id = ? AND status = 'held'`,
  ).bind(app, tenantId).first();
  return Number(row?.total || 0);
}

async function sumReported(db, app, tenantId, since) {
  const row = await db.prepare(
    `SELECT COALESCE(SUM(reported_cents), 0) AS total FROM usage_ledger
     WHERE app = ? AND tenant_id = ? AND created_at >= ?`,
  ).bind(app, tenantId, since).first();
  return Number(row?.total || 0);
}

function capWindows(unix) {
  const date = new Date(unix * 1000);
  return {
    dayStart: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())).toISOString(),
    monthStart: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString(),
  };
}

function summaryFor(quote, amountCents, currency, verified) {
  const amountText = amountCents === null ? "an unverified amount" : `${fromCents(amountCents)} ${currency}`;
  return `Quoted ${amountText}. Verified ${verified}. A person must approve before any provider call. Quote ${quote.id} expires ${quote.expires_at}.`.slice(0, 600);
}

function evidenceFor(tool, quote, amountCents, currency, verified) {
  const amountText = amountCents === null ? "null" : String(fromCents(amountCents));
  return {
    source_url: tool.docs_url,
    excerpt: `quote ${quote.id} amount ${amountText} ${currency} verified ${verified} expires ${quote.expires_at}`.slice(0, 500),
  };
}

function messageFor(code) {
  if (code === "approval_expired") return "This approval expired and was not charged.";
  if (code === "approval_declined") return "This approval was declined and was not charged.";
  if (code === "quote_amount_required") return "A numeric quote is required before a provider call.";
  if (code === "tool_not_allowlisted") return "This tool is not allowlisted.";
  if (code === "caps_not_configured") return "Spend caps are not configured.";
  if (code === "over_cap") return "This run is over the spend cap.";
  if (code === "provider_failed") return "The provider did not return a successful result.";
  if (code === "provider_not_configured") return "The provider is not configured.";
  return "The paid run did not complete.";
}

function runView(row, status) {
  return { id: row.run_id, tool_id: row.tool_id, status };
}

function decisionView(ctx, row) {
  if (!ctx.decision || !isHumanUserId(ctx.decision.decided_by_user_id)) return undefined;
  return {
    request_id: row.id,
    decision: ctx.decision.decision,
    decided_by_user_id: ctx.decision.decided_by_user_id.trim(),
    decided_at: new Date(ctx.clock * 1000).toISOString(),
  };
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return n;
}

function newId(prefix) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return prefix + [...bytes].map((item) => item.toString(16).padStart(2, "0")).join("");
}
