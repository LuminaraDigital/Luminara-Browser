import assert from "node:assert/strict";
import type { WebContents } from "electron";
import { localChoice, suggestion } from "../shared/remy";

export async function verifyRemy(shell:WebContents, page:WebContents, target:string, context:()=>string, origin:string) {
  const choices = [{action:"Expand",label:"Study"}];
  assert.equal(localChoice("open study",choices),0);
  assert.throws(() => suggestion('{"index":2,"reason":"unknown"}',choices,false));
  assert.throws(() => suggestion('{"index":-1,"point":[0,1],"reason":"unsafe"}',choices,false));
  assert.throws(() => suggestion('{"index":-1,"point":[0,1001],"reason":"offscreen"}',choices,true));
  assert.throws(()=>suggestion('{"index":-1,"gesture":{"kind":"type","text":"unknown"},"reason":"test"}',choices,true));
  assert.throws(()=>suggestion('{"index":-1,"gesture":{"kind":"drag","at":[0,0],"to":[0,1001]},"reason":"test"}',choices,true));
  const read = (space = "research") => shell.executeJavaScript(
    `window.luminaraShell.remy(${JSON.stringify(space)},{op:"observe",surface:"browser",target:${JSON.stringify(target)}})`);
  const approve = (id:string,index:number) => shell.executeJavaScript(
    `window.luminaraShell.remy("research",{op:"approve",id:${JSON.stringify(id)},index:${index}})`);
  assert.ok((await read("work")).error);
  // Only the fixture runs without a visible Electron window.
  await page.executeJavaScriptInIsolatedWorld(1026,[{code:"Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});true"}]);
  const first = await read();
  assert.ok(first.view, first.error);
  const index = first.view.choices.findIndex((c:{action:string}) => c.action === "Expand");
  assert.ok(index >= 0);
  await page.executeJavaScript("document.querySelector('summary').outerHTML='<summary>Study</summary>';true");
  assert.ok((await approve(first.view.id,index)).error);
  assert.equal(await page.executeJavaScript("document.querySelector('details').open"),false);
  const interrupted = await read();
  await page.executeJavaScript("window.dispatchEvent(new Event('pointerdown'))");
  assert.ok((await approve(interrupted.view.id,index)).error);
  const second = await read();
  await shell.executeJavaScript('window.luminaraShell.remy("research",{op:"stop"})');
  assert.ok((await approve(second.view.id,index)).error);
  await shell.executeJavaScript(`(async () => {
    const until = async (check, label) => {
      for(let i=0;i<120;i++) { const e=check(); if(e) return e; await new Promise(r=>setTimeout(r,25)); }
      throw Error(label + " · " + document.querySelector(".team-drawer")?.innerText.slice(0,450));
    };
    const button = async name => (await until(() => [...document.querySelectorAll(".team-drawer button")]
      .find(b=>b.textContent.trim()===name && !b.disabled),name)).click();
    await button("Browser & computer");
    await button("Inspect locally");
    const input=await until(()=>document.querySelector(".remy-panel textarea"),"preview");
    const excerpt=document.querySelector(".remy-panel details p");
    excerpt.closest("details").open=true;
    const range=document.createRange();
    range.selectNodeContents(excerpt);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    await button("Keep selected excerpt");
    await until(()=>document.querySelector(".remy-panel").innerText.includes("Research trail · 1"),"excerpt");
    await button("Keep selected excerpt");
    await until(()=>document.querySelector(".remy-panel").innerText.includes("Already in the trail"),"deduplication");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,"Read the study");
    input.dispatchEvent(new Event("input",{bubbles:true}));
    await button("Ask Remy for one step");
    await until(()=>document.querySelector(".remy-review")?.innerText.includes("Inspect findings"),"review");
    await button("Approve once");
    await until(()=>document.querySelector(".remy-panel")?.innerText.includes("Verified on page"),"approval");
    await button("Back to chat");
  })()`);
  assert.doesNotMatch(context(), /fixture-query|fixture-fragment/);
  assert.equal(await page.executeJavaScript("document.querySelector('details').open"),true);
  await page.executeJavaScript("document.querySelector('details').open=false");
  await page.executeJavaScript(`document.body.insertAdjacentHTML('beforeend','<details id="replication"><summary>Replication</summary>New evidence</details>');true`);
  const configure=(provider:string)=>shell.executeJavaScript(`window.luminaraShell.updateSettings(${JSON.stringify({
    provider,ollamaHost:origin,baseUrl:origin+"/v1",model:"fixture"
  })})`);
  await configure("ollama");
  const run = (id:string,steps:number)=>shell.executeJavaScript(`window.luminaraShell.remy("research",${JSON.stringify({
    op:"research",id,steps,goal:"Open both studies",destination:"ollama · "+origin+"/"
  })})`);
  assert.ok((await run((await read()).view.id,9)).error);
  const result=await run((await read()).view.id,2);
  assert.equal(result.history?.length,2,result.error);
  assert.equal(result.suggestion.index,-1);
  assert.match(result.result,/Step limit/);
  assert.equal(await page.executeJavaScript("document.querySelectorAll('details[open]').length"),2);
  await shell.executeJavaScript('window.luminaraShell.remy("research",{op:"stop"})');
  await configure("custom");
  await page.executeJavaScript("document.querySelector('#replication').remove();document.querySelector('details').open=false");
  await page.executeJavaScriptInIsolatedWorld(1026,[{code:"delete document.visibilityState"}]);
  console.log("[smoke] Remy model, Space boundaries, replacement, Stop and approved expansion PASS");
}
