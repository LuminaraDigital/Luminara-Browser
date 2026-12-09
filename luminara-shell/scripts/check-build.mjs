import fs from "node:fs";
import path from "node:path";

function newest(file) {
  const stat = fs.statSync(file);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return Math.max(stat.mtimeMs, ...fs.readdirSync(file).map(name => newest(path.join(file, name))));
}

try {
  const inputs = ["src", "scripts/build-main.mjs", "vite.config.ts", "package-lock.json"];
  const outputs = ["dist/main/index.js", "dist/main/shell-preload.js", "dist/main/web-preload.js", "dist/renderer/index.html"];
  process.exitCode = Number(Math.max(...inputs.map(newest)) > Math.min(...outputs.map(newest)));
} catch {
  process.exitCode = 1;
}
