import fs from "node:fs";
import path from "node:path";
import { nativeTheme, type BaseWindow, type WebContentsView } from "electron";
import type {
  CoPresenceState,
  RecordedStep,
  RoutineItem,
  ShellSnapshot,
  ThemeMode
} from "../shared/types";
import type { BotBrain } from "./bot-brain";
import type { MutationFirewallManager } from "./mutation-firewall";
import type { PrivacyShieldManager } from "./privacy-shield";
import type { LocalStore } from "./store";
import type { TabManager } from "./tab-manager";

export const IDLE_COPRESENCE: CoPresenceState = {
  active: false,
  tabId: null,
  botId: null,
  botName: "",
  botColor: "#16A095",
  activity: ""
};

export function resolveBackgroundColor(theme: ThemeMode): string {
  return theme === "dark" || (theme === "system" && nativeTheme.shouldUseDarkColors) ? "#141519" : "#FAF9F6";
}

export function resolveWindowIcon(baseDir: string): string | undefined {
  const iconPath = path.resolve(baseDir, "../../src/renderer/assets/luminara-icon-256.png");
  return fs.existsSync(iconPath) ? iconPath : undefined;
}

export interface ShellRuntimeContext {
  shellDocumentUrl: string;
  getWindow: () => BaseWindow | null;
  getShellView: () => WebContentsView | null;
  store: LocalStore;
  shield: PrivacyShieldManager;
  firewall: MutationFirewallManager;
  brain: BotBrain;
  getTabManager: () => TabManager;
  getState: () => {
    spaceEpoch: number;
    activeSpaceId: string;
    activeTabId: string | null;
    splitTabId: string | null;
    recordingTabId: string | null;
    recordingSteps: RecordedStep[];
  };
  setState: (
    patch: Partial<{
      activeSpaceId: string;
      activeTabId: string | null;
      splitTabId: string | null;
      recordingTabId: string | null;
      recordingSteps: RecordedStep[];
    }>
  ) => void;
  setCoPresence: (next: CoPresenceState, isReplay?: boolean) => void;
  setReaHooks?: (hooks: {
    stopForSpace: () => void;
    purgeSpace?: (spaceId: string) => void;
    detachForTab: (tabId: string) => void;
    isTabAttached: (tabId: string) => boolean;
    presence: (fallback: CoPresenceState) => CoPresenceState;
  }) => void;
  buildSnapshot: () => ShellSnapshot;
  broadcastSnapshot: () => void;
  runRoutine: (id: string) => Promise<{ routine: RoutineItem; summary: string }>;
  resolveBg: (theme: ThemeMode) => string;
}
