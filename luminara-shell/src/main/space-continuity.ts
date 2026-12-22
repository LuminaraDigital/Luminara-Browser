import { safeStorage, session, type BaseWindow, type Cookie } from "electron";
import type { SavedTab } from "./tab-sessions";

// Main-process only. A continuation belongs to an open tab, never to a URL
// supplied by a renderer at restore time. Chromium owns all persistent cookies.
export interface Continuation {
  savedAt: number;
  entries: { spaceId: string; origin: string; cookie: Cookie }[];
}

const maxAge = 7 * 24 * 60 * 60 * 1000;

function sites(tabs: SavedTab[]) {
  const result = new Map<string, Set<string>>();
  for (const tab of tabs) {
    if (!URL.canParse(tab.url)) continue;
    const url = new URL(tab.url);
    if (url.protocol !== "https:" || url.username || url.password) continue;
    if (!result.has(tab.spaceId)) result.set(tab.spaceId, new Set());
    result.get(tab.spaceId)!.add(url.origin);
  }
  return result;
}

function eligible(c: Cookie, origin: string) {
  return c.hostOnly && c.domain === new URL(origin).hostname && c.path === "/" &&
    c.session && c.expirationDate === undefined && c.secure && c.httpOnly &&
    !("partitionKey" in c) && !("partitioned" in c);
}

function storageAvailable() {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
}

function spaceSession(id: string) {
  return session.fromPartition("persist:luminara-space-" + id);
}

async function prepare(tabs: SavedTab[], enabled: boolean): Promise<Continuation> {
  const entries: Continuation["entries"] = [];
  const open = sites(tabs);
  await Promise.all([...new Set(tabs.map(t => t.spaceId))].map(async spaceId => {
    const ses = spaceSession(spaceId);
    ses.flushStorageData();
    await ses.cookies.flushStore();
    if (!enabled || !open.has(spaceId) || !storageAvailable()) return;
    for (const origin of open.get(spaceId) ?? []) {
      const scoped = await ses.cookies.get({ url: origin + "/", session: true, secure: true, httpOnly: true });
      for (const cookie of scoped) {
        if (eligible(cookie, origin)) entries.push({ spaceId, origin, cookie });
      }
    }
  }));
  return { savedAt: Date.now(), entries };
}

export async function resume(tabs: SavedTab[], saved: Continuation): Promise<void> {
  const age = Date.now() - saved.savedAt;
  if (!storageAvailable() || !Number.isFinite(age) || age < 0 || age > maxAge) return;
  const open = sites(tabs);
  let failed = false;
  for (const { spaceId, origin, cookie } of saved.entries) {
    if (!open.get(spaceId)?.has(origin) || !eligible(cookie, origin)) continue;
    try {
      const jar = spaceSession(spaceId).cookies;
      const url = origin + "/";
      const existing = await jar.get({ url, name: cookie.name });
      if (existing.some(c => c.domain === cookie.domain && c.path === cookie.path)) continue;
      // Omit domain and expiry to retain host-only and session-only semantics.
      await jar.set({ url, name: cookie.name, value: cookie.value, path: "/",
        secure: true, httpOnly: true, sameSite: cookie.sameSite });
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error("Some sign-ins could not be resumed");
}

export function onSessionClose(win: BaseWindow, tabs: () => SavedTab[], enabled: () => boolean,
  warn: (message: string) => void) {
  let closing = false;
  let ready = false;
  let saved: Continuation | undefined;
  win.on("close", event => {
    if (ready) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    const timer = setTimeout(() => finish(), 3000);
    function finish(result?: Continuation) {
      if (ready || win.isDestroyed()) return;
      ready = true;
      clearTimeout(timer);
      if (!result) warn("Some site sessions could not be saved. You may need to sign in again.");
      if (result?.entries.length && enabled()) saved = result;
      win.close();
    }
    void prepare(tabs(), enabled()).then(finish, () => finish());
  });
  return () => saved;
}
