// Optional packager script: installs pinned rea-agents@7.2.0 into luminara-shell/rea-runtime
// without modifying package-lock.json or stripping esbuild/rollup optional dependencies.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "7.2.0";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const prefix = path.resolve(__dirname, "..", "rea-runtime");

function findNpmCliJs() {
  const dirs = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"+|"+$/g, ""))
    .filter((d) => d && path.isAbsolute(d));
  const names = process.platform === "win32" ? ["npm.cmd", "npm"] : ["npm"];
  for (const dir of dirs) {
    for (const name of names) {
      const hit = path.join(dir, name);
      if (!fs.existsSync(hit)) continue;
      let resolved = hit;
      try { resolved = fs.realpathSync(hit); } catch { /* keep hit */ }
      if (resolved.endsWith("npm-cli.js") && fs.existsSync(resolved)) return resolved;
      for (const base of [dir, path.dirname(resolved)]) {
        for (const rel of ["node_modules/npm/bin/npm-cli.js", "../lib/node_modules/npm/bin/npm-cli.js"]) {
          const candidate = path.resolve(base, rel);
          if (fs.existsSync(candidate)) return candidate;
        }
      }
    }
  }
  return null;
}

const npmCli = findNpmCliJs();
if (!npmCli) {
  console.error("Could not locate npm-cli.js on PATH.");
  process.exit(1);
}
function isSupportedNode(ver) {
  const [maj, min, pat] = String(ver ?? "").trim().replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  return (maj === 22 && (min > 23 || (min === 23 && pat >= 4))) ||
    (maj === 24 && (min > 22 || (min === 22 && pat >= 1))) ||
    (maj === 26 && (min > 12 || (min === 12 && pat >= 1))) || maj > 26;
}
function resolveInstallNode() {
  if (isSupportedNode(process.versions.node)) return { cmd: process.execPath, env: process.env };
  try {
    const req = createRequire(import.meta.url);
    const electronBin = req("electron");
    if (typeof electronBin === "string" && fs.existsSync(electronBin)) {
      const electronEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
      const probe = spawnSync(electronBin, ["-p", "process.versions.node"], { env: electronEnv, encoding: "utf8", timeout: 5000, shell: false });
      if (probe.status === 0 && isSupportedNode(probe.stdout)) {
        return { cmd: electronBin, env: electronEnv };
      }
    }
  } catch { /* fall back to system Node */ }
  return { cmd: process.execPath, env: process.env };
}

fs.mkdirSync(prefix, { recursive: true });
const nodeRt = resolveInstallNode();
const res = spawnSync(
  nodeRt.cmd,
  [npmCli, "install", "--prefix", prefix, "--no-save", "--omit=optional", "--ignore-scripts", "--no-fund", "--no-audit", `rea-agents@${VERSION}`],
  { stdio: "inherit", cwd: prefix, env: nodeRt.env, shell: false, timeout: 300_000 }
);
if (res.status !== 0) {
  if (res.error) console.error("npm install failed to execute:", res.error.message);
  process.exit(res.status ?? 1);
}
const entry = path.join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
const pkgPath = path.join(prefix, "node_modules", "rea-agents", "package.json");
if (!fs.existsSync(pkgPath) || !fs.existsSync(entry)) {
  console.error(`Expected valid rea-agents@${VERSION} at ${entry} after install.`);
  process.exit(1);
}
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
if (pkg.name !== "rea-agents" || pkg.version !== VERSION) {
  console.error(`Expected rea-agents@${VERSION}, found ${pkg.name}@${pkg.version}.`);
  process.exit(1);
}
console.log(`Installed rea-agents@${pkg.version} into ${prefix}`);
