import crypto from "node:crypto";
import {
  buildCompareArtifactsArgs,
  buildCompareWebCapturesArgs,
  extractReaSummary,
  isSafeImageData,
  MAX_REA_RUNS,
  toolRequiresApproval,
  type ReaCallOptions,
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
const PROGRESS_PUSH_INTERVAL_MS = 250;
const SKIP_AUTO_BIND_TOOLS = new Set(["capture_browser_scenario", "list_electron_targets", "inspect_electron_page"]);
const EXPORT_SCRIPT_TOOLS = new Set(["inspect_web_page", "capture_browser_scenario"]);
const SESSION_REFRESH_TOOLS = new Set(["open_binary", "close_binary", "discover_tools", "reset_investigation"]);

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
  isEffectsComplete: () => boolean;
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
  const gate = toolRequiresApproval(tool, deps.getAvailability()[toolName], deps.isAvailabilityLoaded(), deps.isEffectsComplete());
  const runId = `rea_${crypto.randomUUID().slice(0, 10)}`;
  const startedAt = Date.now();
  const run: ReaRunRecord = {
    id: runId, spaceId, toolName, tabTitle: boundGrant ? activeGrant?.info.title : undefined,
    status: "running", startedAt, untrusted: true,
    redacted: opts.redact !== false && deps.getConfig().redactOutputs !== false, content: [], argsPreview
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
  let lastProgressPush = 0;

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
    const handle = activeClient.callTool(toolName, callArgs, opts.timeoutMs, (ev) => {
      if (run.status !== "running") return;
      run.progressCount = ev.progress;
      if (ev.message) run.progressMessage = redactSecret(ev.message, secret);
      const now = Date.now();
      if (now - lastProgressPush >= PROGRESS_PUSH_INTERVAL_MS && ctx.getState().activeSpaceId === spaceId) {
        lastProgressPush = now;
        deps.pushState(spaceId);
      }
    });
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
      if (item.type === "resource_link" && typeof item.uri === "string" && item.uri.startsWith("rea://")) {
        return {
          type: "resource_link", uri: item.uri, name: item.name,
          title: item.title, mimeType: item.mimeType, size: item.size
        };
      }
      return { type: "other", text: redactSecret(item.text ?? `[${item.type}]`, secret) };
    });
    const firstText = content.find((c) => c.type === "text" && c.text)?.text ?? "";
    const finishedAt = Date.now();
    Object.assign(run, {
      status: res.isError ? "error" : "ok", finishedAt, durationMs: finishedAt - startedAt,
      isError: res.isError, redactionCount, summary: extractReaSummary(firstText, content), content
    });
    appendAuditEntry(ctx.store.files, spaceId, {
      action: "call", toolName, target: activeGrant?.info.origin ?? "local",
      probesEnabled: activeGrant?.info.allowProbes, approval: gate.required ? "approved" : "not-required",
      status: run.status, durationMs: run.durationMs, redactionCount
    });
    if (toolName === "discover_tools") void activeClient.refreshTools().then(() => deps.pushState(spaceId)).catch(() => undefined);
    if (SESSION_REFRESH_TOOLS.has(toolName)) void deps.refreshAvailability(activeClient, spaceId);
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

export async function compareReaRuns(
  deps: ReaCallDeps,
  spaceId: string,
  beforeRunId: string,
  afterRunId: string
): Promise<ReaRunRecord> {
  const runs = deps.loadRuns(spaceId);
  const before = runs.find((r) => r.id === beforeRunId);
  const after = runs.find((r) => r.id === afterRunId);
  if (!before || !after) throw new Error("Select two runs in this Space to compare.");
  const beforeId = before.summary?.parentEvidenceId ?? before.summary?.evidenceId;
  const afterId = after.summary?.parentEvidenceId ?? after.summary?.evidenceId;
  if (!beforeId || !afterId) throw new Error("Both runs need a retained Evidence ID to compare.");
  if (before.toolName === "inspect_web_page" && after.toolName === "inspect_web_page") {
    return executeReaToolCall(deps, spaceId, "compare_web_captures", buildCompareWebCapturesArgs(beforeId, afterId), { bindAttachedTab: false });
  }
  if (before.toolName === "inspect_artifact" && after.toolName === "inspect_artifact") {
    return executeReaToolCall(deps, spaceId, "compare_artifacts", buildCompareArtifactsArgs(beforeId, afterId), { bindAttachedTab: false });
  }
  throw new Error(`Direct comparison is supported for two inspect_web_page or two inspect_artifact runs (got ${before.toolName} and ${after.toolName}).`);
}
