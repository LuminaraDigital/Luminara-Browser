import { verifyRemy } from "./smoke-remy";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { app, type BaseWindow, type WebContents } from "electron";
import type { RecordedStep } from "../shared/types";
import type { LocalStore } from "./store";
import type { TabManager } from "./tab-manager";

export function assertSmokeProfile(profile: string): void {
  const marker = path.join(profile, "luminara-v4-config.json.tmp", "smoke-sentinel");
  assert.equal(fs.readFileSync(marker, "utf8"), "isolated settings failure fixture");
}

export async function verifySingleInstance(profile: string): Promise<void> {
  let notified = false;
  const onSecond = () => { notified = true; };
  app.once("second-instance", onSecond);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [app.getAppPath(), `--user-data-dir=${profile}`], { stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", resolve);
    });
    assert.equal(code, 0, "Duplicate instance should exit cleanly");
    assert.equal(notified, true, "Duplicate instance should notify the first window");
  } finally {
    app.removeListener("second-instance", onSecond);
  }
}

export function verifySettingsFailure(shell: WebContents): Promise<boolean> {
  return shell.executeJavaScript(`(async () => {
    const waitFor = async (selector) => {
      for (let i = 0; i < 60; i++) {
        const el = document.querySelector(selector);
        if (el) return el;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    };
    const settings = [...document.querySelectorAll('button')].find(button => button.textContent.includes('AI & Settings'));
    settings?.click();
    const form = await waitFor('[aria-label="Setup and preferences"] form');
    if (!form) return false;
    const visit = async (name) => {
      const item = [...form.querySelectorAll('.preference-nav button')].find(b => b.textContent === name);
      item.click();
      await new Promise(resolve => setTimeout(resolve, 50));
      return item.getAttribute('aria-current') === 'page';
    };
    const search = form.querySelector('#searchProvider');
    const changed = (search.selectedIndex + 1) % search.options.length;
    search.selectedIndex = changed;
    search.dispatchEvent(new Event('change', { bubbles: true }));
    if (!await visit('Privacy') || search.getClientRects().length) return false;
    if (!await visit('AI providers') || !await visit('General')) return false;
    if (search.selectedIndex !== changed || !search.getClientRects().length) return false;
    if (!await visit('Connections')) return false;
    const stackCardVisible = Boolean(form.querySelector('.stack-card')?.getClientRects().length);
    const footer = form.querySelector('.settings-footer').getBoundingClientRect();
    if (footer.bottom > form.getBoundingClientRect().bottom + 1 || footer.top < form.getBoundingClientRect().top) return false;
    form.requestSubmit();
    let reported = false;
    for (let i = 0; i < 60; i++) {
      const alerts = [...document.querySelectorAll('[aria-label="Setup and preferences"] [role="alert"]')];
      if (alerts.some((el) => el.textContent?.includes('Could not save changes to this profile'))) {
        reported = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    document.querySelector('[aria-label="Close setup"]').click();
    return reported && stackCardVisible;
  })()`);
}

function waitForDom(wc: WebContents, condition: string): Promise<void> {
  return wc.executeJavaScript(`new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const deadline = setTimeout(() => {
      observer.disconnect();
      reject(new Error('Replay fixture timed out waiting for ' + ${JSON.stringify(condition)}));
    }, 2000);
    function check() {
      if (!(${condition})) return;
      clearTimeout(deadline);
      observer.disconnect();
      resolve();
    }
    observer.observe(document.body, {subtree:true, childList:true, characterData:true, attributes:true});
    check();
  })`);
}

export async function verifyBrowserFlows(window: BaseWindow, shell: WebContents, store: LocalStore, tabs: TabManager, profile: string): Promise<void> {
  let receivedContext = "";
  const server = createServer(async (request, response) => {
    if (request.method === "POST" && (request.url === "/v1/chat/completions" || request.url === "/api/chat")) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      receivedContext = body.messages.at(-1).content;
      if (body.messages[0].content.includes("You are Remy, Luminara's research assistant")) {
        const choices = JSON.parse(receivedContext).choices;
        const content = JSON.stringify({ index: choices.findIndex((c: {action:string}) => c.action === "Expand"), reason:"Inspect findings" });
        response.end(JSON.stringify({ message:{content}, choices:[{message:{content}}] }));
        return;
      }
      if (body.model.startsWith("vote-")) {
        if (body.model === "vote-fail") { response.writeHead(503); response.end(); return; }
        if (body.model === "vote-wait") { await new Promise(resolve => setTimeout(resolve, 1500)); }
        const packet = JSON.parse(receivedContext);
        const content = JSON.stringify({ stance: body.model.slice(5), reason: "Fixture assessment", source: 1,
          quote: packet.sources[0].excerpt.slice(0, 20), next: "Can a second study reproduce it?" });
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content } }] }));
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "Fixture answer [S1] [S8] [S8] [42]" } }], model: "fixture" }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    const route = request.url?.split("?")[0] ?? "";
    const title = /^\/source-[1-7]$/.test(route) ? route.slice(1) : "Replay fixture";
    response.end(`<title>${title}</title><button id="first" onclick="this.textContent='clicked'">First</button>
      <button id="last" onclick="this.textContent='clicked'">Last</button>
      <button id="popup" onclick="setTimeout(() => window.open('about:blank'), 180)">Popup</button>
      <button class="duplicate">First match</button><button class="duplicate">Second match</button>
      <form id="form" onsubmit="event.preventDefault(); this.dataset.count = Number(this.dataset.count || 0) + 1">
        <button id="submit">Submit</button>
      </form><details><summary>Study</summary>Result</details><a href="/reference">See evidence</a>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const start = `${origin}/start`;
    const next = `${origin}/next`;
    const open = async (url: string): Promise<{ id: string }> => {
      const tab = await shell.executeJavaScript(`window.luminaraShell.openTab("research", ${JSON.stringify(url)})`);
      await tabs.waitForTabLoad(tab.id);
      return tab;
    };
    const fixture = (id: string, steps: Array<Pick<RecordedStep, "action" | "selector" | "url">>) =>
      store.addSkill({
        id, name: id, domain: "127.0.0.1", description: "", createdAt: 0, runCount: 0,
        steps: steps.map((step, index) => ({
          ...step, id: String(index), label: step.selector, valuePreview: "", timestamp: 0
        }))
      });
    const click = (url: string, selector: string) => ({ url, selector, action: "click" as const });
    const success = fixture("replay-success", [
      click(start, "#first"), { url: next, selector: "window", action: "navigate" }, click(next, "#last")
    ]);
    const missing = fixture("replay-missing", [click(start, "#missing"), click(start, "#last")]);
    const ambiguous = fixture("replay-ambiguous", [click(start, ".duplicate")]);
    const submit = fixture("replay-submit", [click(start, "#submit"), { url: start, selector: "#form", action: "submit" }]);
    const popup = fixture("replay-popup", [click(start, "#popup")]);
    const cancel = fixture("replay-cancel", [...Array.from({ length: 8 }, () => click(start, "#first")), click(start, "#last")]);
    const replay = (skillId: string, tabId: string): Promise<{ ok: boolean; message: string }> =>
      shell.executeJavaScript(`window.luminaraShell.replayWebSkill(${JSON.stringify(skillId)}, ${JSON.stringify(tabId)})`);
    const tab = await open(start);
    const wc = tabs.getTabWebContents(tab.id);
    assert(wc);
    const label = (selector: string): Promise<string> => wc.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).textContent`);
    const wrongPage = tabs.openTab("research", "about:blank");
    await shell.executeJavaScript(`window.luminaraShell.toggleTeachMode(${JSON.stringify(tab.id)})`);
    assert.match((await replay(success.id, tab.id)).message, /Stop recording/);
    await shell.executeJavaScript(`window.luminaraShell.toggleTeachMode(${JSON.stringify(tab.id)})`);
    assert.match((await replay(success.id, wrongPage.id)).message, /recorded site.*0\/3/);
    assert.match((await replay(missing.id, tab.id)).message, /0\/2/);
    assert.match((await replay(ambiguous.id, tab.id)).message, /0\/1/);
    assert.equal(await label("#last"), "Last");
    assert.equal((await replay(submit.id, tab.id)).ok, true);
    assert.equal(await wc.executeJavaScript("document.querySelector('#form').dataset.count"), "1");
    const tabCount = tabs.listTabs().length;
    assert.equal((await replay(popup.id, tab.id)).ok, true);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(tabs.listTabs().length, tabCount);
    assert.equal((await replay(success.id, tab.id)).ok, true);
    assert.equal(wc.getURL(), next);
    assert.equal(await label("#last"), "clicked");
    await wc.loadURL(start);
    const firstAction = waitForDom(wc, "document.querySelector('#first')?.textContent === 'clicked'");
    const buttonReady = waitForDom(shell, `(() => {
      const button = document.querySelector('.copresence-bar button');
      return button?.checkVisibility() && button.closest('.copresence-bar').textContent.includes('replay-cancel');
    })()`);
    const running = replay(cancel.id, tab.id);
    await Promise.all([firstAction, buttonReady]);
    const takeover = await shell.executeJavaScript(`(async () => {
      const state = await window.luminaraShell.getSnapshot();
      const button = document.querySelector('.copresence-bar button');
      const box = button?.getBoundingClientRect();
      const hit = box && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      const ready = Boolean(button?.checkVisibility() && button.contains(hit) && button.textContent.includes('Take wheel'));
      const sameTab = state.activeTabId === ${JSON.stringify(tab.id)} && state.coPresence.tabId === state.activeTabId;
      if (ready && sameTab && state.coPresence.canTakeWheel) button.click();
      return {ready, sameTab, canTakeWheel:state.coPresence.canTakeWheel};
    })()`);
    assert.deepEqual(takeover, {ready:true, sameTab:true, canTakeWheel:true});
    assert.equal(await label("#first"), "clicked");
    assert.match((await running).message, /Replay stopped/);
    assert.equal(await label("#last"), "Last");
    assert.equal(store.getSkills().find(skill => skill.id === success.id)?.runCount, 1);
    assert.equal(store.getSkills().find(skill => skill.id === missing.id)?.runCount, 0);
    assert.equal(store.getSkills().find(skill => skill.id === cancel.id)?.runCount, 0);
    const blockedStateWrite = path.join(profile, "luminara-v4-state.json.tmp");
    fs.mkdirSync(blockedStateWrite);
    const result = await replay(success.id, tab.id);
    assert.equal(result.ok, true);
    assert.match(result.message, /Replayed 3\/3.*Could not save the run count/);
    assert.equal(await label("#last"), "clicked");
    assert.equal(store.getSkills().find(skill => skill.id === success.id)?.runCount, 1);
    fs.renameSync(blockedStateWrite, path.join(profile, "verified-state-failure"));
    tabs.closeTab(tab.id);
    tabs.closeTab(wrongPage.id);
    await verifyWorkspace(shell, store, tabs, profile, origin, () => receivedContext);
    window.setContentSize(960, 620);
    await new Promise(resolve => setTimeout(resolve, 200));
    const compactToolbar = await shell.executeJavaScript(`(() => {
      const toolbar = document.querySelector('.topbar');
      const { left, right } = toolbar.getBoundingClientRect();
      const actions = [...toolbar.querySelectorAll('button, select, input')];
      return innerWidth === 960 && Boolean(document.querySelector('.team-drawer')) &&
        actions.every(el => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.left >= left && rect.right <= right;
        });
    })()`);
    assert.equal(compactToolbar, true, "Minimum-width toolbar must fit with both panels open");
  } finally {
    server.close();
  }
}

async function verifyWorkspace(
  shell: WebContents, store: LocalStore, tabs: TabManager, profile: string, origin: string, context: () => string
): Promise<void> {
  const held = path.join(profile, "luminara-v4-config.json.tmp");
  fs.renameSync(held, path.join(profile, "verified-settings-failure"));
  const js = async (code: string) => {
    try {
      return await shell.executeJavaScript(code);
    } catch (cause) {
      throw new Error(`Smoke renderer action failed: ${code}`, { cause });
    }
  };
  const waitFor = async (condition: string) => {
    for (let i = 0; i < 150; i++) {
      if (await js(`Boolean(${condition})`)) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`Renderer condition timed out: ${condition}`);
  };
  const input = (selector: string, value: string) => js(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const clickText = (selector: string, value: string) => js(`[...document.querySelectorAll(${JSON.stringify(selector)})]
    .find(el => el.textContent.includes(${JSON.stringify(value)})).click()`);
  await js(`window.luminaraShell.updateSettings(${JSON.stringify({
    provider: "custom", baseUrl: `${origin}/v1`, model: "fixture", drawerOpen: true, rememberPages: true
  })})`);
  store.recordMemory("work", `${origin}/memory`, "Work memory fixture", "");
  store.recordMemory("research", `${origin}/recall?private=value`, "Local page", "Glacial archive");
  const opened = [];
  for (let i = 1; i <= 7; i++) {
    const tab = tabs.openTab("research", `${origin}/source-${i}${i === 1 ? "?private=fixture-query#fixture-fragment" : ""}`);
    opened.push(tab);
    await tabs.waitForTabLoad(tab.id);
  }
  await waitFor("document.querySelectorAll('.tab-row').length === 7 && document.querySelector('.composer-input')");
  await clickText(".tab-row", "source-1");
  await waitFor("document.querySelector('.drawer-composer summary')?.textContent.includes('1/6')");
  await verifyRemy(shell, tabs.getTabWebContents(opened[0].id)!, opened[0].id, context, origin);
  await input(".composer-input", "My unsent draft");
  await clickText(".tab-row", "source-2");
  await waitFor("document.querySelector('.tab-row.active')?.textContent.includes('source-2')");
  assert.equal(await js("document.querySelector('.composer-input').value"), "My unsent draft");
  await js(`document.querySelector('[aria-label="New tab"]').click()`);
  await waitFor("document.querySelector('.intent-shell') && document.querySelector('.drawer-composer summary')?.textContent.includes('0/6')");
  const motionAllowed = await js("matchMedia('(prefers-reduced-motion: no-preference)').matches");
  assert.equal(await js("document.querySelector('.scenery').getAnimations({subtree:true}).length"), motionAllowed ? 3 : 0);
  await clickText(".scene-switch button", "Ember");
  await waitFor("document.querySelector('.scenery').dataset.scene === 'Ember'");
  assert.equal(await js("document.querySelector('.scenery').getAnimations({subtree:true}).length"), 0);
  assert.equal(store.getPublicSettings().homeScene, "Ember");
  assert.equal(await js("document.querySelectorAll('.scenery div').length"), 2);
  assert.equal(await js("[...document.querySelectorAll('.scenery div')].every(el => getComputedStyle(el).backgroundImage.includes('.webp'))"), true);
  assert.equal(await js("document.querySelector('.home-scroll').scrollWidth <= document.querySelector('.home-scroll').clientWidth"), true);
  await clickText(".routes button", "Recall");
  await input(".intent-shell input", "source-");
  await waitFor("document.querySelector('.page-list button[aria-current=true]') && document.querySelectorAll('.page-list button').length >= 7");
  const moveRecall = (key: string) => js(`document.querySelector('.intent-input').dispatchEvent(
    new KeyboardEvent('keydown', {key: ${JSON.stringify(key)}, bubbles: true}))`);
  await moveRecall("ArrowDown");
  await waitFor("document.querySelector('#recall-1').getAttribute('aria-current') === 'true'");
  await moveRecall("ArrowUp");
  await waitFor("document.querySelector('#recall-0').getAttribute('aria-current') === 'true'");
  await input(".intent-shell input", "Work memory fixture");
  await waitFor("document.querySelector('.launch').disabled && !document.querySelector('.page-list button')");
  await js("document.querySelector('.intent-shell').requestSubmit()");
  await input(".intent-shell input", "archive glacial");
  await waitFor("document.querySelector('.page-list')?.textContent.includes('Local page')");
  await clickText(".recall-head button", "Export");
  await waitFor("document.querySelector('.export-notice')");
  const memoryExport = await js(`(async () => {
    const original = HTMLAnchorElement.prototype.click;
    const create = URL.createObjectURL;
    let bytes;
    try {
      HTMLAnchorElement.prototype.click = () => {};
      URL.createObjectURL = blob => { bytes = blob.text().then(JSON.parse); return create.call(URL, blob); };
      document.querySelector('.export-notice button').click();
      return await bytes;
    } finally { URL.createObjectURL = create; HTMLAnchorElement.prototype.click = original; }
  })()`);
  assert.equal(memoryExport.version, 1);
  assert.deepEqual(memoryExport.pages, store.getMemories().filter(page => page.spaceId === "research"));
  console.log("[smoke] Recall keyboard navigation, Space isolation and export PASS");
  await clickText(".routes button", "Web");
  await input(".intent-shell input", "Compare plans");
  await waitFor("document.querySelector('.launch').textContent.includes('Go')");
  await clickText(".routes button", "Ask");
  await waitFor("document.querySelectorAll('.ask-options input').length === 7");
  assert.equal(await js("document.querySelector('.ask-options label small').textContent"), new URL(origin).host);
  await js("document.querySelector('.ask-options input').click()");
  await waitFor("document.querySelector('.ask-options summary').textContent.includes('1/6')");
  await clickText(".routes button", "Auto");
  await waitFor("document.querySelector('.ask-options summary').textContent.includes('0/6')");
  await input(".intent-shell input", "Ask Remy about the workspace fixture");
  await js("document.querySelector('.intent-shell').requestSubmit()");
  await waitFor(`document.querySelector('[aria-label="Stop response"]')`);
  assert.equal(await js("document.querySelector('.copresence-bar button') === null"), true);
  await waitFor("document.querySelector('.drawer-messages')?.textContent.includes('Fixture answer')");
  assert.match(context(), /No browser tabs were selected/);
  assert.doesNotMatch(context(), /source-2/);
  const selected = opened.map(tab => tab.id);
  const reply = await js(`window.luminaraShell.sendBotMessage(${JSON.stringify({
    requestId: "smoke-sources", botId: "remy", spaceId: "research", activeTabId: selected[0],
    sourceTabIds: selected, mode: "execute", prompt: "Verify selected sources", history: []
  })})`);
  assert.deepEqual(reply.receipt.sourceTitles, ["source-1", "source-2", "source-3", "source-4", "source-5", "source-6"]);
  assert.equal(reply.receipt.sourceCheck.omitted, 1);
  assert.deepEqual(reply.receipt.sourceCheck.unmatched, ["[S8]"]);
  assert.deepEqual(reply.receipt.sourceCheck.sources.map((s: { referenced: boolean }) => s.referenced), [true, false, false, false, false, false]);
  assert.doesNotMatch(JSON.stringify(reply.receipt.sourceCheck), /fixture-query|fixture-fragment/);
  assert.match(context(), /source-6/);
  assert.doesNotMatch(context(), /source-7/);
  assert.doesNotMatch(context(), /fixture-query|fixture-fragment/);
  await js(`window.luminaraShell.setSplitTab(${JSON.stringify(selected[2])})`);
  await js("document.querySelector('.drawer-composer summary').click()");
  for (let i = 1; i <= 6; i++) {
    await clickText(".drawer-composer details label", `source-${i}`);
  }
  assert.equal(await js("document.querySelectorAll('.drawer-composer details input')[6].disabled"), true);
  await input(".composer-input", "Verify the rendered source picker");
  await js(`document.querySelector('.composer-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await waitFor("[...document.querySelectorAll('.chat-bubble')].filter(el => el.textContent.includes('Fixture answer')).length === 2");
  assert.match(context(), /source-6/);
  assert.doesNotMatch(context(), /source-7/);
  await js(`[...document.querySelectorAll('.drawer-messages button')].filter(el => el.textContent.includes('Work receipt')).at(-1).click()`);
  await waitFor("document.querySelector('.drawer-messages')?.textContent.includes('[S1] Referenced')");
  await waitFor("document.querySelector('.drawer-messages')?.textContent.includes('Identical excerpts · [S1] [S2] [S3] [S4] [S5] [S6]')");
  await waitFor("document.querySelector('.drawer-messages')?.textContent.includes('Unmatched references · [S8]')");
  await clickText("button", "Model Council");
  await clickText(".council button", "Capture selected tabs");
  await waitFor("document.querySelector('.council textarea')");
  await input(".council textarea", "Does the trial support this claim?");
  await input('[aria-label="Model 1"]', "vote-yes");
  await input('[aria-label="Model 2"]', "vote-no");
  await input('[aria-label="Model 3"]', "vote-fail");
  await clickText(".council button", "Send to 3 models");
  await waitFor("document.querySelector('.council article')?.textContent.includes('Disagreement')");
  assert.equal(await js("document.querySelectorAll('.council blockquote').length"), 2);
  assert.match(await js("document.querySelector('.council article').textContent"), /vote-fail · failed/);
  assert.doesNotMatch(context(), /fixture-query|fixture-fragment|source-7|Fixture answer/);
  assert.equal(JSON.parse(context()).sources.length, 6);
  await clickText(".council button", "Use follow-up");
  await waitFor("document.querySelector('.council textarea').value.includes('second study')");
  await input('[aria-label="Model 2"]', "vote-wait");
  await input('[aria-label="Model 3"]', "");
  await clickText(".council button", "Send to 2 models");
  await waitFor("document.querySelector('.council article')?.textContent.includes('vote-yes · yes')");
  await clickText(".council button", "Stop pending reviews");
  await waitFor("document.querySelector('.council article')?.textContent.includes('vote-wait · stopped')");
  assert.match(await js("document.querySelector('.council article').textContent"), /vote-yes · yes/);
  // Intercept the download before the OS dialog, then feed the same bytes through the file picker handler.
  const exported = await js(`(async () => {
    const original = HTMLAnchorElement.prototype.click;
    const create = URL.createObjectURL;
    let bytes;
    try {
      URL.createObjectURL = blob => { bytes = blob.text(); return create.call(URL, blob); };
      HTMLAnchorElement.prototype.click = () => {};
      [...document.querySelectorAll('.council button')].find(el => el.textContent.includes('Export JSON')).click();
      return await bytes;
    } finally { URL.createObjectURL = create; HTMLAnchorElement.prototype.click = original; }
  })()`);
  assert.equal(JSON.parse(exported).rounds.length, 2);
  await clickText(".council button", "Clear session");
  await waitFor("document.querySelector('.council input[type=file]')");
  await js(`(() => {
    const picker = document.querySelector('.council input[type=file]');
    const data = new DataTransfer();
    data.items.add(new File([${JSON.stringify(exported)}], "review.json"));
    picker.files = data.files;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor("document.querySelector('.council')?.textContent.includes('Disagreement')");
  await clickText("button", "Back to chat");
  await clickText("button", "Jump or search");
  await waitFor(`document.querySelector('[aria-label="Command palette"] input')`);
  await input('[aria-label="Command palette"] input', "Work memory fixture");
  await waitFor(`[...document.querySelectorAll('[aria-label="Command palette"] button')].some(el => el.textContent.includes('Work memory fixture') && el.textContent.includes('Space memory'))`);
  await clickText('[aria-label="Command palette"] button', "Space memory");
  const snapshot = await js("window.luminaraShell.getSnapshot()");
  assert.equal(snapshot.activeSpaceId, "work");
  await waitFor("document.querySelector('.tab-row.active')?.textContent.includes('Replay fixture')");
  await clickText("button", "Model Council");
  await waitFor("document.querySelector('.council input[type=file]')");
  assert.equal(await js("document.querySelector('.council article')"), null);
  await clickText("button", "Back to chat");
  assert.equal(snapshot.splitTabId, null);
  assert.equal(snapshot.tabs.find((tab: { id: string; url: string }) => tab.id === snapshot.activeTabId)?.url, `${origin}/memory`);
}
