// Runs the machine on the installed QEMU. Not part of smoke: it needs QEMU and a bootable live Linux ISO.
// node scripts/test-machine-real.mjs <image.iso> [cycles]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const [iso, cycles = "10"] = process.argv.slice(2);
assert(iso && fs.existsSync(iso), "Pass the path of a live Linux ISO.");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-machine-real-"));
const bundle = async (name, entry) => {
  const outfile = path.join(tmp, name + ".cjs");
  await build({ entryPoints: [path.join(root, "src/main", entry)], outfile, bundle: true, platform: "node", format: "cjs", logLevel: "error" });
  return outfile;
};
const machine = await bundle("machine", "machine.ts"), guard = await bundle("guard", "machine-guard.ts");
const { MachineManager, systemEngine } = createRequire(import.meta.url)(machine);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const home = path.join(tmp, "home"), runs = path.join(home, "runs");
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const hash = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Processes whose command line names this test's folder: guards and engines, nothing else on the computer. */
function ours() {
  const list = process.platform === "win32"
    ? execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)`t$($_.CommandLine)\" }"], { maxBuffer: 1 << 26 }).toString()
    : execFileSync("ps", ["-axo", "pid=,ppid=,comm=,args="], { maxBuffer: 1 << 26 }).toString().replace(/^ *(\d+) +(\d+) +(\S+) +/gm, "$1\t$2\t$3\t");
  const rows = list.split(/\r?\n/).map(line => line.split("\t")).filter(r => r.length > 3).map(([pid, ppid, name, ...args]) => ({ pid: +pid, ppid: +ppid, name, args: args.join(" ") }));
  const guards = rows.filter(r => r.args.includes(path.basename(tmp)) && r.args.includes("guard.cjs"));
  return { guard: guards.find(r => !r.name.includes("qemu"))?.pid, engine: rows.find(r => r.name.includes("qemu-system") && guards.some(g => g.pid === r.ppid))?.pid };
}
const until = async (check, what, ms = 15_000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error("Timed out: " + what); await sleep(50); } };
const test = async (name, run) => { const at = Date.now(); await run(); console.log(`  ok ${name} (${((Date.now() - at) / 1000).toFixed(1)}s)`); };

const manager = new MachineManager(home, () => systemEngine(guard), () => {});
const start = async () => { await manager.start("s"); assert.equal(manager.state("s").error, ""); assert.equal(manager.state("s").phase, "running"); };
const type = async text => {
  for (const c of text) {
    const code = { " ": "Space", "\n": "Enter", "/": "Slash", "=": "Equal", ";": "Semicolon" }[c] ?? (/\d/.test(c) ? "Digit" + c : "Key" + c.toUpperCase());
    await manager.input("s", [{ type: "key", code, down: true }]); await manager.input("s", [{ type: "key", code, down: false }]);
  }
};
const clean = () => { assert.deepEqual(fs.readdirSync(runs), []); assert.equal(manager.receipt("s").workingFilesDeleted, true); };

try {
  manager.setImage(iso);
  await test(`${cycles} start and close cycles leave nothing behind`, async () => {
    for (let i = 0; i < Number(cycles); i++) {
      await start();
      const { engine } = i ? {} : ours();
      await manager.frame("s", "");
      await manager.stop("you");
      clean();
      if (engine) await until(() => !alive(engine), "engine exit");
    }
    assert.deepEqual(ours(), { guard: undefined, engine: undefined });
  });

  await test("pictures from a real engine are whole, quick and never pile up", async () => {
    await start();
    const times = [];
    for (let i = 0; i < 200; i++) {
      const began = performance.now(), frame = await manager.frame("s", "");
      times.push(performance.now() - began);
      assert(frame && frame.width >= 640 && frame.rgb.length === frame.width * frame.height * 3, "a whole picture");
    }
    times.sort((a, b) => a - b);
    console.log(`     picture p50 ${times[100].toFixed(1)} ms, p95 ${times[190].toFixed(1)} ms`);
    assert(times[190] < 250, "pictures stay quick");
    await manager.stop("you"); clean();
  });

  await test("the time limit closes a real machine", async () => {
    await start();
    manager.run.endsAt = Date.now();
    await until(() => manager.state("s").phase === "idle", "time limit");
    assert.equal(manager.receipt("s").endedBy, "time limit"); clean();
  });

  await test("killing the engine closes the machine cleanly", async () => {
    await start();
    process.kill(ours().engine, "SIGKILL");
    await until(() => manager.state("s").phase === "idle", "engine death");
    assert.equal(manager.receipt("s").endedBy, "machine"); clean();
  });

  await test("killing the guard also ends the engine", async () => {
    await start();
    const { guard: guardPid, engine } = ours();
    process.kill(guardPid, "SIGKILL");
    await until(() => !alive(engine), "engine exit after guard death");
    await until(() => manager.state("s").phase === "idle", "guard death"); clean();
  });

  await test("killing Luminara ends everything", async () => {
    const script = `const { MachineManager, systemEngine } = require(process.argv[1]);
      const m = new MachineManager(process.argv[3], () => systemEngine(process.argv[2]), () => {});
      m.start("s").then(() => process.stdout.write(m.state("s").phase)); setInterval(() => {}, 1000);`;
    const app = spawn(process.execPath, ["-e", script, machine, guard, home], { stdio: ["ignore", "pipe", "inherit"] });
    assert.equal(String(await new Promise(resolve => app.stdout.once("data", resolve))), "running");
    const { guard: guardPid, engine } = ours();
    app.kill("SIGKILL");
    await until(() => !alive(engine) && !alive(guardPid) && fs.readdirSync(runs).length === 0, "clean-up after a crash");
  });

  await test("a guest that wipes its disk cannot change the system image", async () => {
    const disk = path.join(tmp, "system.qcow2");
    await systemEngine(guard).image(["convert", "-O", "qcow2", iso, disk]);
    const before = hash(disk);
    manager.setImage(disk);
    await start();
    const overlay = path.join(runs, fs.readdirSync(runs)[0], "changes.qcow2");
    await sleep(30_000);
    await type("root\n"); await sleep(3000);
    await type("dd if=/dev/zero of=/dev/sda bs=1000000 count=64 conv=fsync\n"); await sleep(6000);
    const wrote = fs.statSync(overlay).size;
    await manager.stop("you");
    console.log(`     guest wrote ${(wrote / 1e6).toFixed(0)} MB to the throwaway layer`);
    assert(wrote > 50e6, "the guest must have written to its disk");
    assert.equal(hash(disk), before); assert.equal(manager.receipt("s").imageUnchanged, true); clean();
  });
  console.log("[machine real] PASS");
} finally {
  await manager.stop("you");
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
