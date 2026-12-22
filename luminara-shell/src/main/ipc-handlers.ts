import { registerCouncil } from "./council"; import { registerReaIpc } from "./rea-ipc";
import { registerMail } from "./mail-ipc";
import { registerAgentShare } from "./agent-share-ipc";
import { registerLensIpc } from "./lens-ipc";
import { purgeSpaceLogins } from "./logins";
import { registerMachineIpc } from "./machine-ipc";
import crypto from "node:crypto";
import { app, ipcMain, session, type IpcMainInvokeEvent } from "electron";
import type {
  ApprovalDecision, ChatRequest, RecordedStep, RoutineItem, SettingsUpdate, StageLayoutRect
} from "../shared/types";
import { MAX_CHAT_SOURCES } from "../shared/types";
import { detectOllamaModels, formatSearchUrl, sanitizeRecordedStep, validateHttpUrl } from "./bot-brain";
import { isTrustedShellSender } from "./session-guards";
import { registerStackIpc } from "./stack-ipc";

import { IDLE_COPRESENCE, type ShellRuntimeContext } from "./shell-context";
export { IDLE_COPRESENCE, type ShellRuntimeContext };

export function registerShellIpc(ctx: ShellRuntimeContext): void {
  let replay: { tabId: string; controller: AbortController; done: Promise<unknown> } | null = null;
  let deletingSpace = false;
  function handleShell<A extends unknown[], R>(
    channel: string,
    fn: (ev: IpcMainInvokeEvent, ...args: A) => R
  ): void {
    ipcMain.handle(channel, (ev, ...args) => {
      if (!isTrustedShellSender(ev, ctx.getShellView()?.webContents, ctx.shellDocumentUrl)) throw new Error("Unauthorized IPC sender");
      if (channel.startsWith("spaces:") || ["tabs:activate","tabs:close","tabs:open","tabs:navigate"].includes(channel)) remy.stop();
      return fn(ev, ...(args as A));
    });
  }

  handleShell("shell:get-snapshot", () => ctx.buildSnapshot());
  handleShell("shell:layout", (_ev, rect: StageLayoutRect) => {
    ctx.getTabManager().syncLayout(rect);
  });

  handleShell("spaces:create", (_ev, { name, accent }: { name: string; accent: string }) => {
    const space = ctx.store.createSpace(name, accent);
    ctx.setState({ activeSpaceId: space.id, activeTabId: null, splitTabId: null });
    ctx.broadcastSnapshot();
    return space;
  });

  handleShell("spaces:switch", (_ev, { spaceId }: { spaceId: string }) => {
    if (!ctx.store.hasSpace(spaceId)) throw new Error("Space not found.");
    ctx.setState({ activeSpaceId: spaceId, activeTabId: ctx.getTabManager().recentTab(spaceId), splitTabId: null });
    ctx.broadcastSnapshot();
    return ctx.buildSnapshot();
  });

  handleShell("spaces:delete", async (_ev, { spaceId }: { spaceId: string }) => {
    if (deletingSpace) throw new Error("Space deletion is already in progress.");
    const spaces = ctx.store.getSpaces();
    if (spaces.length <= 1) throw new Error("Keep at least one Space.");
    if (!ctx.store.hasSpace(spaceId)) throw new Error("Space not found.");
    deletingSpace = true;
    ctx.store.markDeletingSpace(spaceId);
    try {
      const tm = ctx.getTabManager();
      const st0 = ctx.getState();
      const wasActive = st0.activeSpaceId === spaceId;
      const survivorId = spaces.find((s) => s.id !== spaceId)!.id;
      const clearRec = Boolean(st0.recordingTabId && tm.getTab(st0.recordingTabId)?.spaceId === spaceId);
      const clearSplit = wasActive || Boolean(st0.splitTabId && tm.getTab(st0.splitTabId)?.spaceId === spaceId);
      if (wasActive) stopShare();
      if (tm.sharing.target && tm.getTab(tm.sharing.target)?.spaceId === spaceId) tm.sharing.revoke();
      if (clearRec) tm.setRecordingTab(null);
      let replayDone: Promise<unknown> | null = null;
      if (replay && tm.getTab(replay.tabId)?.spaceId === spaceId) {
        replay.controller.abort();
        ctx.firewall.cancelTab(replay.tabId);
        replayDone = replay.done.catch(() => undefined);
      }
      ctx.setState({
        ...(wasActive ? { activeSpaceId: survivorId, activeTabId: tm.recentTab(survivorId) } : {}),
        ...(clearSplit ? { splitTabId: null } : {}),
        ...(clearRec ? { recordingTabId: null, recordingSteps: [] } : {})
      });
      purgeCouncil(spaceId);
      purgeLens(spaceId);
      ctx.brain.abortSpace(spaceId);
      rea.purgeSpace(spaceId);
      purgeMail(spaceId);
      await Promise.all([remy.purgeSpace(spaceId), replayDone]);
      for (const tab of tm.listTabs()) {
        if (tab.spaceId === spaceId) tm.closeTab(tab.id);
      }
      const remaining = ctx.store.deleteSpace(spaceId);
      rea.purgeSpace(spaceId);
      ctx.store.files.purge(spaceId);
      await purgeSpaceLogins(app.getPath("userData"), spaceId).catch(() => undefined);
      const ses = session.fromPartition(`persist:luminara-space-${spaceId}`);
      await Promise.all([ses.clearStorageData(), ses.clearCache()]).catch(() => undefined);
      for (const tab of tm.listTabs()) {
        if (tab.spaceId === spaceId) tm.closeTab(tab.id);
      }
      const st1 = ctx.getState();
      const nextSpace = ctx.store.hasSpace(st1.activeSpaceId) ? st1.activeSpaceId : remaining[0].id;
      const nextActiveTab = st1.activeTabId && tm.getTab(st1.activeTabId)?.spaceId === nextSpace
        ? st1.activeTabId : tm.recentTab(nextSpace);
      const nextSplitTab = nextActiveTab && st1.splitTabId && tm.getTab(st1.splitTabId)?.spaceId === nextSpace && st1.splitTabId !== nextActiveTab
        ? st1.splitTabId : null;
      ctx.setState({ activeSpaceId: nextSpace, activeTabId: nextActiveTab, splitTabId: nextSplitTab });
      ctx.broadcastSnapshot();
      return ctx.buildSnapshot();
    } finally {
      ctx.store.unmarkDeletingSpace(spaceId);
      deletingSpace = false;
    }
  });

  handleShell("tabs:open", (_ev, { spaceId, input, botId, background }: {
    spaceId: string; input: string; botId: string | null; background?: boolean;
  }) => {
    const url = formatSearchUrl(input, ctx.store.getPublicSettings().searchEngine);
    const bot = botId ? ctx.brain.getBot(botId) : null;
    const state = ctx.getState();
    const destination = spaceId || state.activeSpaceId;
    if (!ctx.store.hasSpace(destination)) throw new Error("Space not found.");
    const tab = ctx.getTabManager().openTab(destination, url, bot);
    if (!background) {
      ctx.setState({ activeSpaceId: tab.spaceId, activeTabId: tab.id,
        splitTabId: destination === state.activeSpaceId ? state.splitTabId : null });
    }
    ctx.broadcastSnapshot();
    return tab;
  });

  handleShell("tabs:activate", (_ev, { tabId }: { tabId: string | null }) => {
    const st = ctx.getState();
    if (!tabId) {
      ctx.setState({ activeTabId: null, splitTabId: null });
      ctx.broadcastSnapshot();
      return ctx.buildSnapshot();
    }
    const tab = ctx.getTabManager().getTab(tabId);
    if (!tab || !ctx.store.hasSpace(tab.spaceId)) throw new Error("Tab not found.");
    ctx.getTabManager().ensureAwake(tabId);
    const targetSpace = tab.spaceId;
    let nextSplit = st.splitTabId;
    if (targetSpace !== st.activeSpaceId) {
      nextSplit = null;
    } else if (tabId === st.splitTabId) {
      nextSplit = st.activeTabId && st.activeTabId !== tabId ? st.activeTabId : null;
    }
    ctx.setState({ activeTabId: tabId, activeSpaceId: targetSpace, splitTabId: nextSplit });
    ctx.broadcastSnapshot();
    return ctx.buildSnapshot();
  });

  handleShell("tabs:split", (_ev, { tabId }: { tabId: string | null }) => {
    const st = ctx.getState();
    const target = tabId ? ctx.getTabManager().getTab(tabId) : null;
    const splitTabId = st.activeTabId && target && target.id !== st.activeTabId && target.spaceId === st.activeSpaceId ? target.id : null;
    if (splitTabId) ctx.getTabManager().ensureAwake(splitTabId);
    ctx.setState({ splitTabId });
    ctx.broadcastSnapshot();
    return ctx.buildSnapshot();
  });

  handleShell("tabs:close", (_ev, { tabId }: { tabId: string }) => {
    ctx.getTabManager().closeTab(tabId);
    const st = ctx.getState();
    const nextSplit = st.splitTabId === tabId ? null : st.splitTabId;
    let nextActive = st.activeTabId;
    if (st.activeTabId === tabId) {
      nextActive = ctx.getTabManager().recentTab(st.activeSpaceId);
    }
    ctx.setState({ activeTabId: nextActive, splitTabId: nextSplit });
    ctx.broadcastSnapshot();
    return ctx.buildSnapshot();
  });

  handleShell("tabs:hibernate", (_ev, { tabId }: { tabId: string }) => {
    const st = ctx.getState();
    ctx.setState({
      splitTabId: st.splitTabId === tabId ? null : st.splitTabId,
      activeTabId: st.activeTabId === tabId ? null : st.activeTabId
    });
    ctx.getTabManager().hibernateTab(tabId);
    ctx.broadcastSnapshot();
    return ctx.buildSnapshot();
  });

  handleShell("tabs:navigate", (_ev, { tabId, input }: { tabId: string; input: string }) => {
    const url = formatSearchUrl(input, ctx.store.getPublicSettings().searchEngine);
    return ctx.getTabManager().navigateTab(tabId, url);
  });

  handleShell(
    "tabs:nav-action",
    (_ev, { tabId, action }: { tabId: string; action: "back" | "forward" | "reload" | "stop" }) => {
      ctx.getTabManager().navAction(tabId, action);
    }
  );

  handleShell("tabs:find", (_ev, { tabId, text, forward }: { tabId: string; text: string; forward?: boolean }) => {
    ctx.getTabManager().findInTab(tabId, text, forward ?? true);
  });

  handleShell("tabs:stop-find", (_ev, { tabId }: { tabId: string }) => {
    ctx.getTabManager().stopFindInTab(tabId);
  });

  handleShell("shield:toggle", (_ev, { domain }: { domain: string }) => {
    ctx.shield.toggleDomain(domain);
    const activeTabId = ctx.getState().activeTabId;
    const activeTab = ctx.getTabManager().getTab(activeTabId);
    const status = ctx.shield.getStatus(activeTabId, activeTab?.url ?? "");
    ctx.broadcastSnapshot();
    return status;
  });

  handleShell("firewall:resolve", (_ev, { id, decision }: { id: string; decision: ApprovalDecision }) => {
    ctx.firewall.resolveDecision(id, decision);
    return ctx.buildSnapshot();
  });

  handleShell("firewall:revoke", (_ev, { origin }: { origin: string }) => {
    ctx.firewall.revokeOrigin(origin);
    return ctx.buildSnapshot();
  });

  handleShell("firewall:demo", () => ctx.firewall.createDemoCard());

  handleShell("bot:chat", async (_ev, req: ChatRequest) => {
    if (!ctx.store.hasSpace(req.spaceId)) throw new Error("Space not found.");
    const bot = ctx.brain.getBot(req.botId);
    const spaceTabs = ctx.getTabManager().listTabs().filter((t) => t.spaceId === req.spaceId);
    const selected = new Set(req.sourceTabIds ?? [req.activeTabId]);
    const targetTabs = spaceTabs.filter(t => selected.has(t.id) && !t.hibernated).slice(0, MAX_CHAT_SOURCES);

    if (req.activeTabId) {
      ctx.setCoPresence({
        active: true, tabId: req.activeTabId, botId: bot.id, botName: bot.name, botColor: bot.color,
        activity: req.mode === "plan" ? "Drafting a step-by-step plan" : "Reading active tab & sources"
      });
    }
    try {
      const snaps = (await Promise.all(targetTabs.map((t) => ctx.getTabManager().readTabSnapshot(t.id))))
        .filter((s): s is NonNullable<typeof s> => Boolean(s));
      if (!ctx.store.hasSpace(req.spaceId)) throw new Error("Space was removed.");
      return await ctx.brain.respond({
        req, settings: ctx.store.getPublicSettings(), apiKey: ctx.store.getDecryptedApiKey(),
        snapshots: snaps, totalTrackersBlocked: ctx.shield.getStatus(req.activeTabId, "").totalBlocked
      });
    } finally {
      ctx.setCoPresence(IDLE_COPRESENCE);
    }
  });

  handleShell("bot:abort", (_ev, { requestId }: { requestId: string }) => {
    ctx.brain.abort(requestId);
    ctx.setCoPresence(IDLE_COPRESENCE);
  });

  handleShell("bot:worktree", (_ev, { botId, spaceId, urls }: { botId: string; spaceId: string; urls: string[] }) => {
    const state = ctx.getState();
    const destination = spaceId || state.activeSpaceId;
    if (!ctx.store.hasSpace(destination)) throw new Error("Space not found.");
    const bot = ctx.brain.getBot(botId);
    const engine = ctx.store.getPublicSettings().searchEngine;
    const created = urls.slice(0, 4).map((u) =>
      ctx.getTabManager().openTab(destination, formatSearchUrl(u, engine), bot)
    );
    if (created[0]) {
      ctx.setState({
        activeSpaceId: created[0].spaceId, activeTabId: created[0].id,
        splitTabId: created[0].spaceId === state.activeSpaceId ? state.splitTabId : null
      });
    }
    ctx.setCoPresence(IDLE_COPRESENCE);
    ctx.broadcastSnapshot();
    return created;
  });

  handleShell("bot:take-wheel", async () => {
    stopShare(); remy.stop(); rea.detachOnly();
    ctx.getTabManager().sharing.revoke();
    const active = replay;
    if (active) {
      active.controller.abort();
      ctx.firewall.cancelTab(active.tabId);
      await active.done;
      ctx.firewall.cancelTab(active.tabId);
    }
  });
  const purgeCouncil = registerCouncil(ctx, handleShell);
  const purgeLens = registerLensIpc(ctx, handleShell);
  const purgeMail = registerMail(ctx, handleShell);
  const stopShare = registerAgentShare(ctx, handleShell);
  const remy = registerMachineIpc(ctx, handleShell);
  const rea = registerReaIpc(ctx, handleShell);

  handleShell("skills:toggle-teach", (_ev, { tabId }: { tabId: string }) => {
    const st = ctx.getState();
    if (replay?.tabId === tabId) {
      ctx.getShellView()?.webContents.send("shell:toast", "Stop replay before recording this tab.");
      return { recording: false, steps: st.recordingSteps };
    }
    if (st.recordingTabId === tabId) {
      ctx.getTabManager().setRecordingTab(null);
      ctx.setState({ recordingTabId: null });
      ctx.broadcastSnapshot();
      return { recording: false, steps: st.recordingSteps };
    }
    ctx.setState({ recordingTabId: tabId, recordingSteps: [] });
    ctx.getTabManager().setRecordingTab(tabId);
    ctx.broadcastSnapshot();
    return { recording: true, steps: [] };
  });

  handleShell("skills:save", (_ev, { name, description }: { name: string; description: string }) => {
    const steps = ctx.getState().recordingSteps;
    if (steps.length === 0) return null;
    let domain = "web";
    try {
      domain = new URL(steps[0].url).hostname.replace(/^www\./, "");
    } catch {
      domain = "web";
    }
    const skill = ctx.store.addSkill({
      id: `skl_${crypto.randomUUID().slice(0, 8)}`,
      name: name.trim() || `Skill on ${domain}`,
      domain,
      description: description.trim() || `${steps.length} recorded browser steps`,
      steps: [...steps],
      createdAt: Date.now(),
      runCount: 0
    });
    ctx.getTabManager().setRecordingTab(null);
    ctx.setState({ recordingTabId: null, recordingSteps: [] });
    ctx.broadcastSnapshot();
    return skill;
  });

  handleShell("skills:replay", async (_ev, { skillId, tabId }: { skillId: string; tabId: string }) => {
    remy.stop();
    const skill = ctx.store.getSkills().find((s) => s.id === skillId);
    if (!skill) return { ok: false, message: "Skill not found." };
    const tabs = ctx.getTabManager();
    const target = tabs.getTab(tabId);
    if (!target || target.spaceId !== ctx.getState().activeSpaceId) return { ok: false, message: "Select a tab in this Space." };
    if (replay) return { ok: false, message: "A skill is already replaying." };
    if (ctx.getState().recordingTabId === tabId) return { ok: false, message: "Stop recording before replaying this tab." };
    const bot = ctx.brain.getBot("pi");
    const controller = new AbortController();
    ctx.setState({ activeTabId: tabId });
    ctx.setCoPresence({
      active: true,
      tabId,
      botId: bot.id,
      botName: bot.name,
      botColor: bot.color,
      activity: `Replaying skill "${skill.name}"`
    }, true);
    const done = tabs.replaySkillOnTab(skill, tabId, bot, controller.signal);
    replay = { tabId, controller, done };
    try {
      const res = await done;
      if (res.ok) {
        try {
          ctx.store.incrementSkillRun(skillId);
          ctx.broadcastSnapshot();
        } catch {
          return { ...res, message: `${res.message} Could not save the run count.` };
        }
      }
      return res;
    } finally {
      replay = null;
      ctx.setCoPresence(IDLE_COPRESENCE, true);
    }
  });

  handleShell("skills:delete", (_ev, { skillId }: { skillId: string }) => {
    const skills = ctx.store.deleteSkill(skillId);
    ctx.broadcastSnapshot();
    return skills;
  });

  const inSpace = (id:string) => {
    if(!ctx.store.getRoutines().some(r=>r.id===id && r.spaceId===ctx.getState().activeSpaceId)) throw Error("Inactive routine");
    return id;
  };
  handleShell("routines:create", (_ev, item: Omit<RoutineItem, "id" | "lastRunAt" | "lastSummary">) => {
      if (item.spaceId !== ctx.getState().activeSpaceId || !ctx.store.hasSpace(item.spaceId)) throw Error("Inactive Space");
      const safeUrl = validateHttpUrl(item.url);
      const created = ctx.store.addRoutine({ ...item, url: safeUrl, lastKey:undefined, reused:false });
      ctx.broadcastSnapshot();
      return created;
  });
  handleShell("routines:toggle", (_ev, { id }: { id: string }) => {
    const routines = ctx.store.toggleRoutine(inSpace(id));
    ctx.broadcastSnapshot();
    return routines.filter(r=>r.spaceId===ctx.getState().activeSpaceId);
  });
  handleShell("routines:run-now", (_ev, { id }: { id: string }) => ctx.runRoutine(inSpace(id)));
  handleShell("routines:delete", (_ev, { id }: { id: string }) => {
    const routines = ctx.store.deleteRoutine(inSpace(id));
    ctx.broadcastSnapshot();
    return routines.filter(r=>r.spaceId===ctx.getState().activeSpaceId);
  });

  handleShell("settings:update", (_ev, patch: SettingsUpdate) => {
    const updated = ctx.store.updateSettings(patch);
    ctx.firewall.setAlwaysGuard(updated.firewallAlwaysOn);
    const win = ctx.getWindow();
    if (win && !win.isDestroyed()) win.setBackgroundColor(ctx.resolveBg(updated.theme));
    ctx.broadcastSnapshot();
    return updated;
  });

  handleShell("settings:detect-ollama", (_ev, { host }: { host?: string }) =>
    detectOllamaModels(host || ctx.store.getPublicSettings().ollamaHost)
  );

  handleShell("window:control", (_ev, { action }: { action: "minimize" | "maximize" | "close" }) => {
    const win = ctx.getWindow();
    if (!win || win.isDestroyed()) return;
    if (action === "minimize") win.minimize();
    else if (action === "maximize") win.isMaximized() ? win.unmaximize() : win.maximize();
    else if (action === "close") win.close();
  });

  registerStackIpc(ctx, handleShell);

  ipcMain.on("web:recorded-step", (ev, rawStep: Partial<RecordedStep>) => {
    const st = ctx.getState();
    const senderTabId = ctx.getTabManager().getTabIdForWebContents(ev.sender.id);
    if (!senderTabId || senderTabId !== st.recordingTabId) return;
    const step = sanitizeRecordedStep(rawStep);
    if (!step) return;
    ctx.setState({ recordingSteps: [...st.recordingSteps.slice(-39), step] });
    const shell = ctx.getShellView();
    if (shell && !shell.webContents.isDestroyed()) shell.webContents.send("skills:recorded-step", step);
    ctx.broadcastSnapshot();
  });
}
