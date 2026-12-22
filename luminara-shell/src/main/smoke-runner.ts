import { app, type BaseWindow, type WebContents } from "electron";
import type { BotBrain } from "./bot-brain";
import { runBatchFixture } from "./shared-benchmark";
import { verifySharedTab } from "./shared-tab-smoke";
import { assertSmokeProfile, verifyBrowserFlows, verifySettingsFailure, verifySingleInstance } from "./smoke-flows";
import { verifySplashAndLogo } from "./smoke-splash";
import type { LocalStore } from "./store";
import type { TabManager } from "./tab-manager";

export { assertSmokeProfile };

export async function runElectronSmokeVerification(deps: {
  mainWindow: BaseWindow;
  shellWc: WebContents;
  store: LocalStore;
  tabManager: TabManager;
  brain: BotBrain;
}): Promise<void> {
  const { mainWindow, shellWc, store, tabManager, brain } = deps;
  const consoleErrors: string[] = [];
  shellWc.on("console-message", (event) => {
    if (event.level === "error") consoleErrors.push(event.message);
  });
  await new Promise<void>((resolve) => {
    shellWc.once("did-finish-load", () => resolve());
  });
  if (await runBatchFixture(shellWc, tabManager)) return;
  await new Promise((r) => setTimeout(r, 700));

  const domCheck = (await shellWc.executeJavaScript(
    `(() => ({
      rootChildren: document.getElementById('root')?.children.length ?? 0,
      title: document.title,
      hasApi: typeof window.luminaraShell?.getSnapshot === 'function',
      bodyTextLen: (document.body.innerText || '').trim().length
    }))()`
  )) as { rootChildren: number; title: string; hasApi: boolean; bodyTextLen: number };

  const splashAndLogoOk = await verifySplashAndLogo(shellWc);
  const settingsFailureVisible = await verifySettingsFailure(shellWc);
  await verifySingleInstance(app.getPath("userData"));

  const testTab = tabManager.openTab("research", "data:text/html,<h1>Luminara%20Tab%20OK</h1><p>$49/mo</p>");
  tabManager.syncLayout({ x: 248, y: 48, width: 820, height: 760, visible: true, activeTabId: testTab.id, splitTabId: null });
  await tabManager.waitForTabLoad(testTab.id, 4000);
  const snap = await tabManager.readTabSnapshot(testTab.id);
  const hibernated = tabManager.hibernateTab(testTab.id);
  const woke = tabManager.ensureAwake(testTab.id);
  const second = tabManager.openTab("research", "about:blank");
  const other = tabManager.openTab("work", "about:blank");
  tabManager.rememberFocus(testTab.id);
  tabManager.rememberFocus(second.id);
  tabManager.rememberFocus(other.id);
  const restored = tabManager.recentTab("research") === second.id;
  tabManager.closeTab(second.id);
  const fallback = tabManager.recentTab("research") === testTab.id;
  tabManager.closeTab(other.id);
  tabManager.closeTab(testTab.id);
  const { verifyLens } = await import("./smoke-lens");
  await verifyLens(shellWc, tabManager);
  const { verifyMachine } = await import("./smoke-machine");
  await verifyMachine(shellWc, app.getPath("userData"));
  await verifyBrowserFlows(mainWindow, shellWc, store, tabManager, app.getPath("userData"));
  await verifySharedTab(shellWc, tabManager);
  await shellWc.executeJavaScript(`Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('REA Inspector'))?.click()`);
  let reaChunkVerified = false;
  for (let i = 0; i < 30; i++) {
    if (await shellWc.executeJavaScript(`Boolean(document.querySelector('.rea-stage'))`)) { reaChunkVerified = true; break; }
    await new Promise((r) => setTimeout(r, 150));
  }
  const createdSpace = (await shellWc.executeJavaScript(`window.luminaraShell.createSpace("Disposable QA", "#199473")`)) as { id: string };
  const qaTab = tabManager.openTab(createdSpace.id, "about:blank");
  store.files.write(createdSpace.id, "board", '{"ok":true}');
  store.recordMemory(createdSpace.id, "https://example.org/qa", "QA Memory", "Snippet");
  const afterDelete = (await shellWc.executeJavaScript(`window.luminaraShell.deleteSpace(${JSON.stringify(createdSpace.id)})`)) as { activeSpaceId: string; spaces: { id: string }[] };
  const postDeleteGuardsOk = (await shellWc.executeJavaScript(`(async (sid, tid) => {
    const fails = async (fn) => { try { await fn(); return false; } catch { return true; } };
    return (await fails(() => window.luminaraShell.switchSpace(sid))) &&
      (await fails(() => window.luminaraShell.openTab(sid, "https://example.org", null, true))) &&
      (await fails(() => window.luminaraShell.activateTab(tid))) &&
      (await fails(() => window.luminaraShell.openBotWorktree("remy", sid, ["https://example.org"])));
  })(${JSON.stringify(createdSpace.id)}, ${JSON.stringify(qaTab.id)})`)) as boolean;
  const spaceDeleteVerified =
    postDeleteGuardsOk &&
    afterDelete.activeSpaceId !== createdSpace.id &&
    !afterDelete.spaces.some((s) => s.id === createdSpace.id) &&
    !tabManager.listTabs().some((t) => t.spaceId === createdSpace.id) &&
    store.files.read(createdSpace.id, "board") === null &&
    !store.getMemories().some((m) => m.spaceId === createdSpace.id);

  const ok =
    domCheck.rootChildren > 0 && domCheck.hasApi && domCheck.bodyTextLen > 40 &&
    consoleErrors.length === 0 && hibernated && woke && restored && fallback &&
    splashAndLogoOk && settingsFailureVisible && reaChunkVerified && spaceDeleteVerified && Boolean(snap?.prices.includes("$49/mo"));

  console.log(JSON.stringify({
    event: ok ? "SMOKE_OK" : "SMOKE_FAIL",
    domCheck,
    consoleErrors,
    splashAndLogoOk,
    settingsFailureVisible,
    reaChunkVerified,
    spaceDeleteVerified,
    replayVerified: true,
    workspaceVerified: true,
    sharedTabVerified: true,
    tabExtractedPrices: snap?.prices ?? [],
    hibernated,
    woke,
    botsLoaded: brain.getBots().length
  }));
  app.exit(ok ? 0 : 1);
}
