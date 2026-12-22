import { app, dialog, Menu, safeStorage, type MenuItemConstructorOptions, type WebContents } from "electron";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface Login { username: string; password: string }

function valid(value: Login): boolean {
  return typeof value?.username === "string" && value.username.trim().length > 0 &&
    value.username.length <= 512 && typeof value.password === "string" &&
    value.password.length > 0 && value.password.length <= 4096;
}

function accountLabel(username: string) {
  return username.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "�");
}

function originOf(address: string): string {
  try {
    const url = new URL(address);
    if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
  } catch { /* No login actions for invalid addresses. */ }
  return "";
}

function entry(space: string, origin: string) {
  const dir = path.join(app.getPath("userData"), "saved-logins");
  const key = createHash("sha256").update(JSON.stringify([space, origin])).digest("hex");
  const file = path.join(dir, key + ".bin");
  async function requireEncryption() {
    if (!await safeStorage.isAsyncEncryptionAvailable() || (process.platform === "linux" &&
      ["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend()))) {
      throw new Error("Encryption unavailable");
    }
  }
  return {
    exists: () => fs.existsSync(file),
    forget: () => fs.unlinkSync(file),
    snapshot: () => fs.existsSync(file) ? fs.readFileSync(file).toString("base64") : "",
    async read(snapshot: string): Promise<Login[]> {
      await requireEncryption();
      const data = JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(snapshot, "base64"))).result);
      const accounts = data.version === 1 ? [{username: data.username, password: data.password}]
        : data.version === 2 ? data.accounts : null;
      if (data.space !== space || data.origin !== origin || !Array.isArray(accounts) ||
          !accounts.length || !accounts.every(valid)) {
        throw new Error("Invalid login");
      }
      return accounts;
    },
    async encrypt(accounts: Login[]) {
      await requireEncryption();
      return safeStorage.encryptStringAsync(JSON.stringify({ version: 2, space, origin, accounts }));
    },
    save(bytes: Buffer) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = path.join(dir, randomUUID());
      try {
        fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
  };
}

export function attachLogins(wc: WebContents, space: string, blocked: () => boolean, toast: (s: string) => void) {
  const failure = () => toast("Could not access this login. Check your OS key store and profile storage.");
  const current = () => wc.isDestroyed() ? "" : originOf(wc.getURL());
  const pending = new Set<string>();
  wc.ipc.on("login:offer", async (event, origin: string, login: Login) => {
    if (!origin || origin !== current() || event.senderFrame !== wc.mainFrame ||
        blocked() || !wc.isFocused() || !valid(login) || pending.size) return;
    pending.add(origin);
    try {
      const item = entry(space, origin);
      const snapshot = item.snapshot();
      const accounts = snapshot ? await item.read(snapshot) : [];
      const prior = accounts.find(account => account.username === login.username);
      if (prior?.password === login.password) return;
      const action = prior ? "Update" : "Save";
      const { response } = await dialog.showMessageBox({
        message: action + " login for " + origin + "?",
        detail: accountLabel(login.username) + "\n\nEncrypted on this device in this Space. " +
          "Click the username or password field next time to choose an account.",
        buttons: ["Cancel", action], defaultId: 0, cancelId: 0, noLink: true
      });
      if (response !== 1 || wc.isDestroyed() || blocked()) return;
      if (prior) prior.password = login.password;
      else accounts.push({username: login.username, password: login.password});
      const bytes = await item.encrypt(accounts);
      if (wc.isDestroyed() || blocked()) return;
      if (snapshot !== item.snapshot()) {
        toast("Saved login changed in another tab. Try again.");
        return;
      }
      item.save(bytes);
      toast("Login saved for " + origin);
    } catch { failure(); }
    finally { pending.clear(); }
  });

  wc.ipc.on("login:result", (event, ok: boolean) => {
    if (event.senderFrame === wc.mainFrame) toast(ok ? "Login filled. Review before signing in." :
      "Use a sign-in form with one username and one password on this site.");
  });

  let generation = 0;
  wc.on("did-start-navigation", () => { generation++; });
  async function choose(mode: "fill" | "forget", request?: string) {
    const origin = current();
    if (!origin || blocked()) return;
    const frame = wc.mainFrame;
    const id = ++generation;
    const ready = () => id === generation && current() === origin && wc.mainFrame === frame &&
      !blocked() && !wc.isLoadingMainFrame();
    try {
      const item = entry(space, origin);
      const snapshot = item.snapshot();
      if (!snapshot) return;
      const accounts = await item.read(snapshot);
      if (!ready() || (request && !wc.isFocused())) return;
      async function pick(account: Login) {
        try {
          if (!ready()) return;
          if (item.snapshot() !== snapshot) return toast("Saved logins changed. Choose again.");
          if (mode === "fill") {
            frame.send("login:fill", origin, account, request);
            return;
          }
          const { response } = await dialog.showMessageBox({
            message: "Forget this login for " + origin + " in this Space?",
            detail: accountLabel(account.username),
            buttons: ["Cancel", "Forget"], defaultId: 0, cancelId: 0
          });
          if (response !== 1) return;
          const remaining = accounts.filter(other => other !== account);
          const bytes = remaining.length ? await item.encrypt(remaining) : null;
          if (!ready()) return;
          if (item.snapshot() !== snapshot) return toast("Saved logins changed. Choose again.");
          if (bytes) item.save(bytes);
          else item.forget();
          toast("Saved login removed.");
        } catch { failure(); }
      }
      if (!request && accounts.length === 1) return pick(accounts[0]);
      Menu.buildFromTemplate([
        { label: (mode === "fill" ? "Fill login for " : "Forget login for ") + origin, enabled: false },
        { type: "separator" },
        ...accounts.map(account => ({
          label: accountLabel(account.username).replaceAll("&", "&&"),
          click: () => pick(account)
        }))
      ]).popup();
    } catch { failure(); }
  }

  wc.ipc.on("login:choose", (event, origin: string, request: string) => {
    if (event.senderFrame === wc.mainFrame && origin === current() && wc.isFocused() && request) {
      void choose("fill", request);
    }
  });

  return (passwordField: boolean): MenuItemConstructorOptions[] => {
    const origin = current();
    if (!origin || blocked()) return [];
    const item = entry(space, origin);
    const items: MenuItemConstructorOptions[] = [];
    const frame = wc.mainFrame;
    const ready = () => current() === origin && wc.mainFrame === frame && !blocked() && !wc.isLoadingMainFrame();
    if (passwordField) {
      items.push({
        label: "Fill saved login for " + origin, enabled: item.exists(),
        click: () => { if (ready()) return choose("fill"); }
      }, {
        label: "Save login for " + origin + "…",
        click: () => { if (ready()) frame.send("login:save", origin); }
      });
    }
    if (item.exists()) items.push({
      label: "Forget saved login…",
      click: () => { if (ready()) return choose("forget"); }
    });
    return items;
  };
}

export async function purgeSpaceLogins(userDataDir: string, space: string): Promise<void> {
  const dir = path.join(userDataDir, "saved-logins");
  if (!fs.existsSync(dir)) return;
  const canDecrypt = await safeStorage.isAsyncEncryptionAvailable() &&
    (process.platform !== "linux" || !["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend()));
  if (!canDecrypt) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".bin")) continue;
    const file = path.join(dir, name);
    try {
      const data = JSON.parse((await safeStorage.decryptStringAsync(fs.readFileSync(file))).result);
      if (data?.space === space) fs.rmSync(file, { force: true });
    } catch { /* Leave unrelated or unreadable files intact. */ }
  }
}
