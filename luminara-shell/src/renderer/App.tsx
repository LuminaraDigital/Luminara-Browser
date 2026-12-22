import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalDecision, BotMode, SettingsUpdate, StageMode, ThemeMode } from "../shared/types";
import { SpaceRail } from "./components/SpaceRail";
import { TopBar } from "./components/TopBar";
import { StageViews } from "./components/StageViews";
import { ReaLazyView } from "./components/ReaLazyView";
import { buildWorktreeUrls } from "./research-tabs";
import { TeamDrawer } from "./components/TeamDrawer";
import { CommandPalette } from "./components/CommandPalette";
import { OnboardingModal } from "./components/OnboardingModal";
import { SplashScreen } from "./components/SplashScreen";
import { CoPresenceBar, FindStrip, ShieldStrip, TeachStrip } from "./components/ContextStrips";
import { useWebStageLayout } from "./hooks/useWebStageLayout";
import { useShellShortcuts } from "./hooks/useShellShortcuts";
import { useTeamChat } from "./hooks/useTeamChat";
import { useShellState } from "./hooks/useShellState";

export function App(): React.JSX.Element {
  const [machineDraft, setMachineDraft] = useState<{ space: string; text: string } | null>(null);
  const [reaTabId, setReaTabId] = useState<string | null>(null);
  const [reaDocked, setReaDocked] = useState(false);
  const [stageMode, setStageMode] = useState<StageMode>("web");
  const [selectedBotId, setSelectedBotId] = useState("remy");
  const [botMode, setBotMode] = useState<BotMode>("execute");
  const [splashVisible, setSplashVisible] = useState(true);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shieldStripOpen, setShieldStripOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [skillNameDraft, setSkillNameDraft] = useState("");

  const stageRef = useRef<HTMLDivElement | null>(null);
  const omniboxRef = useRef<HTMLInputElement | null>(null);

  const openOnboarding = useCallback(() => setSettingsOpen(true), []);
  const { snapshot, toast, showToast, lensTable, baseline, setBaseline, lensLoading, lensError, refreshLiveLens } =
    useShellState(openOnboarding);
  const chat = useTeamChat(snapshot?.activeSpaceId ?? '');
  const drawerOpen = snapshot?.settings.drawerOpen ?? false;
  const railCollapsed = snapshot?.settings.railCollapsed ?? false;
  const updatePreference = (patch: SettingsUpdate) => {
    void window.luminaraShell.updateSettings(patch).catch(() => showToast("Could not save this preference. Try again."));
  };
  const setDrawerOpen = (open: boolean) => {
    if (open && reaDocked && window.innerWidth < 1180) setReaDocked(false);
    updatePreference({ drawerOpen: open });
  };
  const openReaDock = (tabId: string | null) => {
    setReaTabId(tabId); setReaDocked(true);
    if (drawerOpen && window.innerWidth < 1180) updatePreference({ drawerOpen: false });
    setStageMode(snapshot?.activeTabId || tabId ? "web" : "home");
  };
  const reportProfileError = () => showToast("Could not save changes to this profile. Try again.");

  useEffect(() => {
    if (stageMode === "web" && snapshot && !snapshot.activeTabId) { setStageMode("home"); setFindOpen(false); }
  }, [stageMode, snapshot?.activeTabId]);
  useEffect(() => window.luminaraShell.onReaOpen((tabId) => {
    setReaTabId(tabId); setReaDocked(true); setStageMode("web");
    if (window.innerWidth < 1180) void window.luminaraShell.updateSettings({ drawerOpen: false }).catch(() => undefined);
  }), []);

  const activeSpace = useMemo(() => snapshot?.spaces.find((s) => s.id === snapshot.activeSpaceId) ?? snapshot?.spaces[0] ?? null, [snapshot]);
  const activeTab = useMemo(() => (snapshot?.activeTabId ? snapshot.tabs.find((t) => t.id === snapshot.activeTabId) ?? null : null), [snapshot]);
  const selectedBot = useMemo(() => snapshot?.bots.find((b) => b.id === selectedBotId) ?? snapshot?.bots[0] ?? null, [snapshot, selectedBotId]);

  useWebStageLayout({
    stageRef, activeTabId: snapshot?.activeTabId ?? null, splitTabId: snapshot?.splitTabId ?? null, stageMode,
    modalBlocking: paletteOpen || settingsOpen || splashVisible,
    layoutEpoch: `${railCollapsed}-${drawerOpen}-${reaDocked}-${shieldStripOpen}-${findOpen}-${snapshot?.recordingTabId ?? ""}-${snapshot?.coPresence.active ?? false}-${Boolean(toast)}`
  });

  const closeFind = useCallback(() => {
    setFindOpen(false); setFindQuery("");
    if (snapshot?.activeTabId) void window.luminaraShell.stopFindInTab(snapshot.activeTabId);
  }, [snapshot?.activeTabId]);

  useShellShortcuts({
    activeTabId: snapshot?.activeTabId ?? null, coPresenceActive: snapshot?.coPresence.active ?? false, stageMode, omniboxRef,
    onTogglePalette: () => setPaletteOpen((v) => !v), onNewTab: () => setStageMode("home"),
    onToggleDrawer: () => setDrawerOpen(!drawerOpen), onToggleFind: () => setFindOpen((v) => !v),
    onCloseTab: (id) => void window.luminaraShell.closeTab(id),
    onEscape: () => {
      if (paletteOpen) setPaletteOpen(false);
      else if (settingsOpen) setSettingsOpen(false);
      else if (findOpen) closeFind();
      else if (snapshot?.coPresence.canTakeWheel) takeWheel();
    }
  });

  const openStage = (mode: StageMode) => {
    setStageMode(mode);
    if (mode === "rea") setReaDocked(false);
    if (mode !== "web" && findOpen) closeFind();
    if (mode === "lens") void refreshLiveLens();
  };

  const openUrlInActiveSpace = async (input: string, spaceId?: string) => {
    if (!snapshot) return;
    try {
      await window.luminaraShell.openTab(spaceId ?? snapshot.activeSpaceId, input, null, false);
      setStageMode("web");
    } catch {
      showToast("Could not open this page in its Space.");
    }
  };

  const visibleTab = stageMode === "web" ? activeTab : null;
  const sendBotChat = (prompt: string, sourceTabIds?: string[], modeOverride?: BotMode) => {
    if (!snapshot) return;
    if (selectedBotId === "pi" && /^\/machine\s+/i.test(prompt.trim())) {
      setMachineDraft({ space: snapshot.activeSpaceId, text: prompt.trim().replace(/^\/machine\s+/i, "") });
      setDrawerOpen(false);
      openStage("machine");
      return;
    }
    setDrawerOpen(true);
    void chat.sendMessage({
      botId: selectedBotId, spaceId: snapshot.activeSpaceId, activeTabId: visibleTab?.id ?? null,
      sourceTabIds, mode: modeOverride ?? botMode, prompt
    });
  };

  const handleToggleSplit = async () => {
    if (!snapshot?.activeTabId) return;
    if (snapshot.splitTabId) {
      await window.luminaraShell.setSplitTab(null);
      return;
    }
    const other = snapshot.tabs.find((t) => t.spaceId === snapshot.activeSpaceId && t.id !== snapshot.activeTabId);
    const secondId = other
      ? other.id
      : (await window.luminaraShell.openTab(snapshot.activeSpaceId, "https://duckduckgo.com", null, true)).id;
    await window.luminaraShell.setSplitTab(secondId);
    setStageMode("web");
  };

  const handleCycleTheme = () => {
    if (!snapshot) return;
    const order: ThemeMode[] = ["light", "dark", "system"];
    updatePreference({ theme: order[(order.indexOf(snapshot.settings.theme) + 1) % order.length] });
  };

  const takeWheel = () => void window.luminaraShell.takeWheel()
    .then(() => showToast("You have the wheel."))
    .catch(() => showToast("Could not stop the current operation."));
  const replaySkill = (skillId: string) => {
    if (!snapshot?.activeTabId) {
      showToast("Open a web tab first to replay a skill.");
      return;
    }
    setStageMode("web");
    void window.luminaraShell.replayWebSkill(skillId, snapshot.activeTabId).then(r => showToast(r.message)).catch(reportProfileError);
  };

  if (!snapshot || !activeSpace || !selectedBot) {
    return <SplashScreen ready={false} visible onDismiss={() => setSplashVisible(false)} />;
  }

  const teachingActive = Boolean(snapshot.recordingTabId && snapshot.recordingTabId === snapshot.activeTabId);

  return (
    <div className="shell-root" style={{ "--bot-tint": selectedBot.color } as React.CSSProperties}>
      <SpaceRail
        collapsed={railCollapsed}
          onToggleCollapse={() => updatePreference({ railCollapsed: !railCollapsed })}
        stageMode={stageMode}
        onSelectStage={openStage}
        spaces={snapshot.spaces}
        activeSpaceId={snapshot.activeSpaceId}
        onSwitchSpace={(id) => void window.luminaraShell.switchSpace(id).then((next) => setStageMode(next.activeTabId ? "web" : "home"))}
        onCreateSpace={(name, accent) => void window.luminaraShell.createSpace(name, accent).then(() => setStageMode("home")).catch(reportProfileError)}
        onDeleteSpace={(id) => {
          const wasActive = snapshot.activeSpaceId === id;
          void window.luminaraShell.deleteSpace(id).then((next) => {
            chat.purgeSpace(id);
            setMachineDraft((cur) => (cur?.space === id ? null : cur));
            setReaTabId((cur) => (cur && !next.tabs.some((t) => t.id === cur) ? null : cur));
            if (wasActive) setReaDocked(false);
            window.dispatchEvent(new CustomEvent("luminara:space-purged", { detail: id }));
            setStageMode(next.activeTabId ? "web" : "home");
            showToast("Space and local data removed.");
          }).catch((err: unknown) => showToast(err instanceof Error ? err.message : "Could not remove Space."));
        }}
        tabs={snapshot.tabs}
        activeTabId={snapshot.activeTabId}
        splitTabId={snapshot.splitTabId}
        onActivateTab={(id) => { void window.luminaraShell.activateTab(id); setStageMode("web"); }}
        onNewTab={() => setStageMode("home")}
        onHibernateTab={(id) => { void window.luminaraShell.hibernateTab(id); showToast("Tab hibernated - 0 MB RAM until you click it again."); }}
        onSplitTab={(id) => { const next = snapshot.splitTabId === id ? null : id; void window.luminaraShell.setSplitTab(next); if (next) setStageMode("web"); }}
        onCloseTab={(id) => void window.luminaraShell.closeTab(id)}
        bots={snapshot.bots}
        selectedBotId={selectedBot.id}
        onSelectBot={(id) => { setSelectedBotId(id); setDrawerOpen(true); }}
        pendingApprovalCount={snapshot.pendingApprovals.length}
        theme={snapshot.settings.theme}
        coPresenceActive={snapshot.coPresence.active}
        onCycleTheme={() => void handleCycleTheme()}
        onOpenPalette={() => setPaletteOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <main className="center-column">
        <TopBar
          activeTab={activeTab}
          stageMode={stageMode}
          searchEngine={snapshot.settings.searchEngine}
          shield={snapshot.shield}
          shieldStripOpen={shieldStripOpen}
          onToggleShieldStrip={() => setShieldStripOpen((v) => !v)}
          teachingActive={teachingActive}
          onToggleTeach={() => snapshot.activeTabId && void window.luminaraShell.toggleTeachMode(snapshot.activeTabId)}
          onOpenLens={() => openStage(stageMode === "lens" ? (snapshot.activeTabId ? "web" : "home") : "lens")}
          onOpenRea={() => openReaDock(snapshot.activeTabId)}
          splitActive={Boolean(snapshot.splitTabId)}
          onToggleSplit={() => void handleToggleSplit()}
          drawerOpen={drawerOpen}
          pendingCount={snapshot.pendingApprovals.length}
          onToggleDrawer={() => setDrawerOpen(!drawerOpen)}
          windowMaximized={snapshot.windowMaximized}
          onNavigate={(input) =>
            stageMode === "web" && snapshot.activeTabId
              ? void window.luminaraShell.navigateTab(snapshot.activeTabId, input)
              : void openUrlInActiveSpace(input)
          }
          onNavAction={(action) => snapshot.activeTabId && void window.luminaraShell.navAction(snapshot.activeTabId, action)}
          onWindowControl={(action) => void window.luminaraShell.windowControl(action)}
          omniboxRef={omniboxRef}
        />

        {shieldStripOpen && (
          <ShieldStrip
            shield={snapshot.shield}
            pendingCount={snapshot.pendingApprovals.length}
            onToggleDomain={(d) => void window.luminaraShell.toggleShieldDomain(d)}
            onOpenInbox={() => openStage("inbox")}
          />
        )}

        {findOpen && snapshot.activeTabId && stageMode === "web" && (
          <FindStrip
            query={findQuery}
            onQueryChange={(val) => {
              setFindQuery(val);
              if (snapshot.activeTabId) void window.luminaraShell.findInTab(snapshot.activeTabId, val, true);
            }}
            onFind={(forward) => {
              if (snapshot.activeTabId) void window.luminaraShell.findInTab(snapshot.activeTabId, findQuery, forward);
            }}
            onClose={closeFind}
          />
        )}

        {teachingActive && (
          <TeachStrip
            stepCount={snapshot.recordingSteps.length}
            skillName={skillNameDraft}
            onSkillNameChange={setSkillNameDraft}
            onSave={(e) => {
              e.preventDefault();
              void window.luminaraShell
                .saveWebSkill(skillNameDraft || "Recorded Web Skill", `Taught on ${activeTab?.title ?? "active page"}`)
                .then((saved) => {
                  if (saved) {
                    setSkillNameDraft("");
                    showToast(`Saved web skill "${saved.name}" (${saved.steps.length} steps)`);
                  }
                }).catch(reportProfileError);
            }}
          />
        )}

        <div ref={stageRef} className="stage-host">
          {stageMode !== "web" && (
            <StageViews
              machineDraft={machineDraft?.space === snapshot.activeSpaceId ? machineDraft.text : ""}
              clearMachineDraft={() => setMachineDraft(null)} reaTabId={reaTabId} onToggleReaDock={() => openReaDock(reaTabId ?? snapshot.activeTabId)} onToast={showToast}
              mode={stageMode}
              activeSpace={activeSpace}
              tabs={snapshot.tabs}
              memories={snapshot.memories}
              pendingApprovals={snapshot.pendingApprovals}
              allowlistedOrigins={snapshot.allowlistedOrigins}
              firewallAlwaysOn={snapshot.settings.firewallAlwaysOn}
              lensTable={lensTable}
              baseline={baseline} onBaseline={setBaseline}
              lensLoading={lensLoading}
              lensError={lensError}
              routines={snapshot.routines}
              skills={snapshot.skills}
              coPresenceActive={snapshot.coPresence.active}
              onReplaySplash={() => setSplashVisible(true)}
              agent={{ name: selectedBot.name, busy: chat.isBotLoading(selectedBot.id), mode: botMode }}
              onAgentMode={setBotMode}
              onAsk={sendBotChat}
              homeSettings={snapshot.settings}
              onSettings={() => setSettingsOpen(true)}
              onOpenUrl={(url) => void openUrlInActiveSpace(url)}
              onActivateTab={(id) => { void window.luminaraShell.activateTab(id); setStageMode("web"); }}
              onOpenStage={openStage}
              onRefreshLens={() => void refreshLiveLens()}
              onResolveApproval={(id: string, d: ApprovalDecision) => void window.luminaraShell.resolveApproval(id, d)}
              onRevokeOrigin={(o) => void window.luminaraShell.revokeFirewallOrigin(o)}
              onToggleFirewallAlways={(enabled) => updatePreference({ firewallAlwaysOn: enabled })}
              onTriggerDemoApproval={() => void window.luminaraShell.triggerDemoApproval()}
              onCreateRoutine={(item) =>
                void window.luminaraShell.createRoutine(item).catch((err: unknown) => {
                  showToast(err instanceof Error ? err.message : "Could not save routine.");
                })
              }
              onToggleRoutine={(id) => void window.luminaraShell.toggleRoutine(id).catch(reportProfileError)}
              onRunRoutine={async (id) => {
                try {
                  await window.luminaraShell.runRoutineNow(id);
                  showToast("Routine finished - summary saved.");
                } catch (err) {
                  showToast(err instanceof Error ? err.message : "Routine failed to run.");
                }
              }}
              onDeleteRoutine={(id) => void window.luminaraShell.deleteRoutine(id).catch(reportProfileError)}
              onReplaySkill={replaySkill}
              onDeleteSkill={(id) => void window.luminaraShell.deleteWebSkill(id).catch(reportProfileError)}
            />
          )}
        </div>

        <CoPresenceBar
          coPresence={snapshot.coPresence}
          toast={toast}
          onTakeWheel={takeWheel}
        />
      </main>

      {reaDocked && stageMode !== "rea" && (
        <aside className="rea-dock-pane" aria-label="Docked REA Inspector">
          <ReaLazyView
            key={activeSpace.id}
            space={activeSpace}
            tabs={snapshot.tabs}
            preferredTabId={reaTabId ?? activeTab?.id ?? null}
            docked
            onToggleDock={() => { setReaDocked(false); setStageMode("rea"); }}
            onCloseDock={() => setReaDocked(false)}
            onActivateTab={(id) => { void window.luminaraShell.activateTab(id); setStageMode("web"); }}
            onSendToTeam={(p) => sendBotChat(p, [], "plan")}
            onToast={showToast}
          />
        </aside>
      )}

      {drawerOpen && (
        <TeamDrawer spaceId={snapshot.activeSpaceId}
          bots={snapshot.bots}
          selectedBot={selectedBot}
          onSelectBot={setSelectedBotId}
          mode={botMode}
          onChangeMode={setBotMode}
          messages={chat.chatByBot[`${snapshot.activeSpaceId}/${selectedBot.id}`] ?? []}
          loading={chat.isBotLoading(selectedBot.id)}
          errorText={chat.getBotError(selectedBot.id)}
          activeTab={visibleTab}
          pendingApprovals={snapshot.pendingApprovals}
          settings={snapshot.settings}
          key={`${snapshot.activeSpaceId}:${visibleTab?.id ?? ""}`}
          draft={chat.getDraft(selectedBot.id)}
          onDraftChange={text => chat.setDraft(selectedBot.id, text)}
          sourceTabs={snapshot.tabs.filter(t => t.spaceId === snapshot.activeSpaceId && !t.hibernated)}
          onSend={sendBotChat}
          onAbort={() => chat.abort(selectedBot.id)}
          onQuickCompare={() => openStage("lens")}
          onQuickWorktree={() =>
            void window.luminaraShell
              .openBotWorktree(selectedBot.id, snapshot.activeSpaceId, buildWorktreeUrls(activeTab, activeSpace.name))
              .then(() => { setStageMode("web"); showToast(`${selectedBot.name} opened parallel 60fps worktree tabs.`); })
          }
          onQuickTeach={() => {
            if (snapshot.activeTabId) { void window.luminaraShell.toggleTeachMode(snapshot.activeTabId); setStageMode("web"); }
          }}
          onQuickWatch={() => {
            if (!activeTab) return;
            void window.luminaraShell
              .createRoutine({
                name: `Watch ${activeTab.title.slice(0, 24)}`, spaceId: snapshot.activeSpaceId, botId: selectedBot.id,
                hourOfDay: (new Date().getHours() + 1) % 24, minuteOfHour: 0, url: activeTab.url,
                instruction: "Check for updates or price changes on this page.", enabled: true
              })
              .then(() => { openStage("routines"); showToast("Added page watch to your 24-hour Routines."); })
              .catch((err: unknown) => showToast(err instanceof Error ? err.message : "Could not schedule page watch."));
          }}
          onResolveApproval={(id, d) => void window.luminaraShell.resolveApproval(id, d)}
          onOpenSettings={() => setSettingsOpen(true)}
          onClose={() => setDrawerOpen(false)}
        />
      )}

      <CommandPalette
        open={paletteOpen}
        tabs={snapshot.tabs}
        memories={snapshot.memories}
        skills={snapshot.skills}
        onClose={() => setPaletteOpen(false)}
        onActivateTab={(id) => { void window.luminaraShell.activateTab(id); setStageMode("web"); }}
        onOpenUrl={(input, spaceId) => void openUrlInActiveSpace(input, spaceId)}
        onAskTeam={(prompt) => sendBotChat(prompt)}
        onRunAction={(action) => {
          if (action === "lens" || action === "inbox" || action === "routines" || action === "machine" || action === "rea") openStage(action);
          else if (action === "settings") setSettingsOpen(true);
          else if (action === "theme") void handleCycleTheme();
          else if (action === "split") void handleToggleSplit();
          else setStageMode("home");
        }}
        onReplaySkill={replaySkill}
      />

      <OnboardingModal
        open={settingsOpen}
        settings={snapshot.settings}
        shield={snapshot.shield}
        onSave={async (patch: SettingsUpdate) => {
          await window.luminaraShell.updateSettings(patch);
          showToast(patch.clearMemories ? "Saved page memories cleared." : "Preferences & AI settings saved.");
        }}
        onDetectOllama={(host) => window.luminaraShell.detectOllamaModels(host)}
        onClose={() => setSettingsOpen(false)}
      />

      <SplashScreen ready visible={splashVisible} onDismiss={() => setSplashVisible(false)} spaceName={activeSpace.name} botCount={snapshot.bots.length} />
    </div>
  );
}
