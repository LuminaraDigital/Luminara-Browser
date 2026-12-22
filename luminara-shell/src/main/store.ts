import { TabSessions } from "./tab-sessions";
import { SpaceFiles } from "./space-files";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { HOME_SCENES, type HomeScene } from "../shared/types";
import { LensHistory } from "./lens-history";
import { isMemoryList, isProfileState } from "./profile-validation";
import { SECRET_REDACT_RE } from "./llm-client";
import type { LlmProvider, MemoryEntry, RoutineItem, SearchEngine, SettingsPublic,
  SettingsUpdate, Space, ThemeMode, WebSkill } from "../shared/types";

export interface SecretCipher {
  isAvailable: () => boolean;
  encrypt: (plain: string) => Buffer;
  decrypt: (buf: Buffer) => string;
}

interface StoredConfig {
  resumeSignIns: boolean;
  rememberPages: boolean;
  drawerOpen: boolean;
  railCollapsed: boolean;
  theme: ThemeMode;
  homeScene: HomeScene;
  searchEngine: SearchEngine;
  provider: LlmProvider;
  model: string;
  baseUrl: string;
  ollamaHost: string;
  encryptedApiKeyBase64: string;
  apiKeyHint: string;
  onboardingComplete: boolean;
  firewallAlwaysOn: boolean;
  developerMode: boolean;
}

interface StoredState {
  spaces: Space[];
  skills: WebSkill[];
  routines: RoutineItem[];
  memories: MemoryEntry[];
}

export const DEFAULT_SPACES: Space[] = [
  { id: "research", name: "Research", accent: "#16A095", partition: "persist:luminara-space-research", description: "Deep reading, comparisons, and Remy's sourced notes" },
  { id: "work", name: "Work", accent: "#2E7CF6", partition: "persist:luminara-space-work", description: "Isolated work logins, docs, and Dana's live tables" },
  { id: "personal", name: "Personal", accent: "#7C4DFF", partition: "persist:luminara-space-personal", description: "Everyday browsing with isolated cookies and routines" }
];

const DEFAULT_ROUTINES: RoutineItem[] = [
  {
    id: "rtn_morning_brief", name: "Morning Tech & AI Digest", spaceId: "research", botId: "remy",
    hourOfDay: 8, minuteOfHour: 30, url: "https://news.ycombinator.com",
    instruction: "Summarise the top 5 engineering stories and flag anything relevant to browsers or local AI.",
    enabled: false, lastRunAt: null, lastSummary: "Ready to run on schedule or on demand."
  },
  {
    id: "rtn_pricing_watch", name: "Midday Market Watch", spaceId: "work", botId: "dana",
    hourOfDay: 13, minuteOfHour: 0, url: "https://example.org",
    instruction: "Extract headline numbers and compare against the previous run.",
    enabled: false, lastRunAt: null, lastSummary: "Paused - toggle on to run automatically."
  }
];

const DEFAULT_CONFIG: StoredConfig = {
  resumeSignIns: true, rememberPages: false, drawerOpen: false, railCollapsed: false,
  theme: "system", homeScene: "Drift", searchEngine: "duckduckgo", provider: "ollama",
  model: "", baseUrl: "", ollamaHost: "http://127.0.0.1:11434",
  encryptedApiKeyBase64: "", apiKeyHint: "", onboardingComplete: false,
  firewallAlwaysOn: false, developerMode: false
};

const ENC_V1_PREFIX = "enc:v1:";
const REDACT_SECRET_RE = SECRET_REDACT_RE;

export class LocalStore {
  readonly tabSessions: TabSessions;
  readonly lensHistory: LensHistory;
  readonly files: SpaceFiles;
  private readonly configPath: string;
  private readonly statePath: string;
  private readonly cipher: SecretCipher;
  private config: StoredConfig;
  private state: StoredState;
  private memoryOnlyApiKey = "";
  private sealedMemories = "";
  private memoriesLocked = false;
  private readonly unreadableFiles = new Set<string>();
  private readonly deletingSpaces = new Set<string>();

  constructor(userDataDir: string, cipher: SecretCipher) {
    const hasSpace = (spaceId: string) => !this.state || this.hasSpace(spaceId);
    this.tabSessions = new TabSessions(userDataDir, cipher);
    this.lensHistory = new LensHistory(userDataDir, cipher, hasSpace);
    this.files = new SpaceFiles(userDataDir, cipher, hasSpace);
    fs.mkdirSync(userDataDir, { recursive: true });
    this.configPath = path.join(userDataDir, "luminara-v4-config.json");
    this.statePath = path.join(userDataDir, "luminara-v4-state.json");
    this.cipher = cipher;
    this.config = this.loadJson<StoredConfig>(this.configPath, { ...DEFAULT_CONFIG });
    this.state = this.loadJson<StoredState>(this.statePath, {
      spaces: [...DEFAULT_SPACES],
      skills: [],
      routines: DEFAULT_ROUTINES.map(routine => ({ ...routine })),
      memories: []
    });
    const stored = this.state as StoredState & { sealedMemories?: string };
    this.sealedMemories = stored.sealedMemories ?? "";
    if (this.sealedMemories) {
      this.state.memories = [];
      try {
        if (!this.cipher.isAvailable()) throw new Error("OS encryption unavailable");
        const memories = JSON.parse(this.cipher.decrypt(Buffer.from(this.sealedMemories, "base64")));
        if (!isMemoryList(memories)) throw new Error("Invalid memory data");
        this.state.memories = memories;
      } catch {
        this.memoriesLocked = true;
      }
    } else if (this.unreadableFiles.has(this.statePath)) {
      this.memoriesLocked = true;
    } else if (this.state.memories.length && this.cipher.isAvailable()) {
      try {
        this.saveState(this.state);
      } catch {
        this.memoriesLocked = true;
        this.unreadableFiles.add(this.statePath);
      }
    }
    if (!Array.isArray(this.state.spaces) || this.state.spaces.length === 0) {
      this.state.spaces = [...DEFAULT_SPACES];
    }
    const knownSpaces = new Set(this.state.spaces.map((s) => s.id));
    this.state.memories = this.state.memories.filter((m) => knownSpaces.has(m.spaceId));
    this.state.routines = this.state.routines.filter((r) => knownSpaces.has(r.spaceId));
  }

  public getPublicSettings(): SettingsPublic {
    const hasEncrypted = this.config.encryptedApiKeyBase64.startsWith(ENC_V1_PREFIX);
    return {
      resumeSignIns: this.config.resumeSignIns,
      rememberPages: this.config.rememberPages,
      memoriesLocked: this.memoriesLocked,
      drawerOpen: this.config.drawerOpen,
      railCollapsed: this.config.railCollapsed,
      theme: this.config.theme,
      homeScene: HOME_SCENES.includes(this.config.homeScene) ? this.config.homeScene : "Drift",
      searchEngine: this.config.searchEngine,
      provider: this.config.provider,
      model: this.config.model,
      baseUrl: this.config.baseUrl,
      ollamaHost: this.config.ollamaHost || "http://127.0.0.1:11434",
      hasApiKey: hasEncrypted || this.memoryOnlyApiKey.length > 0,
      apiKeyHint: this.config.apiKeyHint,
      encryptionAvailable: this.cipher.isAvailable(),
      onboardingComplete: this.config.onboardingComplete,
      firewallAlwaysOn: this.config.firewallAlwaysOn,
      developerMode: this.config.developerMode
    };
  }

  public getDecryptedApiKey(): string {
    if (this.memoryOnlyApiKey) return this.memoryOnlyApiKey;
    const raw = this.config.encryptedApiKeyBase64;
    if (!raw || !raw.startsWith(ENC_V1_PREFIX) || !this.cipher.isAvailable()) return "";
    try {
      const buf = Buffer.from(raw.slice(ENC_V1_PREFIX.length), "base64");
      return this.cipher.decrypt(buf);
    } catch {
      return "";
    }
  }

  public updateSettings(patch: SettingsUpdate): SettingsPublic {
    if (patch.clearMemories) {
      if (Object.keys(patch).length !== 1) throw new Error("Clear Space memory separately from saving settings.");
      const cleared = { ...this.state, memories: [], sealedMemories: "" };
      this.writeJsonAtomic(this.statePath, cleared);
      this.state = cleared;
      this.sealedMemories = "";
      this.memoriesLocked = false;
      return this.getPublicSettings();
    }
    const previousConfig = this.config;
    const previousKey = this.memoryOnlyApiKey;
    this.config = { ...previousConfig };
    try {
      this.saveSettings(patch);
    } catch (error) {
      this.config = previousConfig;
      this.memoryOnlyApiKey = previousKey;
      throw error;
    }
    return this.getPublicSettings();
  }

  private saveSettings(patch: SettingsUpdate): void {
    const destinationChanged = (patch.provider !== undefined && patch.provider !== this.config.provider)
      || (patch.baseUrl !== undefined && patch.baseUrl.trim() !== this.config.baseUrl);
    if (typeof patch.resumeSignIns === "boolean") this.config.resumeSignIns = patch.resumeSignIns;
    if (typeof patch.rememberPages === 'boolean') this.config.rememberPages = patch.rememberPages;
    if (typeof patch.drawerOpen === 'boolean') this.config.drawerOpen = patch.drawerOpen;
    if (typeof patch.railCollapsed === 'boolean') this.config.railCollapsed = patch.railCollapsed;
    if (patch.homeScene !== undefined) {
      if (!HOME_SCENES.includes(patch.homeScene)) throw new Error("Unknown background.");
      this.config.homeScene = patch.homeScene;
    }
    if (patch.theme !== undefined) this.config.theme = patch.theme;
    if (patch.searchEngine !== undefined) this.config.searchEngine = patch.searchEngine;
    if (patch.provider !== undefined) this.config.provider = patch.provider;
    if (patch.model !== undefined) this.config.model = patch.model.trim();
    if (patch.baseUrl !== undefined) this.config.baseUrl = patch.baseUrl.trim();
    if (patch.ollamaHost !== undefined) {
      this.config.ollamaHost = patch.ollamaHost.trim() || "http://127.0.0.1:11434";
    }
    if (patch.onboardingComplete !== undefined) this.config.onboardingComplete = patch.onboardingComplete;
    if (patch.firewallAlwaysOn !== undefined) this.config.firewallAlwaysOn = patch.firewallAlwaysOn;
    if (patch.developerMode !== undefined) this.config.developerMode = patch.developerMode;

    if (patch.clearApiKey || (destinationChanged && !patch.apiKey?.trim())) {
      this.memoryOnlyApiKey = "";
      this.config.encryptedApiKeyBase64 = "";
      this.config.apiKeyHint = "";
    } else if (patch.apiKey && patch.apiKey.trim().length > 0) {
      const raw = patch.apiKey.trim();
      const tail = raw.length >= 4 ? raw.slice(-4) : "****";
      this.config.apiKeyHint = `${raw.slice(0, 3)}…${tail}`;
      if (this.cipher.isAvailable()) {
        this.memoryOnlyApiKey = "";
        this.config.encryptedApiKeyBase64 = `${ENC_V1_PREFIX}${this.cipher.encrypt(raw).toString("base64")}`;
      } else {
        // Never write plaintext API keys to disk; keep in process memory for this session only
        this.memoryOnlyApiKey = raw;
        this.config.encryptedApiKeyBase64 = "";
      }
    }
    this.writeJsonAtomic(this.configPath, this.config);
  }

  public getSpaces(): Space[] {
    return this.state.spaces;
  }
  public hasSpace(spaceId: string): boolean {
    return !this.deletingSpaces.has(spaceId) && this.state.spaces.some((s) => s.id === spaceId);
  }
  public markDeletingSpace(spaceId: string): void {
    this.deletingSpaces.add(spaceId);
  }
  public unmarkDeletingSpace(spaceId: string): void {
    this.deletingSpaces.delete(spaceId);
  }

  public createSpace(name: string, accent: string): Space {
    const slug =
      name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") ||
      `space-${crypto.randomUUID().slice(0, 4)}`;
    const id = this.state.spaces.some((s) => s.id === slug)
      ? `${slug}-${crypto.randomUUID().slice(0, 4)}`
      : slug;
    const space: Space = {
      id,
      name: name.trim().slice(0, 28) || "New Space",
      accent: accent || "#199473",
      partition: `persist:luminara-space-${id}`,
      description: "Isolated cookies, local memory, and tabs"
    };
    this.saveState({ ...this.state, spaces: [...this.state.spaces, space] });
    return space;
  }

  public deleteSpace(spaceId: string): Space[] {
    if (this.state.spaces.length <= 1) throw new Error("Keep at least one Space.");
    if (!this.state.spaces.some((s) => s.id === spaceId)) throw new Error("Space not found.");
    this.deletingSpaces.add(spaceId);
    try {
      const spaces = this.state.spaces.filter((s) => s.id !== spaceId);
      const routines = this.state.routines.filter((r) => r.spaceId !== spaceId);
      const memories = this.state.memories.filter((m) => m.spaceId !== spaceId);
      this.saveState({ ...this.state, spaces, routines, memories });
      this.files.purge(spaceId);
      this.lensHistory.purge(spaceId);
      return this.state.spaces;
    } finally {
      this.deletingSpaces.delete(spaceId);
    }
  }

  public getSkills(): WebSkill[] {
    return this.state.skills;
  }

  public addSkill(skill: WebSkill): WebSkill {
    this.saveState({ ...this.state, skills: [skill, ...this.state.skills] });
    return skill;
  }

  public incrementSkillRun(skillId: string): void {
    const found = this.state.skills.find((s) => s.id === skillId);
    if (found) {
      const skills = this.state.skills.map(skill => skill === found ? { ...skill, runCount: skill.runCount + 1 } : skill);
      this.saveState({ ...this.state, skills });
    }
  }

  public deleteSkill(skillId: string): WebSkill[] {
    this.saveState({ ...this.state, skills: this.state.skills.filter(s => s.id !== skillId) });
    return this.state.skills;
  }

  public getRoutines(): RoutineItem[] {
    return this.state.routines;
  }

  public addRoutine(item: Omit<RoutineItem, "id" | "lastRunAt" | "lastSummary">): RoutineItem {
    const routine: RoutineItem = {
      ...item,
      id: `rtn_${crypto.randomUUID().slice(0, 8)}`,
      lastRunAt: null,
      lastSummary: "Scheduled - awaiting first run."
    };
    this.saveState({ ...this.state, routines: [...this.state.routines, routine] });
    return routine;
  }

  public toggleRoutine(id: string): RoutineItem[] {
    const item = this.state.routines.find((r) => r.id === id);
    if (item) {
      const routines = this.state.routines.map(r => r === item ? { ...r, enabled: !r.enabled } : r);
      this.saveState({ ...this.state, routines });
    }
    return this.state.routines;
  }

  public updateRoutineRun(id: string, summary: string, lastKey?:string, reused=false): RoutineItem | null {
    const item = this.state.routines.find((r) => r.id === id);
    if (!item) return null;
    const updated = { ...item, lastKey, reused, lastRunAt: Date.now(), lastSummary: summary.slice(0, 320) };
    this.saveState({ ...this.state, routines: this.state.routines.map(r => r === item ? updated : r) });
    return updated;
  }

  public deleteRoutine(id: string): RoutineItem[] {
    this.saveState({ ...this.state, routines: this.state.routines.filter(r => r.id !== id) });
    return this.state.routines;
  }

  public getMemories(): MemoryEntry[] {
    return this.state.memories;
  }

  public recordMemory(spaceId: string, url: string, title: string, snippet: string): void {
    if (this.memoriesLocked || !this.config.rememberPages || !this.cipher.isAvailable()) return;
    if (!this.hasSpace(spaceId)) return;
    if (!url.startsWith("http://") && !url.startsWith("https://")) return;
    let domain = "";
    try {
      const page = new URL(url);
      url = page.origin + page.pathname;
      domain = page.hostname.replace(/^www\./, "");
    } catch {
      return;
    }
    const safeSnippet = snippet.replace(REDACT_SECRET_RE, "[redacted]").trim().slice(0, 220);
    const existingIdx = this.state.memories.findIndex((m) => m.spaceId === spaceId && m.url === url);
    const entry: MemoryEntry = {
      id: existingIdx >= 0 ? this.state.memories[existingIdx].id : `mem_${crypto.randomUUID().slice(0, 8)}`,
      spaceId,
      url,
      domain,
      title: (title || domain).slice(0, 120),
      snippet: safeSnippet || `Visited ${domain}`,
      savedAt: Date.now()
    };
    const memories = [entry, ...this.state.memories.filter((_, index) => index !== existingIdx)].slice(0, 80);
    this.saveState({ ...this.state, memories });
  }

  private loadJson<T extends object>(filePath: string, fallback: T): T {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid profile data");
      const fields = parsed as Record<string, unknown>;
      for (const [key, expected] of Object.entries(fallback)) {
        if (!Object.hasOwn(fields, key)) continue;
        const value = fields[key];
        if (Array.isArray(expected) ? !Array.isArray(value) : typeof value !== typeof expected) {
          throw new Error("Invalid profile field");
        }
      }
      const merged = { ...fallback, ...fields };
      if (filePath === this.statePath && !isProfileState(merged)) throw new Error("Invalid profile state");
      return merged;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.unreadableFiles.add(filePath);
      return fallback;
    }
  }

  private saveState(data: StoredState): void {
    const canSeal = !this.memoriesLocked && this.cipher.isAvailable();
    const sealed = canSeal
      ? (data.memories.length ? this.cipher.encrypt(JSON.stringify(data.memories)).toString("base64") : "")
      : this.sealedMemories;
    this.writeJsonAtomic(this.statePath, { ...data, memories: sealed ? [] : data.memories, sealedMemories: sealed });
    this.state = data;
    this.sealedMemories = sealed;
  }

  private writeJsonAtomic(filePath: string, data: unknown): void {
    if (this.unreadableFiles.has(filePath)) throw new Error("The local Luminara profile could not be read.");
    const tmpPath = `${filePath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw new Error("Could not write the local Luminara profile.");
    }
  }
}
