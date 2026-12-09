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

async function verifyCaptureBounds(wc: WebContents, connection: ShareConnection): Promise<void> {
  const schema = {type:"object", properties:{Record:{type:"string"}}, required:["Record"]};
  const read = async (operation: string, params: Record<string, unknown>) => {
    const response = await fetch(connection.base_url + "/api/agent/v1/" + operation, {
      method:"POST", headers:{"Content-Type":"application/json", Authorization:"Bearer " + connection.token},
      body:JSON.stringify({target_id:connection.target_id, ...params}), signal:AbortSignal.timeout(5000)
    });
    assert(response.ok);
    return response.json();
  };
  const taught = await read("extract", {schema, save_recipe:true});
  assert(taught.recipe_id);
  const cases = [
    ['document.querySelector("td").textContent = "x".repeat(129)', "cell_text_limit"],
    ['document.querySelector("td").textContent = "short"; document.querySelector("table").insertRow().insertCell()', "nonrectangular_row"],
    [`const table = document.querySelector("table"); table.rows[2].insertCell();
      for (let i=2; i<32; i++) { const r=table.insertRow(); r.insertCell().textContent=String(i); r.insertCell(); }
      table.insertRow().insertCell().textContent="malformed row 33"`, "row_limit"],
  ];
  for (const [update, reason] of cases) {
    await wc.executeJavaScript(`(() => { ${update}; return true })()`);
    const raw = (await read("extract", {})).data.extracted;
    assert(raw.capture_incomplete && raw.capture_issues.includes(reason));
    assert(raw.rows.length <= 32);
    for (const options of [{schema, save_recipe:true}, {recipe_id:taught.recipe_id}]) {
      const checked = await read("extract", options);
      assert.equal(checked.schema_validation.valid, false);
      assert.equal(checked.schema_validation.errors[0].code, "incomplete_capture");
      assert.deepEqual(checked.structured_data, []);
      assert(!checked.recipe && !checked.recipe_id);
    }
    const repair = await read("assist", {mode:"repair", schema, evidence:[{code:"incomplete_capture"}]});
    assert.equal(repair.data.repair.errors[0].code, "incomplete_capture");
    assert.equal(repair.data.repair.model_calls, 0);
    assert(!repair.recipe);
  }
}

export async function verifySharedTab(shell: WebContents, tabs: TabManager): Promise<void> {
  const fixture = createServer((_request, response) => {
    response.writeHead(200, {"Content-Type": "text/html; charset=utf-8"});
    response.end('<title>Same page</title><table><tr><th>Record</th><th>Product code</th></tr><tr><td></td><td>A-1</td></tr></table>' +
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
    await verifyCaptureBounds(wc, connection);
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
