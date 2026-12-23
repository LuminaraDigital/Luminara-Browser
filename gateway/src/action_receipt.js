import { canonicalJson } from "./canonical.js";
import { sha256Hex, signPayload, verifyPayload } from "./sign.js";

const APPS = new Set(["suite", "lsi", "browser"]);
const VERDICTS = new Set(["verified", "mismatch", "unknown"]);
const GENESIS = "0".repeat(64);
const FIELDS = [
  "version", "receipt_id", "proposal_id", "lease_id", "epoch", "job_id",
  "approval_receipt_id", "before_hash", "after_hash", "verifier", "verdict",
  "cost", "quote_id", "routing_receipt_id", "prev_receipt_sha256", "receipt_sha256",
  "occurred_at", "signature",
];

export const ACTION_RECEIPT_VERSION = "1.0.0";
export const RECEIPT_GENESIS = GENESIS;

export function actionReceiptShapeOk(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
  if (Object.keys(receipt).some((key) => !FIELDS.includes(key))) return false;
  if (receipt.version !== ACTION_RECEIPT_VERSION) return false;
  if (!/^arc_.+$/.test(receipt.receipt_id || "")) return false;
  if (!/^prp_.+$/.test(receipt.proposal_id || "")) return false;
  if (!/^lea_.+$/.test(receipt.lease_id || "")) return false;
  if (!Number.isInteger(receipt.epoch) || receipt.epoch < 1) return false;
  if (!/^job_.+$/.test(receipt.job_id || "")) return false;
  if (receipt.approval_receipt_id !== undefined && !/^apr_.+$/.test(receipt.approval_receipt_id)) return false;
  if (!/^[0-9a-f]{64}$/.test(receipt.before_hash || "")) return false;
  if (!/^[0-9a-f]{64}$/.test(receipt.after_hash || "")) return false;
  if (!verifierOk(receipt.verifier)) return false;
  if (!VERDICTS.has(receipt.verdict)) return false;
  if (receipt.cost !== undefined && !costOk(receipt.cost)) return false;
  if (receipt.quote_id !== undefined && (typeof receipt.quote_id !== "string" || !receipt.quote_id)) return false;
  if (receipt.routing_receipt_id !== undefined && (typeof receipt.routing_receipt_id !== "string" || !receipt.routing_receipt_id)) return false;
  if (!/^[0-9a-f]{64}$/.test(receipt.prev_receipt_sha256 || "")) return false;
  if (!/^[0-9a-f]{64}$/.test(receipt.receipt_sha256 || "")) return false;
  if (!Number.isFinite(Date.parse(receipt.occurred_at || ""))) return false;
  if (!/^t=[0-9]+,v1=[0-9a-fA-F]{64}$/.test(receipt.signature || "")) return false;
  return true;
}

function verifierOk(verifier) {
  if (!verifier || typeof verifier !== "object" || Array.isArray(verifier)) return false;
  if (Object.keys(verifier).some((key) => !["app", "checker_id"].includes(key))) return false;
  if (!APPS.has(verifier.app)) return false;
  return typeof verifier.checker_id === "string" && verifier.checker_id.length >= 1 && verifier.checker_id.length <= 200;
}

function costOk(cost) {
  if (!cost || typeof cost !== "object" || Array.isArray(cost)) return false;
  if (Object.keys(cost).some((key) => !["amount", "currency"].includes(key))) return false;
  if (typeof cost.amount !== "number" || !Number.isFinite(cost.amount)) return false;
  return typeof cost.currency === "string" && cost.currency.length === 3;
}

export async function hashReceiptBody(receipt) {
  const body = { ...receipt };
  delete body.signature;
  delete body.receipt_sha256;
  return sha256Hex(canonicalJson(body));
}

export async function buildActionReceipt(fields, secret, nowUnix) {
  const unsigned = {
    version: ACTION_RECEIPT_VERSION,
    receipt_id: fields.receipt_id || newId("arc_"),
    proposal_id: fields.proposal_id,
    lease_id: fields.lease_id,
    epoch: fields.epoch,
    job_id: fields.job_id,
    before_hash: fields.before_hash,
    after_hash: fields.after_hash,
    verifier: fields.verifier,
    verdict: fields.verdict,
    prev_receipt_sha256: fields.prev_receipt_sha256 || GENESIS,
    occurred_at: new Date(nowUnix * 1000).toISOString(),
  };
  if (fields.approval_receipt_id) unsigned.approval_receipt_id = fields.approval_receipt_id;
  if (fields.cost) unsigned.cost = fields.cost;
  if (fields.quote_id) unsigned.quote_id = fields.quote_id;
  if (fields.routing_receipt_id) unsigned.routing_receipt_id = fields.routing_receipt_id;
  const receiptSha = await hashReceiptBody(unsigned);
  const withHash = { ...unsigned, receipt_sha256: receiptSha };
  const signature = await signPayload(secret, withHash, nowUnix);
  return { ...withHash, signature };
}

export async function verifyActionReceipt(receipt, secret) {
  if (!actionReceiptShapeOk(receipt)) return { ok: false, reason: "malformed" };
  const expected = await hashReceiptBody(receipt);
  if (expected !== receipt.receipt_sha256) return { ok: false, reason: "tampered_chain" };
  const checked = await verifyPayload(secret, receipt);
  if (!checked.ok) return { ok: false, reason: "forged" };
  return { ok: true };
}

export async function verifyActionReceiptChain(receipts, secret) {
  if (!Array.isArray(receipts)) return { ok: false, reason: "malformed" };
  let prev = GENESIS;
  for (const receipt of receipts) {
    const checked = await verifyActionReceipt(receipt, secret);
    if (!checked.ok) return checked;
    if (receipt.prev_receipt_sha256 !== prev) return { ok: false, reason: "tampered_chain" };
    prev = receipt.receipt_sha256;
  }
  return { ok: true, tip: prev };
}

function newId(prefix) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return prefix + [...bytes].map((item) => item.toString(16).padStart(2, "0")).join("");
}
