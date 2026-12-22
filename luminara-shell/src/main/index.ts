import path from "node:path";
import crypto from "node:crypto";
import { routineKey, singleRun } from "./routine-checkpoint";
import { pathToFileURL } from "node:url";
import { app, BaseWindow, Menu, safeStorage, WebContentsView } from "electron";
import { SharedTab } from "./shared-tab";
import type { CoPresenceState, RecordedStep, RoutineItem, ShellSnapshot } from "../shared/types";
import { PrivacyShieldManager } from "./privacy-shield";
import { MutationFirewallManager } from "./mutation-firewall";
import { LocalStore } from "./store";
import { assertSmokeProfile, runElectronSmokeVerification } from "./smoke-runner";
import { BotBrain, sanitizeRecordedStep } from "./bot-brain";
import { onSessionClose, resume } from "./space-continuity";
import { TabManager } from "./tab-manager";
import { IDLE_COPRESENCE, resolveBackgroundColor, resolveWindowIcon } from "./shell-context";
import { registerShellIpc } from "./ipc-handlers";
import { hardenShellSession } from "./session-guards";
import { attachWindowShortcuts, type ShortcutHost } from "./window-shortcuts";

const IS_SMOKE = process.env.LUMINARA_SMOKE_TEST === "1";
const rendererHtml = path.resolve(__dirname, "../renderer/index.html");
const shellDocumentUrl = pathToFileURL(rendererHtml).href;

let mainWindow: BaseWindow | null = null;
let shellView: WebContentsView | null = null;
let store: LocalStore;
let shield: PrivacyShieldManager;
let firewall: MutationFirewallManager;
let brain: BotBrain;
let tabManager: TabManager;
const sharing = new SharedTab(() => broadcastSnapshot());
let reaHooks: {
  stopForSpace: () => void;
  purgeSpace?: (spaceId: string) => void;
  detachForTab: (tabId: string) => void;
  isTabAttached: (tabId: string) => boolean;
  presence: (fallback: CoPresenceState) => CoPresenceState;
} | null = null;
const effectivePresence = (): CoPresenceState => {
  const base = replayPresence ?? sharing.presence(coPresence);
  return reaHooks ? reaHooks.presence(base) : base;
};

let activeSpaceId = "research";
let spaceEpoch = 0;
let activeTabId: string | null = null;
let splitTabId: string | null = null;
let recordingTabId: string | null = null;
let recordingSteps: RecordedStep[] = [];
let coPresence: CoPresenceState = { ...IDLE_COPRESENCE };
let replayPresence: CoPresenceState | null = null;
let routineTimer: ReturnType<typeof setInterval> | null = null;
let lastRoutineMinuteKey = "";

function sendToast(message: string): void {
  if (shellView && !shellView.webContents.isDestroyed()) {
    shellView.webContents.send("shell:toast", message);
  }
}

function syncWindowTitle(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const tab = tabManager?.getTab(activeTabId);
  mainWindow.setTitle(tab?.title ? `${tab.title} - Luminara Browser` : "Luminara Browser");
}

function buildSnapshot(): ShellSnapshot {
  const activeTab = tabManager.getTab(activeTabId);
  const settings = store.getPublicSettings();
  return {
    spaces: store.getSpaces(),
    activeSpaceId,
    tabs: tabManager.listTabs(),
    activeTabId,
    splitTabId,
    bots: brain.getBots(),
    pendingApprovals: firewall.getPending(),
    allowlistedOrigins: firewall.listAllowlisted(),
    skills: store.getSkills(),
    routines: store.getRoutines().filter(r=>r.spaceId===activeSpaceId),
    memories: store.getMemories(),
    settings,
    shield: shield.getStatus(activeTabId, activeTab?.url ?? ""),
    coPresence: effectivePresence(),
    recordingTabId,
    recordingSteps,
    windowMaximized: mainWindow?.isMaximized() ?? false,
    sessionWarning,
    autoOpenOnboarding: !IS_SMOKE && !settings.onboardingComplete
  };
}

const sessionState = () => ({ activeSpaceId, activeTabId, splitTabId, tabs: tabManager.sessionTabs() });
let sessionWarning = "";
let broadcastPending = false;
function broadcastSnapshot(): void {
  tabManager?.rememberFocus(activeTabId);
  syncWindowTitle();
  if (mainWindow && tabManager) store.tabSessions.checkpoint(sessionState, sendToast);
  if (broadcastPending || !shellView || shellView.webContents.isDestroyed()) return;
  broadcastPending = true;
  setTimeout(() => {
    broadcastPending = false;
    if (shellView && !shellView.webContents.isDestroyed()) {
      shellView.webContents.send("shell:snapshot", buildSnapshot());
    }
  }, 16);
}

function setCoPresence(next: CoPresenceState, isReplay = false): void {
  if (isReplay) replayPresence = next.active ? { ...next, canTakeWheel: true } : null;
  else coPresence = next;
  if (shellView && !shellView.webContents.isDestroyed()) {
    shellView.webContents.send("bot:co-presence", effectivePresence());
  }
  broadcastSnapshot();
}

const runRoutine = singleRun(async (id: string): Promise<{ routine: RoutineItem; summary: string }> => {
  const target = store.getRoutines().find((r) => r.id === id);
  if (!target || !store.hasSpace(target.spaceId)) throw new Error("Routine not found");
  const bot = brain.getBot(target.botId);
  const tab = tabManager.openTab(target.spaceId, target.url, bot);
  setCoPresence({
    active: true, tabId: tab.id, botId: bot.id, botName: bot.name, botColor: bot.color,
    activity: `Running routine "${target.name}"`
  });

  try {
    await tabManager.waitForTabLoad(tab.id, 8000);
    const snap = await tabManager.readTabSnapshot(tab.id);
    if (!store.hasSpace(target.spaceId) || !store.getRoutines().some(r=>r.id===id&&r.enabled===target.enabled)) throw Error("Routine changed");
    const key = routineKey(target, snap, store.getPublicSettings());
    if (key && target.lastKey===key) return {routine: store.updateRoutineRun(id,target.lastSummary,key,true)??target,summary:target.lastSummary};
    const msg = await brain.respond({
      req: {
        requestId: `rtn_${crypto.randomUUID().slice(0, 6)}`,
        botId: bot.id, spaceId: target.spaceId, activeTabId: tab.id,
        mode: "execute",
        prompt: target.instruction,
        history: []
      },
      settings: store.getPublicSettings(),
      apiKey: store.getDecryptedApiKey(),
      snapshots: snap ? [snap] : [],
      totalTrackersBlocked: shield.getStatus(tab.id, tab.url).totalBlocked
    });

    const updated = store.updateRoutineRun(id, msg.content, msg.needsModelSetup || msg.receipt?.provider==="cancelled" ? undefined : key) ?? target;
    return { routine: updated, summary: msg.content };
  } finally {
    tabManager.closeTab(tab.id);
    setCoPresence(IDLE_COPRESENCE);
    broadcastSnapshot();
  }
});
function startRoutineScheduler(): void {
  routineTimer = setInterval(() => {
    const now = new Date();
    const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    if (key === lastRoutineMinuteKey) return;
    lastRoutineMinuteKey = key;
    if (!store.getPublicSettings().onboardingComplete) return;
    for (const r of store.getRoutines()) {
      if (r.enabled && r.hourOfDay === now.getHours() && r.minuteOfHour === now.getMinutes()) {
        void runRoutine(r.id).catch(() => undefined);
      }
    }
  }, 30_000);
}

async function createWindow(): Promise<void> {
  const settings = store.getPublicSettings();

  mainWindow = new BaseWindow({
    title: "Luminara Browser",
    width: 1420,
    height: 900,
    minWidth: 960,
    minHeight: 620,
    frame: false,
    show: !IS_SMOKE,
    icon: resolveWindowIcon(__dirname),
    backgroundColor: resolveBackgroundColor(settings.theme)
  });

  shellView = new WebContentsView({
    webPreferences: {
      partition: "luminara-chrome-shell",
      preload: path.join(__dirname, "shell-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });

  hardenShellSession(shellView.webContents.session);
  shellView.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  shellView.webContents.on("will-navigate", event => event.preventDefault());
  shellView.webContents.on("will-redirect", event => event.preventDefault());

  const shortcutHost: ShortcutHost = {
    getShellWebContents: () =>
      shellView && !shellView.webContents.isDestroyed() ? shellView.webContents : null,
    getActiveTabWebContents: () => tabManager?.getTabWebContents(activeTabId) ?? null,
    onNavAction: (action) => {
      if (activeTabId) tabManager.navAction(activeTabId, action);
    },
    isEscapeBlocking: () => replayPresence !== null || sharing.target !== null || effectivePresence().canTakeWheel === true
  };
  attachWindowShortcuts(shellView.webContents, shortcutHost, true);

  mainWindow.contentView.addChildView(shellView);
  const syncShellBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || !shellView) return;
    const [w, h] = mainWindow.getContentSize();
    shellView.setBounds({ x: 0, y: 0, width: w, height: h });
  };
  syncShellBounds();

  mainWindow.on("resize", syncShellBounds);
  mainWindow.on("maximize", () => {
    syncShellBounds();
    broadcastSnapshot();
  });
  mainWindow.on("unmaximize", () => {
    syncShellBounds();
    broadcastSnapshot();
  });
  mainWindow.on("enter-full-screen", syncShellBounds);
  mainWindow.on("leave-full-screen", syncShellBounds);
  const continuation = onSessionClose(mainWindow, () => tabManager.sessionTabs(),
    () => store.getPublicSettings().resumeSignIns, sendToast);
  mainWindow.on("closed", () => {
    store.tabSessions.checkpoint(() => ({ ...sessionState(), continuation: continuation() }), sendToast, true);
    shellView = null;
    mainWindow = null;
    tabManager.disposeAll();
    firewall.disposeAll();
  });

  tabManager = new TabManager({
    sharing,
    win: mainWindow,
    webPreloadPath: path.join(__dirname, "web-preload.js"),
    shield,
    firewall,
    shortcutHost,
    allowDataHtml: IS_SMOKE,
    onChanged: broadcastSnapshot,
    onPageLoaded: (spaceId, url, title, excerpt) => {
      try {
        store.recordMemory(spaceId, url, title, excerpt);
      } catch {
        sendToast("Could not save this page to Space memory.");
      }
      broadcastSnapshot();
    },
    onOpenNewTab: (spaceId, url, background) => {
      if (!store.hasSpace(spaceId)) return;
      const tab = tabManager.openTab(spaceId, url, null);
      if (!background) {
        const spaceChanged = activeSpaceId !== tab.spaceId;
        if (spaceChanged) { spaceEpoch++; activeSpaceId = tab.spaceId; splitTabId = null; reaHooks?.stopForSpace(); }
        activeTabId = tab.id;
      }
      broadcastSnapshot();
    },
    onRecordedNavStep: (tabId, url) => {
      if (tabId !== recordingTabId) return;
      const step = sanitizeRecordedStep({
        action: "navigate",
        label: `Navigate to ${url.slice(0, 48)}`,
        selector: "window",
        valuePreview: "",
        url
      });
      if (!step) return;
      recordingSteps = [...recordingSteps.slice(-39), step];
      if (shellView && !shellView.webContents.isDestroyed()) {
        shellView.webContents.send("skills:recorded-step", step);
      }
      broadcastSnapshot();
    },
    onRecordingCleared: (tabId) => {
      if (recordingTabId === tabId) {
        recordingTabId = null;
        recordingSteps = [];
      }
    },
    onToast: sendToast,
    onInspectRea: (tabId) => { if (shellView && !shellView.webContents.isDestroyed()) shellView.webContents.send("rea:open", tabId); },
    onTabDestroyed: (tabId) => { reaHooks?.detachForTab(tabId); },
    isTabInspected: (tabId) => Boolean(reaHooks?.isTabAttached(tabId))
  });

  try {
    const restored = store.tabSessions.read(new Set(store.getSpaces().map(space => space.id)));
    if (restored) {
      tabManager.restoreTabs(restored.tabs, brain.getBots());
      if (settings.resumeSignIns && restored.continuation) {
        await resume(restored.tabs, restored.continuation).catch(() => { sessionWarning = "Some sites need you to sign in again."; });
        if (!shellView) return;
      }
      ({ activeSpaceId, activeTabId, splitTabId } = restored);
      broadcastSnapshot();
    }
  } catch {
    sessionWarning = "Saved tabs could not be read. The original session is protected and saving is paused.";
  }
  void shellView.webContents.loadFile(rendererHtml);
  if (IS_SMOKE) {
    await runElectronSmokeVerification({ mainWindow, shellWc: shellView.webContents, store, tabManager, brain });
  }
}

if (!app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => {
  if (IS_SMOKE || !mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});
app.whenReady().then(() => {
  if (IS_SMOKE) assertSmokeProfile(app.getPath("userData"));
  Menu.setApplicationMenu(null);
  store = new LocalStore(app.getPath("userData"), {
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt: (plain) => safeStorage.encryptString(plain),
    decrypt: (buf) => safeStorage.decryptString(buf)
  });
  shield = new PrivacyShieldManager();
  firewall = new MutationFirewallManager({
    alwaysGuard: store.getPublicSettings().firewallAlwaysOn
  });
  firewall.setCallbacks(
    (card) => {
      if (shellView && !shellView.webContents.isDestroyed()) {
        shellView.webContents.send("firewall:approval", card);
      }
    },
    broadcastSnapshot
  );
  brain = new BotBrain(path.resolve(__dirname, "../../../vendor/PiBot/packages/teams/builtin"));

  registerShellIpc({
    shellDocumentUrl,
    getWindow: () => mainWindow,
    getShellView: () => shellView,
    store,
    shield,
    firewall,
    brain,
    getTabManager: () => tabManager,
    getState: () => ({
      spaceEpoch, activeSpaceId,
      activeTabId,
      splitTabId,
      recordingTabId,
      recordingSteps
    }),
    setState: (patch) => {
      if (patch.activeSpaceId !== undefined && activeSpaceId !== patch.activeSpaceId) {
        spaceEpoch++; activeSpaceId = patch.activeSpaceId; reaHooks?.stopForSpace();
      }
      if (patch.activeTabId !== undefined) activeTabId = patch.activeTabId;
      if (patch.splitTabId !== undefined) splitTabId = patch.splitTabId;
      if (patch.recordingTabId !== undefined) recordingTabId = patch.recordingTabId;
      if (patch.recordingSteps !== undefined) recordingSteps = patch.recordingSteps;
    },
    setCoPresence,
    setReaHooks: (hooks) => { reaHooks = hooks; },
    buildSnapshot,
    broadcastSnapshot,
    runRoutine,
    resolveBg: resolveBackgroundColor
  });

  return createWindow().then(() => { if (!IS_SMOKE) startRoutineScheduler(); });
}).catch(error => {
  console.error("Luminara could not start:", error);
  app.exit(1);
});

app.on("window-all-closed", () => {
  if (routineTimer) clearInterval(routineTimer);
  app.quit();
});
