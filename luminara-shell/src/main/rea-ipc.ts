import path from "node:path";
import { app, type IpcMainInvokeEvent } from "electron";
import {
  REA_PINNED_VERSION, type ReaActionResult, type ReaCallOptions, type ReaPickMode, type ReaPolicyConfig,
  type ReaProviderBinding, type ReaProviderCandidate, type ReaStateSnapshot, type ReaTabGrant,
  type ReaToolAvailability, type ReaToolDef
} from "../shared/rea";
import type { CoPresenceState } from "../shared/types";
import { startScopedCdpProxy } from "./rea-cdp-proxy";
import { ReaMcpClient } from "./rea-client";
import {
  computeFileSha256, discoverReaBinary, installManagedRea, REA_INSTALL_HINT, removeManagedRea, resolveNodeRuntime
} from "./rea-discovery";
import { appendAuditEntry, clearAuditLog, parseBinarySessionAvailability, readAuditLog } from "./rea-governance";
import { compareReaRuns, executeReaToolCall, type ActiveGrant, type ReaCallDeps } from "./rea-ipc-actions";
import {
  buildReaPresence, createReaHistoryStore, exportReaBundle, exportScriptsFromCaptureRun,
  getReaPrompt, importReaBundle, pickReaPath, readReaResource
} from "./rea-ipc-session";
import {
  electronCdpTarget, readCatalogCache, readReaConfig, revokeReasonToast,
  sanitizeReaConfig, statCatalogKey, writeCatalogCache, writeReaConfig
} from "./rea-target";
import type { ShellRuntimeContext } from "./shell-context";

type Register = <A extends unknown[], R>(channel: string, fn: (ev: IpcMainInvokeEvent, ...args: A) => R) => void;
const GRANT_TTL_MS = 15 * 60 * 1000;

export interface ReaController {
  stopAll: () => void;
  stopForSpace: () => void;
  purgeSpace: (spaceId: string) => void;
  detachOnly: () => void;
  detachForTab: (tabId: string) => void;
  isTabAttached: (tabId: string) => boolean;
  presence: (fallback: CoPresenceState) => CoPresenceState;
}

export function registerReaIpc(ctx: ShellRuntimeContext, handleShell: Register): ReaController {
  const userData = app.getPath("userData");
  const configFile = path.join(userData, "rea-config.json");
  const catalogFile = path.join(userData, "rea-catalog-cache.json");
  let config: ReaPolicyConfig = readReaConfig(configFile);
  let client: ReaMcpClient | null = null;
  let clientSpaceId: string | null = null;
  let connectPromise: Promise<ReaMcpClient> | null = null;
  let connectSpaceId: string | null = null;
  let connectGen = 0;
  let attachGen = 0;
  let installing = false;
  let lastError = "";
  let grant: ActiveGrant | null = null;
  let availability: Record<string, ReaToolAvailability> = {};
  let availabilityLoaded = false;
  let effectsComplete = false;
  let activeBinaryOpen = false;
  let activeBinaryName: string | undefined;
  let providers: ReaProviderCandidate[] = [];
  let binding: ReaProviderBinding | null = null;
  let catalogDigest: string | null = null;
  let activeTabObs: { runId: string; toolName: string; tabId: string } | null = null;
  let cachedOverrideSha: { path: string; sha: string | null } | null = null;
  const runStore = createReaHistoryStore(ctx, () => config);
  const rawCaptures = new Map<string, string>();
  const activeCalls = new Map<string, { spaceId: string; cancel: () => void }>();

  const resetSessionMeta = () => {
    availability = {}; availabilityLoaded = false; effectsComplete = false;
    activeBinaryOpen = false; activeBinaryName = undefined;
    providers = []; binding = null; catalogDigest = null;
  };

  const setRawCapture = (runId: string, text: string) => {
    if (text.length > 32 * 1024 * 1024) return;
    rawCaptures.set(runId, text);
    while (rawCaptures.size > 3) {
      const oldest = rawCaptures.keys().next().value;
      if (oldest !== undefined) rawCaptures.delete(oldest);
    }
  };

  const assertSpace = (spaceId: string) => {
    if (ctx.getState().activeSpaceId !== spaceId) throw new Error("Inactive Space.");
  };

  const discover = () =>
    discoverReaBinary({
      overridePath: config.entryPath, isPackaged: app.isPackaged,
      appPath: app.getAppPath(), resourcesPath: process.resourcesPath, userDataPath: userData
    });

  const overrideSha = () => {
    if (!config.entryPath) return null;
    if (!cachedOverrideSha || cachedOverrideSha.path !== config.entryPath) {
      cachedOverrideSha = { path: config.entryPath, sha: computeFileSha256(config.entryPath) };
    }
    return cachedOverrideSha.sha;
  };

  const sendToast = (msg: string) => {
    const shell = ctx.getShellView()?.webContents;
    if (shell && !shell.isDestroyed()) shell.send("shell:toast", msg);
  };

  const presence = (fallback: CoPresenceState): CoPresenceState =>
    buildReaPresence(grant ? { info: grant.info, active: grant.proxy.isActive() } : null, fallback);

  const buildState = (spaceId: string): ReaStateSnapshot => {
    const disc = discover();
    const node = resolveNodeRuntime(process.platform, { reaVersion: disc.version ?? REA_PINNED_VERSION });
    const connected = Boolean(client?.connected && clientSpaceId === spaceId);
    const activeGrant = grant && grant.info.spaceId === spaceId && grant.proxy.isActive() ? grant.info : null;
    let tools: ReaToolDef[] = [];
    let catalogCached = false;
    if (connected) {
      tools = client?.tools ?? [];
    } else if (disc.entryPath) {
      const cached = readCatalogCache(catalogFile, statCatalogKey(disc.entryPath, disc.version));
      if (cached) { tools = cached; catalogCached = true; }
    }
    return {
      spaceId,
      server: {
        installed: disc.installed, connected,
        connecting: Boolean(connectPromise && connectSpaceId === spaceId),
        installing, spaceId: connected ? clientSpaceId : null,
        entryPath: disc.entryPath, source: disc.source,
        overridePath: config.entryPath, overrideSha256: overrideSha(),
        version: connected ? client?.serverVersion ?? disc.version : disc.version,
        serverName: connected ? client?.serverName ?? "rea" : null,
        protocolVersion: connected ? client?.protocolVersion ?? null : null,
        catalogDigest: connected ? catalogDigest : null,
        nodeVersion: node.version, nodeSource: node.source,
        nodeSupported: node.supported, sqliteSupported: node.sqliteSupported,
        nodeError: node.error, toolCount: tools.length, catalogCached,
        supportsPrompts: connected ? Boolean(client?.supportsPrompts) : false,
        supportsResources: connected ? Boolean(client?.supportsResources) : false,
        effectsComplete: connected ? effectsComplete : false,
        activeBinaryOpen: connected ? activeBinaryOpen : false,
        activeBinaryName: connected ? activeBinaryName : undefined,
        binding: connected ? binding : null,
        providers: connected ? providers : [],
        error: lastError || undefined, installHint: REA_INSTALL_HINT
      },
      config, grant: activeGrant, tools,
      prompts: connected ? client?.prompts ?? [] : [],
      availability: connected ? availability : {},
      availabilityLoaded: connected ? availabilityLoaded : false,
      runs: runStore.load(spaceId),
      auditCount: readAuditLog(ctx.store.files, spaceId).length
    };
  };

  const pushState = (spaceId = ctx.getState().activeSpaceId) => {
    if (ctx.getState().activeSpaceId !== spaceId) return;
    const shell = ctx.getShellView()?.webContents;
    if (shell && !shell.isDestroyed()) shell.send("rea:state", buildState(spaceId));
  };

  const refreshAvailability = async (activeClient: ReaMcpClient, spaceId: string, expectedGen?: number, refreshCandidates = false) => {
    const bsTool = activeClient.tools.find((t) => t.name === "binary_session");
    if (!bsTool) return;
    try {
      const bsProps = bsTool.inputSchema.properties ?? {};
      const args: Record<string, unknown> = {};
      if ("detail" in bsProps) args.detail = "complete";
      if (refreshCandidates && "refresh_candidates" in bsProps) args.refresh_candidates = true;
      const res = await activeClient.callTool("binary_session", args, 20_000).promise;
      if (expectedGen !== undefined ? expectedGen !== connectGen : client !== activeClient) return;
      const text = res.content.find((c) => c.type === "text" && c.text)?.text ?? "";
      const parsed = parseBinarySessionAvailability(text);
      availability = parsed.availability;
      availabilityLoaded = Object.keys(parsed.availability).length > 0;
      effectsComplete = parsed.effectsComplete;
      activeBinaryOpen = parsed.activeBinaryOpen;
      activeBinaryName = parsed.activeBinaryName;
      providers = parsed.providers;
      binding = parsed.binding;
      catalogDigest = parsed.catalogDigest;
      if (expectedGen === undefined) pushState(spaceId);
    } catch { /* non-fatal preflight failure; keep fail-closed */ }
  };

  const finalizeDetach = (info: ReaTabGrant, reason: string) => {
    if (activeTabObs?.tabId === info.tabId) activeTabObs = null;
    ctx.firewall.cancelTab(info.tabId);
    appendAuditEntry(ctx.store.files, info.spaceId, { action: "detach", target: info.origin, status: reason });
    const msg = revokeReasonToast(reason);
    if (msg) sendToast(msg);
    ctx.broadcastSnapshot();
    pushState();
  };

  const detachGrant = (reason = "stopped") => {
    attachGen++;
    const current = grant;
    if (!current) return;
    grant = null;
    current.proxy.stop(reason);
    finalizeDetach(current.info, reason);
  };

  const stopClient = () => {
    connectGen++; connectPromise = null; connectSpaceId = null; activeTabObs = null;
    for (const call of activeCalls.values()) call.cancel();
    activeCalls.clear();
    client?.stop();
    client = null; clientSpaceId = null;
    resetSessionMeta();
  };

  const detachOnly = () => { detachGrant("user"); };
  const detachForTab = (tabId: string) => { attachGen++; if (grant?.info.tabId === tabId) detachGrant("tab-closed"); };
  const isTabAttached = (tabId: string) => Boolean(grant && grant.info.tabId === tabId && grant.proxy.isActive());
  const stopForSpace = () => { detachGrant("space-switched"); stopClient(); rawCaptures.clear(); lastError = ""; pushState(); };
  const stopAll = () => { detachGrant("stopped"); stopClient(); pushState(); };
  const purgeSpace = (spaceId: string) => {
    if (grant?.info.spaceId === spaceId) {
      attachGen++;
      const current = grant;
      grant = null;
      if (activeTabObs?.tabId === current.info.tabId) activeTabObs = null;
      current.proxy.stop("space-deleted");
      ctx.firewall.cancelTab(current.info.tabId);
    }
    for (const [runId, call] of activeCalls) {
      if (call.spaceId === spaceId) { call.cancel(); activeCalls.delete(runId); }
    }
    if (clientSpaceId === spaceId || connectSpaceId === spaceId) {
      stopClient(); rawCaptures.clear(); lastError = "";
    }
    runStore.purgeSpace(spaceId);
  };

  const ensureConnected = async (spaceId: string): Promise<ReaMcpClient> => {
    if (connectPromise && connectSpaceId === spaceId) return connectPromise;
    if (client?.connected && clientSpaceId === spaceId) return client;
    if (client || connectPromise) stopClient();
    const disc = discover();
    if (!disc.installed || !disc.entryPath) {
      lastError = disc.source === "override-missing"
        ? `Configured REA path not found: ${config.entryPath}`
        : `REA not found locally. Click Install REA or run: ${REA_INSTALL_HINT}`;
      pushState(spaceId); throw new Error(lastError);
    }
    const node = resolveNodeRuntime(process.platform, { reaVersion: disc.version ?? REA_PINNED_VERSION });
    if (!node.supported || !node.command) {
      lastError = node.error ?? "No supported Node.js runtime found.";
      pushState(spaceId); throw new Error(lastError);
    }
    const gen = ++connectGen;
    connectSpaceId = spaceId;
    lastError = "";
    const entryPath = disc.entryPath;
    const next = new ReaMcpClient({
      entryPath, nodeCommand: { command: node.command, env: node.env },
      extraEnv: config.providerEnv,
      onToolsChanged: () => { if (client === next) pushState(spaceId); },
      onExit: (detail) => {
        if (client === next) {
          client = null; clientSpaceId = null; resetSessionMeta();
          lastError = detail; pushState();
        }
      }
    });
    const p = next.start().then(async (info) => {
      if (gen !== connectGen || ctx.getState().activeSpaceId !== spaceId) {
        next.stop(); throw new Error("REA connection cancelled.");
      }
      writeCatalogCache(catalogFile, statCatalogKey(entryPath, info.serverVersion ?? disc.version), info.tools);
      await refreshAvailability(next, spaceId, gen);
      if (gen !== connectGen || ctx.getState().activeSpaceId !== spaceId || !next.connected) {
        next.stop(); throw new Error("REA connection cancelled.");
      }
      client = next; clientSpaceId = spaceId; lastError = "";
      return next;
    }).catch((err: unknown) => {
      if (client === next) { client = null; clientSpaceId = null; }
      next.stop();
      const msg = err instanceof Error ? err.message : String(err);
      if (gen === connectGen) lastError = msg;
      throw new Error(msg);
    }).finally(() => {
      if (connectPromise === p) { connectPromise = null; connectSpaceId = null; }
      pushState(spaceId);
    });
    connectPromise = p; pushState(spaceId);
    return p;
  };

  const makeCallDeps = (): ReaCallDeps => ({
    ctx, getConfig: () => config, getGrant: () => grant, getAvailability: () => availability,
    isAvailabilityLoaded: () => availabilityLoaded, isEffectsComplete: () => effectsComplete,
    setRawCapture, getActiveTabObs: () => activeTabObs, setActiveTabObs: (n) => { activeTabObs = n; },
    activeCalls, ensureConnected, loadRuns: runStore.load, saveRuns: runStore.save, pushState, sendToast, refreshAvailability
  });

  app.on("will-quit", stopAll);

  handleShell("rea:state", (_ev, spaceId: string) => { assertSpace(spaceId); return buildState(spaceId); });
  handleShell("rea:connect", async (_ev, spaceId: string, nextOverride?: string) => {
    assertSpace(spaceId);
    if (nextOverride !== undefined) {
      config = sanitizeReaConfig({ ...config, entryPath: nextOverride });
      cachedOverrideSha = null; writeReaConfig(configFile, config); stopClient();
    }
    await ensureConnected(spaceId);
    return buildState(spaceId);
  });
  handleShell("rea:disconnect", (_ev, spaceId: string) => {
    assertSpace(spaceId); lastError = ""; rawCaptures.clear(); stopAll(); return buildState(spaceId);
  });
  handleShell("rea:config", (_ev, spaceId: string, patch: Partial<ReaPolicyConfig>) => {
    assertSpace(spaceId);
    const prevEnv = JSON.stringify(config.providerEnv);
    const prevEntry = config.entryPath;
    const prevEphemeral = config.ephemeral;
    const prevRetention = config.retentionDays;
    config = sanitizeReaConfig({ ...config, ...patch, providerEnv: patch.providerEnv !== undefined ? patch.providerEnv : config.providerEnv });
    writeReaConfig(configFile, config);
    if (config.entryPath !== prevEntry || JSON.stringify(config.providerEnv) !== prevEnv) {
      cachedOverrideSha = null; if (client || connectPromise) stopClient();
    }
    if (prevEphemeral && !config.ephemeral) runStore.clearEphemeral();
    if (!config.ephemeral && config.retentionDays !== prevRetention) runStore.save(spaceId, runStore.load(spaceId));
    pushState(spaceId);
    return buildState(spaceId);
  });
  handleShell("rea:install", async (_ev, spaceId: string): Promise<ReaActionResult> => {
    assertSpace(spaceId);
    if (installing) return { ok: false, error: "Install already in progress." };
    installing = true; lastError = ""; pushState(spaceId);
    try {
      const entry = await installManagedRea(userData, REA_PINNED_VERSION);
      appendAuditEntry(ctx.store.files, spaceId, { action: "install", target: entry, status: "ok" });
      return { ok: true, path: entry, message: `Installed rea-agents@${REA_PINNED_VERSION} locally.` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = msg; appendAuditEntry(ctx.store.files, spaceId, { action: "install", status: "error" });
      return { ok: false, error: msg };
    } finally { installing = false; pushState(spaceId); }
  });
  handleShell("rea:uninstall", (_ev, spaceId: string): ReaActionResult => {
    assertSpace(spaceId);
    if (installing) return { ok: false, error: "Install in progress." };
    stopClient(); removeManagedRea(userData);
    appendAuditEntry(ctx.store.files, spaceId, { action: "uninstall", status: "ok" });
    pushState(spaceId); return { ok: true, message: "Removed managed REA runtime." };
  });
  handleShell("rea:attach", async (_ev, spaceId: string, tabId: string, allowProbes = false) => {
    assertSpace(spaceId);
    const tab = ctx.getTabManager().getTab(tabId);
    if (!tab || tab.spaceId !== spaceId || tab.hibernated) throw new Error("Select a loaded tab in the active Space.");
    const wc = ctx.getTabManager().getTabWebContents(tabId);
    if (!wc || wc.isDestroyed()) throw new Error("Tab is not awake.");
    detachGrant("replaced");
    const epoch = ctx.getState().spaceEpoch;
    const gen = ++attachGen;
    let info!: ReaTabGrant;
    const proxy = await startScopedCdpProxy(electronCdpTarget(tabId, wc), {
      allowProbes: Boolean(allowProbes), ttlMs: GRANT_TTL_MS, userAgent: wc.getUserAgent(),
      isStillValid: () => ctx.getState().spaceEpoch === epoch && ctx.getState().activeSpaceId === spaceId,
      onRevoked: (reason) => { if (grant?.proxy === proxy) { grant = null; finalizeDetach(info, reason); } }
    });
    if (gen !== attachGen || !proxy.isActive() || wc.isDestroyed() || ctx.getState().spaceEpoch !== epoch || ctx.getState().activeSpaceId !== spaceId) {
      proxy.stop("replaced"); throw new Error("Tab attachment was superseded or invalidated.");
    }
    info = {
      tabId, spaceId, targetId: proxy.targetId, title: tab.title || tab.url,
      url: wc.getURL(), origin: proxy.origin, allowProbes: proxy.allowProbes,
      startedAt: proxy.startedAt, expiresAt: proxy.expiresAt
    };
    grant = { info, proxy, spaceEpoch: epoch };
    appendAuditEntry(ctx.store.files, spaceId, { action: "attach", target: info.origin, probesEnabled: info.allowProbes, status: "ok" });
    ctx.broadcastSnapshot(); pushState(spaceId);
    return buildState(spaceId);
  });
  handleShell("rea:detach", (_ev, spaceId: string) => { assertSpace(spaceId); detachGrant("user"); return buildState(spaceId); });
  handleShell("rea:call", (_ev, spaceId: string, toolName: string, rawArgs: Record<string, unknown>, opts: ReaCallOptions = {}) => {
    assertSpace(spaceId);
    return executeReaToolCall(makeCallDeps(), spaceId, toolName, rawArgs, opts);
  });
  handleShell("rea:cancel", (_ev, runId: string) => { activeCalls.get(runId)?.cancel(); });
  handleShell("rea:clear-history", (_ev, spaceId: string) => {
    assertSpace(spaceId); rawCaptures.clear(); runStore.clear(spaceId); pushState(spaceId); return buildState(spaceId);
  });
  handleShell("rea:delete-run", (_ev, spaceId: string, runId: string) => {
    assertSpace(spaceId); rawCaptures.delete(runId);
    runStore.save(spaceId, runStore.load(spaceId).filter((r) => r.id !== runId));
    return buildState(spaceId);
  });
  handleShell("rea:audit-list", (_ev, spaceId: string) => { assertSpace(spaceId); return readAuditLog(ctx.store.files, spaceId); });
  handleShell("rea:audit-clear", (_ev, spaceId: string) => { assertSpace(spaceId); clearAuditLog(ctx.store.files, spaceId); pushState(spaceId); });
  handleShell("rea:pick-path", (_ev, mode: ReaPickMode, title?: string, defaultName?: string) => pickReaPath(mode, title, defaultName));
  handleShell("rea:export-bundle", (_ev, spaceId: string) => {
    assertSpace(spaceId);
    return exportReaBundle(ctx, clientSpaceId === spaceId ? client : null, spaceId, config.redactOutputs !== false, grant?.proxy.token);
  });
  handleShell("rea:import-bundle", (_ev, spaceId: string) => {
    assertSpace(spaceId);
    return importReaBundle(ctx, ensureConnected, (s, t, a) => executeReaToolCall(makeCallDeps(), s, t, a, { bindAttachedTab: false }), spaceId);
  });
  handleShell("rea:export-scripts", (_ev, spaceId: string, runId: string) => {
    assertSpace(spaceId);
    return exportScriptsFromCaptureRun(ctx, ensureConnected, runStore.load(spaceId).find((r) => r.id === runId), rawCaptures.get(runId), spaceId, grant?.proxy.token);
  });
  handleShell("rea:read-resource", (_ev, spaceId: string, uri: string) => {
    assertSpace(spaceId);
    return readReaResource(ctx, clientSpaceId === spaceId ? client : null, spaceId, uri, config.redactOutputs !== false, grant?.proxy.token);
  });
  handleShell("rea:prompt-get", (_ev, spaceId: string, name: string, args: Record<string, string>) => {
    assertSpace(spaceId);
    return getReaPrompt(clientSpaceId === spaceId ? client : null, name, args);
  });
  handleShell("rea:refresh-providers", async (_ev, spaceId: string) => {
    assertSpace(spaceId);
    const active = await ensureConnected(spaceId);
    await refreshAvailability(active, spaceId, undefined, true);
    return buildState(spaceId);
  });
  handleShell("rea:compare-runs", (_ev, spaceId: string, beforeRunId: string, afterRunId: string) => {
    assertSpace(spaceId);
    return compareReaRuns(makeCallDeps(), spaceId, beforeRunId, afterRunId);
  });

  const controller: ReaController = { stopAll, stopForSpace, purgeSpace, detachOnly, detachForTab, isTabAttached, presence };
  ctx.setReaHooks?.(controller);
  return controller;
}
