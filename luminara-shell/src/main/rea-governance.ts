import crypto from "node:crypto";
import {
  MAX_REA_AUDIT,
  REA_AUDIT_SCHEMA,
  type ReaAuditEntry,
  type ReaRunRecord,
  type ReaToolAvailability
} from "../shared/rea";
import type { SpaceFiles } from "./space-files";

const DAY_MS = 24 * 60 * 60 * 1000;

export const TAB_EXCLUSIVE_TOOLS = new Set([
  "inspect_web_page",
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

export function parseBinarySessionAvailability(rawText: string): {
  availability: Record<string, ReaToolAvailability>;
  activeBinaryOpen: boolean;
  activeBinaryName?: string;
} {
  const empty = { availability: {}, activeBinaryOpen: false };
  let parsed: unknown;
  try { parsed = JSON.parse(rawText); } catch { return empty; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
  const top = parsed as Record<string, unknown>;
  const res = top.result && typeof top.result === "object" && !Array.isArray(top.result)
    ? (top.result as Record<string, unknown>)
    : top;
  const ta = res.tool_availability && typeof res.tool_availability === "object" && !Array.isArray(res.tool_availability)
    ? (res.tool_availability as Record<string, unknown>)
    : null;
  const groups = ta && Array.isArray(ta.groups) ? ta.groups : [];
  const availability: Record<string, ReaToolAvailability> = {};
  for (const g of groups) {
    if (!g || typeof g !== "object" || Array.isArray(g)) continue;
    const rec = g as Record<string, unknown>;
    if (!Array.isArray(rec.names)) continue;
    const info: ReaToolAvailability = {
      available: rec.available === true,
      reason: typeof rec.reason === "string" ? rec.reason : undefined,
      remediation: typeof rec.remediation === "string" ? rec.remediation : undefined,
      effects: Array.isArray(rec.effects) ? rec.effects.filter((e): e is string => typeof e === "string") : undefined,
      surface: typeof rec.surface === "string" ? rec.surface : undefined
    };
    for (const name of rec.names) {
      if (typeof name === "string" && name && name !== "__proto__" && name !== "constructor" && name !== "prototype") {
        availability[name] = info;
      }
    }
  }
  const open = res.open === true || (res.open !== null && typeof res.open === "object");
  let activeBinaryName: string | undefined;
  if (res.open && typeof res.open === "object" && !Array.isArray(res.open)) {
    const o = res.open as Record<string, unknown>;
    if (typeof o.name === "string") activeBinaryName = o.name;
    else if (typeof o.path === "string") activeBinaryName = o.path.split(/[\\/]/).pop();
  }
  return { availability, activeBinaryOpen: open, activeBinaryName };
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

export function buildApprovalDetails(
  toolName: string,
  reasons: string[],
  argsPreview: string,
  origin?: string
): { title: string; why: string; diffPreview: string } {
  const tags = reasons.join(", ");
  const targetLabel = origin ? ` on ${origin}` : "";
  const isUntrustedBinary = ["open_binary", "inspect_android_package", "inspect_firmware_regions", "extract_firmware"].includes(toolName);
  const vmHint = isUntrustedBinary ? " Tip: for untrusted files, inspect inside the disposable Machine VM first." : "";
  return {
    title: `Run REA tool ${toolName}${targetLabel}`,
    why: `REA marked ${toolName} as active or mutating (${tags}). Confirm before Luminara executes it.${vmHint}`,
    diffPreview: argsPreview.slice(0, 650)
  };
}
