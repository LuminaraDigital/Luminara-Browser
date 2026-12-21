import { canonicalJson } from "./canonical.js";
import { sha256Hex, signPayload, verifyPayload } from "./sign.js";
import { isAgentId } from "./provenance.js";

const APPS = new Set(["suite", "lsi", "browser"]);
const STATUSES = new Set(["offered", "awaiting_approval", "accepted", "running", "done", "failed", "cancelled"]);
const TERMINAL = new Set(["done", "failed", "cancelled"]);
const GENESIS = "0".repeat(64);
const ASSIGNMENT_FIELDS = [
  "version", "id", "parent_id", "from_app", "to_app", "from_agent_id", "to_agent_id",
  "job", "payload_sha256", "deadline_at", "budget_hold", "approval_required", "status",
  "result_sha256", "evidence_sha256", "created_at", "updated_at", "history", "signature",
];
const EVENT_FIELDS = ["seq", "kind", "at", "actor_id", "note", "prev_event_sha256", "event_sha256", "signature"];
const RECEIPT_FIELDS = [
  "id", "handoff_id", "app", "outcome", "occurred_at", "inputs_sha256",
  "history_sha256", "result_sha256", "evidence_sha256", "signature",
];

export const HANDOFF_VERSION = "1.0.0";

export function assignmentShapeOk(assignment) {
  if (!assignment || typeof assignment !== "object" || Array.isArray(assignment)) return false;
  if (Object.keys(assignment).some((key) => !ASSIGNMENT_FIELDS.includes(key))) return false;
  if (assignment.version !== HANDOFF_VERSION) return false;
  if (!/^hnd_.+$/.test(assignment.id || "")) return false;
  if (assignment.parent_id !== undefined && !/^hnd_.+$/.test(assignment.parent_id)) return false;
  if (!APPS.has(assignment.from_app) || !APPS.has(assignment.to_app)) return false;
  if (!isAgentId(assignment.from_agent_id) || !isAgentId(assignment.to_agent_id)) return false;
  if (typeof assignment.job !== "string" || assignment.job.length < 1 || assignment.job.length > 200) return false;
  if (!/^[0-9a-f]{64}$/.test(assignment.payload_sha256 || "")) return false;
  if (!Number.isFinite(Date.parse(assignment.deadline_at || ""))) return false;
  if (typeof assignment.approval_required !== "boolean") return false;
  if (!STATUSES.has(assignment.status)) return false;
  if (assignment.result_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(assignment.result_sha256)) return false;
  if (assignment.evidence_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(assignment.evidence_sha256)) return false;
  if (!Number.isFinite(Date.parse(assignment.created_at || ""))) return false;
  if (!Number.isFinite(Date.parse(assignment.updated_at || ""))) return false;
  if (!Array.isArray(assignment.history) || assignment.history.length < 1) return false;
  if (assignment.budget_hold !== undefined && !budgetOk(assignment.budget_hold)) return false;
  if (!/^t=[0-9]+,v1=[0-9a-fA-F]{64}$/.test(assignment.signature || "")) return false;
  return assignment.history.every(eventShapeOk);
}

export function eventShapeOk(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return false;
  if (Object.keys(event).some((key) => !EVENT_FIELDS.includes(key))) return false;
  if (!Number.isInteger(event.seq) || event.seq < 1) return false;
  if (!STATUSES.has(event.kind)) return false;
  if (!Number.isFinite(Date.parse(event.at || ""))) return false;
  if (typeof event.actor_id !== "string" || !event.actor_id) return false;
  if (event.note !== undefined && (typeof event.note !== "string" || event.note.length > 400)) return false;
  if (!/^[0-9a-f]{64}$/.test(event.prev_event_sha256 || "")) return false;
  if (!/^[0-9a-f]{64}$/.test(event.event_sha256 || "")) return false;
  if (!/^t=[0-9]+,v1=[0-9a-fA-F]{64}$/.test(event.signature || "")) return false;
  return true;
}

export function receiptShapeOk(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
  if (Object.keys(receipt).some((key) => !RECEIPT_FIELDS.includes(key))) return false;
  if (!/^hrc_.+$/.test(receipt.id || "")) return false;
  if (!/^hnd_.+$/.test(receipt.handoff_id || "")) return false;
  if (!APPS.has(receipt.app)) return false;
  if (!STATUSES.has(receipt.outcome)) return false;
  if (!Number.isFinite(Date.parse(receipt.occurred_at || ""))) return false;
  if (!/^[0-9a-f]{64}$/.test(receipt.inputs_sha256 || "")) return false;
  if (!/^[0-9a-f]{64}$/.test(receipt.history_sha256 || "")) return false;
  if (receipt.result_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(receipt.result_sha256)) return false;
  if (receipt.evidence_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(receipt.evidence_sha256)) return false;
  if (!/^t=[0-9]+,v1=[0-9a-fA-F]{64}$/.test(receipt.signature || "")) return false;
  return true;
}

export async function hashEventBody(event) {
  const body = {
    seq: event.seq,
    kind: event.kind,
    at: event.at,
    actor_id: event.actor_id,
    prev_event_sha256: event.prev_event_sha256,
  };
  if (event.note !== undefined) body.note = event.note;
  return sha256Hex(canonicalJson(body));
}

export async function appendEvent(history, { kind, actorId, note, nowUnix, secret }) {
  const prev = history.length === 0 ? GENESIS : history[history.length - 1].event_sha256;
  const unsigned = {
    seq: history.length + 1,
    kind,
    at: new Date(nowUnix * 1000).toISOString(),
    actor_id: actorId,
    prev_event_sha256: prev,
  };
  if (note) unsigned.note = String(note).slice(0, 400);
  const eventSha = await hashEventBody(unsigned);
  const withHash = { ...unsigned, event_sha256: eventSha };
  const signature = await signPayload(secret, withHash, nowUnix);
  return { ...withHash, signature };
}

export async function verifyHistory(history, secret) {
  if (!Array.isArray(history) || history.length < 1) return { ok: false, reason: "malformed" };
  let prev = GENESIS;
  for (let i = 0; i < history.length; i += 1) {
    const event = history[i];
    if (!eventShapeOk(event)) return { ok: false, reason: "malformed" };
    if (event.seq !== i + 1) return { ok: false, reason: "tampered_chain" };
    if (event.prev_event_sha256 !== prev) return { ok: false, reason: "tampered_chain" };
    const expected = await hashEventBody(event);
    if (expected !== event.event_sha256) return { ok: false, reason: "tampered_chain" };
    const unsigned = { ...event };
    delete unsigned.signature;
    const checked = await verifyPayload(secret, { ...unsigned, signature: event.signature });
    if (!checked.ok) return { ok: false, reason: "tampered_chain" };
    prev = event.event_sha256;
  }
  return { ok: true, tip: prev };
}

export async function signAssignment(unsigned, secret, nowUnix) {
  const signature = await signPayload(secret, unsigned, nowUnix);
  return { ...unsigned, signature };
}

export async function verifyAssignment(assignment, secret) {
  if (!assignmentShapeOk(assignment)) return { ok: false, reason: "malformed" };
  const history = await verifyHistory(assignment.history, secret);
  if (!history.ok) return history;
  const last = assignment.history[assignment.history.length - 1];
  if (last.kind !== assignment.status) return { ok: false, reason: "tampered_chain" };
  const checked = await verifyPayload(secret, assignment);
  if (!checked.ok) return { ok: false, reason: "forged" };
  return { ok: true };
}

export async function buildHandoffReceipt({ assignment, app, nowUnix, secret }) {
  const unsigned = {
    id: newId("hrc_"),
    handoff_id: assignment.id,
    app,
    outcome: assignment.status,
    occurred_at: new Date(nowUnix * 1000).toISOString(),
    inputs_sha256: assignment.payload_sha256,
    history_sha256: await sha256Hex(canonicalJson(assignment.history.map((event) => event.event_sha256))),
  };
  if (assignment.result_sha256) unsigned.result_sha256 = assignment.result_sha256;
  if (assignment.evidence_sha256) unsigned.evidence_sha256 = assignment.evidence_sha256;
  const signature = await signPayload(secret, unsigned, nowUnix);
  return { ...unsigned, signature };
}

export async function verifyHandoffReceipt(receipt, secret) {
  if (!receiptShapeOk(receipt)) return { ok: false, reason: "malformed" };
  return verifyPayload(secret, receipt);
}

export async function createHandoffRecord(ctx) {
  const existing = await findHandoffByKey(ctx.db, ctx.app, ctx.tenantId, ctx.idempotencyKey);
  if (existing) return replayOrConflict(existing, ctx.inputsSha256);

  if (ctx.parentId) {
    const parent = await readHandoff(ctx.db, ctx.parentId);
    if (!parent) return { status: 404, body: { error: { code: "not_found", message: "Parent handoff not found." } } };
    if (parent.from_app !== ctx.app && parent.to_app !== ctx.app) {
      return { status: 403, body: { error: { code: "app_mismatch", message: "Parent handoff is not visible to this app." } } };
    }
    if (TERMINAL.has(parent.status)) {
      return { status: 409, body: { error: { code: "parent_closed", message: "A closed parent cannot take a child handoff." } } };
    }
  }

  const nowIso = new Date(ctx.clock * 1000).toISOString();
  const status = ctx.approvalRequired ? "awaiting_approval" : "offered";
  const first = await appendEvent([], {
    kind: status,
    actorId: ctx.fromAgentId,
    note: ctx.approvalRequired ? "Human approval required before work starts." : "Handoff offered.",
    nowUnix: ctx.clock,
    secret: ctx.secret,
  });
  const unsigned = {
    version: HANDOFF_VERSION,
    id: newId("hnd_"),
    from_app: ctx.app,
    to_app: ctx.toApp,
    from_agent_id: ctx.fromAgentId,
    to_agent_id: ctx.toAgentId,
    job: ctx.job,
    payload_sha256: ctx.payloadSha256,
    deadline_at: ctx.deadlineAt,
    approval_required: ctx.approvalRequired === true,
    status,
    created_at: nowIso,
    updated_at: nowIso,
    history: [first],
  };
  if (ctx.parentId) unsigned.parent_id = ctx.parentId;
  if (ctx.budgetHold) unsigned.budget_hold = ctx.budgetHold;
  const assignment = await signAssignment(unsigned, ctx.secret, ctx.clock);
  const receipt = await buildHandoffReceipt({
    assignment,
    app: ctx.app,
    nowUnix: ctx.clock,
    secret: ctx.secret,
  });
  const body = { assignment, receipt };
  const httpStatus = ctx.approvalRequired ? 202 : 200;
  try {
    await ctx.db.prepare(
      `INSERT INTO handoffs (
         id, parent_id, from_app, to_app, tenant_id, idempotency_key, inputs_sha256,
         status, assignment_json, receipt_json, response_json, http_status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      assignment.id,
      ctx.parentId || null,
      ctx.app,
      ctx.toApp,
      ctx.tenantId,
      ctx.idempotencyKey,
      ctx.inputsSha256,
      status,
      JSON.stringify(assignment),
      JSON.stringify(receipt),
      JSON.stringify(body),
      httpStatus,
      nowIso,
      nowIso,
    ).run();
  } catch (err) {
    if (!/UNIQUE/i.test(String(err && err.message ? err.message : err))) throw err;
    const raced = await findHandoffByKey(ctx.db, ctx.app, ctx.tenantId, ctx.idempotencyKey);
    if (raced) return replayOrConflict(raced, ctx.inputsSha256);
    throw err;
  }
  await insertEventRow(ctx.db, assignment.id, first);
  return { status: httpStatus, body };
}

export async function transitionHandoff(ctx) {
  const row = await readHandoff(ctx.db, ctx.handoffId);
  if (!row) return { status: 404, body: { error: { code: "not_found", message: "Handoff not found." } } };
  if (row.from_app !== ctx.app && row.to_app !== ctx.app) {
    return { status: 403, body: { error: { code: "app_mismatch", message: "Handoff is not visible to this app." } } };
  }
  if (TERMINAL.has(row.status)) {
    return stored(row);
  }
  if (!STATUSES.has(ctx.nextStatus) || ctx.nextStatus === "offered" || ctx.nextStatus === "awaiting_approval") {
    return { status: 400, body: { error: { code: "invalid_transition", message: "That handoff transition is not allowed." } } };
  }
  if (row.status === "awaiting_approval" && ctx.nextStatus !== "cancelled" && ctx.humanApproved !== true) {
    return { status: 403, body: { error: { code: "human_approval_required", message: "A person must approve this handoff before it can proceed." } } };
  }
  const assignment = JSON.parse(row.assignment_json);
  const history = assignment.history.slice();
  const event = await appendEvent(history, {
    kind: ctx.nextStatus,
    actorId: ctx.actorId,
    note: ctx.note,
    nowUnix: ctx.clock,
    secret: ctx.secret,
  });
  history.push(event);
  const unsigned = { ...assignment, history, status: ctx.nextStatus, updated_at: new Date(ctx.clock * 1000).toISOString() };
  delete unsigned.signature;
  if (ctx.resultSha256) unsigned.result_sha256 = ctx.resultSha256;
  if (ctx.evidenceSha256) unsigned.evidence_sha256 = ctx.evidenceSha256;
  const signed = await signAssignment(unsigned, ctx.secret, ctx.clock);
  const receipt = await buildHandoffReceipt({
    assignment: signed,
    app: ctx.app,
    nowUnix: ctx.clock,
    secret: ctx.secret,
  });
  const body = { assignment: signed, receipt };
  await ctx.db.prepare(
    `UPDATE handoffs SET status = ?, assignment_json = ?, receipt_json = ?, response_json = ?, http_status = ?, updated_at = ?
     WHERE id = ?`,
  ).bind(ctx.nextStatus, JSON.stringify(signed), JSON.stringify(receipt), JSON.stringify(body), 200, signed.updated_at, signed.id).run();
  await insertEventRow(ctx.db, signed.id, event);
  if (ctx.nextStatus === "cancelled") {
    await cascadeCancel(ctx, signed.id);
  }
  return { status: 200, body };
}

export async function readHandoffView(db, id, app, secret) {
  const row = await readHandoff(db, id);
  if (!row) return { status: 404, body: { error: { code: "not_found", message: "Handoff not found." } } };
  if (row.from_app !== app && row.to_app !== app) {
    return { status: 403, body: { error: { code: "app_mismatch", message: "Handoff is not visible to this app." } } };
  }
  const assignment = JSON.parse(row.assignment_json);
  const verified = await verifyAssignment(assignment, secret);
  if (!verified.ok) {
    return { status: 409, body: { error: { code: "tampered_chain", message: "Handoff history failed verification." } } };
  }
  const receipt = row.receipt_json ? JSON.parse(row.receipt_json) : null;
  return { status: 200, body: { assignment, receipt } };
}

async function cascadeCancel(ctx, parentId) {
  const children = await ctx.db.prepare(
    "SELECT id, status FROM handoffs WHERE parent_id = ?",
  ).bind(parentId).all();
  for (const child of children.results || []) {
    if (TERMINAL.has(child.status)) continue;
    await transitionHandoff({
      ...ctx,
      handoffId: child.id,
      nextStatus: "cancelled",
      actorId: ctx.actorId,
      note: "Parent handoff cancelled.",
      humanApproved: true,
    });
  }
}

async function findHandoffByKey(db, app, tenantId, key) {
  return db.prepare(
    `SELECT id, inputs_sha256, response_json, http_status, status
     FROM handoffs WHERE from_app = ? AND tenant_id = ? AND idempotency_key = ?`,
  ).bind(app, tenantId, key).first();
}

async function readHandoff(db, id) {
  return db.prepare(
    `SELECT id, parent_id, from_app, to_app, tenant_id, status, assignment_json, receipt_json, response_json, http_status
     FROM handoffs WHERE id = ?`,
  ).bind(id).first();
}

async function insertEventRow(db, handoffId, event) {
  await db.prepare(
    `INSERT INTO handoff_events (handoff_id, seq, event_json, event_sha256, prev_event_sha256, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(handoffId, event.seq, JSON.stringify(event), event.event_sha256, event.prev_event_sha256, event.at).run();
}

function replayOrConflict(existing, inputsSha) {
  if (existing.inputs_sha256 !== inputsSha) {
    return {
      status: 409,
      body: { error: { code: "idempotency_conflict", message: "This idempotency key was already used with different inputs." } },
    };
  }
  if (!existing.response_json) {
    return { status: 409, body: { error: { code: "run_in_progress", message: "This handoff is already in progress." } } };
  }
  return { status: Number(existing.http_status) || 200, body: JSON.parse(existing.response_json), replay: true };
}

function stored(row) {
  if (row.response_json) return { status: Number(row.http_status) || 200, body: JSON.parse(row.response_json) };
  return { status: 409, body: { error: { code: "run_in_progress", message: "This handoff is already in progress." } } };
}

function budgetOk(hold) {
  if (!hold || typeof hold !== "object" || Array.isArray(hold)) return false;
  if (Object.keys(hold).some((key) => !["amount", "currency"].includes(key))) return false;
  if (typeof hold.amount !== "number" || !Number.isFinite(hold.amount) || hold.amount < 0) return false;
  if (typeof hold.currency !== "string" || hold.currency.length !== 3) return false;
  return true;
}

function newId(prefix) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return prefix + [...bytes].map((item) => item.toString(16).padStart(2, "0")).join("");
}
