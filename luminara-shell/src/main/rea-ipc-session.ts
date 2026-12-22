import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dialog } from "electron";
import {
  isSafeEvidenceUri,
  parseReaHistory,
  serializeReaHistory,
  type ReaActionResult,
  type ReaPickMode,
  type ReaPolicyConfig,
  type ReaRunRecord,
  type ReaTabGrant
} from "../shared/rea";
import type { CoPresenceState } from "../shared/types";
import { ReaMcpClient, redactSecret } from "./rea-client";
import { appendAuditEntry, pruneExpiredRuns } from "./rea-governance";
import { redactReaSecrets } from "./rea-redact";
import type { ShellRuntimeContext } from "./shell-context";

export function buildReaPresence(grant: { info: ReaTabGrant; active: boolean } | null, fallback: CoPresenceState): CoPresenceState {
  if (!grant || !grant.active) return fallback;
  const label = grant.info.allowProbes ? "REA inspecting (probes on)" : "REA passive inspection";
  if (fallback.active) {
    const sameTab = fallback.tabId === grant.info.tabId;
    let host = grant.info.title;
    try { host = new URL(grant.info.origin).host; } catch { /* keep title */ }
    return { ...fallback, canTakeWheel: true, activity: `${fallback.activity} | ${sameTab ? label : `REA on ${host}`}` };
  }
  return {
    active: true, tabId: grant.info.tabId, botId: null,
    botName: "REA Inspector", botColor: "#117A5E", activity: label, canTakeWheel: true
  };
}

export function createReaHistoryStore(ctx: ShellRuntimeContext, getConfig: () => ReaPolicyConfig) {
  const history = new Map<string, ReaRunRecord[]>();
  const ephemeral = new Map<string, ReaRunRecord[]>();
  const hasSpace = (spaceId: string) =>
    typeof ctx.store.hasSpace === "function"
      ? ctx.store.hasSpace(spaceId)
      : typeof ctx.store.getSpaces !== "function" || ctx.store.getSpaces().some((s) => s.id === spaceId);
  const purgeSpace = (spaceId: string) => {
    history.delete(spaceId);
    ephemeral.delete(spaceId);
  };
  const load = (spaceId: string): ReaRunRecord[] => {
    if (!hasSpace(spaceId)) { purgeSpace(spaceId); return []; }
    const cfg = getConfig();
    if (cfg.ephemeral) {
      let eph = ephemeral.get(spaceId);
      if (!eph) { eph = []; ephemeral.set(spaceId, eph); }
      return eph;
    }
    const cached = history.get(spaceId);
    if (cached) return cached;
    if (cfg.retentionDays === 0) { history.set(spaceId, []); return []; }
    try {
      const raw = ctx.store.files.read(spaceId, "rea");
      const parsed = raw ? pruneExpiredRuns(parseReaHistory(raw, spaceId), cfg.retentionDays) : [];
      history.set(spaceId, parsed);
      return parsed;
    } catch { history.set(spaceId, []); return []; }
  };
  const save = (spaceId: string, runs: ReaRunRecord[]) => {
    if (!hasSpace(spaceId)) { purgeSpace(spaceId); return; }
    const cfg = getConfig();
    if (cfg.ephemeral) { ephemeral.set(spaceId, runs); return; }
    history.set(spaceId, runs);
    if (cfg.retentionDays === 0) { try { ctx.store.files.write(spaceId, "rea", null); } catch { /* ignore */ } return; }
    try {
      const kept = pruneExpiredRuns(runs, cfg.retentionDays);
      ctx.store.files.write(spaceId, "rea", kept.length ? serializeReaHistory(spaceId, kept) : null);
    } catch { /* keep in-memory history */ }
  };
  const clear = (spaceId: string) => {
    if (!hasSpace(spaceId)) { purgeSpace(spaceId); return; }
    if (getConfig().ephemeral) ephemeral.set(spaceId, []);
    else { history.set(spaceId, []); try { ctx.store.files.write(spaceId, "rea", null); } catch { /* ignore */ } }
  };
  return { load, save, clear, purgeSpace, clearEphemeral: () => ephemeral.clear() };
}

const EXPORT_SCRIPT_TOOLS = new Set(["inspect_web_page", "capture_browser_scenario"]);
const MAX_RESOURCE_TEXT_CHARS = 2_000_000;

export async function pickReaPath(mode: ReaPickMode, title?: string, defaultName?: string): Promise<string | null> {
  const label = title?.trim() || (mode === "directory" ? "Choose folder" : mode === "save" ? "Save file" : "Choose file");
  if (mode === "save") {
    const res = await dialog.showSaveDialog({ title: label, defaultPath: defaultName });
    return res.canceled ? null : res.filePath ?? null;
  }
  const res = await dialog.showOpenDialog({
    title: label,
    properties: mode === "directory" ? ["openDirectory", "createDirectory"] : ["openFile"]
  });
  return res.canceled ? null : res.filePaths[0] ?? null;
}

export async function exportReaBundle(
  ctx: ShellRuntimeContext,
  client: ReaMcpClient | null,
  spaceId: string,
  redactOutputs = true,
  secret?: string
): Promise<ReaActionResult> {
  if (!client?.connected) return { ok: false, error: "Connect REA in this Space first." };
  const picked = await dialog.showSaveDialog({
    title: "Export REA evidence bundle",
    defaultPath: `rea-evidence-${spaceId}.json`,
    filters: [{ name: "JSON", extensions: ["json"] }]
  });
  if (picked.canceled || !picked.filePath) return { ok: false, cancelled: true };
  if (ctx.getState().activeSpaceId !== spaceId) return { ok: false, error: "Inactive Space." };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-rea-exp-"));
  const tmpPath = path.join(tmpDir, "bundle.json");
  const stagePath = `${picked.filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const res = await client.callTool("export_evidence_bundle", { path: tmpPath, overwrite: true }).promise;
    if (res.isError) {
      const msg = redactSecret(res.content.map((c) => c.text ?? "").join(" ").trim().slice(0, 300), secret);
      return { ok: false, error: msg || "Export failed." };
    }
    const raw = fs.readFileSync(tmpPath, "utf8");
    const out = redactOutputs ? redactReaSecrets(raw, secret) : { text: redactSecret(raw, secret), count: 0 };
    fs.writeFileSync(stagePath, out.text, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(stagePath, picked.filePath);
    appendAuditEntry(ctx.store.files, spaceId, {
      action: "export", toolName: "export_evidence_bundle", target: picked.filePath,
      status: "ok", redactionCount: out.count
    });
    return { ok: true, path: picked.filePath };
  } catch (err) {
    return { ok: false, error: redactSecret(err instanceof Error ? err.message : String(err), secret) };
  } finally {
    fs.rmSync(stagePath, { force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function importReaBundle(
  ctx: ShellRuntimeContext,
  ensureConnected: (spaceId: string) => Promise<ReaMcpClient>,
  runTool: (spaceId: string, toolName: string, args: Record<string, unknown>) => Promise<ReaRunRecord>,
  spaceId: string
): Promise<ReaActionResult> {
  const picked = await dialog.showOpenDialog({
    title: "Import REA evidence bundle",
    properties: ["openFile"],
    filters: [{ name: "JSON", extensions: ["json"] }]
  });
  if (picked.canceled || !picked.filePaths[0]) return { ok: false, cancelled: true };
  if (ctx.getState().activeSpaceId !== spaceId) return { ok: false, error: "Inactive Space." };
  const filePath = picked.filePaths[0];
  try {
    const client = await ensureConnected(spaceId);
    if (!client.tools.some((t) => t.name === "import_evidence_bundle")) {
      return { ok: false, error: "import_evidence_bundle is not advertised by this REA server." };
    }
    const run = await runTool(spaceId, "import_evidence_bundle", { path: filePath });
    appendAuditEntry(ctx.store.files, spaceId, {
      action: "import", toolName: "import_evidence_bundle", target: filePath, status: run.status
    });
    if (run.status !== "ok") {
      return { ok: false, error: run.errorMessage ?? "Import did not succeed (note: redacted or pre-6.6 bundles fail integrity checks)." };
    }
    let detailMsg = `Imported evidence bundle from ${path.basename(filePath)}`;
    const firstText = run.content.find((c) => c.type === "text" && c.text)?.text;
    if (firstText) {
      try {
        const parsed = JSON.parse(firstText) as { result?: { imported?: number; unknowns_added?: number; total?: number } } | null;
        const res = parsed && typeof parsed === "object" ? parsed.result : undefined;
        if (res && typeof res.imported === "number") {
          const unk = typeof res.unknowns_added === "number" ? res.unknowns_added : 0;
          const tot = typeof res.total === "number" ? res.total : res.imported;
          const recWord = res.imported === 1 ? "record" : "records";
          const unkWord = unk === 1 ? "unknown" : "unknowns";
          detailMsg = res.imported === 0 && unk === 0
            ? `Already up to date (0 new records, ${tot} total).`
            : `Imported ${res.imported} ${recWord}, ${unk} ${unkWord} (${tot} total).`;
        }
      } catch { /* keep fallback message */ }
    }
    return { ok: true, path: filePath, message: detailMsg };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function exportScriptsFromCaptureRun(
  ctx: ShellRuntimeContext,
  ensureConnected: (spaceId: string) => Promise<ReaMcpClient>,
  run: ReaRunRecord | undefined,
  rawCapture: string | undefined,
  spaceId: string,
  secret?: string
): Promise<ReaActionResult> {
  if (!run || !EXPORT_SCRIPT_TOOLS.has(run.toolName)) {
    return { ok: false, error: "Export scripts is only supported for inspect_web_page and capture_browser_scenario runs." };
  }
  const activeClient = await ensureConnected(spaceId);
  let payload = rawCapture;
  const evidenceId = run.summary?.parentEvidenceId ?? run.summary?.evidenceId;
  // In REA 7.x, large captures may arrive as an agent-budget summary; pull the complete JSON resource if available.
  const evidenceUri = evidenceId ? `rea://evidence/${encodeURIComponent(evidenceId)}` : "";
  if ((!payload || run.summary?.delivery) && activeClient.supportsResources && isSafeEvidenceUri(evidenceUri)) {
    try {
      const full = await activeClient.readResource(evidenceUri);
      payload = redactSecret(full.text, secret);
    } catch { /* keep rawCapture if present */ }
  }
  if (!payload) {
    return { ok: false, error: "Raw capture payload is no longer in memory. Re-run the capture before exporting scripts." };
  }
  const outDirRes = await dialog.showOpenDialog({
    title: "Choose parent folder for exported scripts",
    properties: ["openDirectory", "createDirectory"]
  });
  if (outDirRes.canceled || !outDirRes.filePaths[0]) return { ok: false, cancelled: true };
  if (ctx.getState().activeSpaceId !== spaceId) return { ok: false, error: "Inactive Space." };
  const safeId = run.id.replace(/[^a-zA-Z0-9_-]/g, "") || "run";
  const outputDirectory = path.join(outDirRes.filePaths[0], `rea-scripts-${safeId}-${Date.now().toString(36)}`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-rea-cap-"));
  const capturePath = path.join(tmpDir, "capture.json");
  try {
    fs.writeFileSync(capturePath, payload, { encoding: "utf8", mode: 0o600 });
    const res = await activeClient.callTool("export_web_scripts", { capture_path: capturePath, output_directory: outputDirectory }).promise;
    if (res.isError) {
      const msg = redactSecret(res.content.map((c) => c.text ?? "").join(" ").trim().slice(0, 300), secret);
      return { ok: false, error: msg || "export_web_scripts failed." };
    }
    appendAuditEntry(ctx.store.files, spaceId, { action: "export", toolName: "export_web_scripts", target: outputDirectory, status: "ok" });
    return { ok: true, path: outputDirectory, message: `Exported scripts to ${outputDirectory}` };
  } catch (err) {
    return { ok: false, error: redactSecret(err instanceof Error ? err.message : String(err), secret) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function readReaResource(
  ctx: ShellRuntimeContext,
  client: ReaMcpClient | null,
  spaceId: string,
  uri: string,
  redactOutputs = true,
  secret?: string
): Promise<ReaActionResult> {
  if (!client?.connected) return { ok: false, error: "Connect REA in this Space first." };
  if (!client.supportsResources) return { ok: false, error: "This REA server does not advertise MCP resources." };
  if (!isSafeEvidenceUri(uri)) {
    return { ok: false, error: "Only single-segment rea://evidence/<id> resources can be read." };
  }
  try {
    const res = await client.readResource(uri);
    const scrubbed = redactOutputs ? redactReaSecrets(res.text, secret) : { text: redactSecret(res.text, secret), count: 0 };
    const truncated = scrubbed.text.length > MAX_RESOURCE_TEXT_CHARS;
    appendAuditEntry(ctx.store.files, spaceId, {
      action: "resource", target: uri, status: "ok", redactionCount: scrubbed.count
    });
    return {
      ok: true,
      text: truncated ? scrubbed.text.slice(0, MAX_RESOURCE_TEXT_CHARS) : scrubbed.text,
      truncated,
      redactionCount: scrubbed.count
    };
  } catch (err) {
    return { ok: false, error: redactSecret(err instanceof Error ? err.message : String(err), secret) };
  }
}

export async function getReaPrompt(
  client: ReaMcpClient | null,
  name: string,
  rawArgs: Record<string, string>
): Promise<ReaActionResult> {
  if (!client?.connected) return { ok: false, error: "Connect REA in this Space first." };
  if (!client.supportsPrompts) return { ok: false, error: "This REA server does not advertise MCP prompts." };
  if (typeof name !== "string" || !name.trim()) return { ok: false, error: "Prompt name is required." };
  const cleanArgs: Record<string, string> = {};
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    for (const [k, v] of Object.entries(rawArgs)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (typeof v === "string" && v.trim()) cleanArgs[k] = v.trim();
    }
  }
  try {
    const res = await client.getPrompt(name.trim(), cleanArgs);
    return { ok: true, description: res.description, text: res.text };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
