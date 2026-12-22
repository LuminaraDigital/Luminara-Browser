import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import electron from "electron";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "luminara-login-"));
const main = join(dir, "test.cjs");
const config = { bundle: true, platform: "node", external: ["electron"] };
try {
  await build({ ...config, entryPoints: ["src/main/web-preload.ts"], outfile: join(dir, "preload.js") });
  await build({ ...config, outfile: main, stdin: { resolveDir: process.cwd(), contents: `
import { app, BrowserWindow, dialog, Menu, protocol, safeStorage } from "electron";
import { attachLogins, purgeSpaceLogins } from "./src/main/logins";
import assert from "node:assert/strict";
import fs from "node:fs";
import { once } from "node:events";
import path from "node:path";
app.setPath("userData", __dirname);
app.disableHardwareAcceleration();
let step = "startup";
setTimeout(()=>{console.error("Timeout at",step);app.exit(1)},15000);
app.whenReady().then(async () => {
  const site = "https://login.example";
  protocol.handle("https", () => new Response('<form method="post"><input id="user"><input id="pass" type="password" style="position:absolute;left:10px;top:50px"></form>', { headers: {"Content-Type":"text/html"} }));
  let response = 0, prompts = 0;
  dialog.showMessageBox = async () => { prompts++; return { response }; };
  async function tab(space) {
    const win = new BrowserWindow({show:false, webPreferences:{preload:path.join(__dirname,"preload.js"), sandbox:true,offscreen:true}});
    const wc = win.webContents;
    wc.isFocused = () => true;
    const menu = attachLogins(wc, space, () => false, console.log);
    step = "load";
    await win.loadURL(site);
    await new Promise(r=>setTimeout(r,250));
    return {win, wc, menu};
  }
  const {win, wc, menu} = await tab("work");
  const evaluate = code => wc.executeJavaScript(code);
  async function select() {
    step = "menu";
    await new Promise(r=>setTimeout(r,350));
    const event = once(wc, "context-menu");
    for (const type of ["mouseDown","mouseUp"]) wc.sendInputEvent({type,x:25,y:60,button:"right",clickCount:1});
    const [,params] = await event;
    assert.equal(params.formControlType,"input-password");
    assert.equal(params.frame,wc.mainFrame);
  }
  await evaluate('user.value="fixture-user"; pass.value="fixture-password"');
  await select();
  const save = async () => {
    step = "save";
    const event = once(wc.ipc,"login:offer");
    menu(true)[1].click();
    await event;
    await new Promise(r=>setTimeout(r,200));
  };
  await save();
  assert.equal(prompts,1);
  assert.equal(menu(true)[0].enabled,false);
  response = 1;
  await save();
  assert.equal(menu(true)[0].enabled,true);
  const folder = path.join(__dirname,"saved-logins");
  const bytes = fs.readFileSync(path.join(folder,fs.readdirSync(folder)[0]));
  assert(!bytes.includes("fixture-user") && !bytes.includes("fixture-password"));
  assert.equal(JSON.parse((await safeStorage.decryptStringAsync(bytes)).result).origin,site);
  const file = path.join(folder,fs.readdirSync(folder)[0]);
  fs.writeFileSync(file,await safeStorage.encryptStringAsync(JSON.stringify({
    version:1,space:"work",origin:site,username:"fixture-user",password:"fixture-password"
  })));
  const other = await tab("personal");
  assert.equal(other.menu(true)[0].enabled,false);
  other.win.destroy();
  await win.loadURL(site);
  await select();
  const fill = async () => {
    step = "fill";
    const event = once(wc.ipc,"login:result");
    menu(true)[0].click();
    return (await event)[1];
  };
  assert.equal(await fill(),true);
  assert(await evaluate('user.value==="fixture-user" && pass.value==="fixture-password"'));
  await evaluate('user.value="another"; pass.value="second"');
  await save();
  await evaluate('pass.value="updated"');
  await save();
  const stored = async () => JSON.parse((await safeStorage.decryptStringAsync(fs.readFileSync(file))).result);
  assert.equal((await stored()).version,2);
  assert.equal((await stored()).accounts.length,2);
  let popup;
  Menu.prototype.popup = function() { popup(this.items.slice(2)); };
  async function clickField(y,index) {
    step = "chooser " + y;
    await evaluate('user.value=""; pass.value=""');
    const shown = new Promise(resolve=>{popup=resolve});
    for (const type of ["mouseDown","mouseUp"]) wc.sendInputEvent({type,x:25,y,button:"left",clickCount:1});
    const items = await shown;
    assert.deepEqual(items.map(item=>item.label),["fixture-user","another"]);
    assert(await evaluate('user.value==="" && pass.value===""'));
    const result = once(wc.ipc,"login:result");
    items[index].click();
    assert.equal((await result)[1],true);
  }
  await clickField(15,1);
  assert(await evaluate('user.value==="another" && pass.value==="updated"'));
  await clickField(60,0);
  assert(await evaluate('user.value==="fixture-user" && pass.value==="fixture-password"'));
  const removal = new Promise(resolve=>{popup=resolve});
  await menu(false)[0].click();
  (await removal)[1].click();
  await new Promise(r=>setTimeout(r,200));
  assert.deepEqual((await stored()).accounts.map(a=>a.username),["fixture-user"]);
  await evaluate('pass.value=""; pass.form.action="https://other.example"');
  assert.equal(await fill(),false);
  assert(await evaluate('pass.value===""'));
  const stale = menu(true)[0];
  await win.loadURL("https://other.example");
  assert.equal(menu(true)[0].enabled,false);
  stale.click();
  assert(await evaluate('pass.value===""'));
  await win.loadURL(site);
  await select();
  await menu(false)[0].click();
  assert.equal(fs.readdirSync(folder).length,0);
  step = "submit";
  await evaluate('user.value="fixture-user"; pass.focus(); pass.form.onsubmit=e=>e.preventDefault(); pass.form.append(document.createElement("button"))');
  const offered = once(wc.ipc,"login:offer");
  await wc.insertText("synthetic");
  for (const type of ["keyDown","char","keyUp"]) wc.sendInputEvent({type,keyCode:"Enter"});
  await offered;
  await new Promise(r=>setTimeout(r,250));
  assert.equal(menu(true)[0].enabled,true);
  fs.writeFileSync(path.join(folder, "keep-personal.bin"), await safeStorage.encryptStringAsync(JSON.stringify({
    version: 2, space: "personal", origin: site, accounts: [{ username: "personal-user", password: "pw" }]
  })));
  await purgeSpaceLogins(__dirname, "work");
  assert.deepEqual(fs.readdirSync(folder), ["keep-personal.bin"]);
  console.log("Login tests passed");
  app.exit(0);
}).catch(error=>{console.error(error);app.exit(1)});
` } });
  const child = spawnSync(electron, [main], { stdio: "inherit", timeout: 20000, windowsHide: true });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
}
