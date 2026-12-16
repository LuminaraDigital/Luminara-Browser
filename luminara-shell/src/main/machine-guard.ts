/**
 * Runs between Luminara and the engine. When Luminara goes away for any reason, including a crash,
 * this end of the pipe closes: the machine is killed and its working folder deleted straight away.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [folder, exe, ...args] = process.argv.slice(2);
const env = { ...process.env };
if (exe !== process.execPath) delete env.ELECTRON_RUN_AS_NODE;

const engine = spawn(exe, args, { env, windowsHide: true, stdio: ["pipe", "inherit", "inherit"] });
let abandoned = false;
const abandon = () => { abandoned = true; engine.kill("SIGKILL"); };

engine.once("error", error => { console.error(error.message); process.exit(1); });
engine.once("exit", code => {
  if (abandoned && path.basename(path.dirname(folder)) === "runs") {
    try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* removed at next launch */ }
  }
  process.exit(code ?? 1);
});
engine.stdin.on("error", () => undefined);
process.stdin.on("data", chunk => engine.stdin.write(chunk));
process.stdin.once("end", abandon);
process.stdin.once("error", abandon);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, abandon);
