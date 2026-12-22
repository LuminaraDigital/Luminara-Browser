import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { WebContents } from "electron";
import type { TabManager } from "./tab-manager";

export async function verifyLens(shell: WebContents, tabs: TabManager) {
  console.log("[smoke] Checking Lens and research board");
  shell.setBackgroundThrottling(false);
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<title>Plan</title><meta itemprop="price" content="29"><meta itemprop="priceCurrency" content="AUD"><h1>Basic</h1>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const tab = tabs.openTab("research", "http://127.0.0.1:" + address.port + "/plan");
    await tabs.waitForTabLoad(tab.id, 4000);
    assert.deepEqual((await tabs.readTabSnapshot(tab.id))?.prices, ["AUD 29 (metadata)"]);
    await shell.executeJavaScript(`(async () => {
      const button = name => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === name && !b.matches(":disabled"));
      async function click(name) {
        for (let i=0; i<80; i++) {
          if (button(name)) { button(name).click(); return; }
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error("Live Lens missing control " + name);
      }
      document.querySelector('[aria-label="Compare tabs"]').click();
      await click("Save snapshot");
      const board=document.querySelector("[data-board]");
      board.open=true;
      const question=board.querySelector("input.field-input");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(question,"Is Basic available?");
      question.dispatchEvent(new Event("input",{bubbles:true}));
      const plan=[...board.querySelectorAll("label[title]")].find(l=>l.title.endsWith("/plan"));
      plan.querySelector("input").click();
      await click("Investigate selected tabs (1)");
      await click("Refresh source");
      await click("Save in this Space");
      await click("Delete board");
      await click("Confirm delete board");
      for(let i=0;i<100&&!board.innerText.includes("Board deleted.");i++) await new Promise(resolve=>setTimeout(resolve,20));
      if(!board.innerText.includes("Board deleted.")) throw Error("Board deletion failed");
      board.open=false;
      await click("Use as baseline");
      await click("Watch prices");
      const toggle = [...document.querySelectorAll("label")].find(label => label.textContent.includes("Hide unchanged"));
      const hasPlan = () => document.querySelector(".lens-table")?.innerText.includes("AUD 29");
      if (!toggle || !hasPlan()) throw new Error("Missing baseline or review control");
      toggle.querySelector("input").click();
      await new Promise(resolve => setTimeout(resolve, 30));
      if (hasPlan()) throw new Error("Review still shows unchanged plan");
    })()`);
    const page = tabs.getTabWebContents(tab.id);
    assert(page);
    await page.executeJavaScript(`document.querySelector('[itemprop="price"]').content = "35"`);
    await shell.executeJavaScript(`(async () => {
      const button = name => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === name && !b.disabled);
      const click = (name) => button(name).click();
      const wait = async condition => {
        for (let i=0; i<100; i++) {
          if (condition()) return;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error("Live Lens refresh did not settle");
      };
      const confirmed = () => document.body.innerText.includes("Price change seen twice");
      click("Refresh");
      await wait(() => document.querySelector(".lens-table")?.innerText.includes("AUD 35"));
      if (confirmed()) throw new Error("Price alert fired on first reading");
      click("Refresh");
      await wait(confirmed);
      await click("Stop watching");
      await wait(() => button("Delete"));
      await click("Delete");
      await wait(() => button("Confirm delete"));
      await click("Confirm delete");
      for (let i=0; i<80 && !button("Save snapshot"); i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      document.querySelector('[aria-label="Compare tabs"]').click();
    })()`);
    assert.deepEqual(await shell.executeJavaScript('window.luminaraShell.lensHistory("research","list")'), []);
    tabs.closeTab(tab.id);
    await shell.executeJavaScript(`(async()=>{
      const click=async text=>{
        for(let i=0;i<100;i++){
          const b=[...document.querySelectorAll(".mail button")].find(b=>b.textContent.includes(text)&&!b.matches(":disabled"));
          if(b){b.click();await new Promise(r=>setTimeout(r,30));return;}
          await new Promise(r=>setTimeout(r,20));
        }
        throw Error("Mail control missing "+text);
      };
      document.querySelector('[aria-label="Mail"]').click();
      await click("Try sample mail");
      const share = document.querySelector(".mail details.studio-card");
      share.open=true;
      share.querySelector("input[type=checkbox]").click();
      await click("Share 1 for 5 minutes");
      if(!share.querySelector('[aria-label="Authorization header"]'))throw Error("MCP not ready");
      await click("Stop sharing");
      await click("Waiting for reply (1)");
      await click("Studio visit");
      await click("Stop tracking");
      await click("Undo");
      await click("Studio visit");
      await click("Draft reply");
      if(!document.querySelector('[aria-label="Draft reply"]'))throw Error("Missing local draft");
      await window.luminaraShell.boardFile("research",JSON.stringify({
        schema:"luminara.board/v1",question:"When?",leads:[{url:"https://example.test/page?private=yes",
        title:"Opening",state:"accepted",note:"Verified",excerpt:"Opens in May",quote:"Opens in May",
        hash:"abc",adapter:"Test",at:new Date().toISOString(),suggestion:"",modelKey:"",gap:""}]
      }));
      [...document.querySelectorAll(".mail summary")].find(s=>s.textContent.includes("Add a quote")).click();
      await click("Add quote");
      const body=document.querySelector('[aria-label="Draft reply"]').value;
      if(body!=="“Opens in May” (https://example.test)")throw Error("Quote or origin mismatch");
      await window.luminaraShell.boardFile("research",null);
      await click("Discard draft");
      await click("Leave sample mail");
      if((await window.luminaraShell.mail("research",{action:"read"})).box)throw Error("Sample was persisted");
      document.querySelector('[aria-label="Home"]').click();
    })()`);
    console.log("[smoke] Live Lens, board, Mail, agent grant and revocation PASS");
  } finally {
    server.close();
  }
}
