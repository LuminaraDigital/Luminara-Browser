import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dialog } from "electron";
import {
  extractReaSummary,
  isSafeImageData,
  MAX_REA_RUNS,
  toolRequiresApproval,
  type ReaActionResult,
  type ReaCallOptions,
  type ReaPickMode,
  type ReaPolicyConfig,
  type ReaRunContent,
  type ReaRunRecord,
  type ReaTabGrant,
  type ReaToolAvailability
} from "../shared/rea";
import { HTTP_DISCOVERY_CDP_TOOLS } from "./rea-cdp-policy";
import type { ScopedCdpProxy } from "./rea-cdp-proxy";
import { ReaMcpClient, redactSecret } from "./rea-client";
import { appendAuditEntry, buildApprovalDetails, isTabExclusiveTool } from "./rea-governance";
import { redactReaSecrets } from "./rea-redact";
import type { ShellRuntimeContext } from "./shell-context";

const MAX_IPC_TEXT_CHARS = 1_000_000;
const SKIP_AUTO_BIND_TOOLS = new Set(["capture_browser_scenario", "list_electron_targets", "inspect_electron_page"]);
const EXPORT_SCRIPT_TOOLS = new Set(["inspect_web_page", "capture_browser_scenario"]);

export interface ActiveGrant {
  info: ReaTabGrant;
  proxy: ScopedCdpProxy;
  spaceEpoch: number;
}

export interface ReaCallDeps {
  ctx: ShellRuntimeContext;
  getConfig: () => ReaPolicyConfig;
  getGrant: () => ActiveGrant | null;
  getAvailability: () => Record<string, ReaToolAvailability>;
  isAvailabilityLoaded: () => boolean;
  getActiveTabObs: () => { runId: string; toolName: string; tabId: string } | null;
  setActiveTabObs: (next: { runId: string; toolName: string; tabId: string } | null) => void;
  setRawCapture: (runId: string, rawText: string) => void;
  activeCalls: Map<string, { spaceId: string; cancel: () => void }>;
  ensureConnected: (spaceId: string) => Promise<ReaMcpClient>;
  loadRuns: (spaceId: string) => ReaRunRecord[];
  saveRuns: (spaceId: string, runs: ReaRunRecord[]) => void;
  pushState: (spaceId?: string) => void;
  sendToast: (msg: string) => void;
  refreshAvailability: (client: ReaMcpClient, spaceId: string) => Promise<void>;
}

export async function executeReaToolCall(
  deps: ReaCallDeps,
  spaceId: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
  opts: ReaCallOptions = {}
): Promise<ReaRunRecord> {
  const { ctx } = deps;
  const activeClient = await deps.ensureConnected(spaceId);
  const tool = activeClient.tools.find((t) => t.name === toolName);
  if (!tool) throw new Error(`Unknown REA tool: ${toolName}`);

  const curGrant = deps.getGrant();
  const activeGrant = curGrant && curGrant.info.spaceId === spaceId && curGrant.proxy.isActive() ? curGrant : null;
  const obs = deps.getActiveTabObs();
  if (isTabExclusiveTool(toolName) && activeGrant && obs?.tabId === activeGrant.info.tabId) {
    throw new Error(`Wait for or cancel the active ${obs.toolName} run on this tab first.`);
  }

  const props = tool.inputSchema.properties ?? {};
  const callArgs: Record<string, unknown> = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  const previewArgs: Record<string, unknown> = { ...callArgs };
  const secret = activeGrant?.proxy.token;
  let needsHttpDiscovery = false;
  let boundGrant = false;
  if (opts.bindAttachedTab !== false && activeGrant && !SKIP_AUTO_BIND_TOOLS.has(toolName)) {
    if ("cdp_endpoint" in props && (typeof callArgs.cdp_endpoint !== "string" || !callArgs.cdp_endpoint.trim())) {
      if (HTTP_DISCOVERY_CDP_TOOLS.has(toolName)) needsHttpDiscovery = true;
      else callArgs.cdp_endpoint = activeGrant.proxy.wsUrl;
      previewArgs.cdp_endpoint = `<attached:${activeGrant.info.origin}>`;
      boundGrant = true;
    }
    if ("target_id" in props && (typeof callArgs.target_id !== "string" || !callArgs.target_id.trim())) {
      callArgs.target_id = activeGrant.info.targetId;
      previewArgs.target_id = activeGrant.info.targetId;
      boundGrant = true;
    }
    if ("allowed_origins" in props && callArgs.allowed_origins === undefined) {
      callArgs.allowed_origins = [activeGrant.info.origin];
      previewArgs.allowed_origins = [activeGrant.info.origin];
      boundGrant = true;
    }
  }

  const argsPreview = redactReaSecrets(JSON.stringify(previewArgs, null, 2), secret).text.slice(0, 4000);
  const gate = toolRequiresApproval(tool, deps.getAvailability()[toolName], deps.isAvailabilityLoaded());
  const runId = `rea_${crypto.randomUUID().slice(0, 10)}`;
  const startedAt = Date.now();
  const run: ReaRunRecord = {
    id: runId, spaceId, toolName, tabTitle: boundGrant ? activeGrant?.info.title : undefined,
    status: "running", startedAt, untrusted: true, redacted: opts.redact !== false && deps.getConfig().redactOutputs !== false, content: [], argsPreview
  };
  deps.saveRuns(spaceId, [run, ...deps.loadRuns(spaceId)].slice(0, MAX_REA_RUNS));
  deps.pushState(spaceId);

  if (gate.required) {
    const details = buildApprovalDetails(toolName, gate.reasons, argsPreview, activeGrant?.info.origin);
    const approvalAbort = new AbortController();
    deps.activeCalls.set(runId, { spaceId, cancel: () => approvalAbort.abort() });
    const approved = await ctx.firewall.requestToolApproval({
      ...details,
      domain: boundGrant && activeGrant ? new URL(activeGrant.info.origin).hostname : "local-rea",
      origin: `rea://${toolName}`,
      method: "REA",
      path: `/${toolName}`,
      tabId: activeGrant?.info.tabId ?? null,
      signal: approvalAbort.signal
    });
    deps.activeCalls.delete(runId);
    if (!approved) {
      Object.assign(run, {
        status: approvalAbort.signal.aborted ? "cancelled" : "denied",
        finishedAt: Date.now(), durationMs: Date.now() - startedAt,
        isError: true, errorMessage: approvalAbort.signal.aborted ? "Approval cancelled." : `Approval denied for ${toolName}.`
      });
      appendAuditEntry(ctx.store.files, spaceId, {
        action: "call", toolName, target: activeGrant?.info.origin ?? "local",
        approval: "denied", status: "denied"
      });
      deps.saveRuns(spaceId, deps.loadRuns(spaceId));
      deps.pushState(spaceId);
      return run;
    }
  }

  const doRedact = opts.redact !== false && deps.getConfig().redactOutputs !== false;
  let discoveryLease: { httpUrl: string; release: () => void } | null = null;
  let redactionCount = 0;

  try {
    if (boundGrant && activeGrant && (!activeGrant.proxy.isActive() || deps.getGrant()?.proxy !== activeGrant.proxy)) {
      throw new Error("Tab inspection grant was revoked before the tool started.");
    }
    const postObs = deps.getActiveTabObs();
    if (isTabExclusiveTool(toolName) && activeGrant && postObs?.tabId === activeGrant.info.tabId) {
      throw new Error(`Wait for or cancel the active ${postObs.toolName} run on this tab first.`);
    }
    if (needsHttpDiscovery && activeGrant) {
      discoveryLease = activeGrant.proxy.acquireHttpDiscovery(15_000);
      callArgs.cdp_endpoint = discoveryLease.httpUrl;
    }
    if (isTabExclusiveTool(toolName) && activeGrant) {
      deps.setActiveTabObs({ runId, toolName, tabId: activeGrant.info.tabId });
    }
    const handle = activeClient.callTool(toolName, callArgs, opts.timeoutMs);
    deps.activeCalls.set(runId, { spaceId, cancel: handle.cancel });
    const res = await handle.promise;
    if (!res.isError && EXPORT_SCRIPT_TOOLS.has(toolName)) {
      const rawText = res.content.find((c) => c.type === "text" && typeof c.text === "string")?.text;
      if (rawText) deps.setRawCapture(runId, redactSecret(rawText, secret));
    }
    const content: ReaRunContent[] = res.content.map((item) => {
      if (item.type === "text" && typeof item.text === "string") {
        const scrubbed = doRedact ? redactReaSecrets(item.text, secret) : { text: redactSecret(item.text, secret), count: 0 };
        redactionCount += scrubbed.count;
        return scrubbed.text.length > MAX_IPC_TEXT_CHARS
          ? { type: "text", text: scrubbed.text.slice(0, MAX_IPC_TEXT_CHARS), truncated: true }
          : { type: "text", text: scrubbed.text };
      }
      if (item.type === "image" && isSafeImageData(item.mimeType, item.data)) {
        return { type: "image", mimeType: item.mimeType, data: item.data };
      }
      return { type: "other", text: redactSecret(item.text ?? `[${item.type}]`, secret) };
    });
    const firstText = content.find((c) => c.type === "text" && c.text)?.text ?? "";
    const finishedAt = Date.now();
    Object.assign(run, {
      status: res.isError ? "error" : "ok", finishedAt, durationMs: finishedAt - startedAt,
      isError: res.isError, redactionCount, summary: extractReaSummary(firstText), content
    });
    appendAuditEntry(ctx.store.files, spaceId, {
      action: "call", toolName, target: activeGrant?.info.origin ?? "local",
      probesEnabled: activeGrant?.info.allowProbes, approval: gate.required ? "approved" : "not-required",
      status: run.status, durationMs: run.durationMs, redactionCount
    });
    if (toolName === "open_binary" || toolName === "close_binary") void deps.refreshAvailability(activeClient, spaceId);
    if (!res.isError && ctx.getState().activeSpaceId === spaceId) deps.sendToast(`REA finished ${toolName}.`);
  } catch (err) {
    const finishedAt = Date.now();
    const cancelled = err instanceof Error && err.name === "AbortError";
    Object.assign(run, {
      status: cancelled ? "cancelled" : "error", finishedAt, durationMs: finishedAt - startedAt,
      isError: true, errorMessage: redactSecret(err instanceof Error ? err.message : String(err), secret)
    });
    appendAuditEntry(ctx.store.files, spaceId, {
      action: "call", toolName, target: activeGrant?.info.origin ?? "local",
      approval: gate.required ? "approved" : "not-required", status: run.status, durationMs: run.durationMs
    });
  } finally {
    discoveryLease?.release();
    deps.activeCalls.delete(runId);
    if (deps.getActiveTabObs()?.runId === runId) deps.setActiveTabObs(null);
    deps.saveRuns(spaceId, deps.loadRuns(spaceId));
    if (ctx.getState().activeSpaceId === spaceId) deps.pushState(spaceId);
  }
  return run;
}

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
  if (!rawCapture) {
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
    fs.writeFileSync(capturePath, rawCapture, { encoding: "utf8", mode: 0o600 });
    const activeClient = await ensureConnected(spaceId);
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
