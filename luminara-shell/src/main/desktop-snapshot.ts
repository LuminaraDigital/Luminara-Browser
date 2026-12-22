import { constants, createZstdCompress, createZstdDecompress } from "node:zlib";
import { transfer } from "./checkpoint-worker";
import { receive } from "./live-migration";
import { incremental, MemoryStore } from "./incremental-memory";
import { legacyCache, live, openLive } from "./checkpoint-stream";
import { Transform, type Writable } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import type { Drives } from "./machine-drives";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";

import type { Qmp } from "./qemu";
import type { MachineProfile } from "../shared/machine";

export interface Vault {
  encryptString(text: string): Buffer;
  decryptString(data: Buffer): string;
}

export async function seal(source: string, target: string, aad: Buffer, vault: Vault, desktopId = Date.now()) {
  const key = randomBytes(32), nonce = randomBytes(12);
  const wrapped = vault.encryptString(JSON.stringify({ key: key.toString("base64"), desktopId, size:fs.statSync(source).size, codec:"zstd" }));
  const header = Buffer.alloc(16);
  header.writeUInt32BE(wrapped.length);
  nonce.copy(header, 4);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  key.fill(0);
  cipher.setAAD(aad);
  const tmp = target + ".tmp";
  try {
    fs.writeFileSync(tmp, Buffer.concat([header, wrapped]), { mode: 0o600 });
    const pack = createZstdCompress({chunkSize:2**20,params:{[constants.ZSTD_c_compressionLevel]:1}});
    await pipeline(fs.createReadStream(source,{highWaterMark:2**20}), pack, cipher,
      fs.createWriteStream(tmp, { flags:"a", highWaterMark:2**20 }));
    fs.appendFileSync(tmp, cipher.getAuthTag(), { flush: true });
    fs.renameSync(tmp, target);
  } finally { fs.rmSync(tmp, { force: true }); }
}

export async function unseal(source: string, out: Writable, aad: Buffer, vault: Vault) {
  const size = fs.statSync(source).size;
  const fd = fs.openSync(source, "r");
  const header = Buffer.alloc(16), tag = Buffer.alloc(16);
  let wrapped: Buffer;
  try {
    fs.readSync(fd, header, 0, 16, 0);
    const n = header.readUInt32BE();
    if (!n || n > 65536 || size <= n + 32) throw Error("Invalid desktop snapshot.");
    wrapped = Buffer.alloc(n);
    fs.readSync(fd, wrapped, 0, n, 16);
    fs.readSync(fd, tag, 0, 16, size - 16);
  } finally { fs.closeSync(fd); }
  const secret = vault.decryptString(wrapped);
  const record = secret.startsWith("{") ? JSON.parse(secret) : {key:secret, desktopId:Date.now()};
  if (!Number.isSafeInteger(record.desktopId)) throw Error("Invalid desktop ID.");
  const key = Buffer.from(record.key, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key, header.subarray(4));
  key.fill(0);
  cipher.setAAD(aad);
  cipher.setAuthTag(tag);
  try {
    const sourceStream = fs.createReadStream(source,{highWaterMark:2**20,start:16+wrapped.length,end:size-17});

    if (record.codec === "zstd") {
      let left = record.size;
      const limit = new Transform({transform(chunk,_,done) {
        left -= chunk.length;
        done(left < 0 ? Error("Oversized image") : null, chunk);
      }});
      await pipeline(sourceStream,cipher,createZstdDecompress({chunkSize:2**20}),limit,out);
      if (left !== 0) throw Error("Incomplete image");
    } else await pipeline(sourceStream,cipher,out);
    return record.desktopId as number;
  } catch {
    throw Error("Cannot verify desktop. Check the system image, saved drives and OS account.");
  }
}

export function bindingConfig(dir:string, profile:MachineProfile, stamp:string) {
  return JSON.stringify(["desktop-v1",path.basename(dir),profile.image,stamp,profile.cpus,profile.memoryMb]);
}

export class DesktopSnapshot {
  readonly restoring:boolean;
  warm?:"preparing"|"ready";
  private releaseWarm?:()=>void;
  resume() {
    this.warm=undefined;
    this.releaseWarm?.();
  }

  private readonly disk:string;
  private memory:MemoryStore;
  desktopId = Date.now();
  next = Infinity;
  pending?: Promise<void>;
  paused = false;
  private release?:()=>void;
  ready = Promise.resolve();
  private unpause() {
    this.paused = false;
    this.release?.();
  }
  constructor(private vault:Vault, private drives:Drives, private config:string) {
    this.memory=new MemoryStore(vault);
    this.disk = path.join(drives.source,"desktop.v1.enc");

    this.restoring = fs.existsSync(this.disk);
  }
  async restore(qmp:Qmp,onReady?:()=>void,cancelled?:()=>boolean,configured=Promise.resolve()) {
    const binding = await this.drives.oldBinding(this.config) ?? await this.drives.digest(this.drives.layers?.frozen.flat(),this.config);
    if(incremental(this.disk)) {
      const image=this.memory.open(this.disk,binding);
      this.desktopId=image.desktopId;
      await transfer(qmp,this.drives.folder,this.memory,this.vault,this.desktopId,undefined,undefined,configured);
    } else if(live(this.disk)) {
      await configured;
      const image=openLive(this.disk,this.vault,binding);
      try {
        this.desktopId=image.desktopId;
        await receive(qmp,this.drives.folder,image.send);
      } finally {image.close()}
    } else {
      await configured;
      const cache=legacyCache(path.join(this.drives.folder,"legacy.enc"));
      try {
        this.desktopId=await unseal(this.disk,cache.sink,binding,this.vault);
        await receive(qmp,this.drives.folder,cache.send);
      } finally {cache.close()}
    }
    if(this.warm){
      this.warm="ready";
      await new Promise<void>(resolve=>{this.releaseWarm=resolve;onReady?.()});
    }
    if(cancelled?.())throw Error("Recovery cancelled.");
    await qmp.run("cont");
  }
  async save(qmp:Qmp,resume=false) {
    const stage=fs.mkdtempSync(path.join(this.drives.dir,"pending-"));
    const file=path.join(stage,"desktop.v1.enc");
    let captured=new Date();

    try {
      let files:string[]=[];
      qmp.onCheckpointStop=()=>{
        if(this.paused) return;
        this.ready=new Promise(resolve=>{this.release=resolve});
        this.paused=true;
        captured=new Date();
      };
      const armed=await this.drives.layers?.arm(qmp);
      const delta=await transfer(qmp,this.drives.folder,this.memory,this.vault,this.desktopId,file,async()=>{
          qmp.onCheckpointStop?.();
          if(!armed) throw Error("Missing drive layers");
          await armed.switch();
          if(resume){
            await qmp.run("cont");
            this.unpause();
          }
          files=await this.drives.layers!.link(stage);
          return this.drives.digest(files,this.config);
        });
      try {
        await fs.promises.utimes(file,captured,captured);
        const dest=await this.drives.publish(stage);
        this.memory.previous=delta!.index;
        this.memory.source=dest;
        return {reused:Math.round(delta!.reused*100/delta!.bytes),written:Math.ceil(delta!.written/1048576)};
      }
      catch(e) {
        if(this.paused) await qmp.run("cont");
        throw e;
      }
    } finally {
      qmp.onCheckpointStop=undefined;
      this.unpause();
      await fs.promises.rm(stage,{recursive:true,force:true}).catch(()=>{});
    }
  }
  tick(qmp:Qmp, report:(text:string,tone?:"warn")=>void) {
    if (this.pending || Date.now()<this.next) return;
    this.pending = this.save(qmp,true)
      .finally(()=>{ this.next = Date.now()+120000; this.pending = undefined; })
      .then(({reused,written})=>report("Checkpoint ready · "+written+" MiB of new encrypted memory · "+reused+"% reused"),
        ()=>report("Checkpoint failed · Check free space and save your work. Retrying in two minutes.","warn"));
    report("Saving checkpoint in the background");
  }
}
