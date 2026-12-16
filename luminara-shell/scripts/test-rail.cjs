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
      { stdio: "inherit", timeout: 30000 });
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
          spaces={[{id:"a",name:"Personal",accent:"#16A095"},{id:"b",name:"Studio",accent:"#7C4DFF"}]}
          onActivateTab={id=>{window.selected=id;setLong(true)}}
          tabs={long ? Array.from({length:60},(_,i)=>({title:"Tab "+i,id:String(i),spaceId:"a"})) : tabs} activeTabId="0"
          pendingApprovalCount={compact?101:3} theme={compact?"dark":"light"}
          bots={[{id:"pi",name:"Pi",roleTitle:"Assistant",color:"#7C4DFF"}]} selectedBotId="pi" />;
      }
      createRoot(document.body).render(<div className="shell-root"><Rail/>
        <div data-theme="dark" className="shell-root"><Rail/><Rail compact/></div></div>);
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
        check(buttons.length===5 && !rail.textContent.includes("Private"),"views and isolation");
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
      rails[0].querySelector('[aria-label="Collapse rail"]').click();
      await Promise.resolve();
      check(rails[0].querySelector(".rail-tab-strip"),"collapse");
    })()
  `);
  console.log("Rail checks passed");
  app.exit(0);
}).catch(error=>{ console.error(error); app.exit(1); });
