import crypto from "node:crypto";
import {
  MAX_REA_AUDIT,
  REA_AUDIT_SCHEMA,
  type ReaAuditEntry,
  type ReaProviderBinding,
  type ReaProviderCandidate,
  type ReaRunRecord,
  type ReaToolAvailability
} from "../shared/rea";
import type { SpaceFiles } from "./space-files";

const DAY_MS = 24 * 60 * 60 * 1000;
const EFFECTS_OMITTED_FIELD = "tool_availability.groups.effects";

export const TAB_EXCLUSIVE_TOOLS = new Set([
  "inspect_web_page",
  "analyze_web_bundle",
  "observe_web_session",
  "observe_web_execution",
  "capture_browser_scenario"
]);

export function isTabExclusiveTool(toolName: string): boolean {
  return TAB_EXCLUSIVE_TOOLS.has(toolName);
}

export function pruneExpiredRuns(runs: ReaRunRecord[], retentionDays: 0 | 7 | 30, now = Date.now()): ReaRunRecord[] {
  if (retentionDays === 0) return runs.filter((r) => r.status === "running");
  const cutoff = now - retentionDays * DAY_MS;
  return runs.filter((r) => r.status === "running" || r.startedAt >= cutoff);
}

export interface ParsedBinarySession {
  availability: Record<string, ReaToolAvailability>;
  effectsComplete: boolean;
  activeBinaryOpen: boolean;
  activeBinaryName?: string;
  providers: ReaProviderCandidate[];
  binding: ReaProviderBinding | null;
  catalogDigest: string | null;
}

type Rec = Record<string, unknown>;
const asRec = (v: unknown): Rec | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const strArr = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((e): e is string => typeof e === "string") : undefined);

function parseProviders(raw: unknown): ReaProviderCandidate[] {
  if (!Array.isArray(raw)) return [];
  const out: ReaProviderCandidate[] = [];
  for (const item of raw) {
    const rec = asRec(item);
    if (!rec) continue;
    const id = str(rec.id) ?? str(rec.provider_id);
    if (!id) continue;
    const av = asRec(rec.availability);
    const ts = asRec(rec.target_support);
    out.push({
      id,
      selected: rec.selected === true,
      status: str(av?.status) ?? "unknown",
      code: str(av?.code),
      version: str(av?.version) ?? str(rec.version),
      reason: str(av?.reason)?.slice(0, 280),
      remediation: str(av?.remediation)?.slice(0, 320),
      targetSupport: str(ts?.status)
    });
  }
  return out;
}

function parseBinding(raw: unknown): ReaProviderBinding | null {
  const rec = asRec(raw);
  if (!rec) return null;
  const providerId = str(rec.provider_id) ?? str(rec.id);
  if (!providerId) return null;
  return {
    providerId,
    version: str(rec.version),
    selectionSource: str(rec.selection_source)
  };
}

export function parseBinarySessionAvailability(rawText: string): ParsedBinarySession {
  const empty: ParsedBinarySession = {
    availability: {}, effectsComplete: false, activeBinaryOpen: false,
    providers: [], binding: null, catalogDigest: null
  };
  let parsed: unknown;
  try { parsed = JSON.parse(rawText); } catch { return empty; }
  const top = asRec(parsed);
  if (!top) return empty;
  const res = asRec(top.result) ?? top;
  const omitted = strArr(res.omitted_fields) ?? [];
  const effectsComplete = !omitted.includes(EFFECTS_OMITTED_FIELD) && res.detail !== "summary";

  const ta = asRec(res.tool_availability);
  const groups = ta && Array.isArray(ta.groups) ? ta.groups : [];
  const availability: Record<string, ReaToolAvailability> = {};
  for (const g of groups) {
    const rec = asRec(g);
    if (!rec || !Array.isArray(rec.names)) continue;
    const info: ReaToolAvailability = {
      available: rec.available === true,
      reason: str(rec.reason),
      remediation: str(rec.remediation),
      effects: strArr(rec.effects),
      surface: str(rec.surface),
      annotations: strArr(rec.annotations),
      alternatives: strArr(rec.alternatives)
    };
    for (const name of rec.names) {
      if (typeof name === "string" && name && name !== "__proto__" && name !== "constructor" && name !== "prototype") {
        availability[name] = info;
      }
    }
  }
  const open = res.open === true || (res.open !== null && typeof res.open === "object");
  let activeBinaryName: string | undefined;
  const openRec = asRec(res.open);
  if (openRec) {
    activeBinaryName = str(openRec.name) ?? str(openRec.path)?.split(/[\\/]/).pop();
  }
  const serverId = asRec(res.server_identity);
  const catalog = asRec(serverId?.catalog);
  const digests = asRec(catalog?.digests);
  const catalogDigest = str(digests?.combined_sha256) ?? null;

  return {
    availability,
    effectsComplete: Object.keys(availability).length > 0 ? effectsComplete : false,
    activeBinaryOpen: open,
    activeBinaryName,
    providers: parseProviders(res.analysis_provider_candidates),
    binding: parseBinding(res.analysis_provider_binding),
    catalogDigest
  };
}

export function readAuditLog(files: SpaceFiles, spaceId: string): ReaAuditEntry[] {
  try {
    const raw = files.read(spaceId, "rea-audit");
    if (!raw) return [];
    const doc = JSON.parse(raw) as Record<string, unknown>;
    if (doc.schema !== REA_AUDIT_SCHEMA || doc.spaceId !== spaceId || !Array.isArray(doc.entries)) return [];
    return doc.entries
      .filter((e): e is ReaAuditEntry => Boolean(e) && typeof e === "object" && typeof (e as ReaAuditEntry).id === "string")
      .slice(0, MAX_REA_AUDIT);
  } catch { return []; }
}

export function appendAuditEntry(
  files: SpaceFiles,
  spaceId: string,
  entry: Omit<ReaAuditEntry, "id" | "timestamp" | "spaceId">
): number {
  const next: ReaAuditEntry = {
    id: `aud_${crypto.randomUUID().slice(0, 10)}`,
    timestamp: Date.now(),
    spaceId,
    ...entry
  };
  const existing = readAuditLog(files, spaceId);
  const merged = [next, ...existing].slice(0, MAX_REA_AUDIT);
  try {
    files.write(spaceId, "rea-audit", JSON.stringify({ schema: REA_AUDIT_SCHEMA, spaceId, entries: merged }));
  } catch { /* keep non-fatal if secure storage is locked */ }
  return merged.length;
}

export function clearAuditLog(files: SpaceFiles, spaceId: string): void {
  try { files.write(spaceId, "rea-audit", null); } catch { /* ignore */ }
}

const UNTRUSTED_FILE_TOOLS = new Set([
  "open_binary", "inspect_android_package", "inspect_firmware_regions", "extract_firmware",
  "audit_release_exposure", "inspect_desktop_application", "inspect_model_artifact", "inspect_yara_matches"
]);

export function buildApprovalDetails(
  toolName: string,
  reasons: string[],
  argsPreview: string,
  origin?: string
): { title: string; why: string; diffPreview: string } {
  const tags = reasons.join(", ");
  const targetLabel = origin ? ` on ${origin}` : "";
  const extraHint = UNTRUSTED_FILE_TOOLS.has(toolName)
    ? " Tip: for untrusted files, inspect inside the disposable Machine VM first."
    : toolName === "export_environment_bundle" || toolName === "export_build_environment"
      ? " Note: exported environment bundles copy complete recorded request/response bodies to disk."
      : "";
  return {
    title: `Run REA tool ${toolName}${targetLabel}`,
    why: `REA marked ${toolName} as active or mutating (${tags}). Confirm before Luminara executes it.${extraHint}`,
    diffPreview: argsPreview.slice(0, 650)
  };
}
