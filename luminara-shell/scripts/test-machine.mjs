import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-machine-"));
const require = createRequire(import.meta.url);
const load = async (file, buildOnly) => {
  const outfile = path.join(tmp, path.basename(file, ".ts") + "-" + path.basename(path.dirname(file)) + ".cjs");
  await build({ entryPoints: [path.join(root, "src", file)], outfile, bundle: true, platform: "node", format: "cjs", target: "node22", logLevel: "error" });
  return buildOnly ? null : require(outfile);
};
const shared = await load("shared/machine.ts"), qemu = await load("main/qemu.ts"), { MachineManager, engineEnv, launchGuarded } = await load("main/machine.ts");
await load("main/machine-guard.ts", true);
const { readPicture, Screen } = await load("main/screen.ts");
const guard = path.join(tmp, "machine-guard-main.cjs");
const until = async (check, what) => { for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(r => setTimeout(r, 20)); } throw new Error("Timed out: " + what); };
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("  ok " + name); };

try {
  await test("risky suffixes match the Forge router", () => {
    const python = fs.readFileSync(path.join(root, "../chromium-forge/forge/fallback_lanes.py"), "utf8");
    const listed = [.../_RISKY_SUFFIXES = \(([\s\S]*?)\n\)/.exec(python)[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(shared.ISOLATE_SUFFIXES, listed);
    assert(shared.needsIsolation("Setup.EXE") && !shared.needsIsolation("exe/notes.html"));
  });

  await test("profiles report newer versions and clamp limits", () => {
    const profile = { ...shared.DEFAULT_PROFILE, image: "/a.iso" };
    assert.deepEqual(shared.readProfile(JSON.stringify(profile)), profile);
    assert.throws(() => shared.readProfile(JSON.stringify({ schema: "luminara.sandbox/v2" })), /newer version/);
    assert.throws(() => shared.readProfile("{}"), /not a machine profile/);
    assert.throws(() => shared.readProfile(JSON.stringify({ ...profile, backend: "other" })), /engine/);
    assert.equal(shared.readProfile(JSON.stringify({ ...profile, memoryMb: 9e9, cpus: -4 })).memoryMb, 16384);
  });

  await test("arguments open no port, network or share, and never parse user paths", () => {
    for (const image of ["C:\\My, Images\\live,file=x.iso", "/home/a,b/disk.qcow2"]) {
      const args = qemu.machineArgs({ ...shared.DEFAULT_PROFILE, image }, { overlay: "/run/changes.qcow2", inbox: "/run/file" }, "tcg");
      assert.equal(args[args.indexOf("-nic") + 1], "none");
      assert.equal(args[args.indexOf("-qmp") + 1], "stdio");
      assert(!args.some(a => /^-(vnc|spice|netdev|net|monitor|serial|virtfs|chardev|gdb|s)$/.test(a) || /hostfwd|tcp:|websocket/.test(a)));
      const drives = args.flatMap((a, i) => a === "-blockdev" ? [JSON.parse(args[i + 1])] : []);
      assert.equal(drives[0].file.filename, image.endsWith(".iso") ? image : "/run/changes.qcow2");
      assert.equal(drives[1]["read-only"], true);
    }
  });

  await test("images that point at other host files are refused", () => {
    qemu.assertSelfContained("{}");
    for (const info of [{ "backing-filename": "/etc/passwd" }, { "format-specific": { data: { "data-file": "/etc/shadow" } } }]) {
      assert.throws(() => qemu.assertSelfContained(JSON.stringify(info)), /self-contained/);
    }
  });

  await test("input is bounded and unknown keys are dropped", () => {
    assert.deepEqual(qemu.inputEvents({ type: "move", x: 2, y: NaN }).map(e => e.data.value), [32767, 0]);
    assert.equal(qemu.qcode("KeyA"), "a");
    assert.equal(qemu.qcode("constructor"), null);
    assert.deepEqual(qemu.inputEvents({ type: "key", code: "Nope", down: true }), []);
    assert.deepEqual(qemu.inputEvents(null), []);
  });

  await test("pictures from the guest are checked before use", () => {
    assert.deepEqual(Buffer.from(readPicture(Buffer.from("P6\n1 1\n255\nabc")).rgb), Buffer.from("abc"));
    for (const bad of ["", "P6\n1 1\n255\nab", "P6\n0 1\n255\n", "P6\n99999 1\n255\nabc", "P5\n1 1\n255\nabc"]) assert.throws(() => readPicture(Buffer.from(bad)), /unreadable/);
  });

  await test("a picture that never arrives, arrives late, is oversized or outlives the machine is refused", async () => {
    const ppm = byte => Buffer.concat([Buffer.from("P6\n1 1\n255\n"), Buffer.from([byte, byte, byte])]);
    const net = await import("node:net");
    // A stand-in engine: replies to screendump, then optionally writes to the target like QEMU does.
    const engine = (write, delay = 0) => ({ run: async (_, { filename }) => {
      if (!write) return;
      if (process.platform !== "win32") return fs.writeFileSync(filename, write);
      setTimeout(() => { const socket = net.connect(filename, () => socket.end(write)); socket.on("error", () => undefined); }, delay);
    } });
    const folder = fs.mkdtempSync(path.join(tmp, "screen-"));
    const screen = new Screen(folder, process.platform);
    assert.deepEqual([...(await screen.capture(engine(ppm(7)))).rgb], [7, 7, 7]);
    if (process.platform === "win32") {
      const started = Date.now();
      await assert.rejects(screen.capture(engine(null)), /did not send a picture/);
      assert(Date.now() - started < 7000);
      // The first request times out; its picture turns up while the next request waits and must not be used.
      let stale;
      await assert.rejects(screen.capture({ run: async (_, { filename }) => { stale = filename; throw new Error("The machine did not answer."); } }));
      const second = screen.capture({ run: async () => { const late = net.connect(stale, () => late.end(ppm(1))); late.on("error", () => undefined); await new Promise(r => setTimeout(r, 100)); } });
      await assert.rejects(second, /did not send a picture/);
      assert.deepEqual([...(await screen.capture(engine(ppm(2), 50))).rgb], [2, 2, 2]);
      await assert.rejects(screen.capture(engine(Buffer.alloc(65 * 1024 * 1024))), /unreadable/);
      const pending = screen.capture(engine(null));
      await new Promise(r => setTimeout(r, 50));
      screen.close();
      await assert.rejects(pending, /stopped/);
      await assert.rejects(screen.capture(engine(ppm(3))), /stopped/);
    } else {
      await assert.rejects(screen.capture(engine(Buffer.alloc(65 * 1024 * 1024))), /unreadable/);
      screen.close();
    }
  });

  await test("a slow engine drops stale pointer moves but never keys or clicks", async () => {
    const manager = new MachineManager(path.join(tmp, "slow"), () => null, () => {});
    const sent = [];
    const qmp = { backlog: 5, run: async (_, args) => { sent.push(args.events.length); } };
    manager["run"] = { spaceId: "s", phase: "running", qmp };
    await manager.input("s", [{ type: "move", x: 1, y: 1 }]);
    await manager.input("s", [{ type: "move", x: 2, y: 2 }, { type: "key", code: "KeyA", down: false }]);
    qmp.backlog = 0;
    await manager.input("s", [{ type: "move", x: 3, y: 3 }]);
    assert.equal(sent.length, 2, "only the move-only batch under load was dropped");
  });

  await test("the engine inherits no secrets", () => {
    const env = engineEnv("/run", { PATH: "/bin", OPENAI_API_KEY: "x", HOME: "/me" });
    assert.deepEqual(env, { PATH: "/bin", TMPDIR: "/run", TEMP: "/run", TMP: "/run" });
  });

  // Lifecycle, against a scripted engine that speaks the protocol.
  const home = path.join(tmp, "profile"), runs = path.join(home, "runs");
  fs.mkdirSync(path.join(runs, "stranded"), { recursive: true });
  const engine = {
    launch: (args, env, folder) => launchGuarded(guard, process.execPath, [path.join(root, "scripts/fake-qemu.mjs"), ...args], env, folder),
    image: async args => { if (args[0] === "create") fs.writeFileSync(args.at(-1), ""); return "{}"; }
  };
  const mode = text => text ? fs.writeFileSync(path.join(home, "fake-mode"), text) : fs.rmSync(path.join(home, "fake-mode"), { force: true });
  const image = path.join(tmp, "base.qcow2"), file = path.join(tmp, "setup, v1.exe");
  fs.writeFileSync(image, "base"); fs.writeFileSync(file, "payload");
  let manager = new MachineManager(home, () => engine, () => {});

  await test("runs stranded by a crash are removed at launch", () => {
    assert.equal(manager.leftovers, 0);
    assert.deepEqual(fs.readdirSync(runs), []);
  });

  await test("a full session leaves nothing but a receipt", async () => {
    await assert.rejects(manager.start("work"), /system image/);
    manager.setImage(image);
    manager.offer("work", file, "a.example");
    manager.useWaiting("work", manager.state("work").waiting[0].id);
    await manager.start("work");
    assert.equal(manager.state("work").error, "");
    assert.equal(manager.state("work").phase, "running");
    const [folder] = fs.readdirSync(runs);
    assert.equal(fs.readFileSync(path.join(runs, folder, "file", "setup, v1.exe"), "utf8"), "payload");
    const first = await manager.frame("work", "");
    assert.deepEqual([first.width, first.height, first.rgb.length], [1024, 768, 1024 * 768 * 3]);
    if (process.platform === "win32") assert.deepEqual(fs.readdirSync(path.join(runs, folder)).filter(name => name.startsWith("screen")), [], "pictures stay off the disk");
    assert.equal(await manager.frame("work", first.id), null);
    await manager.input("work", [{ type: "move", x: 0.1, y: 0.1 }, { type: "key", code: "KeyA", down: true }]);
    assert.notEqual((await manager.frame("work", first.id)).id, first.id);
    await assert.rejects(manager.input("work", Array(65).fill({ type: "wheel", up: true })), /Invalid/);
    const before = manager.state("work").endsAt;
    manager.extend("work");
    assert.equal(manager.state("work").endsAt, before + 900000);
    await manager.stop("you");
    const receipt = manager.receipt("work");
    assert.deepEqual(fs.readdirSync(runs), []);
    assert.deepEqual([receipt.endedBy, receipt.network, receipt.workingFilesDeleted, receipt.imageUnchanged], ["you", "off", true, true]);
    assert.equal(receipt.file.sha256, createHash("sha256").update("payload").digest("hex"));
    assert.equal(fs.readFileSync(file, "utf8"), "payload");
    assert(!JSON.stringify(receipt).includes(tmp.replaceAll("\\", "\\\\")), "receipt must not contain host paths");
  });

  await test("commands wait their turn, so typing during screen updates is never lost", async () => {
    await manager.start("work");
    const before = await manager.frame("work", "");
    const tap = down => manager.input("work", [{ type: "key", code: "KeyL", down }]);
    await Promise.all([1, 2, 3, 4, 5].flatMap(() => [tap(true), manager.frame("work", ""), tap(false)]));
    assert.notEqual((await manager.frame("work", "")).id, before.id);
    await manager.stop("you");
  });

  await test("one Space cannot see or drive another Space's machine", async () => {
    manager.setFile("work", file);
    await manager.start("work");
    const other = manager.state("home");
    assert.deepEqual([other.phase, other.file, other.steps, other.receipt], ["elsewhere", null, [], null]);
    assert.throws(() => manager.frame("home", ""), /this Space/);
    await assert.rejects(manager.input("home", []), /this Space/);
    await assert.rejects(manager.start("home"), /already open/);
    await manager.stop("you");
  });

  await test("software boot is explicit and setup shows the active profile limits", async () => {
    assert.deepEqual(manager.state("work").resources, { cpus: 2, memoryMb: 2048, minutes: 30 });
    await manager.start("work", true);
    assert.equal(manager.state("work").acceleration, "tcg");
    await manager.stop("you");
    await manager.start("work");
    assert.notEqual(manager.state("work").acceleration, "tcg");
    await manager.stop("you");
  });

  await test("falls back to software when acceleration is missing, and says so", async () => {
    mode("no-accel");
    await manager.start("work");
    assert.equal(manager.state("work").acceleration, "tcg");
    assert(manager.state("work").steps.some(s => s.tone === "warn"));
    await manager.stop("you"); mode("");
  });

  await test("a refused start explains itself and cleans up", async () => {
    mode("refuse");
    await manager.start("work");
    assert.match(manager.state("work").error, /could not open image/);
    assert.equal(manager.state("work").phase, "idle");
    assert.deepEqual(fs.readdirSync(runs), []); mode("");
  });

  await test("a machine that ignores quit is killed", async () => {
    mode("hang");
    await manager.start("work"); await manager.stop("you");
    assert.equal(manager.receipt("work").workingFilesDeleted, true); mode("");
  });

  await test("a guest shutdown and an expired lease both dispose", async () => {
    await manager.start("work");
    await manager.input("work", [{ type: "key", code: "F12", down: true }]).catch(() => {});
    await until(() => manager.state("work").receipt, "guest shutdown");
    assert.equal(manager.receipt("work").endedBy, "machine");
    await manager.start("work");
    const now = Date.now; Date.now = () => now() + 31 * 60_000;
    try { await until(() => manager.state("work").receipt, "lease"); } finally { Date.now = now; }
    assert.equal(manager.receipt("work").endedBy, "time limit");
  });

  await test("closing while starting cannot strand or kill another run", async () => {
    const starting = manager.start("work");
    await manager.stop("you"); await starting;
    assert.equal(manager.state("work").phase, "idle");
    assert.deepEqual(fs.readdirSync(runs), []);
    await manager.start("work");
    assert.equal(manager.state("work").phase, "running");
    manager.abandon();
    await until(() => fs.readdirSync(runs).length === 0, "abandoned run");
  });

  await test("a crash of Luminara itself kills the machine and deletes its files", async () => {
    const folder = path.join(runs, "crashed");
    fs.mkdirSync(folder);
    const script = `const { spawn } = require("node:child_process");
      const [guard, folder, fake] = process.argv.slice(1);
      spawn(process.execPath, [guard, folder, process.execPath, fake], { env: { ...process.env, TMPDIR: folder }, detached: true, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] })
        .stdout.on("data", () => process.stdout.write("up"));`;
    const app = spawn(process.execPath, ["-e", script, guard, folder, path.join(root, "scripts/fake-qemu.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise(resolve => app.stdout.once("data", resolve));
    const { pid } = JSON.parse(fs.readFileSync(path.join(home, "fake-launch.json"), "utf8"));
    app.kill("SIGKILL");
    await until(() => !fs.existsSync(folder), "crashed run folder");
    assert.throws(() => process.kill(pid, 0), "the engine process must be gone");
  });

  await test("a newer profile is reported and left intact", () => {
    const newer = JSON.stringify({ schema: "luminara.sandbox/v9" });
    fs.writeFileSync(path.join(home, "profile.json"), newer);
    manager = new MachineManager(home, () => engine, () => {});
    assert.match(manager.state("work").error, /newer version/);
    assert.equal(fs.readFileSync(path.join(home, "profile.json"), "utf8"), newer);
  });
  console.log(`[machine] ${passed} tests PASS`);
} finally {
  await new Promise(r => setTimeout(r, 200));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
}
