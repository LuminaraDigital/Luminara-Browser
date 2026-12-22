import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import type { Qmp } from "./qemu";

import { generate } from "selfsigned";
const host="127.0.0.1";

async function certs() {
  const opts={keyType:"ec",algorithm:"sha256",notAfterDate:new Date(Date.now()+600000)} as const;
  const root=await generate([{name:"commonName",value:"Machine "+randomBytes(12).toString("hex")}],
    {...opts,extensions:[{name:"basicConstraints",cA:true},{name:"keyUsage",keyCertSign:true,cRLSign:true}]});
  const peer=await generate([{name:"commonName",value:host}],{...opts,ca:{cert:root.cert,key:root.private},
    extensions:[{name:"basicConstraints",cA:false},{name:"keyUsage",digitalSignature:true},
      {name:"extKeyUsage",serverAuth:true,clientAuth:true},{name:"subjectAltName",altNames:[{type:7,ip:host}]}]});
  return {ca:root.cert,cert:peer.cert,key:peer.private,rejectUnauthorized:true};
}
type Info={status:string;ram:{transferred:number};"error-desc"?:string;"socket-address":{port:string}[]};
const query=async(q:Qmp)=>await q.run("query-migrate") as Info;
async function credentials(q:Qmp,folder:string,endpoint:string,task:(options:Awaited<ReturnType<typeof certs>>)=>Promise<void>) {
  const options=await certs(),id="ram"+randomBytes(8).toString("hex");
  const dir=fs.mkdtempSync(path.join(folder,"tls-"));
  const remove=()=>fs.rmSync(dir,{recursive:true,force:true});
  try {
    for(const [name,value] of [["ca-cert",options.ca],[endpoint+"-cert",options.cert],[endpoint+"-key",options.key]])
      fs.writeFileSync(path.join(dir,name+".pem"),value,{mode:0o600,flag:"wx"});
    await q.run("object-add",{"qom-type":"tls-creds-x509",id,dir,endpoint,"verify-peer":true});
    remove();
    await q.run("migrate-set-parameters",{"tls-creds":id,"max-bandwidth":1073741824,"downtime-limit":8});
    await task(options);
  } finally {
    remove();

    await q.run("migrate-set-parameters",{"tls-creds":""}).catch(()=>{});
    await q.run("object-del",{id}).catch(()=>{});
  }
}

export function transmit(q:Qmp,folder:string,write:(stream:Readable)=>Promise<void>,freeze:()=>Promise<void>) {
  return credentials(q,folder,"client",async(options)=>{
    const input=new PassThrough({highWaterMark:4*2**20});
    let socket:tls.TLSSocket|undefined,received=0,failure:Error|undefined;
    let started=false,completed=false;
    const server=tls.createServer({...options,handshakeTimeout:5000,requestCert:true},s=>{
      if(socket||input.destroyed) return s.destroy();
      socket=s;
      s.on("error",e=>input.destroy(e));
      // Pull in batches to avoid scheduling a compression job per TLS record.
      const drain=()=>{
        let b:Buffer|null;
        while(!input.writableNeedDrain && (b=s.read(256*1024))!==null){
          received+=b.length;
          input.write(b);
        }
      };
      s.on("readable",drain);
      input.on("drain",drain);
      server.close();
    });
    const writing=write(input).catch(e=>{failure=e;input.destroy()});
    try {
      server.listen(0,host);
      await once(server,"listening");
      const addr=server.address();
      if(!addr||typeof addr==="string") throw Error("Checkpoint channel unavailable.");
      await q.run("migrate-set-capabilities",{capabilities:[{capability:"events",state:true}]});
      await q.run("migrate",{uri:"tcp:"+host+":"+addr.port});
      started=true;
      const deadline=Date.now()+180000;

      while(Date.now()<deadline) {
        if(failure) throw failure;

        const info=await query(q);
        if(info.status==="failed"||info.status==="cancelled") throw Error(info["error-desc"]||"Checkpoint cancelled.");
        if(info.status==="completed") {
          completed=true;
          // QEMU retains its channel after migration. Drain exactly the reported bytes.
          await freeze();
          while(received<info.ram.transferred&&!failure&&Date.now()<deadline) {
            if(socket&&!input.writableNeedDrain&&info.ram.transferred-received<256*1024) {
              const tail=socket.read(info.ram.transferred-received);
              if(tail){received+=tail.length;input.write(tail);break}
            }
            await wait(5);
          }
          if(received!==info.ram.transferred) throw Error("Incomplete checkpoint stream.");

          input.end();
          await writing;
          if(failure) throw failure;
          return;
        }
        await wait(12);
      }
      throw Error("Checkpoint timed out.");
    } catch(e) {
      if(started&&!completed) {
        await q.run("migrate_cancel").catch(()=>{});
        socket?.destroy();
        for(let i=0;i<100;i++) {
          const status=(await query(q)).status;
          if(["failed","cancelled","completed"].includes(status)) break;
          await wait(25);
        }
      }
      if(started && (await q.run("query-status") as {running:boolean}).running===false)
        await q.run("cont");
      throw e;
    } finally {
      if(server.listening) server.close();
      socket?.destroy();
      input.destroy();
      await writing;
    }
  });
}

export function receive(q:Qmp,folder:string,send:(out:Writable)=>Promise<void>) {
  return credentials(q,folder,"server",async(options)=>{
    await q.run("migrate-incoming",{uri:"tcp:"+host+":0"});
    const port=Number((await query(q))["socket-address"][0].port);
    const transport={...options,host,port,highWaterMark:4*1024*1024};
    const socket=tls.connect(transport);
    socket.setTimeout(30000,()=>socket.destroy(Error("Recovery channel timed out.")));
    try {
      await once(socket,"secureConnect");

      await send(socket);
      for(let i=0;i<1000;i++) {
        const state=await q.run("query-status") as {status:string};
        if(state.status==="paused"||state.status==="prelaunch") return;
        await wait(15);
      }
      throw Error("Recovery timed out.");
    } finally { socket.destroy(); }
  });
}
