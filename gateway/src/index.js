import { authenticate, nowUnix } from "./auth.js";
import {
  approvalRequired,
  blockedParameter,
  catalogForEnv,
  filterTools,
  isListed,
  loadCatalog,
  publicDetail,
  publicSummary,
  validateInput,
} from "./catalog.js";
import { applyBatchDecision, applyDecision, createAskApproval, createPaidApproval, usageFor } from "./approvals.js";
import { answerExcerpt, executeTool, healthReport } from "./routing.js";
import { handleMcpRequest } from "./mcp.js";
import { createQuote } from "./quote.js";
import { buildReceipt, evidenceFromResult } from "./receipt.js";
import { createLogger, redactText, secretValues, stripEphemeralCredentials } from "./redact.js";
import { canonicalJson } from "./canonical.js";
import { sha256Hex } from "./sign.js";
import {
  completeRun,
  findRun,
  insertReceipt,
  insertStartedRun,
  isUniqueError,
  readCatalog,
  readReceipt,
  syncCatalog,
} from "./store.js";
import { defaultAskRequired, teamLayerEnabled } from "./team_layer.js";
import {
  envelopeCanApprove,
  parseProvenanceHeader,
  rememberNonce,
  verifyEnvelope,
} from "./provenance.js";
import { createHandoffRecord, readHandoffView, transitionHandoff } from "./handoff.js";
import { sha256Hex as hashText } from "./sign.js";
import { handleSupervised, supervisedActionEnabled } from "./supervised.js";

export { verifyQuote } from "./quote.js";
export { verifyReceipt } from "./receipt.js";
export { approvalRequired, loadCatalog } from "./catalog.js";
export { canonicalJson } from "./canonical.js";
export { teamLayerEnabled } from "./team_layer.js";
export { verifyEnvelope, envelopeCanApprove } from "./provenance.js";
export { verifyAssignment, verifyHistory, verifyHandoffReceipt } from "./handoff.js";
export { supervisedActionEnabled } from "./supervised.js";
export { verifyLease } from "./lease.js";
export { verifyProposal } from "./proposal.js";
export { verifyActionReceipt, verifyActionReceiptChain } from "./action_receipt.js";

const MAX_BODY = 65536;
const ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const ACTOR_RE = /^(agent_|bot_).+$/;

const catalog = loadCatalog();

export default {
  async fetch(request, env) {
    const secrets = secretValues(env);
    const log = createLogger(secrets);
    try {
      return await handle(request, env, secrets, log);
    } catch (err) {
      log.error({ event: "unhandled", name: err && err.name ? err.name : "Error" });
      return json(500, { error: { code: "internal", message: "The gateway failed closed." } }, secrets);
    }
  },
};

async function handle(request, env, secrets, log) {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);
  if (request.method !== "GET" && request.method !== "POST") {
    return json(405, { error: { code: "method_not_allowed", message: "Method not allowed." } }, secrets);
  }
  const rawBody = request.method === "GET" ? "" : await readBody(request);
  if (rawBody === null) {
    return json(413, { error: { code: "body_too_large", message: "Request body is too large." } }, secrets);
  }
  const auth = await authenticate(request, env, rawBody);
  if (!auth.ok) {
    log.info({ event: "auth_rejected", code: auth.code });
    return json(auth.status, { error: { code: auth.code, message: auth.message } }, secrets);
  }
  if (env.LUMINARA_GATEWAY_ENABLED !== "1") {
    log.info({ event: "gateway_disabled", app: auth.app });
    return json(403, { error: { code: "gateway_disabled", message: "Gateway is off." } }, secrets);
  }
  if (!env.DB) {
    return json(503, { error: { code: "storage_unavailable", message: "Catalog storage is not configured." } }, secrets);
  }
  const clock = nowUnix(env);
  let provenance = null;
  if (teamLayerEnabled(env)) {
    const gated = await enforceProvenance(request, env, auth.app, rawBody, clock, secrets, log);
    if (gated.error) return gated.error;
    provenance = gated.envelope;
  }
  const activeCatalog = catalogForEnv(env);
  await syncCatalog(env.DB, activeCatalog.tools, new Date(clock * 1000).toISOString());
  const tools = await readCatalog(env.DB);

  if (request.method === "GET" && parts.length === 3 && parts[0] === "gw" && parts[1] === "v1" && parts[2] === "tools") {
    return listTools(url, auth.app, tools, env, secrets, log);
  }
  if (parts[0] === "gw" && parts[1] === "v1" && parts[2] === "tools" && parts.length === 4 && request.method === "GET") {
    return describeTool(decodeURIComponent(parts[3]), auth.app, tools, env, secrets, log);
  }
  if (parts[0] === "gw" && parts[1] === "v1" && parts[2] === "tools" && parts.length === 5 && parts[4] === "quote" && request.method === "POST") {
    return quoteTool(decodeURIComponent(parts[3]), auth.app, tools, env, secrets, log, clock);
  }
  const tenantOAuthToken = (request.headers.get("x-tenant-oauth-token") || "").trim();
  const activeSecrets = tenantOAuthToken ? [tenantOAuthToken, ...secrets].sort((a, b) => b.length - a.length) : secrets;
  const activeLog = tenantOAuthToken ? createLogger(activeSecrets) : log;
  if (parts[0] === "gw" && parts[1] === "v1" && parts[2] === "tools" && parts.length === 5 && parts[4] === "run" && request.method === "POST") {
    return runTool(decodeURIComponent(parts[3]), auth.app, tools, rawBody, env, activeSecrets, activeLog, clock, { tenantOAuthToken });
  }
  if (teamLayerEnabled(env) && request.method === "POST" && parts.length === 3 && parts[0] === "gw" && parts[1] === "v1" && parts[2] === "handoffs") {
    return createHandoff(auth.app, rawBody, env, secrets, log, clock);
  }
  if (teamLayerEnabled(env) && request.method === "GET" && parts.length === 4 && parts[0] === "gw" && parts[1] === "v1" && parts[2] === "handoffs") {
    return fetchHandoff(decodeURIComponent(parts[3]), auth.app, env, secrets, log);
  }
  if (teamLayerEnabled(env) && request.method === "POST" && parts.length === 5 && parts[0] === "gw" && parts[1] === "v1" && parts[2] === "handoffs" && parts[4] === "transition") {
    return moveHandoff(decodeURIComponent(parts[3]), auth.app, rawBody, env, secrets, log, clock, provenance);
  }
  if (teamLayerEnabled(env) && request.method === "POST" && parts.length === 5 && parts[0] === "gw" && parts[1] === "v1" && parts[2] === "handoffs" && parts[4] === "cancel") {
    return moveHandoff(decodeURIComponent(parts[3]), auth.app, rawBody, env, secrets, log, clock, provenance, "cancelled");
  }
  if (supervisedActionEnabled(env) && parts[0] === "gw" && parts[1] === "v1") {
    const supervised = await handleSupervised({
      request, parts, app: auth.app, rawBody, env, secrets, log, clock, provenance,
    });
    if (supervised) return json(supervised.status, supervised.body, secrets);
  }
  if (request.method === "GET" && parts.length === 5 && parts[0] === "gw" && parts[1] === "v1" && parts[2] === "runs" && parts[4] === "receipt") {
    return fetchReceipt(decodeURIComponent(parts[3]), auth.app, env, secrets, log);
  }
  if (request.method === "POST" && parts.length === 6 && parts[0] === "gw" && parts[1] === "v1" && parts[2] === "approvals" && parts[3] === "batch" && parts[5] === "decide") {
    return decideBatch(decodeURIComponent(parts[4]), auth.app, rawBody, tools, env, secrets, log, clock, provenance);
  }
  if (request.method === "POST" && parts.length === 5 && parts[0] === "gw" && parts[1] === "v1" && parts[2] === "approvals" && parts[4] === "decide") {
    return decideOne(decodeURIComponent(parts[3]), auth.app, rawBody, tools, env, secrets, log, clock, provenance);
  }
  if (request.method === "GET" && parts.length === 3 && parts[0] === "gw" && parts[1] === "v1" && parts[2] === "usage") {
    return usage(url, auth.app, env, secrets, clock);
  }
  if (request.method === "GET" && parts.length === 3 && parts[0] === "gw" && parts[1] === "v1" && parts[2] === "health") {
    return providerHealth(auth.app, env, secrets, log);
  }
  if (request.method === "POST" && parts.length === 2 && parts[0] === "gw" && parts[1] === "mcp") {
    return handleMcpRequest({
      rawBody,
      env,
      app: auth.app,
      clock,
      dispatch: (req) => handle(req, env, secrets, log),
    });
  }
  return json(404, { error: { code: "not_found", message: "No such gateway route." } }, secrets);
}

function listTools(url, app, tools, env, secrets, log) {
  const requestedApp = url.searchParams.get("app");
  if (requestedApp && requestedApp !== app) {
    return json(403, { error: { code: "app_mismatch", message: "The app filter does not match the caller." } }, secrets);
  }
  const job = url.searchParams.get("job") || "";
  const visible = filterTools(tools, { job, app });
  log.info({ event: "tools_listed", app, job: job || null, count: visible.length });
  return json(200, { tools: visible.map((tool) => publicSummary(tool, env)) }, secrets);
}

function describeTool(id, app, tools, env, secrets, log) {
  const tool = findVisible(tools, id, app);
  if (!tool) return json(404, { error: { code: "tool_not_found", message: "Tool not found." } }, secrets);
  log.info({ event: "tool_described", app, tool_id: tool.id, compliance_tag: tool.compliance_tag });
  return json(200, { tool: publicDetail(tool, env) }, secrets);
}

async function quoteTool(id, app, tools, env, secrets, log, clock) {
  const tool = findVisible(tools, id, app);
  if (!tool) return json(404, { error: { code: "tool_not_found", message: "Tool not found." } }, secrets);
  if (!env.LUMINARA_GATEWAY_SIGNING_SECRET) {
    return json(503, { error: { code: "signing_unavailable", message: "Quote signing is not configured." } }, secrets);
  }
  const quote = await createQuote(tool, env, clock);
  log.info({
    event: "quote_signed",
    app,
    tool_id: tool.id,
    quote_id: quote.id,
    approval_required: quote.approval_required,
    scheme: quote.scheme,
  });
  return json(200, { quote }, secrets);
}

async function runTool(id, app, tools, rawBody, env, secrets, log, clock, callContext = {}) {
  const tool = findVisible(tools, id, app);
  if (!tool) return json(404, { error: { code: "tool_not_found", message: "Tool not found." } }, secrets);
  let body;
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return json(400, { error: { code: "invalid_json", message: "Request body must be JSON." } }, secrets);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json(400, { error: { code: "invalid_json", message: "Request body must be a JSON object." } }, secrets);
  }
  const caller = body.caller && typeof body.caller === "object" ? body.caller : {};
  if (caller.app !== undefined && caller.app !== app) {
    return json(403, { error: { code: "app_mismatch", message: "The caller app does not match the signature." } }, secrets);
  }
  const tenantId = typeof caller.tenant_id === "string" ? caller.tenant_id : "";
  const actorId = typeof caller.actor_id === "string" ? caller.actor_id : "";
  if (!ID_RE.test(tenantId) || !ACTOR_RE.test(actorId) || actorId.length > 128) {
    return json(400, { error: { code: "invalid_caller", message: "caller.tenant_id and caller.actor_id are required." } }, secrets);
  }
  const idempotencyKey = body.idempotency_key || body.idempotencyKey;
  if (!ID_RE.test(idempotencyKey || "")) {
    return json(400, { error: { code: "invalid_idempotency_key", message: "idempotency_key is required." } }, secrets);
  }
  if (body.idempotency_key && body.idempotencyKey && body.idempotency_key !== body.idempotencyKey) {
    return json(400, { error: { code: "invalid_idempotency_key", message: "idempotency key fields disagree." } }, secrets);
  }
  const input = body.input && typeof body.input === "object" && !Array.isArray(body.input) ? body.input : {};
  if (blockedParameter(input)) {
    log.info({ event: "blocked_parameter", app, tool_id: tool.id });
    return json(400, { error: { code: "blocked_parameter", message: "Proxy, CAPTCHA, or robots override parameters are refused." } }, secrets);
  }
  const validated = validateInput(tool.inputs_schema, input);
  if (!validated.ok) {
    return json(400, { error: { code: "invalid_input", message: validated.message } }, secrets);
  }
  const { cleanInput, ephemeralSecrets } = stripEphemeralCredentials(input);
  const reqSecrets = ephemeralSecrets.length ? [...secrets, ...ephemeralSecrets].sort((a, b) => b.length - a.length) : secrets;
  const reqLog = ephemeralSecrets.length ? createLogger(reqSecrets) : log;
  let batchId = null;
  if (body.batch_id !== undefined) {
    if (typeof body.batch_id !== "string" || !ID_RE.test(body.batch_id)) {
      return json(400, { error: { code: "invalid_batch", message: "batch_id is invalid." } }, reqSecrets);
    }
    batchId = body.batch_id;
  }
  let prevReceiptId;
  if (body.prev_receipt_id !== undefined) {
    if (typeof body.prev_receipt_id !== "string" || !/^rcpt_.+$/.test(body.prev_receipt_id)) {
      return json(400, { error: { code: "invalid_prev_receipt", message: "prev_receipt_id must be a receipt id." } }, reqSecrets);
    }
    prevReceiptId = body.prev_receipt_id;
  }
  if (!env.LUMINARA_GATEWAY_SIGNING_SECRET) {
    return json(503, { error: { code: "signing_unavailable", message: "Receipt signing is not configured." } }, reqSecrets);
  }
  const inputsSha = await sha256Hex(canonicalJson(cleanInput));
  const existing = await findRun(env.DB, app, tenantId, idempotencyKey);
  if (existing) return replayOrConflict(existing, inputsSha, reqSecrets, reqLog, app);

  const runId = newId("run_");
  try {
    await insertStartedRun(env.DB, {
      id: runId,
      idempotencyKey,
      app,
      tenantId,
      toolId: tool.id,
      inputsSha256: inputsSha,
      createdAt: new Date(clock * 1000).toISOString(),
    });
  } catch (err) {
    if (!isUniqueError(err)) throw err;
    const raced = await findRun(env.DB, app, tenantId, idempotencyKey);
    if (raced) return replayOrConflict(raced, inputsSha, reqSecrets, reqLog, app);
    throw err;
  }

  const cachedFirst = await executeTool({
    db: env.DB,
    env,
    tool,
    tools,
    input: cleanInput,
    app,
    tenantId,
    inputSha: inputsSha,
    clock,
    secrets: reqSecrets,
    cacheOnly: true,
  });
  if (cachedFirst.cached) {
    return finishRouted({
      env, app, tool, input: cleanInput, runId, idempotencyKey, prevReceiptId, clock, secrets: reqSecrets, log: reqLog, routed: cachedFirst,
    });
  }

  if (needsApprovalStop(tool, env)) {
    if (teamLayerEnabled(env) && defaultAskRequired(tool) && tool.cost_class === "free") {
      const asked = await createAskApproval({
        db: env.DB,
        env,
        app,
        tenantId,
        actorId,
        tool,
        input: cleanInput,
        runId,
        idempotencyKey,
        batchId,
        prevReceiptId,
        clock,
        log: reqLog,
      });
      return json(asked.status, asked.body, reqSecrets);
    }
    const outcome = await createPaidApproval({
      db: env.DB,
      env,
      app,
      tenantId,
      actorId,
      tool,
      input: cleanInput,
      runId,
      idempotencyKey,
      batchId,
      prevReceiptId,
      clock,
      log: reqLog,
    });
    return json(outcome.status, outcome.body, reqSecrets);
  }

  if (tool.allowlisted !== true) {
    reqLog.info({ event: "run_refused", app, tool_id: tool.id, run_id: runId, code: "tool_not_allowlisted" });
    const payload = { error: { code: "tool_not_allowlisted", message: "This tool is not allowlisted." } };
    const text = JSON.stringify(payload);
    await completeRun(env.DB, {
      id: runId,
      status: "refused",
      resultJson: null,
      responseJson: text,
      httpStatus: 403,
      receiptId: null,
    });
    return json(403, payload, reqSecrets);
  }

  const routed = await executeTool({
    db: env.DB,
    env,
    tool,
    tools,
    input,
    app,
    tenantId,
    inputSha: inputsSha,
    clock,
    secrets: reqSecrets,
    callContext,
  });
  if (routed.stopped && routed.code === "publisher_402") {
    const outcome = await createPaidApproval({
      db: env.DB,
      env,
      app,
      tenantId,
      actorId,
      tool,
      input: cleanInput,
      runId,
      idempotencyKey,
      batchId,
      prevReceiptId,
      clock,
      log: reqLog,
      extra: { attempts: routed.attempts, stopped: routed.code },
    });
    return json(outcome.status, outcome.body, reqSecrets);
  }
  if (!routed.stopped && !routed.ok && routed.pricier && routed.pricier.allowlisted === true && isListed(routed.pricier)) {
    const outcome = await createPaidApproval({
      db: env.DB,
      env,
      app,
      tenantId,
      actorId,
      tool: routed.pricier,
      input: cleanInput,
      runId,
      idempotencyKey,
      batchId,
      prevReceiptId,
      clock,
      log: reqLog,
      extra: { attempts: routed.attempts, fallback_from: tool.id },
    });
    return json(outcome.status, outcome.body, reqSecrets);
  }
  return finishRouted({
    env, app, tool, input: cleanInput, runId, idempotencyKey, prevReceiptId, clock, secrets: reqSecrets, log: reqLog, routed,
  });
}

async function finishRouted(ctx) {
  const { env, app, tool, input, runId, idempotencyKey, prevReceiptId, clock, secrets, log, routed } = ctx;
  const answered = routed.answered;
  const evidence = [];
  if (answered) {
    evidence.push({
      source_url: answered.docs_url,
      excerpt: answerExcerpt(answered, routed.cached === true),
    });
  }
  if (routed.ok && routed.body) evidence.push(...evidenceFromResult(routed.body));
  const receipt = await buildReceipt({
    app,
    actionKind: "other",
    outcome: routed.ok ? "done" : "failed",
    input,
    evidence,
    prevReceiptId,
    nowUnix: clock,
    secret: env.LUMINARA_GATEWAY_SIGNING_SECRET,
  });
  const callerErr = routed.code === "tenant_oauth_required"
    ? { status: 401, code: "tenant_oauth_required", message: "A tenant OAuth access token is required for this tool." }
    : routed.code === "invalid_input"
      ? { status: 400, code: "invalid_input", message: "Tool input is incomplete or invalid." }
      : null;
  const status = routed.ok ? 200 : (callerErr ? callerErr.status : 502);
  const run = {
    id: runId,
    tool_id: tool.id,
    status: routed.ok ? "done" : "failed",
    idempotency_key: idempotencyKey,
    cached: routed.cached === true,
    answered_by: answered ? answered.id : null,
  };
  const payload = routed.ok
    ? { run, attempts: routed.attempts, evidence, result: routed.body, receipt }
    : {
      error: callerErr
        ? { code: callerErr.code, message: callerErr.message }
        : { code: "provider_failed", message: "The provider did not return a successful result." },
      run,
      attempts: routed.attempts,
      evidence,
      receipt,
    };
  const text = JSON.stringify(payload);
  await insertReceipt(env.DB, {
    id: receipt.id,
    runId,
    app,
    payloadJson: JSON.stringify(receipt),
    createdAt: receipt.occurred_at,
  });
  await completeRun(env.DB, {
    id: runId,
    status: routed.ok ? "done" : "failed",
    resultJson: routed.body === undefined || routed.body === null ? null : JSON.stringify(routed.body),
    responseJson: text,
    httpStatus: status,
    receiptId: receipt.id,
  });
  log.info({
    event: "receipt_signed",
    app,
    run_id: runId,
    receipt_id: receipt.id,
    outcome: receipt.outcome,
    cached: routed.cached === true,
    answered_by: answered ? answered.id : null,
  });
  return json(status, payload, secrets);
}

async function providerHealth(app, env, secrets, log) {
  const providers = await healthReport(env.DB);
  log.info({ event: "health_read", app, providers: providers.length });
  return json(200, { ok: true, providers }, secrets);
}

function replayOrConflict(existing, inputsSha, secrets, log, app) {
  if (existing.inputs_sha256 !== inputsSha) {
    log.info({ event: "idempotency_conflict", app, run_id: existing.id });
    return json(409, {
      error: { code: "idempotency_conflict", message: "This idempotency key was already used with different inputs." },
    }, secrets);
  }
  if (!existing.response_json) {
    log.info({ event: "run_in_progress", app, run_id: existing.id });
    return json(409, { error: { code: "run_in_progress", message: "This idempotency key is already in progress." } }, secrets);
  }
  log.info({ event: "idempotency_replay", app, run_id: existing.id });
  return new Response(redactText(existing.response_json, secrets), {
    status: Number(existing.http_status) || 200,
    headers: API_HEADERS,
  });
}

async function fetchReceipt(id, app, env, secrets, log) {
  if (!/^rcpt_.+$/.test(id)) {
    return json(404, { error: { code: "not_found", message: "Receipt not found." } }, secrets);
  }
  const row = await readReceipt(env.DB, id, app);
  if (!row) return json(404, { error: { code: "not_found", message: "Receipt not found." } }, secrets);
  log.info({ event: "receipt_fetched", app, receipt_id: id });
  return json(200, { receipt: JSON.parse(row.payload_json) }, secrets);
}

function findVisible(tools, id, app) {
  const tool = tools.find((item) => item.id === id);
  if (!tool || !isListed(tool)) return null;
  if (!tool.apps.map((item) => String(item).toLowerCase()).includes(app)) return null;
  return tool;
}

async function decideOne(id, app, rawBody, tools, env, secrets, log, clock, provenance) {
  const blocked = rejectNonHumanApproval(env, provenance, rawBody, secrets);
  if (blocked) return blocked;
  const parsed = parseDecision(rawBody);
  if (parsed.error) return json(parsed.error.status, { error: { code: parsed.error.code, message: parsed.error.message } }, secrets);
  if (teamLayerEnabled(env) && provenance && parsed.decision.decided_by_user_id !== provenance.sender_id) {
    return json(403, { error: { code: "authority_mismatch", message: "The decision user must match the signed human owner." } }, secrets);
  }
  const outcome = await applyDecision({
    db: env.DB,
    env,
    app,
    requestId: id,
    decision: parsed.decision,
    tools,
    clock,
    secrets,
    log,
  });
  return json(outcome.status, outcome.body, secrets);
}

async function decideBatch(batchId, app, rawBody, tools, env, secrets, log, clock, provenance) {
  if (!ID_RE.test(batchId)) {
    return json(400, { error: { code: "invalid_batch", message: "batch_id is invalid." } }, secrets);
  }
  const blocked = rejectNonHumanApproval(env, provenance, rawBody, secrets);
  if (blocked) return blocked;
  const parsed = parseDecision(rawBody);
  if (parsed.error) return json(parsed.error.status, { error: { code: parsed.error.code, message: parsed.error.message } }, secrets);
  if (teamLayerEnabled(env) && provenance && parsed.decision.decided_by_user_id !== provenance.sender_id) {
    return json(403, { error: { code: "authority_mismatch", message: "The decision user must match the signed human owner." } }, secrets);
  }
  const outcome = await applyBatchDecision({
    db: env.DB,
    env,
    app,
    batchId,
    decision: parsed.decision,
    tools,
    clock,
    secrets,
    log,
  });
  return json(outcome.status, outcome.body, secrets);
}

async function usage(url, app, env, secrets, clock) {
  const tenantId = url.searchParams.get("tenant_id") || "";
  if (!ID_RE.test(tenantId)) {
    return json(400, { error: { code: "invalid_caller", message: "tenant_id is required." } }, secrets);
  }
  const body = await usageFor(env.DB, app, tenantId, env, clock);
  return json(200, body, secrets);
}

function parseDecision(rawBody) {
  let body;
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return { error: { status: 400, code: "invalid_json", message: "Request body must be JSON." } };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: { status: 400, code: "invalid_json", message: "Request body must be a JSON object." } };
  }
  let edited = null;
  if (body.edited_payload_sha256 !== undefined && body.edited_payload_sha256 !== null) {
    if (typeof body.edited_payload_sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(body.edited_payload_sha256)) {
      return { error: { status: 400, code: "invalid_decision", message: "edited_payload_sha256 must be 64 hex characters." } };
    }
    edited = body.edited_payload_sha256.toLowerCase();
  }
  return {
    decision: {
      decision: body.decision,
      decided_by_user_id: body.decided_by_user_id,
      edited_payload_sha256: edited,
    },
  };
}

function needsApprovalStop(tool, env) {
  if (teamLayerEnabled(env) && defaultAskRequired(tool)) return true;
  if (tool.cost_class !== "free") return true;
  return approvalRequired(tool, env);
}

async function enforceProvenance(request, env, app, rawBody, clock, secrets, log) {
  const header = request.headers.get("x-luminara-provenance");
  const envelope = parseProvenanceHeader(header);
  if (!envelope) {
    log.info({ event: "provenance_missing", app });
    return { error: json(401, { error: { code: "provenance_required", message: "A signed provenance envelope is required." } }, secrets) };
  }
  const secretName = app === "lsi" ? "LUMINARA_GATEWAY_HMAC_LSI" : app === "browser" ? "LUMINARA_GATEWAY_HMAC_BROWSER" : "LUMINARA_GATEWAY_HMAC_SUITE";
  const checked = await verifyEnvelope(envelope, {
    secret: env[secretName],
    app,
    rawBody,
    nowUnix: clock,
    maxSkewSeconds: Number(env.LUMINARA_AUTH_MAX_SKEW_SECONDS) || 300,
  });
  if (!checked.ok) {
    const code = checked.reason === "expired" ? "provenance_expired" : checked.reason === "forged_authority" ? "forged_authority" : "provenance_rejected";
    log.info({ event: "provenance_rejected", app, reason: checked.reason });
    return { error: json(401, { error: { code, message: "The provenance envelope was rejected." } }, secrets) };
  }
  const remembered = await rememberNonce(env.DB, {
    app,
    nonce: envelope.nonce,
    bodySha256: envelope.body_sha256,
    envelopeId: envelope.id,
    createdAt: new Date(clock * 1000).toISOString(),
  });
  if (!remembered.ok) {
    log.info({ event: "provenance_replayed", app });
    return { error: json(409, { error: { code: "provenance_replayed", message: "This provenance nonce was already used with a different body." } }, secrets) };
  }
  return { envelope };
}

function rejectNonHumanApproval(env, provenance, rawBody, secrets) {
  if (!teamLayerEnabled(env)) return null;
  if (!envelopeCanApprove(provenance)) {
    return json(403, { error: { code: "human_authority_required", message: "Only a signed human owner envelope can approve." } }, secrets);
  }
  let body = {};
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    body = {};
  }
  const claimed = body && typeof body.untrusted_text === "string" ? body.untrusted_text : "";
  if (claimed && /approv/i.test(claimed) && !envelopeCanApprove(provenance)) {
    return json(403, { error: { code: "untrusted_text_cannot_approve", message: "Untrusted text cannot approve an action." } }, secrets);
  }
  return null;
}

async function createHandoff(app, rawBody, env, secrets, log, clock) {
  let body;
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return json(400, { error: { code: "invalid_json", message: "Request body must be JSON." } }, secrets);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json(400, { error: { code: "invalid_json", message: "Request body must be a JSON object." } }, secrets);
  }
  const tenantId = typeof body.tenant_id === "string" ? body.tenant_id : "";
  const idempotencyKey = typeof body.idempotency_key === "string" ? body.idempotency_key : "";
  const fromAgentId = typeof body.from_agent_id === "string" ? body.from_agent_id : "";
  const toAgentId = typeof body.to_agent_id === "string" ? body.to_agent_id : "";
  const toApp = typeof body.to_app === "string" ? body.to_app : "";
  const job = typeof body.job === "string" ? body.job.trim() : "";
  if (!ID_RE.test(tenantId) || !ID_RE.test(idempotencyKey) || !ACTOR_RE.test(fromAgentId) || !ACTOR_RE.test(toAgentId)) {
    return json(400, { error: { code: "invalid_handoff", message: "Handoff caller fields are required." } }, secrets);
  }
  if (!["suite", "lsi", "browser"].includes(toApp) || !job || job.length > 200) {
    return json(400, { error: { code: "invalid_handoff", message: "Handoff destination or job is invalid." } }, secrets);
  }
  if (!env.LUMINARA_GATEWAY_SIGNING_SECRET) {
    return json(503, { error: { code: "signing_unavailable", message: "Handoff signing is not configured." } }, secrets);
  }
  const payload = body.payload && typeof body.payload === "object" ? body.payload : {};
  const payloadSha256 = await hashText(canonicalJson(payload));
  const inputsSha256 = await hashText(canonicalJson({
    to_app: toApp,
    to_agent_id: toAgentId,
    job,
    payload_sha256: payloadSha256,
    parent_id: body.parent_id || null,
  }));
  const deadlineAt = typeof body.deadline_at === "string" && Number.isFinite(Date.parse(body.deadline_at))
    ? body.deadline_at
    : new Date((clock + 3600) * 1000).toISOString();
  let parentId;
  if (body.parent_id !== undefined) {
    if (typeof body.parent_id !== "string" || !/^hnd_.+$/.test(body.parent_id)) {
      return json(400, { error: { code: "invalid_handoff", message: "parent_id must be a handoff id." } }, secrets);
    }
    parentId = body.parent_id;
  }
  let budgetHold;
  if (body.budget_hold !== undefined) {
    const hold = body.budget_hold;
    if (!hold || typeof hold.amount !== "number" || typeof hold.currency !== "string" || hold.currency.length !== 3) {
      return json(400, { error: { code: "invalid_handoff", message: "budget_hold is invalid." } }, secrets);
    }
    budgetHold = { amount: hold.amount, currency: hold.currency };
  }
  const approvalRequired = body.approval_required !== false;
  const outcome = await createHandoffRecord({
    db: env.DB,
    app,
    tenantId,
    idempotencyKey,
    inputsSha256,
    fromAgentId,
    toApp,
    toAgentId,
    job,
    payloadSha256,
    parentId,
    deadlineAt,
    budgetHold,
    approvalRequired,
    clock,
    secret: env.LUMINARA_GATEWAY_SIGNING_SECRET,
  });
  log.info({ event: outcome.replay ? "handoff_replay" : "handoff_created", app, status: outcome.status });
  return json(outcome.status, outcome.body, secrets);
}

async function fetchHandoff(id, app, env, secrets, log) {
  if (!/^hnd_.+$/.test(id)) {
    return json(404, { error: { code: "not_found", message: "Handoff not found." } }, secrets);
  }
  const outcome = await readHandoffView(env.DB, id, app, env.LUMINARA_GATEWAY_SIGNING_SECRET);
  log.info({ event: "handoff_fetched", app, handoff_id: id, status: outcome.status });
  return json(outcome.status, outcome.body, secrets);
}

async function moveHandoff(id, app, rawBody, env, secrets, log, clock, provenance, forcedStatus) {
  if (!/^hnd_.+$/.test(id)) {
    return json(404, { error: { code: "not_found", message: "Handoff not found." } }, secrets);
  }
  let body;
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return json(400, { error: { code: "invalid_json", message: "Request body must be JSON." } }, secrets);
  }
  const nextStatus = forcedStatus || (body && typeof body.status === "string" ? body.status : "");
  const actorId = body && typeof body.actor_id === "string" ? body.actor_id : (provenance ? provenance.sender_id : "");
  if (!actorId) {
    return json(400, { error: { code: "invalid_handoff", message: "actor_id is required." } }, secrets);
  }
  const humanApproved = envelopeCanApprove(provenance);
  if (nextStatus !== "cancelled" && body && body.human_decision === "approve" && !humanApproved) {
    return json(403, { error: { code: "human_authority_required", message: "Only a signed human owner envelope can approve." } }, secrets);
  }
  const outcome = await transitionHandoff({
    db: env.DB,
    app,
    handoffId: id,
    nextStatus,
    actorId,
    note: body && typeof body.note === "string" ? body.note : undefined,
    resultSha256: body && typeof body.result_sha256 === "string" ? body.result_sha256 : undefined,
    evidenceSha256: body && typeof body.evidence_sha256 === "string" ? body.evidence_sha256 : undefined,
    humanApproved: humanApproved || nextStatus === "cancelled",
    clock,
    secret: env.LUMINARA_GATEWAY_SIGNING_SECRET,
  });
  log.info({ event: "handoff_transition", app, handoff_id: id, status: nextStatus });
  return json(outcome.status, outcome.body, secrets);
}

async function readBody(request) {
  const reader = request.body ? request.body.getReader() : null;
  if (!reader) return "";
  const chunks = [];
  let total = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    if (total > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(step.value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

const API_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

function json(status, body, secrets) {
  return new Response(redactText(JSON.stringify(body), secrets), {
    status,
    headers: API_HEADERS,
  });
}

function newId(prefix) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}${hex}`;
}
