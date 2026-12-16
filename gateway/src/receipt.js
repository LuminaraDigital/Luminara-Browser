import { canonicalJson } from "./canonical.js";
import { sha256Hex, signPayload, verifyPayload } from "./sign.js";

const APPS = new Set(["suite", "lsi", "browser"]);
const ACTIONS = new Set(["send", "delete", "publish", "spend", "handoff", "other"]);
const OUTCOMES = new Set(["done", "failed", "skipped", "quiet"]);

export async function buildReceipt({ app, actionKind, outcome, input, evidence, prevReceiptId, requestId, nowUnix, secret }) {
  const unsigned = {
    id: newId("rcpt_"),
    request_id: requestId || newId("apr_"),
    app,
    action_kind: actionKind,
    outcome,
    occurred_at: new Date(nowUnix * 1000).toISOString(),
    inputs_sha256: await sha256Hex(canonicalJson(input ?? {})),
    evidence_sha256: await sha256Hex(canonicalJson(evidence ?? [])),
  };
  if (prevReceiptId) unsigned.prev_receipt_id = prevReceiptId;
  const signature = await signPayload(secret, unsigned, nowUnix);
  const receipt = { ...unsigned, signature };
  const verified = await verifyReceipt(receipt, secret);
  if (!verified.ok || !receiptShapeOk(receipt)) {
    throw new Error("receipt failed self check");
  }
  return receipt;
}

export async function verifyReceipt(receipt, secret) {
  if (!receiptShapeOk(receipt)) return { ok: false, reason: "malformed" };
  return verifyPayload(secret, receipt);
}

export function receiptShapeOk(receipt) {
  if (!receipt || typeof receipt !== "object") return false;
  if (!/^rcpt_.+$/.test(receipt.id || "")) return false;
  if (!/^apr_.+$/.test(receipt.request_id || "")) return false;
  if (!APPS.has(receipt.app)) return false;
  if (!ACTIONS.has(receipt.action_kind)) return false;
  if (!OUTCOMES.has(receipt.outcome)) return false;
  if (typeof receipt.occurred_at !== "string" || !Number.isFinite(Date.parse(receipt.occurred_at))) return false;
  if (!/^[0-9a-f]{64}$/.test(receipt.inputs_sha256 || "")) return false;
  if (!/^[0-9a-f]{64}$/.test(receipt.evidence_sha256 || "")) return false;
  if (receipt.prev_receipt_id !== undefined && !/^rcpt_.+$/.test(receipt.prev_receipt_id)) return false;
  if (!/^t=[0-9]+,v1=[0-9a-fA-F]{64}$/.test(receipt.signature || "")) return false;
  const extra = Object.keys(receipt).filter((key) => ![
    "id", "request_id", "app", "action_kind", "outcome", "occurred_at",
    "inputs_sha256", "evidence_sha256", "prev_receipt_id", "signature",
  ].includes(key));
  return extra.length === 0;
}

export function evidenceFromResult(result) {
  const rows = result && Array.isArray(result.results) ? result.results : [];
  const evidence = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const source = String(row.url || row.source_url || "");
    if (!/^https?:\/\//i.test(source)) continue;
    const excerpt = String(row.text || row.excerpt || row.title || "").slice(0, 500);
    evidence.push({ source_url: source, excerpt });
  }
  return evidence;
}

function newId(prefix) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}${hex}`;
}
