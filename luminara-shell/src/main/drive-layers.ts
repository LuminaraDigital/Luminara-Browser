import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DriveReserve } from "./drive-reserve";
import type { Qmp } from "./qemu";

export const encryptedDisk = { driver:"qcow2", encrypt:{format:"luks","key-secret":"drivekey"}, backing:null };
const roots=["workspace","extra"];
const randomName=()=>"layer"+randomBytes(8).toString("hex");
const numbered=(base:string,i:number)=>i?base+"."+i:base;
function capacity(file:string) {
  const fd=fs.openSync(file,"r");
  try {
    const data=Buffer.alloc(32);
    fs.readSync(fd,data);
    const size=Number(data.readBigUInt64BE(24));
    if(data.readUInt32BE(0)!==0x514649fb||!Number.isSafeInteger(size)||size<=0) throw Error("Invalid virtual drive.");
    return String(size);
  } finally {fs.closeSync(fd)}
}
function node(file:string,name:string,backing:string|null,readonly=false) {
  return {...encryptedDisk,"node-name":name,"read-only":readonly,backing,file:{driver:"file",filename:file}};
}

// Backing relationships are supplied by Machine. Never follow paths embedded in a guest image.
export class Layers {
  chains:string[][]=[];
  private names=roots.slice();
  private sizes:string[]=[];
  private reserve:DriveReserve;
  constructor(dir:string,password:string,private folder:string,private bases:string[],private create:(file:string,size:string)=>Promise<unknown>,
    private flatten:(image:string,file:string)=>Promise<void>){this.reserve=new DriveReserve(dir,password,create)}
  async prepare(source:string) {
    await Promise.all(this.bases.map(async(base,index)=>{
      const files:string[]=[];
      for(let i=0;fs.existsSync(numbered(path.join(source,path.basename(base)),i));i++) {
        const dest=numbered(base,i);
        await fs.promises.link(numbered(path.join(source,path.basename(base)),i),dest);
        files.push(dest);
      }
      const size=capacity(base);
      this.sizes[index]=size;
      this.chains[index]=files;
      const top=path.join(this.folder,randomName()+".qcow2");
      await this.reserve.take(top,size,index);
      files.push(top);
    }));
  }
  get frozen(){return this.chains.map(c=>c.slice(0,-1))}
  args(index:number) {
    const chain=this.chains[index];
    return chain.flatMap((file,i)=>{
      const base=roots[index];
      return ["-blockdev",JSON.stringify(node(file,i===chain.length-1?base:base+i,i?base+(i-1):null,i!==chain.length-1))];
    });
  }
  image(index:number,chain=this.chains[index]) {
    return "json:"+JSON.stringify(chain.reduce<object|null>((backing,file)=>({
      ...encryptedDisk,file:{driver:"file",filename:file},backing,"read-only":true
    }),null));
  }
  private mark(q:Qmp,node:string) {
    return q.run("block-dirty-bitmap-add",{node,name:"changes",granularity:65536});
  }
  async track(q:Qmp) {
    for(const node of this.names.slice(0,this.sizes.length))await this.mark(q,node);
  }
  private spare=new Map<number,{id:string;file:string}>();
  async arm(q:Qmp) {
    const reserve=this.reserve.prepare(this.sizes);
    try { await this.allocate(q) } finally {await reserve}
    return {switch:()=>this.switchDirty(q)};
  }
  private async allocate(q:Qmp) {
    // Prepare once while the guest runs. Unused overlays stay detached from
    // the guest until a write requires them. Run cleanup owns all of them.
    for(const [i,size] of this.sizes.entries()) {
      if(this.spare.has(i))continue;
      const id=randomName(),file=path.join(this.folder,id+".qcow2");
      try {
        await this.create(file,size);
        await q.run("blockdev-add",node(file,id,null));
        await this.mark(q,id);
        this.spare.set(i,{id,file});
      } catch(e) {
        await q.run("blockdev-del",{"node-name":id}).catch(()=>{});
        await fs.promises.rm(file,{force:true}).catch(()=>{});
        throw e;
      }
    }
  }
  private async switchDirty(q:Qmp) {
      const retained=new Set<number>();
      type NodeInfo={"node-name":string;"dirty-bitmaps"?:{name:string;count:number;recording:boolean}[]};
      const nodes=await q.run("query-named-block-nodes",{"flat":true}) as NodeInfo[];
      const actions=this.sizes.flatMap((_,i)=>{
        const overlay=this.spare.get(i)!.id;
        const node=this.names[i];
        const bits=nodes.find(n=>n["node-name"]===node)?.["dirty-bitmaps"]?.find(b=>b.name==="changes");
        if(bits?.recording&&bits.count===0)return [];
        retained.add(i);
        return [{type:"blockdev-snapshot",data:{node,overlay}}];
      });
      if(!actions.length)return;
      await q.run("transaction",{actions});
      for(const i of retained){
        const {id,file}=this.spare.get(i)!;
        this.chains[i].push(file);
        this.names[i]=id;
        this.spare.delete(i);
      }
  }
  // Bound startup cost and the Windows command line. Only flatten frozen
  // parents, after cont. The running device keeps its original backing graph.
  async compact(limit=10) {
    for(const [index,chain] of this.frozen.entries()) {
      if(chain.length<limit)continue;
      const dest=path.join(this.folder,randomName()+".qcow2");
      await this.flatten(this.image(index,chain),dest);
      this.chains[index]=[dest,this.chains[index].at(-1)!];
    }
  }
  async link(stage:string) {
    await this.compact();
    const out:string[]=[];
    for(const [index,chain] of this.frozen.entries()) {
      for(const [i,file] of chain.entries()) {
        const dest=numbered(path.join(stage,path.basename(this.bases[index])),i);
        await fs.promises.link(file,dest);
        out.push(dest);
      }
    }
    return out;
  }
}
