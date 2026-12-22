import fs from "node:fs";
import path from "node:path";
import { createHmac } from "node:crypto";

// A reserve has no guest content. Consume each new LUKS volume exactly once,
// by rename, to avoid cloning the same volume key across writable layers.
export class DriveReserve {
  constructor(private dir:string,private key:string,private create:(file:string,size:string)=>Promise<unknown>){}
  private async tag(file:string,size:string,i:number) {
    const mac=createHmac("sha256",this.key).update(JSON.stringify(["empty-layer-v1",path.basename(this.dir),i,size]));
    for await(const chunk of fs.createReadStream(file))mac.update(chunk);
    return mac.digest("hex");
  }
  async take(dest:string,size:string,i:number) {
    const file=path.join(this.dir,"reserve-"+i+".qcow2");
    try {
      await fs.promises.rename(file,dest);
    } catch {
      return this.create(dest,size);
    }
    try {
      const tag=await fs.promises.readFile(file+".mac","utf8");
      if(tag===await this.tag(dest,size,i))return;
    } catch { /* Missing or torn cache. Recreate from the trusted size. */ }
    finally {await fs.promises.rm(file+".mac",{force:true}).catch(()=>{})}
    await fs.promises.unlink(dest);
    return this.create(dest,size);
  }
  async prepare(sizes:string[]) {
    await Promise.all(sizes.map(async(size,i)=>{
      const file=path.join(this.dir,"reserve-"+i+".qcow2"),tmp=file+".tmp";
      if(fs.existsSync(file))return;
      try {
        await fs.promises.rm(tmp,{force:true});
        await this.create(tmp,size);
        const tag=await this.tag(tmp,size,i);
        await fs.promises.writeFile(file+".mac",tag,{mode:0o600,flush:true});
        await fs.promises.rename(tmp,file);
      } catch {
        // Failure to prepare an optional cache must never invalidate a checkpoint.
        await fs.promises.rm(tmp,{force:true}).catch(()=>{});
      }
    }));
  }
}
