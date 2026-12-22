import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate as yieldLoop } from "node:timers/promises";
import type { Vault } from "./desktop-snapshot";

const magic=Buffer.from("LUM3"), max=256*1024, packSize=16*1024*1024;
const digest=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const pack=(dir:string,id:string)=>path.join(dir,"ram-"+id+".bin");
type Part={id:string; offset:number; length:number; hash:string};
export type Index={desktopId:number; keys:Record<string,string>; parts:Part[]};

function encrypt(key:Buffer,plain:Buffer,aad:Buffer) {
  const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",key,iv);
  cipher.setAAD(aad);
  return Buffer.concat([iv,cipher.update(plain),cipher.final(),cipher.getAuthTag()]);
}
function decrypt(key:Buffer,data:Buffer,aad:Buffer) {
  const cipher=createDecipheriv("aes-256-gcm",key,data.subarray(0,12));
  cipher.setAAD(aad);
  cipher.setAuthTag(data.subarray(-16));
  const plain=cipher.update(data.subarray(12,-16));
  cipher.final(); // AES-GCM authenticates here before any bytes leave this function.
  return plain;
}
export function incremental(file:string) {
  const fd=fs.openSync(file,"r"),b=Buffer.alloc(4);
  try {fs.readSync(fd,b);return b.equals(magic)} finally {fs.closeSync(fd)}
}
function readIndex(file:string,vault:Vault,binding:Buffer):Index {
  if(fs.statSync(file).size>64*1024*1024) throw Error("Oversized memory index.");
  const b=fs.readFileSync(file),n=b.readUInt32BE(4);
  if(n>65536||!n) throw Error("Invalid index key.");
  const key=Buffer.from(vault.decryptString(b.subarray(8,8+n)),"base64");
  try {
    const index=JSON.parse(decrypt(key,b.subarray(8+n),binding).toString()) as Index;
    if(!Number.isSafeInteger(index.desktopId)||!index.parts.length) throw Error("Invalid session.");
    for(const p of index.parts) {
      if(!/^[a-f0-9]{32}$/.test(p.id)||!index.keys[p.id]||p.length>max*2||p.length<=28||
        !Number.isSafeInteger(p.offset)||p.offset<0||p.offset+p.length>packSize+2*max) throw Error("Invalid memory block.");
    }
    return index;
  } finally {key.fill(0)}
}

// This byte pattern often precedes an aligned group of QEMU pages. It is
// only a cut hint. Unknown layouts or false matches still round-trip byte for byte.
const anchor=Buffer.from([0,40]);
async function* chunks(input:Readable) {
  let tail=Buffer.alloc(0);
  for await(const data of input) {
    const b:Buffer=tail.length?Buffer.concat([tail,data]):data;
    let start=0;
    while(b.length-start>=max) {
      let end=start+max;
      const window=b.subarray(start+32768,end);
      for(let p=window.indexOf(anchor);p>=0;p=window.indexOf(anchor,p+2)) {
        if(p>=6&&window.readUInt32BE(p-6)===0){end=start+32768+p+2;break}
      }
      yield b.subarray(start,end);
      start=end;
    }
    tail=Buffer.from(b.subarray(start));
    await yieldLoop();
  }
  if(tail.length) yield tail;
}

export class MemoryStore {
  constructor(private vault:Vault, public previous?:Index, public source=""){}
  open(file:string,binding:Buffer) {
    const index=readIndex(file,this.vault,binding),dir=path.dirname(file);
    this.previous=index;
    this.source=dir;
    return this.reader();
  }
  reader() {
    const index=this.previous!,dir=this.source;
    return {desktopId:index.desktopId,send:(out:Writable)=>pipeline(Readable.from(memoryBatches(index,dir)),out)};
  }

  async save(input:Readable,file:string,desktopId:number,binding:()=>Promise<Buffer>,secret=randomBytes(32)) {
    const dir=path.dirname(file),old=this.previous;
    const index:Index={desktopId,keys:{},parts:[]};
    const known=new Map<string,Part>(),used=new Map<string,number>();
    for(const part of old?.parts??[]) {
      if(!known.has(part.hash))used.set(part.id,(used.get(part.id)??0)+part.length);
      known.set(part.hash,part);
    }
    // Repack sparsely used files to bound retained dead space.
    const rewrite=new Set<string>();
    for(const [id,bytes] of used)if(bytes*2<fs.statSync(pack(this.source,id)).size)rewrite.add(id);
    let bytes=0,reused=0,written=0;
    let id="",key=Buffer.alloc(0),batch:Buffer[]=[],offset=0;
    async function flush() {
      if(!batch.length)return;
      await fs.promises.writeFile(pack(dir,id),Buffer.concat(batch,offset),{mode:0o600,flag:"wx",flush:true});
      batch=[];offset=0;key.fill(0);
    }
    for await(const data of chunks(input)){
      const hash=digest(data);
      bytes+=data.length;
      const prior=known.get(hash);
      if(prior&&!rewrite.has(prior.id)) {
        if(!index.keys[prior.id]) {
          await fs.promises.link(pack(this.source,prior.id),pack(dir,prior.id));
          index.keys[prior.id]=old!.keys[prior.id];
        }
        index.parts.push(prior);
        reused+=data.length;
        continue;
      }
      if(!offset){
        id=randomBytes(16).toString("hex");
        key=randomBytes(32);
        index.keys[id]=key.toString("base64");
      }
      const compressed=zstdCompressSync(data,{params:{[constants.ZSTD_c_compressionLevel]:1}});
      const blob=encrypt(key,compressed,Buffer.from(hash,"hex"));
      const part={id,offset,length:blob.length,hash};
      batch.push(blob);index.parts.push(part);known.set(hash,part);
      offset+=blob.length;written+=blob.length;
      if(offset>=packSize) await flush();
    }
    await flush();
    if(!bytes)throw Error("Empty checkpoint.");

    try {
      const wrapped=this.vault.encryptString(secret.toString("base64"));
      const header=Buffer.alloc(8);
      magic.copy(header);header.writeUInt32BE(wrapped.length,4);
      const data=encrypt(secret,Buffer.from(JSON.stringify(index)),await binding());
      await fs.promises.writeFile(file,Buffer.concat([header,wrapped,data]),{flag:"wx",mode:0o600,flush:true});
    } finally {secret.fill(0)}
    return {bytes,reused,written,commit:(dest:string)=>{this.previous=index;this.source=dest}};
  }
}

// The reader authenticates every block before decompression. Amortize file
// access across adjacent records, including when a pack is reused out of order.
export const recordsPerBatch=16;
export function* memoryBatches(index:Index,dir:string) {
  const handles=new Map<string,number>();
  const keys=new Map<string,Buffer>();
  const windows=new Map<string,{data:Buffer;start:number;end:number}>();
  let batch:Buffer[]=[],bytes=0;
  try {
    for(const p of index.parts) {
      let fd=handles.get(p.id);
      if(fd===undefined) {
        fd=fs.openSync(pack(dir,p.id),"r");
        handles.set(p.id,fd);
        keys.set(p.id,Buffer.from(index.keys[p.id],"base64"));
      }
      // Incremental generations interleave packs. Cache one window per
      // recently used pack so a changed block doesn't discard nearby reads.
      let view=windows.get(p.id);
      if(!view){
        if(windows.size>=8)windows.delete(windows.keys().next().value!);
        view={data:Buffer.allocUnsafe(512*1024),start:0,end:0};
        windows.set(p.id,view);
      }
      if(p.offset<view.start||p.offset+p.length>view.end) {
        view.start=p.offset;
        view.end=p.offset+fs.readSync(fd,view.data,0,view.data.length,p.offset);
        if(p.offset+p.length>view.end)throw Error("Truncated memory pack.");
      }
      const b=view.data.subarray(p.offset-view.start,p.offset-view.start+p.length);
      const compressed=decrypt(keys.get(p.id)!,b,Buffer.from(p.hash,"hex"));
      const data=zstdDecompressSync(compressed,{maxOutputLength:max,chunkSize:65536});
      batch.push(data);bytes+=data.length;
      if(batch.length===recordsPerBatch){yield Buffer.concat(batch,bytes);batch=[];bytes=0}
    }
    if(bytes)yield Buffer.concat(batch,bytes);
  } finally {
    for(const fd of handles.values())fs.closeSync(fd);
    for(const key of keys.values())key.fill(0);
  }
}
