import { contextBridge, ipcRenderer } from "electron";
import type {
  ApprovalCard,
  ApprovalDecision,
  ChatRequest,
  CoPresenceState,
  LuminaraShellApi,
  RecordedStep,
  RoutineItem,
  SettingsUpdate,
  ShellSnapshot,
  ShortcutEvent,
  StageLayoutRect
} from "../shared/types";

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: LuminaraShellApi = {
  remy: (space, request) => ipcRenderer.invoke("remy:control",space,request),
  getSnapshot: () => ipcRenderer.invoke("shell:get-snapshot"),
  syncLayout: (rect: StageLayoutRect) => ipcRenderer.invoke("shell:layout", rect),
  createSpace: (name: string, accent: string) =>
    ipcRenderer.invoke("spaces:create", { name, accent }),
  switchSpace: (spaceId: string) => ipcRenderer.invoke("spaces:switch", { spaceId }),
  deleteSpace: (spaceId: string) => ipcRenderer.invoke("spaces:delete", { spaceId }),
  openTab: (spaceId: string, input: string, botId?: string | null, background?: boolean) =>
    ipcRenderer.invoke("tabs:open", {
      spaceId,
      input,
      botId: botId ?? null,
      background: Boolean(background)
    }),
  activateTab: (tabId: string | null) => ipcRenderer.invoke("tabs:activate", { tabId }),
  setSplitTab: (tabId: string | null) => ipcRenderer.invoke("tabs:split", { tabId }),
  closeTab: (tabId: string) => ipcRenderer.invoke("tabs:close", { tabId }),
  hibernateTab: (tabId: string) => ipcRenderer.invoke("tabs:hibernate", { tabId }),
  navigateTab: (tabId: string, input: string) =>
    ipcRenderer.invoke("tabs:navigate", { tabId, input }),
  navAction: (tabId: string, action: "back" | "forward" | "reload" | "stop") =>
    ipcRenderer.invoke("tabs:nav-action", { tabId, action }),
  findInTab: (tabId: string, text: string, forward = true) =>
    ipcRenderer.invoke("tabs:find", { tabId, text, forward }),
  stopFindInTab: (tabId: string) => ipcRenderer.invoke("tabs:stop-find", { tabId }),
  toggleShieldDomain: (domain: string) => ipcRenderer.invoke("shield:toggle", { domain }),
  resolveApproval: (id: string, decision: ApprovalDecision) =>
    ipcRenderer.invoke("firewall:resolve", { id, decision }),
  revokeFirewallOrigin: (origin: string) => ipcRenderer.invoke("firewall:revoke", { origin }),
  triggerDemoApproval: () => ipcRenderer.invoke("firewall:demo"),
  captureCouncil: (space, ids) => ipcRenderer.invoke("council:capture", space, ids),
  reviewCouncil: req => ipcRenderer.invoke("council:review", req),
  stopCouncil: id => ipcRenderer.invoke("council:stop", id),
  sendBotMessage: (req: ChatRequest) => ipcRenderer.invoke("bot:chat", req),
  abortBotMessage: (requestId: string) => ipcRenderer.invoke("bot:abort", { requestId }),
  openBotWorktree: (botId: string, spaceId: string, urls: string[]) =>
    ipcRenderer.invoke("bot:worktree", { botId, spaceId, urls }),
  takeWheel: () => ipcRenderer.invoke("bot:take-wheel"),
  startShare:(space,input)=>ipcRenderer.invoke("agent-share:start",space,input),
  stopShare:id=>ipcRenderer.invoke("agent-share:stop",id),
  shareStatus:id=>ipcRenderer.invoke("agent-share:status",id),
  grantBoard: (space,targets)=>ipcRenderer.invoke("board:grant",space,targets),
  readBoard: (grant,id)=>ipcRenderer.invoke("board:read",grant,id),
  stopBoard: grant=>ipcRenderer.invoke("board:stop",grant),
  boardFile: (space,data)=>ipcRenderer.invoke("board:file",space,data),
  mailReview:(space,action,id)=>ipcRenderer.invoke("mail:review",space,action,id),
  mail: (space,cmd)=>ipcRenderer.invoke("mail:command",space,cmd),
  mailHelp: (space,endpoint,model,kind,text)=>ipcRenderer.invoke("mail:help",space,endpoint,model,kind,text),
  buildLiveLens: (spaceId: string) => ipcRenderer.invoke("lens:build", { spaceId }),
  lensHistory: (spaceId, action, timestamp) => ipcRenderer.invoke("lens:history", spaceId, action, timestamp),
  machine: (action, value) => ipcRenderer.invoke("machine:act", action, value),
  machinePi: request => ipcRenderer.invoke("machine:pi", request),
  onMachinePi: cb => subscribe("machine:pi-status", cb),
  machineInput: inputs => ipcRenderer.invoke("machine:input", inputs),
  machineFrame: last => ipcRenderer.invoke("machine:frame", last),
  onMachine: cb => subscribe("machine:state", cb),
  rea: {
    state: (spaceId) => ipcRenderer.invoke("rea:state", spaceId),
    connect: (spaceId, overridePath) => ipcRenderer.invoke("rea:connect", spaceId, overridePath),
    disconnect: (spaceId) => ipcRenderer.invoke("rea:disconnect", spaceId),
    updateConfig: (spaceId, patch) => ipcRenderer.invoke("rea:config", spaceId, patch),
    installRuntime: (spaceId) => ipcRenderer.invoke("rea:install", spaceId),
    uninstallRuntime: (spaceId) => ipcRenderer.invoke("rea:uninstall", spaceId),
    attach: (spaceId, tabId, allowProbes) => ipcRenderer.invoke("rea:attach", spaceId, tabId, allowProbes),
    detach: (spaceId) => ipcRenderer.invoke("rea:detach", spaceId),
    call: (spaceId, toolName, args, opts) => ipcRenderer.invoke("rea:call", spaceId, toolName, args, opts),
    cancel: (runId) => ipcRenderer.invoke("rea:cancel", runId),
    clearHistory: (spaceId) => ipcRenderer.invoke("rea:clear-history", spaceId),
    deleteRun: (spaceId, runId) => ipcRenderer.invoke("rea:delete-run", spaceId, runId),
    listAudit: (spaceId) => ipcRenderer.invoke("rea:audit-list", spaceId),
    clearAudit: (spaceId) => ipcRenderer.invoke("rea:audit-clear", spaceId),
    pickPath: (mode, title, defaultName) => ipcRenderer.invoke("rea:pick-path", mode, title, defaultName),
    exportBundle: (spaceId) => ipcRenderer.invoke("rea:export-bundle", spaceId),
    importBundle: (spaceId) => ipcRenderer.invoke("rea:import-bundle", spaceId),
    exportScriptsFromRun: (spaceId, runId) => ipcRenderer.invoke("rea:export-scripts", spaceId, runId),
    readResource: (spaceId, uri) => ipcRenderer.invoke("rea:read-resource", spaceId, uri),
    getPrompt: (spaceId, name, args) => ipcRenderer.invoke("rea:prompt-get", spaceId, name, args),
    refreshProviders: (spaceId) => ipcRenderer.invoke("rea:refresh-providers", spaceId),
    compareRuns: (spaceId, beforeRunId, afterRunId) => ipcRenderer.invoke("rea:compare-runs", spaceId, beforeRunId, afterRunId)
  },
  onReaState: cb => subscribe("rea:state", cb),
  onReaOpen: cb => subscribe("rea:open", cb),
  toggleTeachMode: (tabId: string) => ipcRenderer.invoke("skills:toggle-teach", { tabId }),
  saveWebSkill: (name: string, description: string) =>
    ipcRenderer.invoke("skills:save", { name, description }),
  replayWebSkill: (skillId: string, tabId: string) =>
    ipcRenderer.invoke("skills:replay", { skillId, tabId }),
  deleteWebSkill: (skillId: string) => ipcRenderer.invoke("skills:delete", { skillId }),
  createRoutine: (item: Omit<RoutineItem, "id" | "lastRunAt" | "lastSummary">) =>
    ipcRenderer.invoke("routines:create", item),
  toggleRoutine: (id: string) => ipcRenderer.invoke("routines:toggle", { id }),
  runRoutineNow: (id: string) => ipcRenderer.invoke("routines:run-now", { id }),
  deleteRoutine: (id: string) => ipcRenderer.invoke("routines:delete", { id }),
  updateSettings: (patch: SettingsUpdate) => ipcRenderer.invoke("settings:update", patch),
  detectOllamaModels: (host?: string) => ipcRenderer.invoke("settings:detect-ollama", { host }),
  getStackStatus: () => ipcRenderer.invoke("stack:status"),
  startSuiteDeviceLogin: () => ipcRenderer.invoke("stack:suite-device-start"),
  pollSuiteDeviceLogin: (deviceCode: string) =>
    ipcRenderer.invoke("stack:suite-device-poll", { deviceCode }),
  openSuiteVerificationUrl: (url: string) =>
    ipcRenderer.invoke("stack:open-suite-verification", { url }),
  windowControl: (action: "minimize" | "maximize" | "close") =>
    ipcRenderer.invoke("window:control", { action }),
  onSnapshot: (cb: (snapshot: ShellSnapshot) => void) =>
    subscribe<ShellSnapshot>("shell:snapshot", cb),
  onApproval: (cb: (card: ApprovalCard) => void) =>
    subscribe<ApprovalCard>("firewall:approval", cb),
  onCoPresence: (cb: (state: CoPresenceState) => void) =>
    subscribe<CoPresenceState>("bot:co-presence", cb),
  onRecordedStep: (cb: (step: RecordedStep) => void) =>
    subscribe<RecordedStep>("skills:recorded-step", cb),
  onShortcut: (cb: (event: ShortcutEvent) => void) =>
    subscribe<ShortcutEvent>("shell:shortcut", cb),
  onToast: (cb: (message: string) => void) => subscribe<string>("shell:toast", cb)
};

contextBridge.exposeInMainWorld("luminaraShell", api);
