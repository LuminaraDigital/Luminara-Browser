import fs from "node:fs";
import type { WebContents } from "electron";
import {
  DEFAULT_REA_CONFIG,
  REA_PROVIDER_ENV_KEYS,
  type ReaPolicyConfig,
  type ReaProviderEnvKey,
  type ReaToolDef
} from "../shared/rea";
import type { CdpTargetAdapter } from "./rea-cdp-proxy";

const ALLOWED_ENV_SET = new Set<string>(REA_PROVIDER_ENV_KEYS);

export function electronCdpTarget(tabId: string, wc: WebContents): CdpTargetAdapter {
  return {
    id: tabId,
    getUrl: () => (wc.isDestroyed() ? "" : wc.getURL()),
    getTitle: () => (wc.isDestroyed() ? "" : wc.getTitle()),
    isDestroyed: () => wc.isDestroyed(),
    isLoadingMainFrame: () => (wc.isDestroyed() ? false : wc.isLoadingMainFrame()),
    isDebuggerAttached: () => !wc.isDestroyed() && wc.debugger.isAttached(),
    attachDebugger: (version) => wc.debugger.attach(version),
    detachDebugger: () => { if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach(); },
    sendCommand: async (method, params) => {
      if (method === "Page.captureScreenshot" && (!params?.format || params.format === "png") && !params?.captureBeyondViewport) {
        if (wc.isDestroyed()) throw new Error("Tab was closed.");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const img = await Promise.race([
          wc.capturePage(),
          new Promise<never>((_res, rej) => {
            timer = setTimeout(() => rej(new Error("Screenshot timed out while tab was hidden. Dock REA side-by-side with the tab and try again.")), 6000);
            timer.unref();
          })
        ]).finally(() => { if (timer) clearTimeout(timer); });
        if (img.isEmpty()) {
          throw new Error("Tab has no painted viewport while hidden. Dock REA side-by-side with the tab and try again.");
        }
        return { data: img.toPNG().toString("base64") };
      }
      return wc.debugger.sendCommand(method, params);
    },
    onMessage: (cb) => {
      const fn = (_ev: Electron.Event, method: string, params: unknown) => cb(method, params);
      wc.debugger.on("message", fn);
      return () => { if (!wc.isDestroyed()) wc.debugger.removeListener("message", fn); };
    },
    onDetach: (cb) => {
      const fn = (_ev: Electron.Event, reason: string) => cb(reason);
      wc.debugger.on("detach", fn);
      return () => { if (!wc.isDestroyed()) wc.debugger.removeListener("detach", fn); };
    },
    onMainFrameNavigate: (cb) => {
      const onStartOrRedirect = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
        if (details.isMainFrame && !details.isSameDocument) cb(details.url);
      };
      const onDidNav = (_ev: Electron.Event, url: string) => cb(url);
      wc.on("did-start-navigation", onStartOrRedirect);
      wc.on("did-redirect-navigation", onStartOrRedirect);
      wc.on("did-navigate", onDidNav);
      return () => {
        if (!wc.isDestroyed()) {
          wc.removeListener("did-start-navigation", onStartOrRedirect);
          wc.removeListener("did-redirect-navigation", onStartOrRedirect);
          wc.removeListener("did-navigate", onDidNav);
        }
      };
    },
    onClose: (cb) => {
      wc.once("destroyed", cb);
      wc.once("render-process-gone", cb);
      return () => {
        if (!wc.isDestroyed()) {
          wc.removeListener("destroyed", cb);
          wc.removeListener("render-process-gone", cb);
        }
      };
    }
  };
}

export function sanitizeProviderEnv(raw: unknown): Partial<Record<ReaProviderEnvKey, string>> {
  const out: Partial<Record<ReaProviderEnvKey, string>> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ALLOWED_ENV_SET.has(k) || typeof v !== "string") continue;
    const clean = v.trim();
    if (clean && !clean.includes("\0") && clean.length <= 1024) {
      out[k as ReaProviderEnvKey] = clean;
    }
  }
  return out;
}

export function sanitizeReaConfig(raw: unknown): ReaPolicyConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_REA_CONFIG, providerEnv: {} };
  const rec = raw as Record<string, unknown>;
  const retention = rec.retentionDays === 0 || rec.retentionDays === 7 || rec.retentionDays === 30 ? rec.retentionDays : DEFAULT_REA_CONFIG.retentionDays;
  const rawEntry = typeof rec.entryPath === "string" ? rec.entryPath.trim().slice(0, 1024) : "";
  return {
    entryPath: rawEntry.includes("\0") ? "" : rawEntry,
    providerEnv: sanitizeProviderEnv(rec.providerEnv),
    ephemeral: rec.ephemeral === true,
    retentionDays: retention,
    redactOutputs: rec.redactOutputs !== false,
    noticeAcceptedAt: typeof rec.noticeAcceptedAt === "number" && Number.isFinite(rec.noticeAcceptedAt) ? rec.noticeAcceptedAt : null
  };
}

export function readReaConfig(file: string): ReaPolicyConfig {
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_REA_CONFIG, providerEnv: {} };
    return sanitizeReaConfig(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return { ...DEFAULT_REA_CONFIG, providerEnv: {} };
  }
}

export function writeReaConfig(file: string, config: ReaPolicyConfig): void {
  const safe = sanitizeReaConfig(config);
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(safe, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export interface CatalogCacheKey {
  entryPath: string;
  mtimeMs: number;
  size: number;
  version: string | null;
}

export function statCatalogKey(entryPath: string, version: string | null): CatalogCacheKey | null {
  try {
    const st = fs.statSync(entryPath);
    if (!st.isFile()) return null;
    return { entryPath, mtimeMs: Math.trunc(st.mtimeMs), size: st.size, version };
  } catch { return null; }
}

export function readCatalogCache(file: string, key: CatalogCacheKey | null): ReaToolDef[] | null {
  if (!key) return null;
  try {
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (
      raw.schema !== "luminara.rea-catalog/v2" ||
      raw.entryPath !== key.entryPath ||
      raw.mtimeMs !== key.mtimeMs ||
      raw.size !== key.size ||
      raw.version !== key.version ||
      !Array.isArray(raw.tools)
    ) {
      return null;
    }
    return raw.tools.filter((t): t is ReaToolDef => Boolean(t) && typeof t === "object" && typeof (t as ReaToolDef).name === "string");
  } catch { return null; }
}

export function writeCatalogCache(file: string, key: CatalogCacheKey | null, tools: ReaToolDef[]): void {
  if (!key) return;
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ schema: "luminara.rea-catalog/v2", ...key, tools }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    /* non-fatal cache write error */
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function revokeReasonToast(reason: string): string | null {
  if (reason === "cross-origin-navigation") return "REA detached after cross-origin navigation.";
  if (reason === "debugger-detached") return "REA detached because the tab debugger disconnected.";
  if (reason === "expired") return "REA tab inspection grant expired.";
  return null;
}
