import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {engineCandidates} from "./qemu";
import type {Engine} from "./machine";
/** Starts an engine behind the guard, which outlives a crash of this process just long enough to clean up. */
export function launchGuarded(guard: string, exe: string, args: string[], env: NodeJS.ProcessEnv, folder: string) {
  return spawn(process.execPath, [guard, folder, exe, ...args],
    // Detached: Windows otherwise kills the guard together with this process, before it can clean up.
    { env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, detached: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
}

/** Closing the pipe makes the guard kill the engine. Killing the guard itself would strand the engine. */
export const halt = (child: ChildProcessWithoutNullStreams | null) => { child?.stdin.end(); };

export function systemEngine(guard: string, platform = process.platform, env = process.env): Engine | null {
  const exe = engineCandidates(platform, env).find(candidate => fs.existsSync(candidate));
  if (!exe) return null;
  const imageTool = path.join(path.dirname(exe), platform === "win32" ? "qemu-img.exe" : "qemu-img");
  return {
    launch: (args, childEnv, folder) => launchGuarded(guard, exe, args, childEnv, folder),
    image: async args => (await promisify(execFile)(imageTool, args, { windowsHide: true, timeout: 180_000 })).stdout
  };
}

/** The engine gets a working folder and the variables it needs to load. No keys or tokens are inherited. */
export function engineEnv(folder: string, env = process.env): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(["PATH", "Path", "SystemRoot", "LD_LIBRARY_PATH"].flatMap(k => env[k] ? [[k, env[k]]] : []));
  return { ...kept, TMPDIR: folder, TEMP: folder, TMP: folder };
}

