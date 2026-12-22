// Run from luminara-shell with node scripts/test-rail.cjs
const { buildSync } = require("esbuild");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
// Windows holds Chromium profile locks until the Electron process exits.
if (!process.versions.electron) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-rail-"));
  try {
    const result = require("node:child_process").spawnSync(require("electron"), [__filename, temp],
      { stdio: "inherit", timeout: 90000 });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
  return;
}
const { app, BrowserWindow } = require("electron");
const dir = process.argv[2];
app.setPath("userData", dir);
app.whenReady().then(async () => {
  buildSync({
    stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {SpaceRail} from "./src/renderer/components/SpaceRail";
      import {mergeRemyTrail, parseRemyTrail} from "./src/shared/remy";
      import "./src/renderer/styles/tokens.css";
      import "./src/renderer/styles/layout.css";
      import "./src/renderer/styles/views.css";
      import "./src/renderer/styles/logo.css";
      import "./src/renderer/styles/horizon.css";
      const tabs = ["Design journal","Mountain light","Research notes","Field guide"].map((title,i) =>
        ({title, id:String(i), spaceId:"a", hibernated:i===2}));
      tabs.push({title:"Private", id:"other", spaceId:"b"});
      function Rail({compact=false}) {
        const [long,setLong] = React.useState(false);
        const [collapsed,toggle] = React.useState(compact);
        const [stage,setStage] = React.useState("home");
        return <SpaceRail collapsed={collapsed} onToggleCollapse={()=>toggle(!collapsed)}
          stageMode={stage} onSelectStage={setStage} activeSpaceId="a"
          onDeleteSpace={id=>{window.deletedSpace=id}}
          spaces={[{id:"a",name:"Personal",accent:"#16A095"},{id:"b",name:"Studio",accent:"#7C4DFF"}]}
          onActivateTab={id=>{window.selected=id;setLong(true)}}
          tabs={long ? Array.from({length:60},(_,i)=>({title:"Tab "+i,id:String(i),spaceId:"a"})) : tabs} activeTabId="0"
          pendingApprovalCount={compact?101:3} theme={compact?"dark":"light"}
          bots={[{id:"pi",name:"Pi",roleTitle:"Assistant",color:"#7C4DFF"}]} selectedBotId="pi" />;
      }
      createRoot(document.body).render(<div className="shell-root"><Rail/>
        <div data-theme="dark" className="shell-root"><Rail/><Rail compact/></div></div>);
      const validTrail = JSON.stringify({schema:"luminara.remy/v1",notes:[
        {at:"2026-12-22T00:00:00.000Z",surface:"browser",title:"Docs",action:"Excerpt",result:"Hello"},
        {at:"2026-12-22T00:00:00.000Z",surface:"browser",title:"Docs",action:"Excerpt",result:"Hello"}
      ]});
      const parsedTrail = parseRemyTrail(validTrail);
      const mustReject = [
        JSON.stringify({schema:"wrong",notes:[]}),
        JSON.stringify({schema:"luminara.remy/v1",notes:[{at:"step 1",surface:"browser",title:"T",action:"A",result:"R"}]}),
        JSON.stringify({schema:"luminara.remy/v1",notes:[{at:"12345",surface:"browser",title:"T",action:"A",result:"R"}]}),
        JSON.stringify({schema:"luminara.remy/v1",notes:[{at:"2026-02-31T10:00:00Z",surface:"browser",title:"T",action:"A",result:"R"}]}),
        JSON.stringify({schema:"luminara.remy/v1",notes:[{at:"2026-12-22T00:00:00Z",surface:"ssh",title:"T",action:"A",result:"R"}]}),
        "x".repeat(513 * 1024)
      ];
      const allRejected = mustReject.every((bad) => { try { parseRemyTrail(bad); return false; } catch { return true; } });
      const base30 = Array.from({length: 30}, (_, i) => ({
        at: "2026-12-22T00:00:" + String(i).padStart(2, "0") + "Z",
        surface: "browser" as const, title: "T" + i, action: "A", result: "R"
      }));
      const extra2 = JSON.stringify({schema:"luminara.remy/v1",notes:[
        {at:"2026-12-22T01:00:00Z",surface:"desktop",title:"New1",action:"A",result:"R1"},
        {at:"2026-12-22T01:00:01Z",surface:"machine",title:"New2",action:"A",result:"R2"}
      ]});
      const capped = mergeRemyTrail(extra2, base30);
      window.remyTrailOk = parsedTrail.length === 1 && allRejected && capped.notes.length === 30 && capped.added === 2 && capped.notes[29].title === "New2";
    ` },
    bundle:true, outfile:path.join(dir,"rail.js"), loader:{".png":"file",".webp":"file"}
  });
  const html = path.join(dir,"index.html");
  fs.writeFileSync(html,'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="rail.css"><body><script src="rail.js"></script>');
  const win = new BrowserWindow({show:false,width:552,height:600,useContentSize:true,webPreferences:{backgroundThrottling:false}});
  await win.loadFile(html);
  const run = code => win.webContents.executeJavaScript(code);
  await run("document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))))");
  if (process.env.RAIL_PREVIEW) fs.writeFileSync(process.env.RAIL_PREVIEW,(await win.webContents.capturePage()).toPNG());
  await run(`
    (async()=>{
      const check=(value,msg)=>{if(!value) throw Error(msg)};
      const rails=document.querySelectorAll("aside");
      check(rails.length===3,"mount");
      for(const rail of rails){
        const buttons=rail.querySelectorAll(".rail-dock button");
        check(buttons.length===6 && rail.querySelector('[aria-label="Mail"]') && !rail.textContent.includes("Private"),"views and isolation");
        check(rail.scrollWidth<=rail.clientWidth,"rail overflow");
        for(const button of buttons){
          check(button.scrollWidth<=button.clientWidth+4,"label overflow");
          button.click();
          await Promise.resolve();
          check(button.matches('[aria-current=page]'),button.title);
        }
      }
      const strip=rails[2].querySelectorAll(".rail-tab-strip button");
      check(strip.length===4 && strip[2].title.includes("hibernated"),"compact tabs");
      strip[2].click();
      await Promise.resolve();
      const list=rails[2].querySelector(".rail-tab-strip");
      check(list.scrollHeight>list.clientHeight,"long tab list");
      list.lastElementChild.focus();
      check(list.scrollTop>0 && rails[2].lastElementChild.getBoundingClientRect().bottom<=innerHeight,"scroll and settings");
      check(window.selected==="2","activation");
      check(rails[2].querySelector(".rail-badge").textContent==="99+","badge");
      check(window.remyTrailOk===true,"remy trail parser");
      rails[0].querySelector('[aria-label="Delete active Space"]').click();
      await Promise.resolve();
      const delBtn = Array.from(rails[0].querySelectorAll("button")).find(b => b.textContent === "Delete Space");
      check(Boolean(delBtn),"delete space confirm");
      delBtn.click();
      await Promise.resolve();
      check(window.deletedSpace==="a","delete space callback");
      rails[0].querySelector('[aria-label="Collapse rail"]').click();
      await Promise.resolve();
      check(rails[0].querySelector(".rail-tab-strip"),"collapse");
    })()
  `);
  console.log("Rail checks passed");
  app.exit(0);
}).catch(error=>{ console.error(error); app.exit(1); });
