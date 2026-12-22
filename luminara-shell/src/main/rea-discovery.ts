import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REA_INSTALL_HINT, REA_PINNED_VERSION, type ReaBinarySource } from "../shared/rea";
export { REA_INSTALL_HINT, REA_PINNED_VERSION };

export interface ReaDiscoveryOptions {
  overridePath?: string;
  isPackaged?: boolean;
  appPath?: string;
  resourcesPath?: string;
  userDataPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export interface ReaDiscoveryResult {
  installed: boolean;
  entryPath: string | null;
  version: string | null;
  source: ReaBinarySource;
}

export interface NodeRuntimeInfo {
  command: string | null;
  env: NodeJS.ProcessEnv;
  version: string | null;
  source: "system" | "electron-bundled" | "none";
  supported: boolean;
  sqliteSupported: boolean;
  error?: string;
}

function isFile(filePath: string): boolean {
  try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

function readPackageMeta(pkgPath: string): { name: string; version: string | null } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    if (typeof raw.name !== "string") return null;
    return { name: raw.name, version: typeof raw.version === "string" ? raw.version : null };
  } catch { return null; }
}

function readVersionNear(entryPath: string): string | null {
  for (const rel of ["../package.json", "package.json"]) {
    const meta = readPackageMeta(path.resolve(path.dirname(entryPath), rel));
    if (meta?.version) return meta.version;
  }
  return null;
}

function parseSemver(v: string | null): [number, number, number] {
  const parts = (v ?? "").replace(/^v/i, "").split("-")[0].split(".").map((n) => Number.parseInt(n, 10));
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function compareSemverDesc(a: string | null, b: string | null): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pb[i] !== pa[i]) return pb[i] - pa[i];
  }
  return 0;
}

function semverGte(a: [number, number, number], b: [number, number, number]): boolean {
  return a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] >= b[2];
}
function requiresRea7Node(reaVersion?: string | null): boolean {
  if (!reaVersion) return true;
  const [maj] = parseSemver(reaVersion);
  return maj === 0 || maj >= 7;
}
/** 7.x: ^22.23.4 || ^24.22.1 || >=26.12.1; 6.x: ^22.19.0 || ^24.11.0 || >=26.0.0 */
export function isSupportedNodeVersion(version: string | null, reaVersion?: string | null): boolean {
  const p = parseSemver(version);
  if (requiresRea7Node(reaVersion)) {
    return p[0] === 22 ? semverGte(p, [22, 23, 4]) : p[0] === 24 ? semverGte(p, [24, 22, 1]) : p[0] === 26 ? semverGte(p, [26, 12, 1]) : p[0] > 26;
  }
  return p[0] === 22 ? semverGte(p, [22, 19, 0]) : p[0] === 24 ? semverGte(p, [24, 11, 0]) : p[0] >= 26;
}

/** Matches REA native SQLite requirement: ^24.15.0 || >=26.0.0 */
export function supportsNativeSqlite(version: string | null): boolean {
  const [maj, min] = parseSemver(version);
  if (maj === 24) return min >= 15;
  return maj >= 26;
}

const MAX_HASH_BYTES = 50 * 1024 * 1024;
const DEFAULT_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

export function computeFileSha256(filePath: string): string | null {
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > MAX_HASH_BYTES) return null;
    fd = fs.openSync(filePath, "r");
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(65_536);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function findOnPath(
  binName: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (!binName || binName.includes("/") || binName.includes("\\") || binName.includes("\0")) return [];
  const rawPath = platform === "win32" ? (env.PATH ?? env.Path ?? env.path ?? "") : (env.PATH ?? "");
  if (!rawPath) return [];
  const delim = platform === "win32" ? ";" : ":";
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const exts = platform === "win32"
    ? (pathApi.extname(binName) ? [""] : (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.trim()).filter(Boolean))
    : [""];
  const seen = new Set<string>();
  const hits: string[] = [];
  for (const rawDir of rawPath.split(delim)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, "");
    // Skip empty/relative entries (including ".") to prevent CWD binary planting.
    if (!dir || dir === "." || dir === "./" || dir === ".\\" || !pathApi.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = pathApi.join(dir, `${binName}${ext}`);
      const key = platform === "win32" ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!isFile(candidate)) continue;
      if (platform !== "win32" && platform === process.platform) {
        try { fs.accessSync(candidate, fs.constants.X_OK); } catch { continue; }
      }
      hits.push(candidate);
    }
  }
  return hits;
}

export function managedRuntimeDir(userDataPath: string): string {
  return path.join(userDataPath, "rea-runtime");
}

/** Locate an installed local rea-agents entrypoint without downloading from the network. */
export function discoverReaBinary(opts: ReaDiscoveryOptions = {}): ReaDiscoveryResult {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? os.homedir();

  const override = opts.overridePath?.trim();
  if (override) {
    if (isFile(override)) {
      const resolved = path.resolve(override);
      return { installed: true, entryPath: resolved, version: readVersionNear(resolved), source: "override" };
    }
    return { installed: false, entryPath: null, version: null, source: "override-missing" };
  }

  if (!opts.isPackaged && env.LUMINARA_REA_ENTRY?.trim() && isFile(env.LUMINARA_REA_ENTRY.trim())) {
    const resolved = path.resolve(env.LUMINARA_REA_ENTRY.trim());
    return { installed: true, entryPath: resolved, version: readVersionNear(resolved), source: "env" };
  }

  const bundledCandidates: string[] = [];
  if (opts.appPath) {
    bundledCandidates.push(
      path.join(opts.appPath, "rea-runtime", "node_modules", "rea-agents", "scripts", "rea.mjs"),
      path.join(opts.appPath, "node_modules", "rea-agents", "scripts", "rea.mjs")
    );
  }
  if (opts.resourcesPath) {
    bundledCandidates.push(
      path.join(opts.resourcesPath, "rea-runtime", "node_modules", "rea-agents", "scripts", "rea.mjs"),
      path.join(opts.resourcesPath, "app.asar.unpacked", "node_modules", "rea-agents", "scripts", "rea.mjs")
    );
  }
  for (const candidate of bundledCandidates) {
    if (isFile(candidate)) {
      return { installed: true, entryPath: candidate, version: readVersionNear(candidate), source: "bundled" };
    }
  }

  if (opts.userDataPath) {
    const managed = path.join(managedRuntimeDir(opts.userDataPath), "node_modules", "rea-agents", "scripts", "rea.mjs");
    if (isFile(managed)) {
      return { installed: true, entryPath: managed, version: readVersionNear(managed), source: "managed" };
    }
  }

  const globalCandidates =
    platform === "win32" && env.APPDATA
      ? [path.join(env.APPDATA, "npm", "node_modules", "rea-agents", "scripts", "rea.mjs")]
      : [
          "/usr/local/lib/node_modules/rea-agents/scripts/rea.mjs",
          "/opt/homebrew/lib/node_modules/rea-agents/scripts/rea.mjs",
          path.join(home, ".npm-global", "lib", "node_modules", "rea-agents", "scripts", "rea.mjs")
        ];
  for (const candidate of globalCandidates) {
    if (isFile(candidate)) {
      return { installed: true, entryPath: candidate, version: readVersionNear(candidate), source: "global-npm" };
    }
  }

  for (const bin of ["rea", "rea-agents"]) {
    for (const hit of findOnPath(bin, platform, env)) {
      if (platform === "win32" && /\.(cmd|bat|ps1)$/i.test(hit)) {
        const sibling = path.join(path.dirname(hit), "node_modules", "rea-agents", "scripts", "rea.mjs");
        if (isFile(sibling)) {
          return { installed: true, entryPath: sibling, version: readVersionNear(sibling), source: "path" };
        }
        continue;
      }
      let resolved = hit;
      try { resolved = fs.realpathSync(hit); } catch { /* keep original path */ }
      if (isFile(resolved)) {
        return { installed: true, entryPath: resolved, version: readVersionNear(resolved), source: "path" };
      }
    }
  }

  const npxRoot =
    platform === "win32" && env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, "npm-cache", "_npx")
      : path.join(home, ".npm", "_npx");
  try {
    if (fs.existsSync(npxRoot) && fs.statSync(npxRoot).isDirectory()) {
      const hits: Array<{ entryPath: string; version: string | null }> = [];
      for (const dir of fs.readdirSync(npxRoot, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const pkgDir = path.join(npxRoot, dir.name, "node_modules", "rea-agents");
        const entry = path.join(pkgDir, "scripts", "rea.mjs");
        const meta = readPackageMeta(path.join(pkgDir, "package.json"));
        if (meta?.name === "rea-agents" && isFile(entry)) {
          hits.push({ entryPath: entry, version: meta.version });
        }
      }
      hits.sort((a, b) => compareSemverDesc(a.version, b.version));
      if (hits[0]) {
        return { installed: true, entryPath: hits[0].entryPath, version: hits[0].version, source: "npx-cache" };
      }
    }
  } catch { /* ignore unreadable cache */ }

  return { installed: false, entryPath: null, version: null, source: "none" };
}

function probeNodeVersion(exe: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const out = execFileSync(exe, ["-p", "process.versions.node"], {
      env,
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
    const clean = out.trim().split(/\r?\n/)[0]?.trim() ?? "";
    return /^\d+\.\d+\.\d+/.test(clean) ? clean : null;
  } catch { return null; }
}

let cachedRuntime: { key: string; info: NodeRuntimeInfo } | null = null;

export function resolveNodeRuntime(
  platform: NodeJS.Platform = process.platform,
  opts: { probe?: (exe: string, env: NodeJS.ProcessEnv) => string | null; skipCache?: boolean; env?: NodeJS.ProcessEnv; reaVersion?: string | null } = {}
): NodeRuntimeInfo {
  const baseEnv = opts.env ?? process.env;
  const targetRea = opts.reaVersion ?? REA_PINNED_VERSION;
  const cacheKey = `${platform}:${targetRea}:${baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path ?? ""}:${baseEnv.PATHEXT ?? ""}:${process.execPath}`;
  if (!opts.skipCache && cachedRuntime && cachedRuntime.key === cacheKey) return cachedRuntime.info;

  const probe = opts.probe ?? probeNodeVersion;
  const cleanEnv: NodeJS.ProcessEnv = { ...baseEnv };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;

  const candidates: Array<{ command: string; env: NodeJS.ProcessEnv; version: string | null; source: "system" | "electron-bundled" }> = [];
  for (const hit of findOnPath("node", platform, cleanEnv).filter((p) => !/\.(cmd|bat|ps1)$/i.test(p)).slice(0, 3)) {
    candidates.push({ command: hit, env: cleanEnv, version: probe(hit, cleanEnv), source: "system" });
  }
  const hasEqualOrNewerSystem = !opts.probe && candidates.some(
    (c) => isSupportedNodeVersion(c.version, targetRea) && supportsNativeSqlite(c.version) && compareSemverDesc(c.version, process.versions.node) <= 0
  );
  if (!hasEqualOrNewerSystem) {
    const electronEnv = { ...cleanEnv, ELECTRON_RUN_AS_NODE: "1" };
    // Probe process.execPath explicitly instead of assuming the Electron RunAsNode fuse is enabled.
    const electronVer = probe(process.execPath, electronEnv);
    if (electronVer) {
      candidates.push({ command: process.execPath, env: electronEnv, version: electronVer, source: "electron-bundled" });
    }
  }

  const supported = candidates.filter((c) => isSupportedNodeVersion(c.version, targetRea));
  supported.sort((a, b) => {
    const sa = supportsNativeSqlite(a.version) ? 1 : 0;
    const sb = supportsNativeSqlite(b.version) ? 1 : 0;
    if (sb !== sa) return sb - sa;
    const verCmp = compareSemverDesc(a.version, b.version);
    if (verCmp !== 0) return verCmp;
    if (a.source !== b.source) return a.source === "system" ? -1 : 1;
    return 0;
  });

  const best = supported[0];
  let info: NodeRuntimeInfo;
  if (best) {
    info = {
      command: best.command,
      env: best.env,
      version: best.version,
      source: best.source,
      supported: true,
      sqliteSupported: supportsNativeSqlite(best.version)
    };
  } else {
    const found = candidates.map((c) => `${c.source}=${c.version ?? "unknown"}`).join(", ");
    info = {
      command: null,
      env: cleanEnv,
      version: candidates[0]?.version ?? null,
      source: "none",
      supported: false,
      sqliteSupported: false,
      error: requiresRea7Node(targetRea)
        ? `REA ${targetRea} requires Node ^22.23.4, ^24.22.1, or >=26.12.1 (found: ${found || "none"}).`
        : `REA requires Node ^22.19.0, ^24.11.0, or >=26.0.0 (found: ${found || "none"}).`
    };
  }

  if (!opts.skipCache) cachedRuntime = { key: cacheKey, info };
  return info;
}

function findNpmCliJs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const hit of findOnPath(platform === "win32" ? "npm.cmd" : "npm", platform, env)) {
    let resolved = hit;
    try { resolved = fs.realpathSync(hit); } catch { /* keep hit */ }
    if (resolved.endsWith("npm-cli.js") && isFile(resolved)) return resolved;
    for (const dir of [path.dirname(hit), path.dirname(resolved)]) {
      for (const rel of ["node_modules/npm/bin/npm-cli.js", "../lib/node_modules/npm/bin/npm-cli.js"]) {
        const candidate = path.resolve(dir, rel);
        if (isFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

/** Explicitly install pinned rea-agents into an isolated prefix under userData/rea-runtime. */
export async function installManagedRea(
  userDataPath: string,
  version = REA_PINNED_VERSION,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<string> {
  if (opts.signal?.aborted) throw new Error("REA install cancelled.");
  const runtime = resolveNodeRuntime(process.platform, { reaVersion: version });
  if (!runtime.supported || !runtime.command) {
    throw new Error(runtime.error ?? "No supported Node.js runtime found.");
  }
  const npmCli = findNpmCliJs(process.platform, process.env);
  if (!npmCli) {
    throw new Error("npm was not found on PATH. Install Node.js/npm or point Locate rea.mjs at an existing package.");
  }
  const prefix = managedRuntimeDir(userDataPath);
  fs.mkdirSync(prefix, { recursive: true });
  const args = [
    npmCli, "install", "--prefix", prefix, "--no-save", "--no-audit", "--no-fund",
    "--omit=optional", "--ignore-scripts", `rea-agents@${version}`
  ];
  const timeoutMs = Number.isFinite(opts.timeoutMs)
    ? Math.max(5_000, Math.min(opts.timeoutMs!, 30 * 60 * 1000))
    : DEFAULT_INSTALL_TIMEOUT_MS;

  await new Promise<void>((resolve, reject) => {
    const child = spawn(runtime.command!, args, {
      env: runtime.env,
      cwd: prefix,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };
    const terminate = () => { try { child.kill(); } catch { /* ignore */ } };
    const onAbort = () => { terminate(); finish(new Error("REA install cancelled.")); };
    const timer = setTimeout(() => {
      terminate();
      finish(new Error(`npm install timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    timer.unref();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString("utf8")).slice(-2000); });
    child.once("error", (err) => finish(err));
    child.once("close", (code) => {
      if (code === 0) finish();
      else finish(new Error(`npm install failed (${code}): ${stderr.trim().slice(-280)}`));
    });
  });

  const entry = path.join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
  const meta = readPackageMeta(path.join(prefix, "node_modules", "rea-agents", "package.json"));
  if (meta?.name !== "rea-agents" || !isFile(entry)) {
    throw new Error("Installed package did not contain expected rea-agents/scripts/rea.mjs.");
  }
  return entry;
}

export function removeManagedRea(userDataPath: string): void {
  fs.rmSync(managedRuntimeDir(userDataPath), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 8) return text;
  return text.split(secret).join("[REDACTED]");
}
