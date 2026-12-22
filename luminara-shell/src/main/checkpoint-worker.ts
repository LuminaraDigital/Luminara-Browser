import { Worker, parentPort, workerData, isMainThread } from "node:worker_threads";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { availableParallelism } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MemoryStore, memoryBatches, recordsPerBatch, type Index } from "./incremental-memory";
import { receive, transmit } from "./live-migration";
import type { Vault } from "./desktop-snapshot";
import type { Qmp } from "./qemu";

type Job={folder:string;file?:string;desktopId:number;previous?:Index;source:string;key:Uint8Array;wrapped:Uint8Array};
type Result={bytes:number;reused:number;written:number;index:Index};
type Call={id:number;cmd:string;args?:object};
const message=(e:unknown)=>e instanceof Error?e.message:"Checkpoint worker failed.";

// Keep TLS, indexing, compression and block reads off Electron's UI thread.
// Only the parent owns the QMP channel and OS vault.
// Decode ahead of TLS with a bounded credit window. The checkpoint worker
// drains authenticated batches while the reader is checking the next ones.
function decode(index:Index,dir:string) {
  const chunks=memoryBatches(index,dir);
  let done=false;
  parentPort!.on("message",()=>{
    if(done)return;
    const part=chunks.next();
    if(part.done){done=true;parentPort!.postMessage(null);return}
    // The last buffer may be a pooled allocation. Use an owned ArrayBuffer.
    const b=part.value;
    const data=b.byteLength===b.buffer.byteLength?b.buffer as ArrayBuffer:Uint8Array.from(b).buffer;
    parentPort!.postMessage(data,[data]);
  });
}
function lane(previous:Index,source:string) {
  const reader=new Worker(__filename,{workerData:{readMemory:true,previous,source}});
  const input=new Readable({objectMode:true,highWaterMark:1,read(){}});
  input.on("error",()=>{});
  reader.on("error",e=>input.destroy(e));
  reader.on("exit",()=>{if(!input.readableEnded&&!input.destroyed)input.destroy(Error("Memory reader stopped."))});
  reader.on("message",(data:ArrayBuffer|null)=>input.push(data?Buffer.from(data):null));
  for(let i=0;i<2;i++)reader.postMessage(true);
  async function* ordered(){
    for await(const part of input){reader.postMessage(true);yield part}
  }
  return {ordered,close(){input.destroy();return reader.terminate()}};
}

// Stripe fixed record groups, not bytes. A short final group always belongs
// to the last turn. Only two batches per lane may queue ahead of TLS.
export function prepareReader(index:Index,source:string,cpus=availableParallelism()) {
  const groups=Math.ceil(index.parts.length/recordsPerBatch);
  const count=Math.max(1,Math.min(6,cpus-2,Math.ceil(groups/8)));
  const slices=Array.from({length:count},():Index=>({...index,parts:[]}));
  for(let i=0;i<groups;i++){
    slices[i%count].parts.push(...index.parts.slice(i*recordsPerBatch,(i+1)*recordsPerBatch));
  }
  const lanes=slices.map(slice=>lane(slice,source));
  async function* ordered(){
    const sources=lanes.map(l=>l.ordered());
    for(let i=0;i<groups;i++){
      const next=await sources[i%count].next();
      if(next.done)throw Error("Incomplete memory stream.");
      yield next.value;
    }
  }
  return {ordered,close:()=>Promise.all(lanes.map(l=>l.close()))};
}

async function execute(job:Job) {
  let seq=0;
  const rpc=(cmd:string,args?:object)=>new Promise<unknown>((resolve,reject)=>{
    const id=++seq;
    const reply=(msg:{id:number;error?:string;data:unknown})=>{
      if(id!==msg.id)return;
      parentPort!.off("message",reply);
      if(msg.error)reject(Error(msg.error));else resolve(msg.data);
    };
    parentPort!.on("message",reply);
    parentPort!.postMessage({id,cmd,args});
  });
  const q={run:rpc} as Qmp;
  const memory=new MemoryStore({encryptString:()=>Buffer.from(job.wrapped),decryptString(){throw Error("Vault unavailable")}},
    job.previous,job.source);
  if(!job.file) {
    const reader=prepareReader(job.previous!,job.source);
    try {await receive(q,job.folder,out=>pipeline(reader.ordered(),out))}
    finally {await reader.close()}
    return;
  }
  let binding:Buffer|undefined;
  let result:Result|undefined;
  await transmit(q,job.folder,async input=>{
    const change=await memory.save(input,job.file!,job.desktopId,async()=>binding!,Buffer.from(job.key));
    change.commit(path.dirname(job.file!));
    result={bytes:change.bytes,written:change.written,reused:change.reused,index:memory.previous!};
  },async()=>{binding=Buffer.from(await rpc("handoff") as Uint8Array)});
  return result;
}
if(!isMainThread&&workerData?.readMemory)decode(workerData.previous,workerData.source);
if(!isMainThread&&workerData?.machineTransfer) {
  execute(workerData).then(result=>parentPort!.postMessage({done:true,result}),
    e=>parentPort!.postMessage({error:message(e)}));
}

export async function transfer(q:Qmp,folder:string,memory:MemoryStore,vault:Vault,desktopId:number,
  file?:string,handoff?:()=>Promise<Buffer>,configured=Promise.resolve()) {
  const key=randomBytes(32);
  const job:Job={folder,file,desktopId,previous:memory.previous,source:memory.source,key,
    wrapped:file?vault.encryptString(key.toString("base64")):Buffer.alloc(0)};
  const worker=new Worker(path.join(__dirname,"checkpoint-worker"+path.extname(__filename)),
    {workerData:{...job,machineTransfer:true}});
  key.fill(0);
  let active=false;
  // Start the handoff directly on QEMU completion. Polling is only a fallback.
  let switching:Promise<Buffer>|undefined;
  if(handoff)q.onMigrationComplete=()=>{
    if(active&&!switching){switching=handoff();switching.catch(()=>{})}
  };
  try {
    return await new Promise<Result|undefined>((resolve,reject)=>{
      worker.once("error",reject);
      worker.once("exit",()=>reject(Error("Transfer stopped unexpectedly.")));
      worker.on("message",async(msg:Call&{error?:string;done?:boolean;result?:Result})=>{
        if(msg.error)return reject(Error(msg.error));
        if(msg.done)return resolve(msg.result);
        const {cmd,id,args}=msg;
        try {
          await configured;
          if(cmd==="migrate")active=true;
          const data=cmd==="handoff"?await (switching??=handoff!()):await q.run(cmd,args);
          worker.postMessage({id,data});
        } catch(e){worker.postMessage({id,error:message(e)})}
      });
    });
  } catch(e) {
    if(active){
      await q.run("migrate_cancel").catch(()=>{});
      const status=await q.run("query-status").catch(()=>null) as {status:string}|null;
      if(status?.status==="postmigrate")await q.run("cont");
    }
    throw e;
  } finally {
    q.onMigrationComplete=undefined;
    await switching?.catch(()=>{});
    await worker.terminate();
  }
}
