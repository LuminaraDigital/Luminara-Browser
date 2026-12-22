import fs from "node:fs";
import path from "node:path";
import type { Continuation } from "./space-continuity";
import type { SecretCipher } from "./store";
import crypto from "node:crypto";
import type { BotProfile, TabRecord } from "../shared/types";
import { isAllowedWebNavigation } from "./web-navigation";

export function makeTabRecord(spaceId: string, url: string, bot: BotProfile | null): TabRecord {
  const id = `tab_${crypto.randomUUID().slice(0, 8)}`;
  let title = "New Tab";
  try {
    title = new URL(url).hostname.replace(/^www\./, "") || "New Tab";
  } catch {
    title = url.slice(0, 32) || "New Tab";
  }
  return {
    id,
    spaceId,
    url,
    title,
    faviconUrl: "",
    loading: true,
    canGoBack: false,
    canGoForward: false,
    hibernated: false,
    botId: bot?.id ?? null,
    botName: bot?.name ?? null,
    botColor: bot?.color ?? null,
    blockedCount: 0,
    webMcpTools: [],
    lastActiveAt: 0
  };
}

export type SavedTab = Pick<TabRecord, "id" | "spaceId" | "url" | "title" | "lastActiveAt" | "botId"> & {
  guardId: string | null;
};

interface TabSession {
  version: 1;
  continuation?: Continuation;
  activeSpaceId: string;
  activeTabId: string | null;
  splitTabId: string | null;
  tabs: SavedTab[];
}

function validTab(t: SavedTab): boolean {
  if (!t || typeof t.id !== "string" || !t.id || typeof t.spaceId !== "string" ||
      typeof t.title !== "string" || typeof t.url !== "string" ||
      !Number.isSafeInteger(t.lastActiveAt) || t.lastActiveAt < 0 ||
      !(t.botId === null || typeof t.botId === "string") ||
      !(t.guardId === null || typeof t.guardId === "string") ||
      !isAllowedWebNavigation(t.url, false)) return false;
  const url = new URL(t.url);
  return !url.username && !url.password;
}

export class TabSessions {
  private readonly file: string;
  private warned = false;
  private previous = "";
  private locked = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(directory: string, private cipher: SecretCipher) {
    this.file = path.join(directory, "open-tabs.bin");
  }

  read(spaces: Set<string>): TabSession | null {
    try {
      if (!fs.existsSync(this.file)) return null;
      if (!this.cipher.isAvailable()) throw new Error("Tab session locked");
      const data: TabSession = JSON.parse(this.cipher.decrypt(fs.readFileSync(this.file)));
      if (data.version !== 1 || !Array.isArray(data.tabs) || !data.tabs.every(validTab) ||
          new Set(data.tabs.map(t => t.id)).size !== data.tabs.length) {
        throw new Error("Invalid tab session");
      }
      data.tabs = data.tabs.filter(t => spaces.has(t.spaceId));
      if (!spaces.has(data.activeSpaceId)) data.activeSpaceId = data.tabs[0]?.spaceId ?? [...spaces][0];
      const inSpace = (id: string | null) => data.tabs.some(t => t.id === id && t.spaceId === data.activeSpaceId);
      if (!inSpace(data.activeTabId)) data.activeTabId = null;
      if (!data.activeTabId || data.activeTabId === data.splitTabId || !inSpace(data.splitTabId)) data.splitTabId = null;
      // Consume before any page loads. A later crash must not undo a sign-out.
      if (data.continuation) this.save({ ...data, continuation: undefined });
      return data;
    } catch (error) {
      // Never replace a session we couldn't decrypt or understand with an empty one.
      this.locked = true;
      throw error;
    }
  }

  private scheduleTimer(save: () => void): void {
    if (this.timer || this.locked) return;
    this.timer = setTimeout(save, 350);
  }

  checkpoint(read: () => Omit<TabSession, "version">, notify: (message: string) => void, closing = false): void {
    const flush = () => {
      try {
        this.save({ version: 1, ...read() });
        this.warned = false;
      } catch {
        if (!this.warned) notify("Could not save open tabs. Check profile storage before closing.");
        this.warned = true;
      }
    };
    if (closing) flush();
    else this.scheduleTimer(flush);
  }

  private save(session: TabSession): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.locked) return;
    session.tabs = session.tabs.filter(validTab);
    const json = JSON.stringify(session);
    if (json === this.previous) return;
    if (!session.tabs.length) {
      fs.rmSync(this.file, { force: true });
    } else {
      if (!this.cipher.isAvailable()) throw new Error("Tab session locked");
      const temp = this.file + ".tmp";
      try {
        fs.writeFileSync(temp, this.cipher.encrypt(json), { mode: 0o600, flush: true });
        fs.renameSync(temp, this.file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
    this.previous = session.continuation ? "" : json;
  }
}
