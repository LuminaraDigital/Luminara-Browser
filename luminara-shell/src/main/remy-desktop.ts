import {desktopCapturer,nativeImage} from "electron";
import {execFile} from "node:child_process";
import {existsSync} from "node:fs";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {winInput} from "./remy-win-input";
import {posixInput} from "./remy-posix";
import {desktopKeys,type Gesture} from "../shared/remy-actions";

const platform=process.platform;
const restricted=/luminara|credential|password|keepass|bitwarden|terminal|powershell|command prompt|sign[- ]?in|log[- ]?in|authentication|security code/i;
export async function desktopList(signal:AbortSignal) {
  if(!["win32","darwin","linux"].includes(platform)||platform==="linux" && process.env.WAYLAND_DISPLAY) throw Error();
  const sources=await desktopCapturer.getSources({types:["window"],thumbnailSize:{width:0,height:0}});
  signal.throwIfAborted();
  return sources.filter(s=>/^window:\d+:\d+$/.test(s.id)&&s.name&&!restricted.test(s.name))
    .map(s=>({id:s.id,label:s.name}));
}

const codes={
  win32:[9,13,27,8,37,39,38,40,33,34,36,35,32],
  darwin:[48,36,53,51,123,124,126,125,116,121,115,119,49],
  linux:["Tab","Return","Escape","BackSpace","Left","Right","Up","Down","Prior","Next","Home","End","space"]
};
type Snapshot={stamp:string;png:string;pid:number};
async function driver(signal:AbortSignal,id:string,stamp?:string,g?:Gesture):Promise<Snapshot> {
  const win=id.split(":")[1];
  if(!/^\d+$/.test(win)) throw Error();
  const key=g?.kind==="key"?codes[platform as keyof typeof codes][desktopKeys.indexOf(g.key)]:
    g?.kind==="scroll"?(g.up?120:-120):0;
  const windows=platform==="win32";
  const exe=windows?path.join(process.env.SystemRoot||"C:\\Windows","System32/WindowsPowerShell/v1.0/powershell.exe"):
    ["/opt/homebrew/bin/python3","/usr/local/bin/python3","/usr/bin/python3"].find(p=>existsSync(p));
  if(!exe) throw Error();
  const args=windows?["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(winInput,"utf16le").toString("base64")]:
    ["-E","-P","-c",posixInput];
  return new Promise((resolve,reject)=>{
    const child=execFile(exe,args,{signal,windowsHide:true,timeout:15000,maxBuffer:48000000},(err,out)=>{
      if(err) return reject(Error("Desktop unavailable"));
      try{resolve(JSON.parse(out))}catch{reject(Error("No desktop response"))}
    });
    child.stdin?.on("error",()=>undefined);
    child.stdin?.end(JSON.stringify({win,stamp,g,key,exclude:process.pid})+"\n");
  });
}

export async function desktopTicket(common:{surface:"desktop";id:string;expires:number},target:string,signal:AbortSignal,guard:()=>void){
  const title=async()=>(await desktopList(signal)).find(w=>w.id===target)?.label;
  const label=await title();
  if(!label) throw Error();
  const initial=await driver(signal,target);
  guard();
  const image=nativeImage.createFromBuffer(Buffer.from(initial.png,"base64"));
  if(image.isEmpty()||await title()!==label) throw Error();
  const png=(image.getSize().width>1280?image.resize({width:1280}):image).toPNG().toString("base64");
  const choices=[{action:"Scroll",label:"Up"},{action:"Scroll",label:"Down"},
    ...desktopKeys.map(label=>({action:"Press",label}))];
  const gesture=async(g:Gesture)=>{
    if(await title()!==label) throw Error();
    guard();
    await driver(signal,target,initial.stamp,g);
    await delay(300,undefined,{signal});
    guard();
    const fresh=await driver(signal,target);
    return fresh.pid===initial.pid && fresh.stamp!==initial.stamp?"Display changed · check the result":"Sent · change unconfirmed";
  };
  return {identity:target+":"+initial.pid,view:{...common,title:label,choices,text:"",image:png},gesture,
    run:(index:number,point?:[number,number])=>gesture(point?{kind:"click",at:point}:
      index<2?{kind:"scroll",up:index===0}:{kind:"key",key:desktopKeys[index-2]})};
}
