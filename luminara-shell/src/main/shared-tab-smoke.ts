import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { WebContents } from "electron";
import { spawnForge, type ShareConnection } from "./shared-tab";
import type { TabManager } from "./tab-manager";

async function canConnect(connection: ShareConnection): Promise<boolean> {
  try {
    const response = await fetch(connection.base_url + "/api/agent/v1/connect", {
      method: "POST", headers: {"Content-Type":"application/json", Authorization: "Bearer " + connection.token},
      body: "{}", signal: AbortSignal.timeout(2000)
    });
    if (response.status === 401 || response.status === 403) return false;
    assert(response.ok, "Unexpected response from shared-tab endpoint");
    return true;
  } catch (error) {
    if (error instanceof TypeError && error.message === "fetch failed") return false;
    throw error;
  }
}

export async function verifySharedTab(shell: WebContents, tabs: TabManager): Promise<void> {
  const fixture = createServer((_request, response) => {
    response.writeHead(200, {"Content-Type": "text/html; charset=utf-8"});
    response.end('<title>Same page</title><table><tr><th>Record</th></tr><tr><td></td></tr></table>' +
      '<div hidden>private-fixture</div><form><textarea>private-fixture</textarea></form>');
  });
  await new Promise<void>((resolve, reject) => fixture.once("error", reject).listen(0, "127.0.0.1", resolve));
  const opened: string[] = [];
  try {
    const address = fixture.address();
    assert(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/same?private-fixture`;
    const open = async (marker: string) => {
      const tab = tabs.openTab("research", url);
      opened.push(tab.id);
      await tabs.waitForTabLoad(tab.id);
      const wc = tabs.getTabWebContents(tab.id);
      assert(wc);
      await wc.executeJavaScript(`document.querySelector("td").textContent=${JSON.stringify(marker)}`);
      return tab.id;
    };
    const marker = randomUUID(), decoy = randomUUID();
    const decoyId = await open(decoy);
    const tabId = await open(marker);
    await shell.executeJavaScript(`window.luminaraShell.activateTab(${JSON.stringify(tabId)})`);
    const wc = tabs.getTabWebContents(tabId);
    assert(wc);
    const connection = await tabs.sharing.share(tabId, wc);
    const child = spawnForge(["-c", "import runpy; runpy.run_path('../luminara-shell/scripts/verify-shared-client.py', run_name='__main__')"]);
    child.stdin.on("error", () => {});
    let trace = "";
    child.stderr.on("data", chunk => {trace = (trace + chunk.toString()).slice(-8192);});
    let output = "";
    child.stdout.on("data", chunk => {output += chunk.toString();});
    const result = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => code === 0 && output.trim() === "verified" ? resolve() :
        reject(new Error(`Independent share client failed (exit ${code}, fixture lines ${Array.from(
          trace.matchAll(/verify-shared-client\.py", line (\d+)/g), match => match[1]).join(",")}).`)));
    });
    child.stdin.end(JSON.stringify({connection, marker, decoy, decoyId}) + "\n");
    await result;
    await shell.executeJavaScript("window.luminaraShell.takeWheel()");
    assert.equal(tabs.sharing.target, null);
    assert.equal(await canConnect(connection), false, "Take wheel must disconnect the client");
    const beforeNavigation = await tabs.sharing.share(tabId, wc);
    assert.equal(await canConnect(beforeNavigation), true);
    await wc.loadURL(url + "#new");
    assert.equal(tabs.sharing.target, null);
    assert.equal(await canConnect(beforeNavigation), false, "Navigation must disconnect the client");
    const beforeClose = await tabs.sharing.share(tabId, wc);
    assert.equal(await canConnect(beforeClose), true);
    assert(tabs.closeTab(tabId));
    assert.equal(tabs.sharing.target, null);
    assert.equal(await canConnect(beforeClose), false, "Closing the shared tab must disconnect the client");
  } finally {
    tabs.sharing.revoke();
    for (const id of opened) tabs.closeTab(id);
    fixture.close();
  }
}
