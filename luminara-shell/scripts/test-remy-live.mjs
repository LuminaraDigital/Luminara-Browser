import {build} from "esbuild";
import {spawnSync} from "node:child_process";
import electron from "electron";
import {mkdtempSync, rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
const dir=mkdtempSync(join(tmpdir(),"remy-vision-"));
const outfile=join(dir,"test.cjs");
const contents=`
import {app,BrowserWindow} from "electron";
import {remyOperator} from "./src/main/remy";
import {MachineManager,systemEngine} from "./src/main/machine";
import path from "node:path";
import {destination} from "./src/shared/council";
import assert from "node:assert/strict";
import {randomInt} from "node:crypto";
app.setPath("userData",__dirname);
app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,width:760,height:420,webPreferences:{sandbox:true,offscreen:true}});
  const code=randomInt(11111,99999);
  const capture=async(label,id)=>{
  await win.loadURL("data:text/html,"+encodeURIComponent('<body style="background:white;font:44px Arial;text-align:center;padding:50px">Research sample<br><b style="font-size:88px;color:navy">'+label+'</b></body>'));
  await new Promise(r=>setTimeout(r,750));
  const image=await win.webContents.capturePage();
  const {width,height}=image.getSize(), data=image.toBitmap(), rgb=new Uint8Array(width*height*3);
  for(let i=0,j=0;i<data.length;i+=4){rgb[j++]=data[i+2];rgb[j++]=data[i+1];rgb[j++]=data[i]}
  return {width,height,rgb,id};
  };
  const frames=[await capture("Introduction","intro"),await capture("Methods","methods"),await capture(code,"result")];
  let page=0;
  const settings={provider:"ollama",ollamaHost:"http://127.0.0.1:11434",model:"qwen3.5:4b"};
  if(process.env.REMY_TEST_DISC){
    const vm=new MachineManager(path.join(__dirname,"vm"),()=>systemEngine(path.resolve("dist/main/machine-guard.js")),()=>{});
    try{
      vm.setImage(process.env.REMY_TEST_DISC);
      await vm.start("fixture");
      assert.equal(vm.state("fixture").phase,"running",vm.state("fixture").error);
      await new Promise(r=>setTimeout(r,6500));
      const op=remyOperator({getState:()=>({activeSpaceId:"fixture"}),store:{getPublicSettings:()=>settings}},vm,()=>{});
      const initial=await op.call("fixture",{op:"observe",surface:"machine",target:""});
      assert.ok(initial.view?.image,initial.error);
      const answer=await op.call("fixture",{op:"suggest",goal:"Read the operating system name shown on this boot screen. Return index -1, name the distribution in reason, no action.",destination:destination(settings),id:initial.view.id});
      console.log("Live VM reading",answer.suggestion||answer.error);
      op.stop();
      assert.equal(answer.suggestion?.index,-1);
      assert.match(answer.suggestion.reason,/debian/i);
    }finally{await vm.stop("you")}
    assert.ok(vm.receipt("fixture").workingFilesDeleted);
    app.exit(0);return;
  }
  const remy=remyOperator({getState:()=>({activeSpaceId:"fixture"}),store:{getPublicSettings:()=>settings,getDecryptedApiKey:()=>""}},
    {state:()=>({startedAt:1}),isRunning:()=>true,frame:async()=>frames[page],input:async(_,events)=>{
      assert.deepEqual(events,[{type:"wheel",up:false}]); page++;
    }},()=>{});
  const {view}=await remy.call("fixture",{op:"observe",surface:"machine",target:""});
  const result=await remy.call("fixture",{op:"research",steps:2,goal:"Scroll down one step at a time until you see a five digit sample number. When visible return index -1 and the digits in reason.",destination:destination(settings),id:view.id});
  remy.stop();
  console.log("Screen",code,"Remy",JSON.stringify({...result,view:undefined}));
  assert.equal(page,2);
  assert.equal(result.history?.length,2);
  assert.equal(result.suggestion?.index,-1);
  assert.ok(result.suggestion.reason.includes(String(code)));
  app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
`;
try{
  await build({stdin:{contents,resolveDir:process.cwd()},bundle:true,platform:"node",external:["electron"],outfile});
  const child=spawnSync(electron,[outfile],{stdio:"inherit",timeout:125000});
  process.exitCode=child.status??1;
}finally{rmSync(dir,{recursive:true,force:true,maxRetries:4})}
