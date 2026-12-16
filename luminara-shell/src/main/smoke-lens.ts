import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { WebContents } from "electron";
import type { TabManager } from "./tab-manager";

export async function verifyLens(shell: WebContents, tabs: TabManager) {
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
      const button = name => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === name && !b.disabled);
      async function click(name) {
        for (let i=0; i<80; i++) {
          if (button(name)) { button(name).click(); return; }
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error("Live Lens missing control " + name);
      }
      document.querySelector('[aria-label="Compare tabs"]').click();
      await click("Save snapshot");
      await click("Use as baseline");
      await click("Watch prices");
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
    console.log("[smoke] Live Lens metadata, snapshot, watch controls and deletion PASS");
  } finally {
    server.close();
  }
}
