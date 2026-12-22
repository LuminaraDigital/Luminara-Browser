// node scripts/test-desktop-real.mjs path/to/live.iso
// Use a new test-only profile and a volatile key vault instead of OS secrets.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { build } from "esbuild";
const iso = process.argv[2];
assert(iso && fs.existsSync(iso));
const root = fs.mkdtempSync(path.join(os.tmpdir(),"luminara-desktop-test-"));
const keys = new Map();
const vault = {
  encryptString(text) {
    const token = randomBytes(32);
    keys.set(token.toString("hex"), text);
    return token;
  },
  decryptString(bytes) { return keys.get(bytes.toString("hex")); }
};
let manager;
try {
  await build({ entryPoints:["src/main/machine.ts","src/main/checkpoint-worker.ts","src/main/machine-guard.ts"], bundle:true, platform:"node",
    format:"cjs", outdir:root, outExtension:{".js":".cjs"} });
  const { MachineManager, systemEngine } = createRequire(import.meta.url)(path.join(root,"machine.cjs"));
  const create = () => new MachineManager(root,()=>systemEngine(path.join(root,"machine-guard.cjs")),()=>{},process.platform,vault);
  manager = create();
  manager.setImage(iso);
  const fixture=manager.workspace.drive("test");
  const fd=fs.openSync(fixture,"r+");
  try {
    const block=Buffer.alloc(2**20,0xa5);
    for(let i=1;i<=384;i++)fs.writeSync(fd,block,0,block.length,i*block.length);
  } finally {fs.closeSync(fd)}
  await manager.start("test",true,true,true);
  assert.equal(manager.state("test").error,"");
  await new Promise(resolve=>setTimeout(resolve,3000));
  assert(await manager.frame("test",""));
  assert.equal(await manager.workspace.verified("test","pi123456.odt"),false);
  const identity = manager.state("test").desktopId;
  const space = manager.workspace.folder("test");
  assert(!fs.existsSync(path.join(space,"LUMINARA.img")));
  const info = JSON.parse(await systemEngine(path.join(root,"machine-guard.cjs")).image(["info","--output=json",path.join(space,"LUMINARA.qcow2")]));
  assert.equal(info.encrypted,true);
  console.log("Base size",fs.statSync(path.join(space,"LUMINARA.qcow2")).size);
  // Drive the production interval without sleeping through a minute of guest boot.
  manager.run.desktop.next = 0;
  let stoppedAt;
  const qmp=manager.run.qmp;
  let stopUs,elapsedUs,burst;
  qmp.onRunState=(event,time)=>{
    if(event==="STOP")stopUs=time;
    else if(stopUs)elapsedUs=time-stopUs;
  };
  const command=qmp.run.bind(qmp);
  qmp.run=async (name,...args)=>{
    const value=await command(name,...args);
    if(name==="cont" && stoppedAt) console.log("QMP STOP to continue acknowledgement (ms)",Date.now()-stoppedAt);
    return value;
  };
  manager.check();
  const gate=qmp.onCheckpointStop;
  qmp.onCheckpointStop=()=>{
    gate();
    if(stoppedAt)return;
    stoppedAt=Date.now();
    burst=Promise.all([true,false].map(down=>manager.input("test",[{type:"key",code:"ShiftLeft",down}])));
    burst.catch(()=>{});
  };
  await manager.run.desktop.pending;

  await burst;
  assert(elapsedUs>=0);
  console.log("Guest STOP to RESUME by QEMU event timestamps (ms)",elapsedUs/1000);
  qmp.onRunState=undefined;
  qmp.run=command;
  assert(stoppedAt);
  const firstPoint=manager.state("test").checkpointAt;
  assert(firstPoint > 0);
  console.log("Layers",manager.run.drives.layers.frozen.flat().length);
  assert.equal(manager.run.drives.layers.frozen.flat().length,1);
  await qmp.run("block-dirty-bitmap-disable",{node:"workspace",name:"changes"});
  const delta=await manager.run.desktop.save(qmp,true);
  console.log("Incremental checkpoint",delta);
  const recentPoint=manager.state("test").checkpointAt;
  assert.equal(manager.run.drives.layers.frozen.flat().length,2);
  const point=fs.readdirSync(space).filter(n=>n.startsWith("point-")).sort().at(-1);
  const file=path.join(space,point,"LUMINARA.qcow2");
  assert.equal(fs.statSync(file,{bigint:true}).ino,fs.statSync(manager.run.drives.disks[0],{bigint:true}).ino);
  const run=manager.run, drives=run.drives, copy=drives.layers.link;
  assert.equal(fs.existsSync(path.join(run.folder,"ram.qcow2")),false);
  drives.layers.link=async()=>{throw Error("simulated full disk")};
  try {
    await assert.rejects(run.desktop.save(run.qmp,true),/simulated full disk/);
    assert.equal((await run.qmp.run("query-status")).running,true);
    assert.equal(manager.state("test").checkpointAt,recentPoint);
    assert.equal(run.desktop.paused,false);
  } finally {drives.layers.link=copy}
  assert(await manager.frame("test",""));
  await manager.run.drives.layers.compact(2);
  assert.equal(manager.run.drives.layers.frozen.flat().length,1);
  assert.equal(await manager.workspace.verified("test","pi123456.odt"),false);
  // Reproduce the exact on-disk interruption boundary: uncommitted pack
  // links, a torn index, and a stale run folder. Keep the real guard intact.
  const pending=fs.mkdtempSync(path.join(space,"pending-"));
  const previous=path.join(space,point);
  const pack=fs.readdirSync(previous).find(n=>n.endsWith(".bin"));
  fs.linkSync(path.join(previous,pack),path.join(pending,pack));
  fs.writeFileSync(path.join(pending,"desktop.v1.enc"),"LUM3");
  fs.linkSync(file,path.join(pending,"LUMINARA.qcow2"));
  const orphan=fs.mkdtempSync(path.join(root,"runs","interrupted-"));
  fs.writeFileSync(path.join(orphan,"legacy.enc"),"incomplete");
  manager.abandon();
  await new Promise(resolve=>setTimeout(resolve,1200));
  assert.equal(manager.state("test").error,"");
  assert.equal(manager.state("test").suspended,true);
  // The guard or the next startup reclaims the run, never the committed desktop.
  assert.equal(manager.state("other").suspended,false);
  manager = create();
  assert(!fs.existsSync(orphan));
  assert.equal(manager.state("test").checkpointAt,recentPoint);
  await assert.rejects(manager.start("test",false,true), /Resume/);
  const preload=manager.start("test",true,true,true,true);
  for(let i=0;i<600&&manager.state("test").warm==="preparing";i++)await new Promise(r=>setTimeout(r,100));
  assert.equal(manager.state("test").warm,"ready",manager.state("test").error);
  assert(!fs.existsSync(pending));
  assert(manager.run.drives.interrupted);
  assert(fs.existsSync(path.join(previous,pack)));
  assert.equal((await manager.run.qmp.run("query-status")).running,false);
  await manager.start("test",true,true,true);
  await preload;
  assert.equal(manager.state("test").error,"");
  assert.equal(manager.state("test").phase,"running");
  assert.equal(manager.state("test").suspended,false);
  assert.equal(manager.state("test").desktopId,identity);
  assert(manager.state("test").checkpointAt > 0);
  assert(await manager.frame("test",""));
  await manager.stop("time limit");
  assert.equal(manager.state("test").suspended,true);
  assert.deepEqual(fs.readdirSync(path.join(root,"runs")),[]);
  console.log("Real QEMU suspend, manager restart, resume and timer suspension passed");
} finally {
  manager?.abandon();
  await new Promise(resolve=>setTimeout(resolve,1300));
  fs.rmSync(root,{force:true,recursive:true,maxRetries:8,retryDelay:200});
}
