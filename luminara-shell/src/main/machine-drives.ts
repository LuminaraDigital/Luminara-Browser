import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import net from "node:net";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Engine } from "./machine";
import { unseal, type Vault } from "./desktop-snapshot";

const ram = "desktop.v1.enc";
const pointFile=(n:string)=>n===ram||/^ram-[0-9a-f]{32}\.bin$/.test(n)||/^(LUMINARA|STORAGE)\.qcow2(\.\d+)?$/.test(n);
const labels = ["LUMINARA", "STORAGE"];
// Machine generates 256 random bits in prepare(). Re-opening LUKS runs its KDF
// on every cont. This low cost is only for random vault secrets, never passphrases.
const options = "encrypt.format=luks,encrypt.key-secret=drivekey,encrypt.iter-time=1";
import { Layers } from "./drive-layers";
export { encryptedDisk } from "./drive-layers";
const image = (file:string, raw = false) => "driver=" + (raw ? "raw" : "qcow2,encrypt.key-secret=drivekey")
  + ",file.driver=file,file.filename=" + file.replaceAll(",",",,");

export function latest(dir:string) {
  if (!fs.existsSync(dir)) return dir;
  const id = fs.readdirSync(dir).filter(s=>/^point-\d{12}$/.test(s)).sort().at(-1);
  return id ? path.join(dir,id) : dir;
}

export function recoveryTime(dir:string) {
  const point = latest(dir);
  const file = path.join(point,ram);
  return fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
}

async function flush(file:string) {
  const fd = await fs.promises.open(file,"r+");
  try { await fd.sync(); } finally { await fd.close(); }
}

export async function syncDirectory(dir:string) {
  if (process.platform === "win32") return;
  const fd = await fs.promises.open(dir,"r");
  try { await fd.sync(); } finally { await fd.close(); }
}

// Pass a one-use pipe name to QEMU, never the password in argv or environment.
async function secret(folder:string, password:string) {
  const id = randomUUID();
  const file = process.platform === "win32" ? "\\\\.\\pipe\\lum-" + id : path.join(folder,id);
  let server: net.Server | undefined;
  if (process.platform === "win32") {
    server = net.createServer(socket=>{
      server!.close();
      socket.on("error",()=>{}).end(password);
    });
    await new Promise<void>((resolve,reject)=>server!.once("error",reject).listen(file,resolve));
  } else fs.writeFileSync(file,password,{flag:"wx",mode:0o600});
  return { object:JSON.stringify({"qom-type":"secret",id:"drivekey",file}), close:()=>{
    if (!server) fs.rmSync(file,{force:true});
    else if (server.listening) server.close();
  }};
}

export class Drives {
  layers?:Layers;
  readonly base:string;
  readonly disks:string[];

  private password = "";
  private legacy?: {binding:string; config:string; digest:string};
  readonly source:string;
  constructor(readonly dir:string, readonly folder:string, private vault:Vault, private engine:Engine,
    readonly full:boolean, extra:boolean) {
    this.source = latest(dir);
    this.base = full ? folder : this.source;
    this.disks = labels.slice(0,extra?2:1).map(label=>path.join(this.base,label+".qcow2"));
  }
  key() { return secret(this.folder,this.password); }
  private async tool(cmd:string,...args:string[]) {
    const key = await this.key();
    try { return await this.engine.image([cmd,"--object",key.object,...args]); }
    finally { key.close(); }
  }
  async digest(files=this.disks, config="") {
    const hash = createHash("sha256").update(config);
    for (const file of files)
      for await (const chunk of fs.createReadStream(file,{highWaterMark:2**20})) hash.update(chunk);
    return hash.digest();
  }
  interrupted=false;
  async prepare(config:string) {
    for (const entry of fs.readdirSync(this.dir,{withFileTypes:true})) {
      if (entry.isDirectory() && /^pending-[a-zA-Z0-9]{6}$/.test(entry.name)) {
        this.interrupted=true;
        const subdir = path.join(this.dir,entry.name);
        for (const file of fs.readdirSync(subdir).filter(n=>pointFile(n)||n===ram+".tmp"))
          await fs.promises.rm(path.join(subdir,file),{force:true});
        await fs.promises.rmdir(subdir).catch(()=>{});
      }
    }
    const keyFile = path.join(this.dir,"drives.key");
    const space = path.basename(this.dir);
    const original = this.disks.map(d=>path.join(this.dir,path.basename(d,".qcow2")+".img"));
    if (!fs.existsSync(keyFile)) {
      const password = randomBytes(32).toString("hex");
      this.password = password;
      for (const file of original) {
        const target = file.slice(0,-4)+".qcow2";
        if (fs.existsSync(target) || this.source !== this.dir) throw Error("Restore the original drive key.");
        const tmp = target+".tmp";
        await this.tool("convert","-f","raw","-O","qcow2","-o",options,file,tmp);
        await this.tool("compare","--image-opts",image(file,true),image(tmp));
        await flush(tmp);
      }
      const converted = original.map(f=>f.slice(0,-4)+".qcow2.tmp");
      const legacy = fs.existsSync(path.join(this.dir,ram)) ? {
        config,binding:(await this.digest(original,config)).toString("hex"),digest:(await this.digest(converted)).toString("hex")
      } : undefined;
      // A changed ISO or disk must fail before committing a binding to the wrong profile.
      if (legacy) await unseal(path.join(this.dir,ram),new Writable({write(_c,_e,done){done()}}),
        Buffer.from(legacy.binding,"hex"),this.vault);
      const record = JSON.stringify({space,password,legacy});
      const bytes = this.vault.encryptString(record);
      fs.writeFileSync(keyFile+".tmp",bytes,{mode:0o600,flush:true});
      if (this.vault.decryptString(fs.readFileSync(keyFile+".tmp")) !== record) throw Error("Cannot verify drive key.");
      fs.renameSync(keyFile+".tmp",keyFile);
      await syncDirectory(this.dir);
    }
    const record = JSON.parse(this.vault.decryptString(fs.readFileSync(keyFile)));
    if (record.space !== space || !/^[a-f0-9]{64}$/.test(record.password)) throw Error("Wrong drive key.");
    this.password = record.password;
    this.legacy = record.legacy;
    if (this.source === this.dir) {
      for (const file of original) {
        const disk = file.slice(0,-4)+".qcow2";
        if (!fs.existsSync(disk)) fs.renameSync(disk+".tmp",disk);
        if (fs.existsSync(file)) {
          await this.tool("compare","--image-opts",image(file,true),image(disk));
          await syncDirectory(this.dir);
          fs.unlinkSync(file);
        }
      }
    }
    if(this.full) {
      this.layers=new Layers(this.dir,this.password,this.folder,this.disks,(file,size)=>this.tool("create","-q","-f","qcow2","-o",options,file,size),async(input,out)=>{
        await this.tool("convert","-U","-O","qcow2","-o",options,input,out);
        await flush(out);
      });
      await this.layers.prepare(this.source);
    }
  }
  async oldBinding(config:string) {
    if (!this.legacy || this.source !== this.dir) return;
    if (config !== this.legacy.config || this.legacy.digest !== (await this.digest()).toString("hex"))
      throw Error("Restore the original desktop settings and drives.");
    return Buffer.from(this.legacy.binding,"hex");
  }
  async readRoot() {
    const out = path.join(this.folder,randomUUID());
    try {
      await this.tool("dd","-U",...(this.layers?[]:["--image-opts"]),"bs=512","count=289","if="+(this.layers?.image(0)??image(this.disks[0])),"of="+out);
      return fs.readFileSync(out).subarray(257*512);
    } finally { fs.rmSync(out,{force:true}); }
  }
  async flushCopies(dir:string) {
    await Promise.all(this.disks.map(f=>flush(path.join(dir,path.basename(f)))));
  }
  async copyTo(dir:string,sync=true) {
    for (const file of this.disks) {
      const dest = path.join(dir,path.basename(file));
      await fs.promises.copyFile(file,dest);
      if(sync) await flush(dest);
    }
  }
  // A guest-initiated shutdown ends the desktop. Commit its flushed disks only.
  async keepFiles() {
    const stage = fs.mkdtempSync(path.join(this.dir,"pending-"));
    if(this.layers) {
      for(const [i,file] of this.disks.entries()) {
        const dest=path.join(stage,path.basename(file));
        await this.tool("convert","-O","qcow2","-o",options,this.layers.image(i),dest);
        await flush(dest);
      }
    } else await this.copyTo(stage);
    await this.publish(stage);
  }
  async publish(stage:string) {
    const prev = latest(this.dir);
    const n = prev === this.dir ? 1 : Number(path.basename(prev).slice(6))+1;
    await syncDirectory(stage);
    const target=path.join(this.dir,"point-"+String(n).padStart(12,"0"));
    fs.renameSync(stage,target);
    await syncDirectory(this.dir);
    // Only retire known files after the new directory is complete and visible.
    for (const name of fs.readdirSync(prev).filter(pointFile))
      await fs.promises.rm(path.join(prev,name),{force:true}).catch(()=>{});
    if (prev !== this.dir) await fs.promises.rmdir(prev).catch(()=>{});
    return target;
  }
}
