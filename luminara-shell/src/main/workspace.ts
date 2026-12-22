import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { PiCheckpoint } from "../shared/machine";

import { latest, recoveryTime, type Drives } from "./machine-drives";
import type { Vault } from "./desktop-snapshot";

// Standard 1 GiB FAT16 superfloppy. No host directory mapping or guest filesystem mount.
const legacy = 64 * 1024 ** 2, size = 1024 ** 3;
const rootOffset = 512 * (1 + 2 * 128);
function formatDrive(file: string, label = "LUMINARA   ") {
  const data = Buffer.alloc(rootOffset + 512 * 32);
  data.set([0xeb, 0x3c, 0x90]);
  data.write("MSDOS5.0", 3);
  data.writeUInt16LE(512, 11);
  data[13] = 64;
  data[14] = 1;
  data[16] = 2;
  data.writeUInt16LE(512, 17);
  data[21] = 0xf8;
  data[22] = 128;
  data[24] = 63;
  data[26] = 16;
  data.writeUInt32LE(size / 512, 32);
  data[36] = 128;
  data[38] = 0x29;
  randomBytes(4).copy(data, 39);
  data.write(label + "FAT16   ", 43);
  data.set([0x55, 0xaa], 510);
  for (const sector of [1, 129]) data.set([0xf8,255,255,255], sector * 512);
  data.write(label, rootOffset);
  data[rootOffset + 11] = 8;
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.truncateSync(tmp, size);
  fs.renameSync(tmp, file);
}

export class Workspace {
  private cache = new Map<string, PiCheckpoint[]>();
  constructor(private root: string, readonly vault?: Vault) {}
  active?: {space:string; drives:Drives};
  preload(space:string,enabled?:boolean) {
    const dir=this.folder(space),flag=path.join(dir,"preload.v1");
    if(enabled===false)fs.rmSync(flag,{force:true});
    if(enabled===true&&this.vault&&fs.existsSync(dir))
      fs.writeFileSync(flag,this.vault.encryptString("preload:"+space),{mode:0o600});
    try {return fs.existsSync(flag)&&this.vault?.decryptString(fs.readFileSync(flag))==="preload:"+space}
    catch{return false}
  }
  time(space:string) { return recoveryTime(this.folder(space)); }
  suspended(space: string) { return !!this.time(space); }
  legacy(space: string) {
    const file = path.join(this.folder(space), "LUMINARA.img");
    return fs.existsSync(path.join(latest(this.folder(space)),"STORAGE.qcow2")) ||
      fs.existsSync(file) && fs.statSync(file).size === legacy;
  }
  extra(space: string) {
    if (!this.legacy(space)) return;
    const file = path.join(this.folder(space), "STORAGE.img");
    if (!fs.existsSync(file) && !this.suspended(space)) formatDrive(file, "STORAGE    ");
    if (fs.statSync(file).size !== size) throw Error("Restore the STORAGE disk from a backup.");
    return file;
  }
  folder(space: string) {
    return path.join(this.root, "spaces", createHash("sha256").update(space).digest("hex"));
  }
  drive(space: string) {
    const dir = this.folder(space);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, "LUMINARA.img");
    if (!fs.existsSync(file) && !this.suspended(space)) formatDrive(file);
    if (![legacy,size].includes(fs.statSync(file).size)) throw Error("Saved drive has an unexpected size. Restore a backup or start disposable.");
    return file;
  }
  async verified(space:string,name:string) {
    if (this.active?.space !== space) throw Error("No encrypted drive in this Space.");
    return this.contains(await this.active.drives.readRoot(),name);
  }
  // Only look for our generated 8.3 names in the fixed root. Never follow guest offsets.
  saved(space: string, name: string) {
    if (!/^pi[a-f0-9]{6}\.odt$/.test(name)) return false;
    const fd = fs.openSync(path.join(this.folder(space), "LUMINARA.img"), "r");
    const entries = Buffer.alloc(512 * 32);
    try { fs.readSync(fd, entries, 0, entries.length, rootOffset); }
    finally { fs.closeSync(fd); }
    return this.contains(entries,name);
  }
  private contains(entries:Buffer,name:string) {
    if (!/^pi[a-f0-9]{6}\.odt$/.test(name)) return false;
    for (let i = 0; i < entries.length && entries[i]; i += 32) {
      if (!(entries[i+11] & 0x18) && entries.toString("latin1", i, i+11) === name.replace(".", "").toUpperCase()
        && entries.readUInt32LE(i+28) > 0) return true;
    }
    return false;
  }
  private write(space: string, tasks: PiCheckpoint[]) {
    if (!this.vault) throw Error("Unlock secure storage to keep tasks.");
    const file = path.join(this.folder(space), "tasks.enc");
    const data = this.vault.encryptString(JSON.stringify({ version:1, space, tasks }));
    fs.writeFileSync(file + ".tmp", data, { mode:0o600, flush:true });
    fs.renameSync(file + ".tmp", file);
  }
  read(space: string): PiCheckpoint[] {
    if (!this.cache.has(space)) {
      const file = path.join(this.folder(space), "tasks.json");
      const encrypted = path.join(this.folder(space), "tasks.enc");
      let tasks;
      if (fs.existsSync(encrypted)) {
        if (!this.vault) throw Error("Unlock secure storage to read tasks.");
        const record = JSON.parse(this.vault.decryptString(fs.readFileSync(encrypted)));
        if (record.version !== 1 || record.space !== space) throw Error("Wrong task memory.");
        tasks = record.tasks;
      } else tasks = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
      if (!Array.isArray(tasks) || !tasks.every(t => typeof t?.task === "string"
        && Number.isSafeInteger(t.at) && Number.isSafeInteger(t.session)
        && Array.isArray(t.steps) && t.steps.every((step: unknown) => typeof step === "string")
        && (!t.file || (typeof t.file === "string" && /^pi[a-f0-9]{6}\.odt$/.test(t.file)))
        && typeof t.result === "string"))
        throw Error("Could not read Pi task memory.");
      if (fs.existsSync(file)) {
        if (!fs.existsSync(encrypted)) this.write(space,tasks);
        if (!this.vault || JSON.stringify(JSON.parse(this.vault.decryptString(fs.readFileSync(encrypted))).tasks) !== JSON.stringify(JSON.parse(fs.readFileSync(file,"utf8"))))
          throw Error("Conflicting Pi task files. Check backup.");
        fs.unlinkSync(file);
      }
      this.cache.set(space, tasks.slice(0, 20));
    }
    return this.cache.get(space)!;
  }
  // A task can finish after the guest was frozen. Keep it visible, but don't
  // continue from steps that may never have happened in the restored guest.
  history(space:string, startedAt?:number) {
    const point = this.time(space);
    const tasks = this.read(space);
    if (!point) return tasks;
    return tasks.map(task=>{
      const when = task.updatedAt ?? task.at;
      return when > point && (!startedAt || when < startedAt) ?
        {...task,session:-1,steps:[],result:"After this checkpoint · Review progress before retrying"} : task;
    });
  }
  reconcile(space:string) {
    const tasks = this.history(space);
    if (tasks.some((item,i)=>item !== this.read(space)[i])) {
      this.write(space,tasks);
      this.cache.set(space,tasks);
    }
  }
  record(space: string, task: PiCheckpoint) {
    const next = [task, ...this.read(space).filter(t => t.at !== task.at)].slice(0,20);
    this.write(space, next);
    this.cache.set(space, next);
  }
  forget(space: string) {
    fs.rmSync(path.join(this.folder(space), "tasks.json"), { force: true });
    fs.rmSync(path.join(this.folder(space), "tasks.enc"), { force:true });
    this.cache.delete(space);
  }
  purge(space: string) {
    this.cache.delete(space);
    fs.rmSync(this.folder(space), { recursive: true, force: true });
  }
}
