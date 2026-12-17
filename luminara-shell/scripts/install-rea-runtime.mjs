// Optional packager script: installs pinned rea-agents@6.5.0 into luminara-shell/rea-runtime
// without modifying package-lock.json or stripping esbuild/rollup optional dependencies.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "6.5.0";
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
fs.mkdirSync(prefix, { recursive: true });
const res = spawnSync(
  process.execPath,
  [npmCli, "install", "--prefix", prefix, "--no-save", "--omit=optional", "--ignore-scripts", "--no-fund", `rea-agents@${VERSION}`],
  { stdio: "inherit", cwd: prefix, shell: false }
);
if (res.status !== 0) process.exit(res.status ?? 1);
const entry = path.join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
const pkg = JSON.parse(fs.readFileSync(path.join(prefix, "node_modules", "rea-agents", "package.json"), "utf8"));
if (pkg.name !== "rea-agents" || !fs.existsSync(entry)) {
  console.error(`Expected valid rea-agents at ${entry} after install.`);
  process.exit(1);
}
console.log(`Installed rea-agents@${pkg.version} into ${prefix}`);
