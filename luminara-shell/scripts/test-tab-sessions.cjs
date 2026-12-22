// Run after npm run build. Each pass boots the actual shell in a fresh process.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

async function run() {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "luminara-restore-"));
  const file = path.join(dir, "open-tabs.bin");
  const server = require("node:http").createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<title>Fixture " + req.url + "</title>");
  });
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    fs.writeFileSync(path.join(dir, "luminara-v4-config.json"), '{"onboardingComplete":true}');
    const signIns = ["signin", "resume", "signout", "disabled"];
    for (const pass of process.argv.includes("--sign-ins") ? signIns :
      ["create", "restore", "empty", "abrupt", "recover", ...signIns, "unreadable"]) {
      if (pass === "unreadable") fs.writeFileSync(file, "corrupt");
      await require("node:util").promisify(require("node:child_process").execFile)(
        require("electron"), [__filename, "--user-data-dir=" + dir],
        { timeout: 35000, env: { ...process.env, PASS: pass, PORT: String(server.address().port) } }
      );
      if (["signin","resume","signout"].includes(pass)) assert(!fs.readFileSync(file).includes("sample-account"));
      else if (pass === "create" || pass === "abrupt") assert(!fs.readFileSync(file).includes("127.0.0.1"));
      else if (pass === "unreadable") assert.equal(fs.readFileSync(file, "utf8"), "corrupt");
      else assert(!fs.existsSync(file));
      console.log("Tab session pass:", pass);
    }
  } finally {
    server.close();
    fs.rmSync(dir, {recursive:true, force:true, maxRetries:5});
  }
}

async function boot() {
  const { app, BaseWindow, session } = require("electron");
  assert(path.basename(app.getPath("userData")).startsWith("luminara-restore-"));
  const signInPass = ["signin","resume","signout","disabled"].includes(process.env.PASS);
  const space = id => session.fromPartition("persist:luminara-space-" + id);
  const url = "https://account.example.test/";
  const firstVisit = new Map();
  if (signInPass) app.whenReady().then(() => {
    for (const id of ["research","work"]) {
      space(id).protocol.handle("https", async request => {
        if (request.url === "https://identity.example.test/") {
          return new Response(`<script>
            if (opener && typeof require === "undefined" && !window.luminaraShell) {
              opener.postMessage("verified", "https://account.example.test");
              window.close();
            }
          </script>`, {headers:{"Content-Type":"text/html"}});
        }
        if (request.url === url + "complete") {
          await space(id).cookies.set({url, name:"fixture", value:"sample-account-" + id,
            path:"/", secure:true, httpOnly:true, sameSite:"strict"});
          return new Response("ok");
        }
        const [cookie] = await space(id).cookies.get({ url, name: "fixture" });
        if (!firstVisit.has(id)) firstVisit.set(id, cookie?.value || "guest");
        return new Response("<title>" + (cookie?.value || "guest") + "</title>",
          {headers:{"Content-Type":"text/html"}});
      });
    }
  });
  require("../dist/main/index.js");
  await app.whenReady();
  const win = BaseWindow.getAllWindows()[0];
  const wc = win.contentView.children[0].webContents;
  if (!wc.getURL() || wc.isLoading()) await require("node:events").once(wc, "did-finish-load");
  wc.setBackgroundThrottling(false);
  win.hide();
  const call = (name, ...args) => wc.executeJavaScript(
    "window.luminaraShell." + name + "(..." + JSON.stringify(args) + ")");
  const snapshot = () => call("getSnapshot");
  const base = "http://127.0.0.1:" + process.env.PORT;
  const waitFor = async predicate => {
    for (let i=0; i<100; i++) {
      const state = await snapshot();
      if (predicate(state)) return state;
      await delay(100);
    }
    const state = await snapshot();
    const ui = await wc.executeJavaScript("[document.visibilityState,!!document.querySelector('.lum-splash'),!!document.querySelector('.modal-card'),document.querySelector('.stage-host')?.getBoundingClientRect().toJSON(),document.querySelector('.stage-host')?.innerText.slice(0,20)]");
    throw Error("Timed out waiting for tab state: " + JSON.stringify([state.activeTabId,state.sessionWarning,ui,state.tabs]));
  };
  if (signInPass) {
    const pass = process.env.PASS;
    if (pass === "signin") {
      for (const id of ["research","work"]) {
        const cookie = { url, name: "fixture", value: "sample-account-" + id, path: "/",
          secure: true, httpOnly: true, sameSite: "strict" };
        if (id === "research") await space(id).cookies.set(cookie);
        await space(id).cookies.set({...cookie, name:"other", url:"https://unopened.example.test/"});
        await space(id).cookies.set({...cookie, name:"persistent", expirationDate:Date.now()/1000+3600});
        await call("openTab", id, url);
        if (id === "work") {
          const state = await waitFor(s => s.tabs[1]?.title === "guest" && !s.tabs[1].loading);
          for (let i = 0; i < 60; i++) {
            const hasSplash = await wc.executeJavaScript("(() => { const el = document.querySelector('.lum-splash'); if (el?.classList.contains('is-ready') && !el.classList.contains('is-exiting')) el.click(); return Boolean(el); })()");
            if (!hasSplash) break;
            await delay(40);
          }
          await delay(50);
          const showTab = activeTabId => call("syncLayout", {visible:true, activeTabId, splitTabId:null,
            x:250, y:50, width:800, height:600});
          await showTab(state.activeTabId);
          const opener = require("electron").webContents.getAllWebContents()
            .find(c => c.session === space(id) && c.getURL() === url);
          assert(await opener.executeJavaScript(`(() => {
            const child = window.open("about:blank", "signin", "width=500,height=600");
            if (!child) return false;
            window.addEventListener("message", async event => {
              if (event.origin === "https://identity.example.test" && event.source === child &&
                  event.data === "verified") {
                await fetch("/complete");
                location.reload();
              }
            });
            window.continueLogin = () => { child.location = "https://identity.example.test/"; };
            return true;
          })()`, true), "Sign-in must return a live window handle");
          const [popup] = require("electron").BrowserWindow.getAllWindows();
          assert.equal(popup.webContents.session, space(id));
          assert.equal(await popup.webContents.executeJavaScript("window.open('about:blank') === null"), true);
          await showTab(state.tabs[0].id);
          assert(!popup.isVisible());
          await showTab(state.activeTabId);
          assert(popup.isVisible());
          await opener.executeJavaScript("continueLogin()");
        }
      }
      await waitFor(s => s.tabs.length === 2 && s.tabs.every(t => t.title === "sample-account-" + t.spaceId));
    } else {
      await waitFor(s => s.tabs.length === 2 && s.tabs[1].title === (pass === "disabled" ? "guest" : "sample-account-work")
        && !s.tabs[1].loading && !s.tabs[1].hibernated && firstVisit.has("work"));
      assert.equal(firstVisit.get("work"), pass === "disabled" ? "guest" : "sample-account-work");
      assert(!firstVisit.has("research"), "Background tabs must stay asleep");
      for (const id of ["research","work"]) {
        const jar = space(id).cookies;
        const [cookie] = await jar.get({url, name:"fixture"});
        if (pass === "disabled" || (pass === "signout" && id === "research")) assert(!cookie);
        else {
          assert.equal(cookie?.value, "sample-account-" + id);
          assert(cookie.session && cookie.secure && cookie.hostOnly && cookie.httpOnly && cookie.sameSite === "strict");
        }
        assert.equal((await jar.get({name:"other"})).length,0);
        assert.equal((await jar.get({name:"persistent"})).length,1);
      }
      if (pass === "resume") await space("research").cookies.remove(url, "fixture");
      if (pass === "signout") await call("updateSettings", {resumeSignIns:false});
      if (pass === "disabled") for (const t of (await snapshot()).tabs) await call("closeTab", t.id);
    }
  } else if (process.env.PASS === "create") {
    const open = (space, route) => call("openTab", space, base + route);
    const a = await open("research", "/a");
    await open("research", "/b");
    await call("activateTab", a.id);
    const c = await open("work", "/c");
    const d = await open("work", "/d");
    const closed = await open("work", "/closed");
    await waitFor(s => s.tabs.every(t => !t.loading && t.title.startsWith("Fixture")));
    await call("closeTab", closed.id);
    await call("activateTab", d.id);
    await call("setSplitTab", c.id);
  } else if (process.env.PASS === "restore") {
    const s = await waitFor(s => s.tabs.length === 4 && s.tabs.slice(2).every(t => !t.hibernated && !t.loading));
    assert.deepEqual(s.tabs.map(t=>t.url), ["/a","/b","/c","/d"].map(route=>base+route));
    assert(s.tabs.slice(0,2).every(t=>t.hibernated));
    assert.equal(s.activeSpaceId, "work");
    assert.equal(s.activeTabId, s.tabs[3].id);
    assert.equal(s.splitTabId, s.tabs[2].id);
    const research = await call("switchSpace", "research");
    assert.equal(research.activeTabId, s.tabs[0].id);
    for (const t of s.tabs) await call("closeTab", t.id);
  } else if (process.env.PASS === "abrupt") {
    await call("openTab", "personal", base + "/duplicate");
    await call("openTab", "personal", base + "/duplicate");
    await waitFor(s => s.tabs.length === 2 && s.tabs.every(t => !t.loading));
    await delay(800);
    // Skip the normal window close callback. Only the periodic checkpoint is available.
    assert(fs.existsSync(path.join(app.getPath("userData"), "open-tabs.bin")));
    win.removeAllListeners("closed");
    return app.exit(0);
  } else if (process.env.PASS === "recover") {
    const s = await waitFor(s => s.tabs.length === 2 && !s.tabs[1].hibernated);
    assert.equal(s.activeSpaceId, "personal");
    assert.equal(s.tabs[0].url, s.tabs[1].url);
    assert.notEqual(s.tabs[0].id, s.tabs[1].id);
    assert(s.tabs[0].hibernated);
    for (const tab of s.tabs) await call("closeTab", tab.id);
  } else {
    const state = await snapshot();
    assert.equal(state.tabs.length, 0);
    assert.equal(Boolean(state.sessionWarning), process.env.PASS === "unreadable");
  }
  win.close();
}
if (process.versions.electron) boot().catch(error => {
  console.error(error);
  require("electron").app.exit(1);
});
else run().catch(error => { console.error(error); process.exitCode = 1; });
