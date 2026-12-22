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
await load("main/checkpoint-worker.ts",true);
fs.renameSync(path.join(tmp,"checkpoint-worker-main.cjs"),path.join(tmp,"checkpoint-worker.cjs"));
const { readPicture, Screen } = await load("main/screen.ts");
const guard = path.join(tmp, "machine-guard-main.cjs");
const until = async (check, what) => { for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(r => setTimeout(r, 20)); } throw new Error("Timed out: " + what); };
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("  ok " + name); };

try {
  const testVault = {
    encryptString: text => Buffer.from(text).reverse(),
    decryptString: bytes => Buffer.from(bytes).reverse().toString()
  };
  await test("snapshot round trip, tamper detection, binding and no partial restore", async () => {
    const { seal, unseal } = await load("main/desktop-snapshot.ts");
    const raw = path.join(tmp,"ram"), encrypted = raw+".enc", output = raw+".out";
    const binding = Buffer.from("space-one");
    fs.writeFileSync(raw,"unsaved marker".repeat(50000));
    await seal(raw,encrypted,binding,testVault);
    const bytes = fs.readFileSync(encrypted);
    assert.ok(!bytes.includes("unsaved marker"));
    const requireStream=await import("node:stream");
    const sink=()=>new (requireStream.Writable)({write(c,_,done){fs.appendFileSync(output,c);done()}});
    await unseal(encrypted,sink(),binding,testVault);
    assert.deepEqual(fs.readFileSync(output),fs.readFileSync(raw));
    fs.unlinkSync(output);
    await assert.rejects(unseal(encrypted,new requireStream.Writable({write(c,_,done){done()}}),Buffer.from("two"),testVault),/verify/);
    assert.ok(!fs.existsSync(output));
    bytes[bytes.length - 18] ^= 1;
    fs.writeFileSync(encrypted,bytes);
    await assert.rejects(unseal(encrypted,new requireStream.Writable({write(c,_,done){done()}}),binding,testVault),/verify/);
    assert.ok(!fs.existsSync(output));
  });
  await test("live stream authenticates frames, truncation, disk binding and encrypted temporary RAM", async()=>{
    const {capture,openLive,legacyCache}=await load("main/checkpoint-stream.ts");
    const {Readable,Writable}=await import("node:stream");
    const {randomBytes}=await import("node:crypto");
    const file=path.join(tmp,"live.enc"), binding=Buffer.from("drive and configuration");
    const marker=Buffer.from("unsaved Writer edits".repeat(100000));
    const data=Buffer.concat([marker,randomBytes(3*1024*1024)]);
    const old=legacyCache(file);
    try {
      await new Promise((resolve,reject)=>old.sink.on("error",reject).end(data,resolve));
      assert(!fs.readFileSync(file).includes(marker.subarray(0,64)));
    } finally {old.close()}
    assert(!fs.existsSync(file));
    await capture(Readable.from([data]),file,testVault,73,async()=>binding);
    const bytes=fs.readFileSync(file);
    const loadBytes=async()=>{
      const live=openLive(file,testVault,binding);
      assert.equal(live.desktopId,73);
      const result=[];
      try {
        await live.send(new Writable({write(chunk,_,done){result.push(chunk);done()}}));
        return Buffer.concat(result);
      } finally {live.close()}
    };
    assert.deepEqual(await loadBytes(),data);
    assert.throws(()=>openLive(file,testVault,Buffer.from("changed")));
    fs.writeFileSync(file,bytes.subarray(0,-1));
    await assert.rejects(loadBytes());
    bytes[100000]^=1;
    fs.writeFileSync(file,bytes);
    await assert.rejects(loadBytes());
  });
  await test("incremental memory writes only new blocks, reopens independently and rejects tampering",async()=>{
    const {MemoryStore}=await load("main/incremental-memory.ts");
    const {Readable,Writable}=await import("node:stream");
    const {randomBytes}=await import("node:crypto");
    const store=new MemoryStore(testVault), binding=Buffer.from("space one + drives");
    const data=randomBytes(8*1024*1024);
    const save=async()=>{
      const dir=fs.mkdtempSync(path.join(tmp,"ram-")),file=path.join(dir,"desktop.v1.enc");
      const delta=await store.save(Readable.from([data]),file,74,async()=>binding);
      delta.commit(dir);
      return {dir,file,delta};
    };
    const first=await save();
    data[1000]^=1;
    const second=await save();
    assert(second.delta.written<first.delta.written/5);
    const same=await save();
    assert.equal(same.delta.written,0);
    fs.rmSync(first.dir,{recursive:true});fs.rmSync(second.dir,{recursive:true});
    const reopen=async()=>{
      const blocks=[];
      const image=new MemoryStore(testVault).open(same.file,binding);
      await image.send(new Writable({write(b,_,done){blocks.push(b);done()}}));
      return Buffer.concat(blocks);
    };
    assert.deepEqual(await reopen(),data);
    const {prepareReader}=require(path.join(tmp,"checkpoint-worker.cjs"));
    // Repeated records span several workers and end in an incomplete batch.
    const index={...store.previous,parts:Array(12).fill(store.previous.parts).flat()};
    index.parts.push(index.parts[0]);
    const parallel=async()=>{
      const reader=prepareReader(index,same.dir,6);
      const out=[];
      try {for await(const b of reader.ordered())out.push(b)}
      finally {await reader.close()}
      return Buffer.concat(out);
    };
    const result=await parallel();
    for(let i=0;i<12;i++)assert(result.subarray(i*data.length,(i+1)*data.length).equals(data));
    const end=result.subarray(12*data.length);
    assert(end.length>0 && end.equals(data.subarray(0,end.length)));
    assert.throws(()=>store.open(same.file,Buffer.from("wrong space")));
    const pack=path.join(same.dir,fs.readdirSync(same.dir).find(n=>n.endsWith(".bin")));
    fs.truncateSync(pack,8);
    await assert.rejects(reopen());
    await assert.rejects(parallel());
  });
  await test("checkpoint input is ordered, batched and scoped to the live session",async()=>{
    const manager=new MachineManager(path.join(tmp,"input"),()=>null,()=>{});
    let release;
    const calls=[];
    const run=manager.run={spaceId:"a",phase:"running",qmp:{run:async(...args)=>calls.push(args)},
      desktop:{paused:true,ready:new Promise(r=>{release=r})}};
    const tap=()=>[true,false].map(down=>manager.input("a",[{type:"key",code:"KeyX",down}]));
    const pending=tap();
    assert.equal(calls.length,0);
    release();
    await Promise.all(pending);
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0][1].events.map(e=>e.data.down),[true,false]);
    run.desktop.ready=new Promise(r=>{release=r});
    const lost=tap();
    manager.run=null;
    release();
    await Promise.all(lost);
    assert.equal(calls.length,1);
  });
  await test("cold recovery claims only verified one-use blank layers, including after interrupted creation",async()=>{
    const {DriveReserve}=await load("main/drive-reserve.ts");
    const dir=fs.mkdtempSync(path.join(tmp,"reserve-"));
    let serial=0;
    const reserve=new DriveReserve(dir,"synthetic-key",async file=>fs.writeFileSync(file,String(++serial)));
    const dest=path.join(dir,"work"),blank=path.join(dir,"reserve-0.qcow2");
    await reserve.prepare(["1024"]);
    await reserve.take(dest,"1024",0);
    assert.equal(fs.readFileSync(dest,"utf8"),"1");
    assert(!fs.existsSync(blank));
    fs.unlinkSync(dest);
    await reserve.prepare(["1024"]);
    fs.writeFileSync(blank,"changed");
    await reserve.take(dest,"1024",0);
    assert.equal(fs.readFileSync(dest,"utf8"),"3");
    fs.unlinkSync(dest);
    fs.writeFileSync(blank+".tmp","torn");
    await reserve.take(dest,"1024",0);
    assert.equal(fs.readFileSync(dest,"utf8"),"4");
  });
  await test("partial checkpoints never replace a completed desktop, and setup failures leave the guest running", async () => {
    const { Drives, latest } = await load("main/machine-drives.ts");
    const { DesktopSnapshot } = await load("main/desktop-snapshot.ts");
    const dir = fs.mkdtempSync(path.join(tmp,"points-")), run = fs.mkdtempSync(path.join(tmp,"guest-"));
    const engine = {image:async()=>{}};
    const drives = new Drives(dir,run,testVault,engine,true,false);
    const stage = fs.mkdtempSync(path.join(dir,"pending-"));
    fs.writeFileSync(path.join(stage,"desktop.v1.enc"),"completed");
    fs.writeFileSync(path.join(stage,"LUMINARA.qcow2"),"encrypted disk");
    await drives.publish(stage);
    const prior = latest(dir);
    const partial = fs.mkdtempSync(path.join(dir,"pending-"));
    fs.writeFileSync(path.join(partial,"desktop.v1.enc.tmp"),"partial");
    assert.equal(latest(dir),prior);
    const snap = new DesktopSnapshot(testVault,drives,"test");
    snap.next=0;
    const calls=[], messages=[];
    const qmp={run:async cmd=>{calls.push(cmd);if(cmd==="object-add")throw Error("no space")}};
    const flags=[];
    snap.tick(qmp,msg=>{messages.push(msg);flags.push(!!snap.pending)});
    snap.tick(qmp,msg=>messages.push(msg));
    await snap.pending;
    assert.deepEqual(calls,["object-add","migrate-set-parameters","object-del"]);
    assert.deepEqual(flags,[true,false]);
    assert.equal(snap.paused,false);
    assert.ok(snap.next>Date.now());
    assert.match(messages.at(-1),/failed/);
    assert.equal(fs.readFileSync(path.join(latest(dir),"desktop.v1.enc"),"utf8"),"completed");
  });
  await test("guest power off commits the latest encrypted disks without stale RAM", async () => {
    const { Drives,latest,recoveryTime } = await load("main/machine-drives.ts");
    const dir = fs.mkdtempSync(path.join(tmp,"poweroff-")), run = fs.mkdtempSync(path.join(tmp,"desk-"));
    const drives = new Drives(dir,run,testVault,{},true,true);
    fs.writeFileSync(path.join(dir,"desktop.v1.enc"),"old");
    for (const disk of drives.disks) fs.writeFileSync(disk,"encrypted contents");
    await drives.keepFiles();
    assert.equal(recoveryTime(dir),0);
    const files = new Drives(dir,run,testVault,{},false,true);
    for (const disk of files.disks) {
      assert.equal(path.dirname(disk),latest(dir));
      assert.equal(fs.readFileSync(disk,"utf8"),"encrypted contents");
    }
  });
  await test("Pi doesn't trust task steps newer than the restored desktop", async () => {
    const { Workspace } = await load("main/workspace.ts");
    const w = new Workspace(path.join(tmp,"timeline"),testVault);
    const dir = path.dirname(w.drive("one"));
    const file = path.join(dir,"desktop.v1.enc");
    fs.writeFileSync(file,"image");
    fs.utimesSync(file,10,10);
    w.record("one",{at:1000,updatedAt:20000,task:"Type",steps:["typed"],session:5,result:"done"});
    w.reconcile("one");
    fs.utimesSync(file,30,30);
    assert.equal(w.history("one")[0].session,-1);
    assert.deepEqual(w.history("one")[0].steps,[]);
  });
  await test("drive conversion failure leaves the original untouched and cannot attach plaintext", async () => {
    const { Drives } = await load("main/machine-drives.ts");
    const dir = fs.mkdtempSync(path.join(tmp,"upgrade-"));
    const file = path.join(dir,"LUMINARA.img");
    fs.writeFileSync(file,"legacy data");
    const drives = new Drives(dir,tmp,testVault,{image:async()=>{throw Error("disk full")}},true,false);
    await assert.rejects(drives.prepare("settings"),/disk full/);
    assert.equal(fs.readFileSync(file,"utf8"),"legacy data");
    assert.ok(!fs.existsSync(path.join(dir,"drives.key")));
  });
  await test("legacy Pi history is retained when locked, migrated on unlock and bound to its Space", async () => {
    const { Workspace } = await load("main/workspace.ts");
    const dir = path.join(tmp,"oldTasks"), w = new Workspace(dir);
    const root = path.dirname(w.drive("alpha")), plain = path.join(root,"tasks.json"), sealed = path.join(root,"tasks.enc");
    const tasks = [{at:1,session:2,task:"open document",steps:[],result:"saved"}];
    fs.writeFileSync(plain,JSON.stringify(tasks));
    assert.throws(()=>w.read("alpha"),/secure storage/);
    assert.ok(fs.existsSync(plain));
    assert.deepEqual(new Workspace(dir,testVault).read("alpha"),tasks);
    assert.ok(!fs.existsSync(plain));
    assert.ok(!fs.readFileSync(sealed).includes("open document"));
    fs.copyFileSync(sealed,path.join(path.dirname(w.drive("beta")),"tasks.enc"));
    assert.throws(()=>new Workspace(dir,testVault).read("beta"),/Wrong task/);
    assert.throws(()=>new Workspace(dir).read("alpha"),/secure storage/);
  });

  await test("saved drives survive a restart and are only connected on request", async () => {
    const { Workspace } = await load("main/workspace.ts");
    const dir = path.join(tmp,"saved");
    const w = new Workspace(dir), drive = w.drive("../space");
    assert.ok(drive.startsWith(dir + path.sep));
    assert.notEqual(drive, w.drive("another"));
    const data = Buffer.alloc(258*512);
    const fd = fs.openSync(drive,"r+");
    fs.readSync(fd,data);
    assert.equal(fs.statSync(drive).size,1024**3);
    assert.equal(data[13],64);
    assert.equal(data.toString("ascii",43,51),"LUMINARA");
    assert.equal(data.readUInt16LE(510),0xaa55);
    const paths = { overlay:null, inbox:null };
    const profile = { ...shared.DEFAULT_PROFILE, image:"system.iso" };
    assert.ok(!qemu.machineArgs(profile, paths, "tcg").join(" ").includes("drive=workspace"));
    assert.ok(qemu.machineArgs(profile, {...paths, workspace:drive}, "tcg").join(" ").includes("drive=workspace"));
    assert.ok(!w.saved("../space","pi123456.odt"));
    const offset = 257*512+32;
    data.write("PI123456ODT",offset);
    data.writeUInt32LE(42,offset+28);
    fs.writeSync(fd,data,0,data.length,0); fs.closeSync(fd);
    const again = new Workspace(dir);
    assert.equal(again.drive("../space"),drive);
    assert.ok(again.saved("../space","pi123456.odt"));
    assert.ok(!again.saved("../space","../pi123456.odt"));
    assert.ok(!again.saved("another","pi123456.odt"));
    fs.truncateSync(drive,64*1024**2);
    assert.equal(fs.statSync(again.extra("../space")).size,1024**3);
    assert.ok(again.saved("../space","pi123456.odt"));
    fs.truncateSync(drive,42);
    assert.throws(()=>again.drive("../space"),/unexpected size/);
    assert.equal(fs.statSync(drive).size,42);
  });

  await test("Pi checkpoints update in place, restart, expire and forget by Space", async () => {
    const { Workspace } = await load("main/workspace.ts");
    const dir = path.join(tmp,"checkpoints"), w = new Workspace(dir,testVault);
    const disk = w.drive("one");
    for(let at=1;at<=25;at++) w.record("one",{task:"test",at,steps:[],result:"pending",session:7});
    w.record("one",{task:"test",at:25,steps:["Save As"],result:"saved",session:7});
    const fresh = new Workspace(dir,testVault);
    assert.equal(fresh.read("one").length,20);
    assert.equal(fresh.read("one")[0].result,"saved");
    assert.equal(fresh.read("one")[19].at,6);
    assert.deepEqual(fresh.read("two"),[]);
    fresh.forget("one");
    assert.deepEqual(new Workspace(dir).read("one"),[]);
    assert.ok(fs.existsSync(disk));
  });

  await test("Pi retries vision and resumes a partial save in place without approving a blocked dialog", async () => {
    const outfile = path.join(tmp, "pilot.cjs");
    await build({ entryPoints:[path.join(root,"src/main/pi-desktop.ts")], outfile, bundle:true, platform:"node",
      plugins:[{name:"mock-screen",setup(builder) {
        builder.onResolve({filter:/pi-vision$|^node:timers\/promises$/}, args=>({path:args.path,namespace:"test"}));
        builder.onLoad({filter:/.*/,namespace:"test"}, args=>({contents: args.path.includes("vision")
          ? "export const states=[]; export function filesVisible(){return states.shift()} export function surface(){const next=states.shift(); if(!next)throw Error();return next} export function decide(){throw Error()}"
          : "export const setTimeout=async()=>{}"}));
        builder.onLoad({filter:/pi-desktop\.ts$/}, args=>args.path.includes("main") ? {
          contents:fs.readFileSync(args.path,"utf8") + '\nexport {states} from "./pi-vision";',loader:"ts"
        } : undefined);
      }}] });
    const {desktopPilot,states} = require(outfile);
    const previous = {at:123,session:1,task:"Save Writer copy",steps:["Save As"],result:"Interrupted"};
    const state = {memory:[previous],image:{name:"debian-live-test-lxde.iso"},persistent:true,startedAt:1,phase:"running"};
    const events=[], records=[];
    const manager = {state:()=>state,isRunning:()=>true,frame:async()=>({}),input:async(_,keys)=>events.push(...keys),
      checkpoint:(_,item)=>records.push(item), workspace:{verified:()=>events.some(e=>e.code==="Enter")}};
    const pi = desktopPilot(manager,()=>"one",()=>{});
    const request={session:1,task:previous.task,resume:123};
    states.push("blocked");
    await pi.run(request);
    assert.equal(events.length,0);
    states.push(null,"saveAs");
    await pi.run(request);
    assert.ok(records.every(t=>t.at===123));
    assert.ok(records.some(t=>t.result.includes("Reconnecting")));
    assert.ok(records.at(-1).result.startsWith("Saved pi"));
    assert.equal(events.filter(e=>e.code==="Enter"&&e.down).length,1);
    assert.equal(events.filter(e=>e.code==="KeyS"&&e.down).length,1); // lowercase s in /user/
    state.full = true;
    states.push(true);
    events.length = 0;
    await pi.run({session:1,task:"Open files"});
    assert.equal(events.length,0);
    assert.equal(records.at(-1).result,"File manager is already open.");
    await assert.rejects(pi.run({...request,resume:987}),/no longer available/);
    state.full = true;
    let index = 0;
    manager.frame = async()=>({id:String(index++)});
    events.length = 0;
    states.push(false,"other","other","blocked","other");
    await pi.run({session:1,task:"Open files"});
    assert.ok(!events.some(e=>e.code==="Enter"));
    assert.match(records.at(-1).result,/empty app launcher/);
    events.length = 0;
    states.push(false,"other","launcher",false,true);
    await pi.run({session:1,task:"Open files"});
    assert.equal(events.filter(e=>e.code==="Enter"&&e.down).length,1);
    assert.equal(records.at(-1).result,"File manager is open.");
  });

  await test("Pi only accepts bounded guest controls and literal typing", async () => {
    const { validateAction, strokes, chord, attachmentLocation } = await load("shared/pi-desktop.ts");
    const accept = (action, value, x, y) => validateAction({ action, value, x, y }, "Type Hello 42");
    assert.throws(() => accept("click", "", 50, 1001));
    assert.throws(() => accept("double", "", NaN, 500));
    assert.throws(() => accept("click", "", 0, 0));
    const image = "debian-live-13.8.0-amd64-lxde.iso";
    assert.equal(attachmentLocation(image, "test file.txt"), "/media/user/YOUR FILE/");
    for (const name of ["../escape.txt", "file.exe", "run;bad.txt"]) assert.equal(attachmentLocation(image, name), null);
    assert.equal(attachmentLocation("other.iso", "file.txt"), null);
    assert.throws(() => accept("launch", "terminal"));
    assert.throws(() => accept("key", "constructor"));
    assert.throws(() => accept("type", "extra"));
    assert.equal(validateAction({ action: "type", value: "desktop ready" }, 'Then type "Pi desktop ready"').value, "Pi desktop ready");
    assert.throws(() => strokes("a\nb"));
    assert.equal(accept("type", "Hello 42").value, "Hello 42");
    assert.equal(accept("click", "", 500, 100).x, 500);
    assert.deepEqual(strokes("A")[0], chord("ShiftLeft", "KeyA"));
    assert.deepEqual(chord("AltLeft", "F2").map(e => e.down), [true, true, false, false]);
  });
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
    const closing = manager.stop("you");
    assert.equal(await manager.frame("work", ""), null);
    await closing;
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

  await test("storage limit stops a runaway guest write and deletes working files", async () => {
    await manager.start("work");
    const [folder] = fs.readdirSync(runs);
    fs.truncateSync(path.join(runs, folder, "changes.qcow2"), 8 * 1024 ** 3 + 4096);
    await until(() => manager.state("work").receipt, "storage limit");
    assert.equal(manager.receipt("work").endedBy, "storage limit");
    assert.equal(manager.receipt("work").workingFilesDeleted, true);
    assert.deepEqual(fs.readdirSync(runs), []);
  });

  await test("purgeSpace stops an active machine and removes only that Space's saved drives", async () => {
    manager.workspace.drive("work");
    const keptDrive = manager.workspace.drive("personal");
    await manager.start("work");
    await manager.purgeSpace("work");
    assert.equal(manager.state("work").phase, "idle");
    assert(!fs.existsSync(manager.workspace.folder("work")));
    assert(fs.existsSync(keptDrive));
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
