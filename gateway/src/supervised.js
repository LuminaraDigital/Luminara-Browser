// Staging-only Supervised Action Layer. Production stays on the existing gateway path.

import { canonicalJson } from "./canonical.js";
import { sha256Hex, signPayload, verifyPayload } from "./sign.js";
import { highImpactCardOk, isHumanUserId } from "./approvals.js";
import { envelopeCanApprove, isAgentId } from "./provenance.js";
import { teamLayerEnabled } from "./team_layer.js";
import { createHandoffRecord, transitionHandoff } from "./handoff.js";
import {
  CANCEL_WINDOW_EFFECTS,
  classifyEffect,
  containsSecret,
  checkDestination,
  isSafeEffect,
  needsHumanApproval,
  supervisionCanMove,
  SUPERVISION_LEVELS,
} from "./effect.js";
import {
  leaseAllows,
  leaseShapeOk,
  newJobId,
  newLeaseId,
  scopeNarrows,
  signLease,
  signLeaseEvent,
  verifyLease,
} from "./lease.js";
import { newProposalId, proposalShapeOk, signProposal, verifyProposal } from "./proposal.js";
import {
  buildActionReceipt,
  RECEIPT_GENESIS,
  verifyActionReceipt,
  verifyActionReceiptChain,
} from "./action_receipt.js";

const ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const APPS = new Set(["suite", "lsi", "browser"]);

export function supervisedActionEnabled(env) {
  if (!env || env.LUMINARA_SUPERVISED_ACTION_V1 !== "1") return false;
  if (!teamLayerEnabled(env)) return false;
  return env.ENVIRONMENT === "staging" || env.ENVIRONMENT === "test";
}

export function cancelWindowSeconds(env) {
  const n = Number(env?.LUMINARA_CANCEL_WINDOW_SECONDS);
  if (!Number.isInteger(n) || n < 0) return 30;
  return n;
}

export async function handleSupervised(ctx) {
  const { request, parts, app, rawBody, env, secrets, log, clock, provenance } = ctx;
  if (request.method === "POST" && parts.length === 3 && parts[2] === "leases") {
    return issueLease(app, rawBody, env, secrets, log, clock, provenance, request);
  }
  if (request.method === "GET" && parts.length === 4 && parts[2] === "leases") {
    return readLease(decodeURIComponent(parts[3]), app, request, env, secrets, provenance);
  }
  if (request.method === "POST" && parts.length === 5 && parts[2] === "leases") {
    return leaseAction(decodeURIComponent(parts[3]), parts[4], app, rawBody, env, secrets, log, clock, provenance);
  }
  if (request.method === "POST" && parts.length === 3 && parts[2] === "proposals") {
    return createProposal(app, rawBody, env, secrets, log, clock, provenance);
  }
  if (request.method === "GET" && parts.length === 4 && parts[2] === "proposals") {
    return readProposal(decodeURIComponent(parts[3]), app, request, env, secrets, provenance);
  }
  if (request.method === "POST" && parts.length === 5 && parts[2] === "proposals") {
    return proposalAction(decodeURIComponent(parts[3]), parts[4], app, rawBody, env, secrets, log, clock, provenance);
  }
  if (request.method === "GET" && parts.length === 5 && parts[2] === "jobs" && parts[4] === "receipts") {
    return readJobReceipts(decodeURIComponent(parts[3]), app, request, env, secrets, provenance);
  }
  if (request.method === "POST" && parts.length === 5 && parts[2] === "jobs" && parts[4] === "supervision") {
    return setSupervision(decodeURIComponent(parts[3]), rawBody, env, secrets, clock, provenance);
  }
  if (request.method === "POST" && parts.length === 5 && parts[2] === "jobs" && parts[4] === "recording") {
    return setRecording(decodeURIComponent(parts[3]), rawBody, env, secrets, clock, provenance);
  }
  if (request.method === "POST" && parts.length === 3 && parts[2] === "memory") {
    return writeMemory(rawBody, env, secrets, clock);
  }
  if (request.method === "POST" && parts.length === 3 && parts[2] === "stop") {
    return globalStop(app, rawBody, env, secrets, log, clock, provenance);
  }
  return null;
}

async function issueLease(app, rawBody, env, secrets, log, clock, provenance, request) {
  if (!envelopeCanApprove(provenance)) {
    return fail(403, "human_authority_required", "Only a signed human owner can grant a lease.", secrets);
  }
  const body = parseBody(rawBody);
  if (body.error) return fail(400, body.error, "Request body must be a JSON object.", secrets);
  if (containsSecret(body.value, secrets)) {
    return fail(400, "secret_refused", "Secrets never go into leases.", secrets);
  }
  const grantor = typeof body.value.grantor_id === "string" ? body.value.grantor_id : provenance.sender_id;
  if (!isHumanUserId(grantor) || grantor !== provenance.sender_id) {
    return fail(403, "human_authority_required", "The grantor must be the signed human owner.", secrets);
  }
  const granteeApp = body.value.grantee_app || app;
  const granteeAgent = body.value.grantee_agent_id;
  const tenantId = typeof body.value.tenant_id === "string" && ID_RE.test(body.value.tenant_id)
    ? body.value.tenant_id
    : "";
  if (!tenantId) return fail(400, "invalid_lease", "tenant_id is required.", secrets);
  const attested = await verifyTenantBinding(request, app, provenance.sender_id, tenantId, env, clock);
  if (!attested.ok) {
    return fail(attested.status, attested.code, attested.message, secrets);
  }
  const existingBind = await loadSenderTenant(env.DB, app, provenance.sender_id);
  if (existingBind && existingBind.tenant_id !== tenantId) {
    return fail(403, "tenant_mismatch", "The signed sender is bound to a different tenant.", secrets);
  }
  if (!APPS.has(granteeApp) || !isAgentId(granteeAgent)) {
    return fail(400, "invalid_lease", "grantee_app and grantee_agent_id are required.", secrets);
  }
  const scope = body.value.scope;
  const ttl = positiveInt(body.value.ttl_seconds, 3600);
  const jobId = typeof body.value.job_id === "string" && /^job_.+$/.test(body.value.job_id)
    ? body.value.job_id
    : newJobId();
  const nowIso = iso(clock);
  const unsigned = {
    version: "1.0.0",
    lease_id: newLeaseId(),
    grantor_id: grantor,
    grantee: { app: granteeApp, agent_id: granteeAgent },
    scope,
    max_supervision_loosening: "none",
    job_id: jobId,
    issued_at: nowIso,
    expires_at: iso(clock + ttl),
    epoch: 1,
    status: "active",
  };
  if (body.value.budget_hold_id) unsigned.budget_hold_id = String(body.value.budget_hold_id);
  if (body.value.parent_lease_id) {
    const parent = await loadLease(env.DB, body.value.parent_lease_id);
    if (!parent) return fail(404, "not_found", "Parent lease not found.", secrets);
    if (parent.status !== "active") return fail(409, "lease_inactive", "Parent lease is not active.", secrets);
    if (!scopeNarrows(parent.scope, scope)) {
      return fail(403, "lease_must_narrow", "A lease handed on can only narrow.", secrets);
    }
    unsigned.parent_lease_id = parent.lease_id;
  }
  const lease = await signLease(unsigned, env.LUMINARA_GATEWAY_SIGNING_SECRET, clock);
  if (!leaseShapeOk(lease)) return fail(400, "invalid_lease", "Lease scope or fields are invalid.", secrets);
  await env.DB.prepare(
    `INSERT INTO authority_leases (
       lease_id, parent_lease_id, grantor_id, grantee_app, grantee_agent_id, job_id,
       epoch, status, lease_json, created_at, updated_at, tenant_id, issuer_app
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    lease.lease_id, lease.parent_lease_id || null, lease.grantor_id, lease.grantee.app,
    lease.grantee.agent_id, lease.job_id, lease.epoch, lease.status, JSON.stringify(lease), nowIso, nowIso,
    tenantId, app,
  ).run();
  await appendLeaseEvent(env, lease, "issued", grantor, clock);
  await bindSenderTenant(env.DB, app, grantor, tenantId, grantor, clock);
  await bindSenderTenant(env.DB, granteeApp, granteeAgent, tenantId, grantor, clock);
  await ensureJob(env.DB, jobId, tenantId, app, clock);
  if (typeof body.value.handoff_id === "string" && /^hnd_.+$/.test(body.value.handoff_id)) {
    await bindHandoff(env.DB, jobId, lease.lease_id, body.value.handoff_id);
  }
  log.info({ event: "lease_issued", app, lease_id: lease.lease_id, job_id: jobId });
  return ok(200, { lease }, secrets);
}

async function readLease(id, app, request, env, secrets, provenance) {
  const bound = await callerTenant(env.DB, app, provenance, request, null, secrets);
  if (bound.error) return bound.error;
  const row = await loadLeaseRow(env.DB, id);
  if (!row) return fail(404, "not_found", "Lease not found.", secrets);
  if (!leaseVisible(row, app, bound.tenantId)) return fail(404, "not_found", "Lease not found.", secrets);
  const lease = JSON.parse(row.lease_json);
  const checked = await verifyLease(lease, env.LUMINARA_GATEWAY_SIGNING_SECRET);
  if (!checked.ok) return fail(409, "forged", "Lease failed verification.", secrets);
  return ok(200, { lease, tenant_id: row.tenant_id, issuer_app: row.issuer_app }, secrets);
}

async function leaseAction(id, action, app, rawBody, env, secrets, log, clock, provenance) {
  const body = parseBody(rawBody);
  if (body.error) return fail(400, body.error, "Request body must be a JSON object.", secrets);
  if (action === "handoff") return handoffLease(id, app, body.value, env, secrets, log, clock, provenance);
  if (!["pause", "resume", "stop", "revoke"].includes(action)) {
    return fail(404, "not_found", "No such lease action.", secrets);
  }
  if (!envelopeCanApprove(provenance)) {
    return fail(403, "human_authority_required", "Only a signed human owner can pause, stop, or revoke a lease.", secrets);
  }
  const bound = await callerTenant(env.DB, app, provenance, null, body.value, secrets);
  if (bound.error) return bound.error;
  const row = await loadLeaseRow(env.DB, id);
  if (!row || !leaseVisible(row, app, bound.tenantId)) return fail(404, "not_found", "Lease not found.", secrets);
  const lease = JSON.parse(row.lease_json);
  if (action === "resume") {
    if (lease.status !== "paused") return fail(409, "lease_inactive", "Only a paused lease can resume.", secrets);
    const next = await resignLease(lease, { status: "active" }, env, clock);
    await saveLease(env.DB, next, clock);
    await appendLeaseEvent(env, next, "resumed", provenance.sender_id, clock);
    return ok(200, { lease: next }, secrets);
  }
  const status = action === "pause" ? "paused" : action === "stop" ? "stopped" : "revoked";
  const epoch = action === "revoke" || action === "stop" ? lease.epoch + 1 : lease.epoch;
  const next = await resignLease(lease, { status, epoch }, env, clock);
  await saveLease(env.DB, next, clock);
  await appendLeaseEvent(env, next, status === "paused" ? "paused" : status, provenance.sender_id, clock);
  if (action === "stop" || action === "revoke") {
    await cascadeLeaseStop(env, next, provenance.sender_id, clock, log);
  }
  log.info({ event: "lease_" + action, app, lease_id: next.lease_id, epoch: next.epoch });
  return ok(200, { lease: next }, secrets);
}

async function handoffLease(id, app, body, env, secrets, log, clock, provenance) {
  if (!envelopeCanApprove(provenance) && provenance?.authority_class !== "delegated_agent") {
    return fail(403, "human_authority_required", "A signed caller is required to hand on a lease.", secrets);
  }
  const bound = await callerTenant(env.DB, app, provenance, null, body, secrets);
  if (bound.error) return bound.error;
  const parentRow = await loadLeaseRow(env.DB, id);
  if (!parentRow || !leaseVisible(parentRow, app, bound.tenantId)) {
    return fail(404, "not_found", "Lease not found.", secrets);
  }
  const parent = JSON.parse(parentRow.lease_json);
  const live = leaseLive(parent, clock);
  if (!live.ok) return fail(live.status, live.code, live.message, secrets);
  if (!callerIsGrantee(parent, app, provenance)) {
    return fail(403, "lease_grantee_mismatch", "Only the current grantee can hand on this lease.", secrets);
  }
  if (!scopeNarrows(parent.scope, body.scope)) {
    return fail(403, "lease_must_narrow", "A lease handed on can only narrow.", secrets);
  }
  const unsigned = {
    version: "1.0.0",
    lease_id: newLeaseId(),
    parent_lease_id: parent.lease_id,
    grantor_id: parent.grantor_id,
    grantee: { app: body.grantee_app, agent_id: body.grantee_agent_id },
    scope: body.scope,
    max_supervision_loosening: "none",
    job_id: parent.job_id,
    issued_at: iso(clock),
    expires_at: parent.expires_at,
    epoch: parent.epoch,
    status: "active",
  };
  const lease = await signLease(unsigned, env.LUMINARA_GATEWAY_SIGNING_SECRET, clock);
  if (!leaseShapeOk(lease)) return fail(400, "invalid_lease", "Child lease is invalid.", secrets);
  const nowIso = iso(clock);
  await env.DB.prepare(
    `INSERT INTO authority_leases (
       lease_id, parent_lease_id, grantor_id, grantee_app, grantee_agent_id, job_id,
       epoch, status, lease_json, created_at, updated_at, tenant_id, issuer_app
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    lease.lease_id, lease.parent_lease_id, lease.grantor_id, lease.grantee.app,
    lease.grantee.agent_id, lease.job_id, lease.epoch, lease.status, JSON.stringify(lease), nowIso, nowIso,
    parentRow.tenant_id, app,
  ).run();
  await appendLeaseEvent(env, lease, "narrowed", provenance.sender_id, clock);
  await bindSenderTenant(env.DB, lease.grantee.app, lease.grantee.agent_id, parentRow.tenant_id, parent.grantor_id, clock);
  log.info({ event: "lease_handed_on", app, lease_id: lease.lease_id, parent_lease_id: parent.lease_id });
  return ok(200, { lease }, secrets);
}

async function createProposal(app, rawBody, env, secrets, log, clock, provenance) {
  const body = parseBody(rawBody);
  if (body.error) return fail(400, body.error, "Request body must be a JSON object.", secrets);
  if (containsSecret(body.value, secrets) || containsSecret(body.value.payload, secrets)) {
    return fail(400, "secret_refused", "Secrets never go into proposals.", secrets);
  }
  if (!provenance || provenance.authority_class !== "delegated_agent") {
    return fail(403, "agent_required", "A delegated agent envelope is required to propose.", secrets);
  }
  const bound = await callerTenant(env.DB, app, provenance, null, body.value, secrets);
  if (bound.error) return bound.error;
  const leaseRow = await loadLeaseRow(env.DB, body.value.lease_id);
  if (!leaseRow || !leaseVisible(leaseRow, app, bound.tenantId)) {
    return fail(404, "not_found", "Lease not found.", secrets);
  }
  const lease = JSON.parse(leaseRow.lease_json);
  const live = leaseLive(lease, clock);
  if (!live.ok) return fail(live.status, live.code, live.message, secrets);
  if (!callerIsGrantee(lease, app, provenance)) {
    return fail(403, "lease_grantee_mismatch", "This lease is not granted to the calling agent.", secrets);
  }
  if (body.value.tenant_id && leaseRow.tenant_id && body.value.tenant_id !== leaseRow.tenant_id) {
    return fail(404, "not_found", "Lease not found.", secrets);
  }
  if (Number(body.value.epoch) !== lease.epoch) {
    return fail(409, "epoch_mismatch", "The proposal epoch does not match the current lease.", secrets);
  }
  const target = body.value.target;
  if (target && target.surface === "desktop") {
    return fail(403, "desktop_adapter_off", "Desktop control is a later optional adapter and is off.", secrets);
  }
  const classified = classifyEffect({
    effect_class: body.value.effect_class,
    http_method: body.value.http_method,
    intent: body.value.intent,
    data_leaves_app: body.value.data_leaves_app,
    tool: body.value.tool,
  });
  const effect = classified.effect_class;
  if (effect === "unknown") {
    if (!lease.scope.targets.includes(target && target.locator) && !lease.scope.targets.includes("*")) {
      return fail(403, "lease_scope", "The lease does not allow this target or effect.", secrets);
    }
  } else if (!leaseAllows(lease, target && target.locator, effect)) {
    return fail(403, "lease_scope", "The lease does not allow this target or effect.", secrets);
  }
  const dest = await checkDestination(target, body.value.payload || {}, env, clock);
  if (!dest.ok) return fail(dest.status, dest.code, dest.message, secrets);
  if (dest.host) {
    const limited = await hitRateLimit(env.DB, dest.host, dest.maxHits, clock);
    if (!limited.ok) return fail(429, "rate_limited", "This destination is over the rate limit.", secrets);
  }
  const job = await ensureJob(env.DB, lease.job_id, leaseRow.tenant_id || body.value.tenant_id || "ten_1", app, clock);
  if (job.status === "paused" || job.status === "stopped") {
    return fail(409, "job_paused", "The job is paused and needs a person.", secrets);
  }
  const mode = body.value.mode === "dry_run" || body.value.mode === "guide" ? body.value.mode : "live";
  if (job.supervision_level === "observe" && !isSafeEffect(effect) && mode === "live") {
    return fail(403, "observe_only", "Observe mode cannot apply a write.", secrets);
  }
  const payload = body.value.payload && typeof body.value.payload === "object" ? body.value.payload : {};
  const payloadSha = await sha256Hex(canonicalJson(payload));
  const evidence = Array.isArray(body.value.evidence_sha256) && body.value.evidence_sha256.length
    ? body.value.evidence_sha256
    : [await sha256Hex(canonicalJson(body.value.preview || payload))];
  const idempotencyKey = typeof body.value.idempotency_key === "string" ? body.value.idempotency_key : "";
  if (!ID_RE.test(idempotencyKey)) return fail(400, "invalid_idempotency_key", "idempotency_key is required.", secrets);
  const existing = await env.DB.prepare(
    "SELECT proposal_json, payload_sha256 FROM action_proposals WHERE app = ? AND tenant_id = ? AND idempotency_key = ?",
  ).bind(app, leaseRow.tenant_id || body.value.tenant_id || "ten_1", idempotencyKey).first();
  if (existing) {
    if (existing.payload_sha256 !== payloadSha) {
      return fail(409, "idempotency_conflict", "This idempotency key was already used with a different payload.", secrets);
    }
    return ok(200, { proposal: JSON.parse(existing.proposal_json), replay: true }, secrets);
  }
  const unsigned = {
    version: "1.0.0",
    proposal_id: newProposalId(),
    idempotency_key: idempotencyKey,
    job_id: lease.job_id,
    actor: { app, agent_id: provenance.sender_id, provenance },
    target,
    effect_class: effect,
    supervision_level: job.supervision_level,
    mode,
    payload_sha256: payloadSha,
    evidence_sha256: evidence,
    lease_id: lease.lease_id,
    epoch: lease.epoch,
    expires_at: iso(clock + positiveInt(env.LUMINARA_APPROVAL_TTL_SECONDS, 900)),
  };
  if (body.value.handoff_id) unsigned.handoff_id = body.value.handoff_id;
  const proposal = await signProposal(unsigned, env.LUMINARA_GATEWAY_SIGNING_SECRET, clock);
  if (!proposalShapeOk(proposal)) return fail(400, "invalid_proposal", "Proposal fields are invalid.", secrets);

  const ask = mode !== "dry_run" && mode !== "guide" && needsHumanApproval(effect, job.supervision_level);
  let approval = null;
  let status = "proposed";
  if (mode === "dry_run" || mode === "guide") status = "preview";
  if (ask) {
    approval = await createBoundApproval(env, app, proposal, provenance.sender_id, clock);
    unsigned.approval_request_id = approval.id;
    const resigned = await signProposal({ ...unsigned, approval_request_id: approval.id }, env.LUMINARA_GATEWAY_SIGNING_SECRET, clock);
    Object.assign(proposal, resigned);
    status = "awaiting_approval";
  }
  const nowIso = iso(clock);
  await env.DB.prepare(
    `INSERT INTO action_proposals (
       proposal_id, job_id, lease_id, app, tenant_id, idempotency_key, payload_sha256, epoch,
       status, proposal_json, approval_id, cancel_until, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    proposal.proposal_id, proposal.job_id, proposal.lease_id, app, leaseRow.tenant_id || body.value.tenant_id || "ten_1",
    idempotencyKey, payloadSha, proposal.epoch, status, JSON.stringify(proposal),
    approval ? approval.id : null, null, nowIso, nowIso,
  ).run();
  if (body.value.handoff_id) await bindHandoff(env.DB, proposal.job_id, lease.lease_id, body.value.handoff_id);
  log.info({ event: "proposal_created", app, proposal_id: proposal.proposal_id, effect_class: effect, status });
  const http = status === "awaiting_approval" ? 202 : 200;
  return ok(http, {
    proposal,
    status,
    classified,
    approval,
    preview: mode === "dry_run" || mode === "guide" ? (body.value.preview || payload) : undefined,
    side_effects: 0,
  }, secrets);
}

async function readProposal(id, app, request, env, secrets, provenance) {
  const bound = await callerTenant(env.DB, app, provenance, request, null, secrets);
  if (bound.error) return bound.error;
  const row = await loadProposal(env.DB, id);
  if (!row || row.app !== app || row.tenant_id !== bound.tenantId) {
    return fail(404, "not_found", "Proposal not found.", secrets);
  }
  const proposal = JSON.parse(row.proposal_json);
  const checked = await verifyProposal(proposal, env.LUMINARA_GATEWAY_SIGNING_SECRET);
  if (!checked.ok) return fail(409, "forged", "Proposal failed verification.", secrets);
  return ok(200, { proposal, status: row.status, cancel_until: row.cancel_until }, secrets);
}

async function proposalAction(id, action, app, rawBody, env, secrets, log, clock, provenance) {
  const body = parseBody(rawBody);
  if (body.error) return fail(400, body.error, "Request body must be a JSON object.", secrets);
  const row = await loadProposal(env.DB, id);
  if (!row || row.app !== app) return fail(404, "not_found", "Proposal not found.", secrets);
  if (action === "approve") return approveProposal(row, body.value, env, secrets, log, clock, provenance);
  if (action === "apply") return applyProposal(row, body.value, app, env, secrets, log, clock, provenance);
  if (action === "cancel") return cancelProposal(row, env, secrets, clock, provenance);
  if (action === "verify") return verifyProposalAction(row, body.value, app, env, secrets, log, clock, provenance);
  return fail(404, "not_found", "No such proposal action.", secrets);
}

async function approveProposal(row, body, env, secrets, log, clock, provenance) {
  if (!envelopeCanApprove(provenance)) {
    return fail(403, "human_authority_required", "Only a signed human owner can approve.", secrets);
  }
  if (!isHumanUserId(body.decided_by_user_id) || body.decided_by_user_id !== provenance.sender_id) {
    return fail(403, "agent_cannot_decide", "An agent cannot decide an approval.", secrets);
  }
  if (row.status !== "awaiting_approval") {
    return fail(409, "not_awaiting_approval", "This proposal is not waiting for a decision.", secrets);
  }
  const approval = await env.DB.prepare("SELECT * FROM proposal_approvals WHERE approval_id = ?").bind(row.approval_id).first();
  if (!approval) return fail(404, "not_found", "Approval not found.", secrets);
  if (approval.used === 1) return fail(409, "approval_used", "This approval was already used.", secrets);
  if (Date.parse(approval.expires_at) <= clock * 1000) {
    return fail(409, "approval_expired", "This approval expired.", secrets);
  }
  const proposal = JSON.parse(row.proposal_json);
  if (approval.payload_sha256 !== proposal.payload_sha256 || approval.epoch !== proposal.epoch) {
    return fail(409, "approval_mismatch", "The approval is not bound to this payload and epoch.", secrets);
  }
  if (body.payload_sha256 && body.payload_sha256 !== proposal.payload_sha256) {
    return fail(409, "payload_changed", "The payload changed after the proposal was signed.", secrets);
  }
  const decision = body.decision === "reject" ? "reject" : "approve";
  await env.DB.prepare(
    "UPDATE proposal_approvals SET decision = ?, decided_by_user_id = ? WHERE approval_id = ?",
  ).bind(decision, body.decided_by_user_id, approval.approval_id).run();
  const nextStatus = decision === "approve" ? "approved" : "rejected";
  await env.DB.prepare(
    "UPDATE action_proposals SET status = ?, updated_at = ? WHERE proposal_id = ?",
  ).bind(nextStatus, iso(clock), row.proposal_id).run();
  log.info({ event: "proposal_decided", proposal_id: row.proposal_id, decision });
  return ok(200, {
    proposal,
    status: nextStatus,
    approval: {
      request_id: approval.approval_id,
      decision,
      decided_by_user_id: body.decided_by_user_id,
      decided_at: iso(clock),
      payload_sha256: approval.payload_sha256,
      epoch: approval.epoch,
      expires_at: approval.expires_at,
    },
  }, secrets);
}

async function applyProposal(row, body, app, env, secrets, log, clock, provenance) {
  const proposal = JSON.parse(row.proposal_json);
  const lease = await loadLease(env.DB, proposal.lease_id);
  const live = leaseLive(lease, clock);
  if (!live.ok) return fail(live.status, live.code, live.message, secrets);
  if (!callerIsGrantee(lease, app, provenance)) {
    return fail(403, "lease_grantee_mismatch", "Only the current grantee can apply this proposal.", secrets);
  }
  if (proposal.epoch !== lease.epoch) {
    return fail(409, "epoch_mismatch", "The lease epoch changed after this proposal.", secrets);
  }
  if (proposal.mode === "dry_run" || proposal.mode === "guide") {
    return ok(200, { proposal, status: "preview", side_effects: 0, applied: false }, secrets);
  }
  if (body.payload) {
    const nextHash = await sha256Hex(canonicalJson(body.payload));
    if (nextHash !== proposal.payload_sha256) {
      return fail(409, "payload_changed", "The payload changed after approval.", secrets);
    }
  }
  const job = await loadJob(env.DB, proposal.job_id);
  if (job && (job.status === "paused" || job.status === "stopped")) {
    return fail(409, "job_paused", "The job is paused and needs a person.", secrets);
  }
  if (job && job.last_payload_sha256 === proposal.payload_sha256 && row.status === "applied") {
    await pauseJob(env.DB, proposal.job_id, clock);
    return fail(409, "repeat_paused", "A repeated identical action paused the job.", secrets);
  }
  const ask = needsHumanApproval(proposal.effect_class, proposal.supervision_level);
  if (ask) {
    if (row.status !== "approved" && row.status !== "cancel_window") {
      return fail(403, "human_approval_required", "A person must approve this proposal before it can apply.", secrets);
    }
    const approval = await env.DB.prepare("SELECT * FROM proposal_approvals WHERE approval_id = ?").bind(row.approval_id).first();
    if (!approval || approval.decision !== "approve") {
      return fail(403, "human_approval_required", "A person must approve this proposal before it can apply.", secrets);
    }
    if (approval.used === 1 && row.status !== "cancel_window") {
      return fail(409, "approval_used", "This approval was already used.", secrets);
    }
    if (approval.payload_sha256 !== proposal.payload_sha256 || approval.epoch !== lease.epoch) {
      return fail(409, "approval_mismatch", "The approval is not bound to this payload and epoch.", secrets);
    }
  }
  if (CANCEL_WINDOW_EFFECTS.has(proposal.effect_class) && row.status === "approved") {
    const until = iso(clock + cancelWindowSeconds(env));
    await env.DB.prepare(
      "UPDATE action_proposals SET status = ?, cancel_until = ?, updated_at = ? WHERE proposal_id = ?",
    ).bind("cancel_window", until, iso(clock), row.proposal_id).run();
    if (row.approval_id) {
      await env.DB.prepare("UPDATE proposal_approvals SET used = 1 WHERE approval_id = ?").bind(row.approval_id).run();
    }
    return ok(202, { proposal, status: "cancel_window", cancel_until: until, side_effects: 0 }, secrets);
  }
  if (row.status === "cancel_window") {
    if (row.cancel_until && Date.parse(row.cancel_until) > clock * 1000) {
      return ok(202, { proposal, status: "cancel_window", cancel_until: row.cancel_until, side_effects: 0 }, secrets);
    }
  }
  if (row.approval_id && row.status === "approved") {
    await env.DB.prepare("UPDATE proposal_approvals SET used = 1 WHERE approval_id = ?").bind(row.approval_id).run();
  }
  const beforeState = await readTargetState(env.DB, proposal.target.locator, row.tenant_id);
  const beforeHash = await sha256Hex(canonicalJson(beforeState));
  if (proposal.mode === "live" && !isSafeEffect(proposal.effect_class)) {
    const payload = body.payload && typeof body.payload === "object" ? body.payload : null;
    if (!payload) {
      return fail(400, "invalid_input", "Apply needs the approved payload so the gateway can write target state.", secrets);
    }
    await writeTargetState(env.DB, proposal.target.locator, row.tenant_id, payload, clock);
  }
  await env.DB.prepare(
    "UPDATE action_proposals SET status = ?, before_hash = ?, updated_at = ? WHERE proposal_id = ?",
  ).bind("applied", beforeHash, iso(clock), row.proposal_id).run();
  await env.DB.prepare(
    "UPDATE supervised_jobs SET last_payload_sha256 = ?, updated_at = ? WHERE job_id = ?",
  ).bind(proposal.payload_sha256, iso(clock), proposal.job_id).run();
  log.info({ event: "proposal_applied", app, proposal_id: proposal.proposal_id });
  return ok(200, {
    proposal,
    status: "applied",
    applied: true,
    side_effects: proposal.mode === "live" ? 1 : 0,
    before_hash: beforeHash,
  }, secrets);
}

async function cancelProposal(row, env, secrets, clock, provenance) {
  if (!envelopeCanApprove(provenance)) {
    return fail(403, "human_authority_required", "Only a signed human owner can cancel.", secrets);
  }
  if (row.status !== "cancel_window" && row.status !== "approved" && row.status !== "awaiting_approval") {
    return fail(409, "cannot_cancel", "This proposal can no longer be cancelled.", secrets);
  }
  if (row.status === "cancel_window" && row.cancel_until && Date.parse(row.cancel_until) <= clock * 1000) {
    return fail(409, "cancel_window_closed", "The cancel window has closed.", secrets);
  }
  await env.DB.prepare(
    "UPDATE action_proposals SET status = ?, updated_at = ? WHERE proposal_id = ?",
  ).bind("cancelled", iso(clock), row.proposal_id).run();
  return ok(200, { proposal_id: row.proposal_id, status: "cancelled" }, secrets);
}

async function verifyProposalAction(row, body, app, env, secrets, log, clock, provenance) {
  const proposal = JSON.parse(row.proposal_json);
  if (row.status !== "applied" && proposal.mode !== "dry_run") {
    return fail(409, "not_applied", "Verify after the action is applied.", secrets);
  }
  if (!provenance || provenance.authority_class !== "delegated_agent") {
    return fail(403, "agent_required", "A delegated agent envelope is required to verify.", secrets);
  }
  const checkerId = provenance.sender_id;
  const actorId = proposal.actor.agent_id;
  if (!checkerId || checkerId === actorId) {
    return fail(403, "verifier_is_actor", "The verifier must not be the actor.", secrets);
  }
  if (typeof body.checker_id === "string" && body.checker_id !== checkerId) {
    return fail(403, "checker_mismatch", "The checker identity must match the authenticated caller.", secrets);
  }
  if (containsSecret(body, secrets)) {
    return fail(400, "secret_refused", "Secrets never go into receipts.", secrets);
  }
  const current = await readTargetState(env.DB, proposal.target.locator, row.tenant_id);
  const after = await sha256Hex(canonicalJson(current));
  const before = row.before_hash && /^[0-9a-f]{64}$/.test(row.before_hash) ? row.before_hash : after;
  if (body.after_hash && body.after_hash !== after) {
    return fail(409, "hash_mismatch", "The supplied after hash does not match the re-read target state.", secrets);
  }
  if (body.before_hash && body.before_hash !== before) {
    return fail(409, "hash_mismatch", "The supplied before hash does not match the recorded target state.", secrets);
  }
  let verdict = "unknown";
  if (proposal.mode === "dry_run") verdict = "verified";
  else if (proposal.mode === "live" && !isSafeEffect(proposal.effect_class)) {
    verdict = before !== after ? "verified" : "mismatch";
    if (before === after) {
      await pauseJob(env.DB, proposal.job_id, clock);
      verdict = "mismatch";
    }
  } else {
    verdict = "verified";
  }
  const prev = await tipReceipt(env.DB, proposal.job_id);
  const rebuilt = await buildActionReceipt({
    proposal_id: proposal.proposal_id,
    lease_id: proposal.lease_id,
    epoch: proposal.epoch,
    job_id: proposal.job_id,
    approval_receipt_id: row.approval_id || undefined,
    before_hash: before,
    after_hash: after,
    verifier: { app, checker_id: checkerId },
    verdict,
    prev_receipt_sha256: prev,
  }, env.LUMINARA_GATEWAY_SIGNING_SECRET, clock);
  await env.DB.prepare(
    `INSERT INTO action_receipts (receipt_id, job_id, proposal_id, receipt_sha256, prev_receipt_sha256, receipt_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(rebuilt.receipt_id, rebuilt.job_id, rebuilt.proposal_id, rebuilt.receipt_sha256, rebuilt.prev_receipt_sha256, JSON.stringify(rebuilt), rebuilt.occurred_at).run();
  await env.DB.prepare(
    "UPDATE supervised_jobs SET last_after_hash = ?, updated_at = ? WHERE job_id = ?",
  ).bind(after, iso(clock), proposal.job_id).run();
  await env.DB.prepare(
    "UPDATE action_proposals SET status = ?, updated_at = ? WHERE proposal_id = ?",
  ).bind(verdict === "verified" ? "verified" : "mismatch", iso(clock), proposal.proposal_id).run();
  log.info({ event: "proposal_verified", proposal_id: proposal.proposal_id, verdict });
  const paused = (await loadJob(env.DB, proposal.job_id))?.status === "paused";
  return ok(paused ? 409 : 200, {
    receipt: rebuilt,
    verdict,
    job_status: paused ? "paused" : "running",
    error: paused ? { code: "no_progress_paused", message: "No progress paused the job and needs a person." } : undefined,
  }, secrets);
}

async function readJobReceipts(jobId, app, request, env, secrets, provenance) {
  const bound = await callerTenant(env.DB, app, provenance, request, null, secrets);
  if (bound.error) return bound.error;
  const job = await loadJob(env.DB, jobId);
  if (!job || job.tenant_id !== bound.tenantId) return fail(404, "not_found", "Job not found.", secrets);
  if (!(await jobVisible(env.DB, job, app))) return fail(404, "not_found", "Job not found.", secrets);
  const rows = await env.DB.prepare(
    "SELECT receipt_json FROM action_receipts WHERE job_id = ? ORDER BY created_at, receipt_id",
  ).bind(jobId).all();
  const receipts = (rows.results || []).map((row) => JSON.parse(row.receipt_json));
  const checked = await verifyActionReceiptChain(receipts, env.LUMINARA_GATEWAY_SIGNING_SECRET);
  if (!checked.ok) return fail(409, "tampered_chain", "The action receipt chain failed verification.", secrets);
  return ok(200, { job_id: jobId, receipts }, secrets);
}

async function setSupervision(jobId, rawBody, env, secrets, clock, provenance) {
  const body = parseBody(rawBody);
  if (body.error) return fail(400, body.error, "Request body must be a JSON object.", secrets);
  const job = await loadJob(env.DB, jobId);
  if (!job) return fail(404, "not_found", "Job not found.", secrets);
  const next = body.value.level;
  if (!SUPERVISION_LEVELS.includes(next)) return fail(400, "invalid_supervision", "Unknown supervision level.", secrets);
  const human = envelopeCanApprove(provenance);
  if (!supervisionCanMove(job.supervision_level, next, human)) {
    return fail(403, "human_required_to_loosen", "Loosening supervision needs a human.", secrets);
  }
  await env.DB.prepare(
    "UPDATE supervised_jobs SET supervision_level = ?, updated_at = ? WHERE job_id = ?",
  ).bind(next, iso(clock), jobId).run();
  return ok(200, { job_id: jobId, supervision_level: next }, secrets);
}

async function setRecording(jobId, rawBody, env, secrets, clock, provenance) {
  if (!envelopeCanApprove(provenance)) {
    return fail(403, "human_authority_required", "Only a person can start recording.", secrets);
  }
  const job = await loadJob(env.DB, jobId);
  if (!job) return fail(404, "not_found", "Job not found.", secrets);
  await env.DB.prepare(
    "UPDATE supervised_jobs SET recording = 1, updated_at = ? WHERE job_id = ?",
  ).bind(iso(clock), jobId).run();
  return ok(200, { job_id: jobId, recording: true }, secrets);
}

async function writeMemory(rawBody, env, secrets, clock) {
  const body = parseBody(rawBody);
  if (body.error) return fail(400, body.error, "Request body must be a JSON object.", secrets);
  if (containsSecret(body.value, secrets)) {
    return fail(400, "secret_refused", "Memory refuses secrets.", secrets);
  }
  const jobId = body.value.job_id;
  const note = typeof body.value.note === "string" ? body.value.note : "";
  if (!/^job_.+$/.test(jobId || "") || !note) return fail(400, "invalid_memory", "job_id and note are required.", secrets);
  const id = "mem_" + (await sha256Hex(jobId + note)).slice(0, 24);
  await env.DB.prepare(
    "INSERT INTO supervised_memory (id, job_id, note_sha256, created_at) VALUES (?, ?, ?, ?)",
  ).bind(id, jobId, await sha256Hex(note), iso(clock)).run();
  return ok(200, { id, stored: "hash_only" }, secrets);
}

async function globalStop(app, rawBody, env, secrets, log, clock, provenance) {
  if (!envelopeCanApprove(provenance)) {
    return fail(403, "human_authority_required", "Only a signed human owner can stop.", secrets);
  }
  const body = parseBody(rawBody);
  if (body.error) return fail(400, body.error, "Request body must be a JSON object.", secrets);
  const leaseId = body.value.lease_id;
  const lease = await loadLease(env.DB, leaseId);
  if (lease && typeof body.value.handoff_id === "string") {
    await bindHandoff(env.DB, lease.job_id, lease.lease_id, body.value.handoff_id);
  }
  return leaseAction(leaseId, "stop", app, JSON.stringify({}), env, secrets, log, clock, provenance);
}

async function createBoundApproval(env, app, proposal, actorId, clock) {
  const kind = approvalKind(proposal.effect_class);
  const card = {
    id: "apr_" + proposal.proposal_id.slice(4),
    app,
    action_kind: kind,
    title: `Approve ${proposal.effect_class}`.slice(0, 120),
    summary: `A person must approve this ${proposal.effect_class} proposal. Bound to payload ${proposal.payload_sha256.slice(0, 12)} and epoch ${proposal.epoch}.`.slice(0, 600),
    evidence: [{
      source_url: "https://luminarasuite.com/contracts/action-proposal.v1.json",
      excerpt: `proposal ${proposal.proposal_id} effect ${proposal.effect_class}`.slice(0, 500),
    }],
    risk: isSafeEffect(proposal.effect_class) ? "low" : "high",
    requested_by: actorId,
    created_at: iso(clock),
    expires_at: proposal.expires_at,
  };
  if (!highImpactCardOk(card) && card.action_kind !== "spend") {
    card.action_kind = "other";
  }
  await env.DB.prepare(
    `INSERT INTO proposal_approvals (
       approval_id, proposal_id, payload_sha256, epoch, expires_at, used, card_json, created_at
     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  ).bind(card.id, proposal.proposal_id, proposal.payload_sha256, proposal.epoch, proposal.expires_at, JSON.stringify(card), card.created_at).run();
  return card;
}

function approvalKind(effect) {
  if (effect === "send" || effect === "delete" || effect === "publish" || effect === "spend") return effect;
  return "other";
}

async function cascadeLeaseStop(env, lease, actorId, clock, log) {
  const children = await env.DB.prepare(
    "SELECT lease_id, lease_json FROM authority_leases WHERE parent_lease_id = ?",
  ).bind(lease.lease_id).all();
  for (const child of children.results || []) {
    const current = JSON.parse(child.lease_json);
    if (current.status === "stopped" || current.status === "revoked") continue;
    const next = await resignLease(current, { status: "stopped", epoch: current.epoch + 1 }, env, clock);
    await saveLease(env.DB, next, clock);
    await appendLeaseEvent(env, next, "stopped", actorId, clock);
    await cascadeLeaseStop(env, next, actorId, clock, log);
  }
  if (lease.job_id) {
    await env.DB.prepare(
      "UPDATE supervised_jobs SET status = ?, updated_at = ? WHERE job_id = ?",
    ).bind("stopped", iso(clock), lease.job_id).run();
    await env.DB.prepare(
      "UPDATE action_proposals SET status = ?, updated_at = ? WHERE job_id = ? AND status NOT IN ('verified', 'cancelled', 'rejected')",
    ).bind("cancelled", iso(clock), lease.job_id).run();
  }
  const bound = await env.DB.prepare(
    "SELECT handoff_id FROM supervised_handoffs WHERE lease_id = ? OR job_id = ?",
  ).bind(lease.lease_id, lease.job_id || "").all();
  const proposalHandoffs = await env.DB.prepare(
    "SELECT proposal_json FROM action_proposals WHERE lease_id = ? OR job_id = ?",
  ).bind(lease.lease_id, lease.job_id || "").all();
  const ids = new Set((bound.results || []).map((row) => row.handoff_id));
  for (const row of proposalHandoffs.results || []) {
    try {
      const proposal = JSON.parse(row.proposal_json);
      if (proposal.handoff_id) ids.add(proposal.handoff_id);
    } catch {
      // Ignore a damaged proposal row during cascade.
    }
  }
  for (const handoffId of ids) {
    const handoff = await env.DB.prepare(
      "SELECT id, from_app, status FROM handoffs WHERE id = ?",
    ).bind(handoffId).first();
    if (!handoff || handoff.status === "done" || handoff.status === "failed" || handoff.status === "cancelled") continue;
    await transitionHandoff({
      db: env.DB,
      app: handoff.from_app,
      handoffId: handoff.id,
      nextStatus: "cancelled",
      actorId,
      note: "Lease stop cascaded.",
      humanApproved: true,
      clock,
      secret: env.LUMINARA_GATEWAY_SIGNING_SECRET,
    });
  }
  log.info({ event: "lease_stop_cascade", lease_id: lease.lease_id });
}

async function loadLeaseRow(db, id) {
  if (!/^lea_.+$/.test(id || "")) return null;
  return db.prepare(
    "SELECT lease_id, lease_json, tenant_id, issuer_app, grantee_app, job_id FROM authority_leases WHERE lease_id = ?",
  ).bind(id).first();
}

async function loadLease(db, id) {
  const row = await loadLeaseRow(db, id);
  return row ? JSON.parse(row.lease_json) : null;
}

function leaseVisible(row, app, tenantId) {
  if (!row) return false;
  if (tenantId && row.tenant_id !== tenantId) return false;
  return row.issuer_app === app || row.grantee_app === app;
}

function requestTenant(request, body) {
  const claimed = [];
  if (request) {
    const url = new URL(request.url);
    const query = (url.searchParams.get("tenant_id") || "").trim();
    const header = (request.headers.get("x-luminara-tenant") || "").trim();
    if (query) claimed.push(query);
    if (header) claimed.push(header);
  }
  if (body && typeof body.tenant_id === "string" && body.tenant_id.trim()) claimed.push(body.tenant_id.trim());
  return claimed;
}

async function loadSenderTenant(db, app, senderId) {
  if (!app || !senderId) return null;
  return db.prepare(
    "SELECT app, sender_id, tenant_id, grantor_id FROM sender_tenants WHERE app = ? AND sender_id = ?",
  ).bind(app, senderId).first();
}

function appHmacSecret(env, app) {
  if (app === "lsi") return env.LUMINARA_GATEWAY_HMAC_LSI;
  if (app === "browser") return env.LUMINARA_GATEWAY_HMAC_BROWSER;
  return env.LUMINARA_GATEWAY_HMAC_SUITE;
}

export async function signTenantBinding({ app, senderId, tenantId, secret, nowUnix, ttlSeconds }) {
  const ttl = Number.isInteger(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : 300;
  const unsigned = {
    version: "1.0.0",
    app,
    sender_id: senderId,
    tenant_id: tenantId,
    issued_at: new Date(nowUnix * 1000).toISOString(),
    expires_at: new Date((nowUnix + ttl) * 1000).toISOString(),
  };
  const signature = await signPayload(secret, unsigned, nowUnix);
  return { ...unsigned, signature };
}

async function verifyTenantBinding(request, app, senderId, tenantId, env, clock) {
  const header = request && request.headers ? request.headers.get("x-luminara-tenant-binding") : "";
  if (!header) {
    return { ok: false, status: 403, code: "tenant_binding_required", message: "A signed app tenant binding is required to issue a lease." };
  }
  let binding;
  try {
    binding = JSON.parse(header);
  } catch {
    return { ok: false, status: 403, code: "tenant_binding_rejected", message: "The tenant binding was rejected." };
  }
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return { ok: false, status: 403, code: "tenant_binding_rejected", message: "The tenant binding was rejected." };
  }
  const allowed = ["version", "app", "sender_id", "tenant_id", "issued_at", "expires_at", "signature"];
  if (Object.keys(binding).some((key) => !allowed.includes(key))) {
    return { ok: false, status: 403, code: "tenant_binding_rejected", message: "The tenant binding was rejected." };
  }
  if (binding.version !== "1.0.0" || binding.app !== app || binding.sender_id !== senderId || binding.tenant_id !== tenantId) {
    return { ok: false, status: 403, code: "tenant_binding_rejected", message: "The tenant binding was rejected." };
  }
  const checked = await verifyPayload(appHmacSecret(env, app), binding);
  if (!checked.ok) {
    return { ok: false, status: 403, code: "tenant_binding_rejected", message: "The tenant binding was rejected." };
  }
  const skew = Number(env.LUMINARA_AUTH_MAX_SKEW_SECONDS) || 300;
  if (Math.abs(clock - checked.unix) > skew) {
    return { ok: false, status: 403, code: "tenant_binding_rejected", message: "The tenant binding was rejected." };
  }
  if (!Number.isFinite(Date.parse(binding.expires_at || "")) || clock * 1000 >= Date.parse(binding.expires_at)) {
    return { ok: false, status: 403, code: "tenant_binding_rejected", message: "The tenant binding was rejected." };
  }
  return { ok: true, tenantId: binding.tenant_id };
}

async function bindSenderTenant(db, app, senderId, tenantId, grantorId, clock) {
  if (!app || !senderId || !tenantId) return;
  if (isSharedMcpSender(app, senderId)) return;
  const existing = await loadSenderTenant(db, app, senderId);
  if (existing) return;
  await db.prepare(
    `INSERT INTO sender_tenants (app, sender_id, tenant_id, grantor_id, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(app, senderId, tenantId, grantorId || null, iso(clock)).run();
}

function isSharedMcpSender(app, senderId) {
  return senderId === `agent_${app}_mcp`;
}

async function callerTenant(db, app, provenance, request, body, secrets) {
  if (!provenance || typeof provenance.sender_id !== "string") {
    return { error: fail(401, "provenance_required", "A signed provenance envelope is required.", secrets) };
  }
  if (isSharedMcpSender(app, provenance.sender_id)) {
    return { error: fail(403, "mcp_tenant_unbound", "A shared MCP agent is not bound to one tenant.", secrets) };
  }
  const bound = await loadSenderTenant(db, app, provenance.sender_id);
  if (!bound) {
    return { error: fail(404, "not_found", "Lease not found.", secrets) };
  }
  for (const claimed of requestTenant(request, body)) {
    if (claimed !== bound.tenant_id) {
      return { error: fail(403, "tenant_mismatch", "The supplied tenant does not match the signed sender.", secrets) };
    }
  }
  return { tenantId: bound.tenant_id };
}

function callerIsGrantee(lease, app, provenance) {
  return Boolean(
    lease
    && provenance
    && lease.grantee
    && lease.grantee.app === app
    && lease.grantee.agent_id === provenance.sender_id,
  );
}

async function jobVisible(db, job, app) {
  if (job.owner_app === app) return true;
  const row = await db.prepare(
    "SELECT lease_id FROM authority_leases WHERE job_id = ? AND (issuer_app = ? OR grantee_app = ?)",
  ).bind(job.job_id, app, app).first();
  return Boolean(row);
}

async function bindHandoff(db, jobId, leaseId, handoffId) {
  if (!/^hnd_.+$/.test(handoffId || "") || !jobId || !leaseId) return;
  try {
    await db.prepare(
      "INSERT INTO supervised_handoffs (job_id, lease_id, handoff_id) VALUES (?, ?, ?)",
    ).bind(jobId, leaseId, handoffId).run();
  } catch (err) {
    if (!/UNIQUE/i.test(String(err && err.message ? err.message : err))) throw err;
  }
}

async function readTargetState(db, locator, tenantId) {
  const row = await db.prepare(
    "SELECT state_json FROM supervised_targets WHERE locator = ? AND tenant_id = ?",
  ).bind(locator, tenantId).first();
  if (!row) return {};
  try {
    return JSON.parse(row.state_json);
  } catch {
    return {};
  }
}

async function writeTargetState(db, locator, tenantId, state, clock) {
  const json = canonicalJson(state ?? {});
  const hash = await sha256Hex(json);
  await db.prepare(
    `INSERT INTO supervised_targets (locator, tenant_id, state_json, state_sha256, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(locator, tenant_id) DO UPDATE SET
       state_json = excluded.state_json,
       state_sha256 = excluded.state_sha256,
       updated_at = excluded.updated_at`,
  ).bind(locator, tenantId, json, hash, iso(clock)).run();
}

async function saveLease(db, lease, clock) {
  await db.prepare(
    "UPDATE authority_leases SET epoch = ?, status = ?, lease_json = ?, updated_at = ? WHERE lease_id = ?",
  ).bind(lease.epoch, lease.status, JSON.stringify(lease), iso(clock), lease.lease_id).run();
}

async function resignLease(lease, patch, env, clock) {
  const unsigned = { ...lease, ...patch };
  delete unsigned.signature;
  return signLease(unsigned, env.LUMINARA_GATEWAY_SIGNING_SECRET, clock);
}

async function appendLeaseEvent(env, lease, kind, actorId, clock) {
  const seqRow = await env.DB.prepare(
    "SELECT COALESCE(MAX(seq), 0) AS seq FROM lease_events WHERE lease_id = ?",
  ).bind(lease.lease_id).first();
  const event = await signLeaseEvent({
    lease_id: lease.lease_id,
    kind,
    epoch: lease.epoch,
    actor_id: actorId,
    at: iso(clock),
  }, env.LUMINARA_GATEWAY_SIGNING_SECRET, clock);
  await env.DB.prepare(
    "INSERT INTO lease_events (lease_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)",
  ).bind(lease.lease_id, Number(seqRow?.seq || 0) + 1, JSON.stringify(event), event.at).run();
}

async function loadProposal(db, id) {
  if (!/^prp_.+$/.test(id || "")) return null;
  return db.prepare("SELECT * FROM action_proposals WHERE proposal_id = ?").bind(id).first();
}

async function loadJob(db, jobId) {
  return db.prepare("SELECT * FROM supervised_jobs WHERE job_id = ?").bind(jobId).first();
}

async function ensureJob(db, jobId, tenantId, app, clock) {
  const existing = await loadJob(db, jobId);
  if (existing) return existing;
  const nowIso = iso(clock);
  await db.prepare(
    `INSERT INTO supervised_jobs (
       job_id, tenant_id, owner_app, supervision_level, status, recording, created_at, updated_at
     ) VALUES (?, ?, ?, 'ask', 'running', 0, ?, ?)`,
  ).bind(jobId, tenantId, app, nowIso, nowIso).run();
  return loadJob(db, jobId);
}

async function pauseJob(db, jobId, clock) {
  await db.prepare(
    "UPDATE supervised_jobs SET status = ?, updated_at = ? WHERE job_id = ?",
  ).bind("paused", iso(clock), jobId).run();
}

async function tipReceipt(db, jobId) {
  const row = await db.prepare(
    "SELECT receipt_sha256 FROM action_receipts WHERE job_id = ? ORDER BY created_at DESC, receipt_id DESC",
  ).bind(jobId).first();
  return row ? row.receipt_sha256 : RECEIPT_GENESIS;
}

async function hitRateLimit(db, host, maxHits, clock) {
  const windowStart = clock - 60;
  await db.prepare("DELETE FROM destination_hits WHERE hit_at < ?").bind(windowStart).run();
  const row = await db.prepare(
    "SELECT COUNT(*) AS n FROM destination_hits WHERE host = ? AND hit_at >= ?",
  ).bind(host, windowStart).first();
  if (Number(row?.n || 0) >= maxHits) return { ok: false };
  await db.prepare("INSERT INTO destination_hits (host, hit_at) VALUES (?, ?)").bind(host, clock).run();
  return { ok: true };
}

function leaseLive(lease, clock) {
  if (!lease) return { ok: false, status: 404, code: "not_found", message: "Lease not found." };
  if (lease.status === "revoked") return { ok: false, status: 409, code: "lease_revoked", message: "This lease was revoked." };
  if (lease.status === "stopped") return { ok: false, status: 409, code: "lease_stopped", message: "This lease was stopped." };
  if (lease.status === "paused") return { ok: false, status: 409, code: "lease_paused", message: "This lease is paused." };
  if (Date.parse(lease.expires_at) <= clock * 1000) {
    return { ok: false, status: 409, code: "lease_expired", message: "This lease expired." };
  }
  if (lease.status !== "active") return { ok: false, status: 409, code: "lease_inactive", message: "This lease is not active." };
  return { ok: true };
}

function parseBody(rawBody) {
  try {
    const value = rawBody ? JSON.parse(rawBody) : {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "invalid_json" };
    return { value };
  } catch {
    return { error: "invalid_json" };
  }
}

function iso(unix) {
  return new Date(unix * 1000).toISOString();
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return n;
}

function fail(status, code, message, secrets) {
  return { status, body: { error: { code, message } }, secrets };
}

function ok(status, body, secrets) {
  return { status, body, secrets };
}

export { verifyLease, verifyProposal, verifyActionReceipt, verifyActionReceiptChain, createHandoffRecord };
