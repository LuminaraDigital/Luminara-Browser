import {build} from "esbuild";
import {randomInt} from "node:crypto";
import electron from "electron";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const code=randomInt(11111,99999);
import {readFileSync} from "node:fs";
import {spawn,execFile} from "node:child_process";
import {once} from "node:events";
import assert from "node:assert/strict";
import {setTimeout as wait} from "node:timers/promises";
const args=["-NoProfile","-NonInteractive","-STA"];
const child=spawn("powershell.exe",[...args,"-Command",`
Add-Type -AssemblyName System.Windows.Forms
$f=New-Object Windows.Forms.Form
$f.Text='Remy input test'
$b=New-Object Windows.Forms.Button
$b.Font=[Drawing.Font]::new('Arial',42)
$b.Text="${code}"
$b.Dock="Fill"
$b.add_Click({$b.Text=if($b.Text -eq 'Verified'){'Again'}else{'Verified'};[Console]::WriteLine('clicked')})
$f.Controls.Add($b)
$f.Show()
$f.Hide()
$f.Show()
[Console]::WriteLine($f.Handle.ToInt64())
[Windows.Forms.Application]::Run($f)`],{windowsHide:true,stdio:["ignore","pipe","inherit"]});
try {
  const win=String((await once(child.stdout,"data",{signal:AbortSignal.timeout(12000)}))[0]).trim();
  assert.match(win,/^\d+$/);
  const program=readFileSync("src/main/remy-win-input.ts","utf8").split("\x60")[1]
    .replace(/if \(\$p.Id -eq .*Restricted'\}/,()=>`if ($p.Id -ne ${child.pid}) {throw 'Wrong fixture'}`);
  assert.ok(program.includes("Wrong fixture"));
  const input=(stamp,g)=>new Promise((resolve,reject)=>{
    const p=execFile("powershell.exe",[...args,"-EncodedCommand",Buffer.from(program,"utf16le").toString("base64")],
      {windowsHide:true,timeout:14000},(err,out,stderr)=>err?reject(Error(stderr.slice(0,650))):resolve(JSON.parse(out)));
    p.stdin.end(JSON.stringify({win,stamp,g})+"\n");
  });
  await wait(400);
  if(process.argv.includes("--vision")){
    const dir=mkdtempSync(join(tmpdir(),"remy-win-"));
    const outfile=join(dir,"test.cjs");
    try{
      const contents=`
        import {app} from "electron";
        import {remyOperator} from "./src/main/remy";
        import {destination} from "./src/shared/council";
        import assert from "node:assert/strict";
        app.setPath("userData",__dirname);
        app.whenReady().then(async()=>{
          const settings={provider:"ollama",ollamaHost:"http://127.0.0.1:11434",model:"qwen3.5:4b"};
          const remy=remyOperator({getState:()=>({activeSpaceId:"fixture"}),store:{getPublicSettings:()=>settings}},null,()=>{});
          const call=req=>remy.call("fixture",req);
          const list=await call({op:"desktop"});
          const selected=list.windows?.find(w=>w.label==="Remy input test"&&w.id.split(":")[1]===${JSON.stringify(win)});
          assert.ok(selected,"Missing fixture window");
          const capture=await call({op:"observe",surface:"desktop",target:selected.id});
          assert.ok(capture.view,capture.error);
          const result=await call({op:"suggest",id:capture.view.id,destination:destination(settings),
            goal:"What five digit number is on the button? Return the digits in reason and index -1. No action."});
          console.log("Live Windows vision",result.suggestion||result.error);
          assert.equal(result.suggestion?.index,-1);
          assert.ok(result.suggestion.reason.includes(String(${code})));
          const applied=await call({op:"gesture",id:capture.view.id,gesture:{kind:"click",at:[500,500]}});
          assert.match(applied.result||applied.error,/Display changed/);
          app.exit(0);
        }).catch(e=>{console.error(e);app.exit(1)});
      `;
      await build({stdin:{contents,resolveDir:process.cwd()},bundle:true,platform:"node",external:["electron"],outfile,
        plugins:[{name:"fixture-only",setup(b){b.onLoad({filter:/remy-win-input[.]ts$/},()=>({contents:"export const winInput="+JSON.stringify(program)}))}}]});
      console.log("Windows fixture",code);
      const proc=spawn(electron,[outfile],{stdio:"inherit",timeout:120000});
      assert.equal((await once(proc,"exit"))[0],0);
    }finally{rmSync(dir,{recursive:true,force:true,maxRetries:4})}
  }
  const {stamp,png}=await input();
  assert.ok(png.startsWith("iVBOR") && stamp);
  const g={kind:"click",at:[500,500]};
  await assert.rejects(input("stale",g));
  let clicked=false;
  child.stdout.on("data",d=>{clicked ||= String(d).includes("clicked")});
  await input(stamp,g);
  await wait(200);
  assert.ok(clicked);
  assert.notEqual((await input()).stamp,stamp);
  console.log("Windows capture, stale refusal, targeted click and changed image passed");
} finally {child.kill()}
