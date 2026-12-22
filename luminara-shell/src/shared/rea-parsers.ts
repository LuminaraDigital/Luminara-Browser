import type { ReaRunContent, ReaRunDelivery, ReaRunSummary } from "./rea";

type Rec = Record<string, unknown>;
const asRec = (v: unknown): Rec | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export interface UnwrappedReaEnvelope {
  root: Rec;
  delivery?: ReaRunDelivery;
  evidence?: Rec;
  result?: Rec;
  norm?: Rec;
}

/** Unwrap both REA 6.x payloads and REA 7.x `{ summary, delivery }` agent-budget envelopes. */
export function unwrapReaEnvelope(parsed: Rec): UnwrappedReaEnvelope {
  const rawDelivery = asRec(parsed.delivery);
  const summaryRec = asRec(parsed.summary);
  let delivery: ReaRunDelivery | undefined;
  let root = parsed;
  if (rawDelivery && summaryRec && str(rawDelivery.kind)) {
    const nextRec = asRec(rawDelivery.next);
    const nextOp = str(nextRec?.operation);
    const nextArgs = asRec(nextRec?.arguments);
    delivery = {
      kind: str(rawDelivery.kind)!,
      evidenceId: str(rawDelivery.evidence_id),
      budgetBytes: num(rawDelivery.budget_bytes),
      completeBytes: num(rawDelivery.complete_bytes),
      estimatedTokens: num(rawDelivery.estimated_complete_tokens),
      retained: str(rawDelivery.retained),
      next: nextOp && nextArgs ? { operation: nextOp, arguments: nextArgs } : undefined
    };
    root = summaryRec;
  }
  const result = asRec(root.result) ?? root;
  const evidence = asRec(root.evidence) ?? (str(root.evidence_id) ? root : undefined);
  const norm = asRec(evidence?.normalized_result) ?? asRec(root.normalized_result) ?? asRec(result.normalized_result);
  return { root, delivery, evidence, result, norm };
}

const EVIDENCE_URI_PREFIX = "rea://evidence/";
const EVIDENCE_URI_RE = /^rea:\/\/evidence\/(?:[A-Za-z0-9._:-]|%[0-9A-Fa-f]{2})+$/;

/** Validate a single-segment `rea://evidence/<id>` URI with no traversal, query/fragment, or control chars. */
export function isSafeEvidenceUri(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 512 || !EVIDENCE_URI_RE.test(uri)) return false;
  let decoded: string;
  try { decoded = decodeURIComponent(uri.slice(EVIDENCE_URI_PREFIX.length)); } catch { return false; }
  if (!decoded || decoded === "." || decoded === "..") return false;
  return !/[/\\\x00-\x1f\x7f]/.test(decoded);
}

export function findResourceLinkUri(content: ReaRunContent[] | undefined): string | undefined {
  if (!content) return undefined;
  for (const item of content) {
    if (item.type === "resource_link" && isSafeEvidenceUri(item.uri)) {
      return item.uri;
    }
  }
  return undefined;
}

export function extractReaSummary(rawText: string, content?: ReaRunContent[]): ReaRunSummary | undefined {
  const resourceUri = findResourceLinkUri(content);
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{")) return resourceUri ? { limitationCount: 0, unknownCount: 0, resourceUri } : undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { return resourceUri ? { limitationCount: 0, unknownCount: 0, resourceUri } : undefined; }
  const rec = asRec(parsed);
  if (!rec) return undefined;
  const { root, delivery, evidence, result, norm } = unwrapReaEnvelope(rec);
  const params = asRec(root.parameters) ?? asRec(evidence?.parameters);
  const evidenceId = str(root.evidence_id) ?? str(result?.evidence_id) ?? str(evidence?.evidence_id) ?? str(evidence?.id) ?? delivery?.evidenceId;
  const parentEvidenceId = str(norm?.parent_evidence_id) ?? str(params?.parent_evidence_id) ?? str(root.parent_evidence_id) ?? str(result?.parent_evidence_id) ?? delivery?.evidenceId;
  const operation = str(root.operation) ?? str(evidence?.operation) ?? str(norm?.operation);
  const headline = str(result?.summary) ?? str(rec.summary) ?? str(result?.message) ?? str(root.message);
  const countArr = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  const limitationCount = countArr(root.limitations) || countArr(result?.limitations) || countArr(evidence?.limitations);
  const unknownCount = countArr(root.unknowns) || countArr(result?.unknowns) || countArr(norm?.unknowns);
  const cov = asRec(norm?.coverage) ?? asRec(result?.coverage) ?? asRec(root.coverage);
  const nextOffset = num(cov?.next_offset) ?? num(norm?.next_offset) ?? num(result?.next_offset);
  if (!evidenceId && !parentEvidenceId && !operation && !headline && !limitationCount && !unknownCount && !delivery && !resourceUri) {
    return undefined;
  }
  return {
    evidenceId, parentEvidenceId, operation, headline: headline?.slice(0, 220),
    limitationCount, unknownCount, delivery, nextOffset, resourceUri
  };
}

export function findNestedArray(roots: Rec[], keys: string[]): unknown[] {
  for (const r of roots) {
    for (const k of keys) {
      const val = r[k];
      if (Array.isArray(val) && val.length > 0) return val;
      const nested = asRec(val);
      if (nested) {
        for (const nk of ["items", "records", "entries", "requests", "scripts", "modules", "list", "rows", "matches"]) {
          if (Array.isArray(nested[nk]) && (nested[nk] as unknown[]).length > 0) return nested[nk] as unknown[];
        }
      }
    }
  }
  return [];
}

export interface ParsedReaDiff {
  status?: string;
  counts?: { unchanged: number; added: number; removed: number; changed: number; unknown?: number; contradiction?: number };
  added: string[];
  removed: string[];
  changed: string[];
  total: number;
}

function formatDiffEntry(item: unknown): string {
  if (typeof item === "string") return item;
  const r = asRec(item);
  if (!r) return (JSON.stringify(item) ?? String(item)).slice(0, 220);
  const loc = str(r.logical_path) ?? str(r.path) ?? str(r.url) ?? str(r.name) ?? str(r.key) ?? str(r.id);
  const dims = Array.isArray(r.dimensions) ? r.dimensions.filter((d): d is string => typeof d === "string") : [];
  if (loc) return dims.length > 0 ? `${loc} [${dims.join(", ")}]` : loc;
  return JSON.stringify(item).slice(0, 260);
}

/** Parse both REA 7.x `compare_artifacts` (`changes[].classification`) and separate `added`/`removed`/`changed` arrays. */
export function parseReaDiff(roots: Rec[]): ParsedReaDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  let status: string | undefined;
  let counts: ParsedReaDiff["counts"];
  for (const r of roots) {
    if (!status && typeof r.status === "string" && ["changed", "unchanged", "truncated", "unknown"].includes(r.status)) {
      status = r.status;
    }
    const s = asRec(r.summary);
    if (!counts && s && (typeof s.added === "number" || typeof s.changed === "number" || typeof s.removed === "number")) {
      counts = {
        unchanged: num(s.unchanged) ?? 0,
        added: num(s.added) ?? 0,
        removed: num(s.removed) ?? 0,
        changed: num(s.changed) ?? 0,
        unknown: num(s.unknown),
        contradiction: num(s.contradiction)
      };
    }
  }
  const unified = findNestedArray(roots, ["changes", "differences", "deltas"]);
  if (unified.length > 0 && unified.some((u) => typeof asRec(u)?.classification === "string")) {
    for (const item of unified) {
      const cls = str(asRec(item)?.classification);
      const label = formatDiffEntry(item);
      if (cls === "added") added.push(label);
      else if (cls === "removed") removed.push(label);
      else changed.push(cls && cls !== "changed" ? `${cls}: ${label}` : label);
    }
  } else {
    for (const item of findNestedArray(roots, ["added", "added_members", "added_requests", "added_scripts"])) added.push(formatDiffEntry(item));
    for (const item of findNestedArray(roots, ["removed", "removed_members", "removed_requests", "removed_scripts"])) removed.push(formatDiffEntry(item));
    for (const item of [...findNestedArray(roots, ["changed", "modified"]), ...unified]) changed.push(formatDiffEntry(item));
  }
  return { status, counts, added, removed, changed, total: added.length + removed.length + changed.length };
}

export interface ParsedLedgerRecord {
  id: string;
  operation: string;
  subject: string;
  confidence?: string;
  retention?: string;
  limitationCount: number;
}

export interface ParsedLedgerSummary {
  total: number;
  matching: number;
  links: number;
  unknownRevisions: number;
  nextOffset: number | null;
  records: ParsedLedgerRecord[];
}

export function parseLedgerSummary(rawText: string): ParsedLedgerSummary {
  let parsed: Rec | undefined;
  try { parsed = asRec(JSON.parse(rawText)); } catch { parsed = undefined; }
  const res = parsed ? unwrapReaEnvelope(parsed).result : undefined;
  const recs = Array.isArray(res?.records) ? res.records : [];
  const page = asRec(res?.page);
  const records: ParsedLedgerRecord[] = [];
  for (const item of recs) {
    const r = asRec(item);
    const id = str(r?.evidence_id) ?? str(r?.id);
    if (!r || !id) continue;
    const subj = asRec(r.subject);
    const ident = asRec(subj?.identity);
    const subject = str(subj?.name) ?? str(ident?.kind) ?? str(asRec(r.provider)?.id) ?? "-";
    records.push({
      id,
      operation: str(r.operation) ?? "-",
      subject,
      confidence: str(r.confidence),
      retention: str(r.retention),
      limitationCount: num(r.limitation_count) ?? 0
    });
  }
  return {
    total: num(res?.total_retained_records) ?? records.length,
    matching: num(res?.matching_records) ?? records.length,
    links: num(res?.direct_links) ?? 0,
    unknownRevisions: num(res?.unknown_revisions) ?? 0,
    nextOffset: typeof page?.next_offset === "number" ? page.next_offset : null,
    records
  };
}

export interface ParsedUnknownItem {
  id: string;
  revision?: number;
  question: string;
  status: string;
  severity?: string;
  domain?: string;
  probes: Array<{ operation: string; rationale?: string }>;
}

export function parseUnknownsList(rawText: string): { items: ParsedUnknownItem[]; total: number; nextOffset: number | null } {
  let parsed: Rec | undefined;
  try { parsed = asRec(JSON.parse(rawText)); } catch { parsed = undefined; }
  const res = parsed ? unwrapReaEnvelope(parsed).result : undefined;
  const rawItems = Array.isArray(res?.items) ? res.items : [];
  const items: ParsedUnknownItem[] = [];
  for (const item of rawItems) {
    const r = asRec(item);
    if (!r) continue;
    const probes = Array.isArray(r.recommended_probes)
      ? r.recommended_probes
          .map((p) => asRec(p))
          .filter((p): p is Rec => Boolean(p && str(p.operation)))
          .map((p) => ({ operation: str(p.operation)!, rationale: str(p.rationale) }))
      : [];
    items.push({
      id: str(r.unknown_id) ?? str(r.id) ?? "",
      revision: num(r.revision),
      question: str(r.question) ?? str(r.summary) ?? str(r.title) ?? str(r.description) ?? "-",
      status: str(r.status) ?? "open",
      severity: str(r.severity),
      domain: str(r.domain),
      probes
    });
  }
  return {
    items,
    total: num(res?.total) ?? items.length,
    nextOffset: typeof res?.next_offset === "number" ? res.next_offset : null
  };
}
