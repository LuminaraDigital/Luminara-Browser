import fs from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Writable, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createZstdCompress, createZstdDecompress } from "node:zlib";
import type { Vault } from "./desktop-snapshot";

const block = 2**20;
const magic = Buffer.from("LUM2");
function nonce(i:number) {
  const b = Buffer.alloc(12);
  b.writeUInt32BE(i);
  return b;
}
function lock(key:Buffer,i:number,data:Buffer,aad=Buffer.alloc(0)) {
  const c = createCipheriv("aes-256-gcm",key,nonce(i));
  c.setAAD(aad);
  return Buffer.concat([c.update(data),c.final(),c.getAuthTag()]);
}
function unlock(key:Buffer,i:number,data:Buffer,aad=Buffer.alloc(0)) {
  const c = createDecipheriv("aes-256-gcm",key,nonce(i));
  c.setAAD(aad);
  c.setAuthTag(data.subarray(-16));
  return Buffer.concat([c.update(data.subarray(0,-16)),c.final()]);
}
function read(fd:number,off:number,n:number) {
  const b = Buffer.allocUnsafe(n);
  for (let p=0;p<n;) {
    const got = fs.readSync(fd,b,p,n-p,off+p);
    if (!got) throw Error("Truncated checkpoint.");
    p+=got;
  }
  return b;
}
export function live(file:string) {
  const fd = fs.openSync(file,"r");
  try { return read(fd,0,4).equals(magic); } finally { fs.closeSync(fd); }
}

// Unique key per file. The final tag binds the exact frame count, Space, drives and session.
export async function capture(input:Readable,file:string,vault:Vault,desktopId:number,binding:()=>Promise<Buffer>) {
  const key = randomBytes(32);
  try {
    const wrapped = vault.encryptString(JSON.stringify({key:key.toString("base64"),desktopId}));
    const header = Buffer.alloc(8);
    magic.copy(header);
    header.writeUInt32BE(wrapped.length,4);
    async function* encrypt(chunks:AsyncIterable<Buffer>) {
      yield Buffer.concat([header,wrapped]);
      let i=0;
      for await (const chunk of chunks) {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(chunk.length);
        yield len;
        yield lock(key,i++,chunk);
      }
      yield lock(key,i,Buffer.alloc(0),Buffer.concat([wrapped,await binding()]));
    }
    const pack = createZstdCompress({chunkSize:block,params:{[constants.ZSTD_c_compressionLevel]:1}});
    await pipeline(input,pack,encrypt,fs.createWriteStream(file,{flags:"wx",mode:0o600,flush:true}));
  } finally { key.fill(0); }
}

export function openLive(file:string,vault:Vault,binding:Buffer) {
  const fd = fs.openSync(file,"r");
  try {
    const size = fs.fstatSync(fd).size;
    const n = read(fd,4,4).readUInt32BE();
    if (!n || n>65536) throw Error("Invalid checkpoint header.");
    const wrapped = read(fd,8,n);
    const {key:encoded,desktopId} = JSON.parse(vault.decryptString(wrapped));
    const key = Buffer.from(encoded,"base64");
    if (!Number.isSafeInteger(desktopId)) throw Error("Invalid session.");
    // Verify disk binding and framing before sending anything to the paused VM.
    const frames:{pos:number;length:number}[]=[];
    for (let off=8+n;off!==size-16;) {
      const len=read(fd,off,4).readUInt32BE();
      if (!len || len>block || off+20+len>size-16) throw Error("Invalid checkpoint frame.");
      if(frames.length>=1000000) throw Error("Too many checkpoint frames.");
      frames.push({pos:off+4,length:len+16});
      off+=len+20;
    }
    unlock(key,frames.length,read(fd,size-16,16),Buffer.concat([wrapped,binding]));
    async function* decrypt() {
      let batch:Buffer[]=[], bytes=0;
      for (const [i,{pos,length}] of frames.entries()) {
        const plain=unlock(key,i,read(fd,pos,length));
        batch.push(plain);
        bytes+=plain.length;
        if(bytes>=block) {
          yield batch.length===1?plain:Buffer.concat(batch,bytes);
          batch=[];bytes=0;
        }
      }
      if(bytes) yield Buffer.concat(batch,bytes);
    }
    return {desktopId:desktopId as number, send:(out:Writable)=>pipeline(Readable.from(decrypt()),
      createZstdDecompress({chunkSize:block}),out), close(){key.fill(0);fs.closeSync(fd)}};
  } catch (e) { fs.closeSync(fd); throw e; }
}

// Old checkpoints contain a one-snapshot, 1 MiB virtual qcow2. Authenticate the
// entire legacy envelope first, keeping random-access scratch encrypted even on crash.
export function legacyCache(file:string) {
  const fd = fs.openSync(file,"wx+",0o600), key=randomBytes(32);
  let size=0,index=0;
  const sink=new Writable({write(chunk:Buffer,_,done){
    try {
      for(let p=0;p<chunk.length;) {
        const count=Math.min(block-size%block,chunk.length-p);
        chunk.copy(buf,size%block,p,p+count);
        size+=count; p+=count;
        if(size%block===0) fs.writeFileSync(fd,lock(key,index++,buf));
      }
      done();
    } catch(e){done(e as Error)}
  },final(done){
    try {
      if(size%block) fs.writeFileSync(fd,lock(key,index++,buf.subarray(0,size%block)));
      done();
    } catch(e){done(e as Error)}
  }});
  const buf=Buffer.alloc(block);
  let cached=-1, data:Buffer=Buffer.alloc(0);
  function bytes(off:number,len:number) {
    if(!Number.isSafeInteger(off)||off<0||off+len>size||off%block+len>block) throw Error("Invalid legacy offset.");
    const i=Math.floor(off/block);
    if(i!==cached) {
      data=unlock(key,i,read(fd,i*(block+16),Math.min(block,size-i*block)+16));
      cached=i;
    }
    return data.subarray(off%block,off%block+len);
  }
  function* stream() {
    const header=bytes(0,80);
    const cluster=2**header.readUInt32BE(20);
    if(header.readUInt32BE()!==0x514649fb||header.readUInt32BE(60)!==1||![65536,block].includes(cluster))
      throw Error("Unsupported legacy desktop.");
    const snap=bytes(Number(header.readBigUInt64BE(64)),48);
    const length=snap.readUInt32BE(36)>=8?Number(snap.readBigUInt64BE(40)):snap.readUInt32BE(32);
    const pointer=(b:Buffer,p:number)=>Number(b.readBigUInt64BE(p)&0x00fffffffffffe00n);
    const l1=pointer(snap,0);
    if(!length||length>size) throw Error("Invalid legacy length.");
    let table:Buffer=Buffer.alloc(0);
    for(let i=0;i*cluster<length;i++){
      const slot=i%(cluster/8);
      if(!slot) table=bytes(pointer(bytes(l1+8*(1+Math.floor(i/(cluster/8))),8),0),cluster);
      const pos=pointer(table,8*slot), n=Math.min(cluster,length-i*cluster);
      yield pos?bytes(pos,n):Buffer.alloc(n);
    }
  }
  return {sink,send:(out:Writable)=>pipeline(Readable.from(stream()),out),
    close(){key.fill(0);fs.closeSync(fd);fs.unlinkSync(file)}};
}
