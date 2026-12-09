import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { app, clipboard, type WebContents } from "electron";
import type { CoPresenceState } from "../shared/types";
import { BatchPages } from "./batch-pages";

export interface ShareConnection { base_url: string; token: string; target_id: string }

export function spawnForge(args: string[]) {
  return spawn(process.platform === "win32" ? "py.exe" : "python3",
    [...(process.platform === "win32" ? ["-3"] : []), "-u", "-X", "utf8", ...args], {
      cwd: path.resolve(app.getAppPath(), "../chromium-forge"),
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
    });
}

// Read the rendered document in an isolated world. Form values and editable
// text are outside this read-only surface. Cap work and the response size.
const capture = `(() => {
  const visible = el => el && !el.closest("script,style,form,input,textarea,select,[contenteditable]:not([contenteditable=false]),[hidden],[aria-hidden=true]") &&
    el.checkVisibility({visibilityProperty:true, opacityProperty:true});
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const words = [];
  let remaining = 4096;
  for (let i = 0, n; i < 20000 && remaining > 0 && (n = walker.nextNode()); i++) {
    if (!visible(n.parentElement)) continue;
    const v = n.textContent.trim().slice(0, remaining);
    if (v) { words.push(v); remaining -= v.length + 1; }
  }
  const issues = new Set();
  function cellText(cell) {
    if (!visible(cell)) return "";
    const reader = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    let value = "";
    let n = reader.nextNode();
    for (let i = 0; n && i < 100; i++, n = reader.nextNode()) {
      if (!visible(n.parentElement)) continue;
      const capacity = 128 - value.length;
      if (n.length > capacity) issues.add("cell_text_limit");
      value += n.substringData(0, capacity);
    }
    if (n) issues.add("cell_node_limit");
    return value.trim();
  }
  const rows = [];
  const tables = document.getElementsByTagName("table");
  if (tables.length > 8) issues.add("table_limit");
  for (let i = 0; i < Math.min(tables.length, 8); i++) {
    const table = tables[i], header = table.rows[0];
    if (!header || !visible(table)) continue;
    if (!header.querySelector("th") || header.cells.length > 12 ||
        Array.from(header.cells).some(c => c.rowSpan !== 1 || c.colSpan !== 1)) {
      issues.add("unsupported_header");
      continue;
    }
    const keys = Array.from(header.cells, cellText);
    if (keys.some(k => !k) || new Set(keys).size !== keys.length) { issues.add("unsupported_header"); continue; }
    if (table.rows.length > 100) issues.add("row_scan_limit");
    for (let j = 1; j < Math.min(100, table.rows.length); j++) {
      const r = table.rows[j];
      if (!visible(r)) continue;
      if (rows.length >= 32) { issues.add("row_limit"); break; }
      if (r.cells.length !== keys.length || Array.from(r.cells).some(c => c.rowSpan !== 1 || c.colSpan !== 1)) {
        issues.add("nonrectangular_row");
        continue;
      }
      rows.push(Object.fromEntries(keys.map((k,c) => [k,cellText(r.cells[c])])));
    }
  }
  return {title:document.title.slice(0,256),text:words.join(" "),rows,capture_issues:[...issues]};
})()`;

export class SharedTab {
  private release: (() => void) | null = null;
  target: string | null = null;
  private batchOrigin: string | null = null;

  constructor(private changed: () => void) {}

  presence(fallback: CoPresenceState): CoPresenceState {
    return this.target ? { ...fallback, active: true, canTakeWheel: true, tabId: this.target,
      botName: "External agent", activity: this.batchOrigin ? "Batch reads on " + this.batchOrigin : "Read-only tab sharing" } : fallback;
  }

  revoke(): void { this.release?.(); }

  copyConnection(id: string, wc: WebContents, notify: (message: string) => void, allowBatch = false): void {
    void this.share(id, wc, allowBatch).then(connection => {
      clipboard.writeText(JSON.stringify(connection));
      notify("Read-only agent connection copied. Take wheel to stop sharing.");
    }).catch(() => notify("Could not share this tab. Verify that Python 3 and Forge are available."));
  }

  async share(tabId: string, wc: WebContents, allowBatch = false): Promise<ShareConnection> {
    this.revoke();
    const page = new URL(wc.getURL());
    if (!["http:", "https:"].includes(page.protocol) || page.username || page.password || wc.isLoadingMainFrame()) {
      throw new Error("Open a loaded web page to share it.");
    }
    const initialUrl = page.href;
    const pages = allowBatch ? new BatchPages(page.origin) : null;
    const publicUrl = page.origin + page.pathname;
    const documentId = randomUUID();
    const child = spawnForge(["-m", "forge", "shell-bridge", "--recipe-dir", path.join(app.getPath("userData"), "playbooks")]);
    const grantId = randomUUID();
    let grantResolve!: (info: ShareConnection) => void;
    let grantReject!: (error: Error) => void;
    const connected = new Promise<ShareConnection>((resolve, reject) => {
      grantResolve = resolve; grantReject = reject;
    });
    let active = true, reading = false;
    const grantedAt = Date.now();
    const current = () => active && !wc.isDestroyed() && wc.getURL() === initialUrl &&
      !wc.isLoadingMainFrame() && Date.now() - grantedAt < 3600000;
    const expire = setTimeout(() => stop(), 3600000);
    const startup = setTimeout(() => stop(), 10000);
    const onNavigation = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (details.isMainFrame) stop();
    };
    const stop = () => {
      if (!active) return;
      active = false;
      clearTimeout(startup); clearTimeout(expire);
      wc.removeListener("did-start-navigation", onNavigation);
      wc.removeListener("destroyed", stop);
      wc.removeListener("render-process-gone", stop);
      pages?.close();
      this.target = null; this.release = null; this.batchOrigin = null;
      if (pages) {
        child.stdin.end(JSON.stringify({id:randomUUID(), operation:"revoke", target_id:tabId}) + "\n");
        const kill = setTimeout(() => child.kill(), 3000);
        child.once("exit", () => clearTimeout(kill));
        kill.unref();
      } else {
        child.stdin.destroy();
        child.kill();
      }
      grantReject(new Error("Sharing stopped or the Python sidecar could not start."));
      this.changed();
    };
    this.target = tabId;
    this.batchOrigin = allowBatch ? page.origin : null;
    this.release = stop;
    wc.on("did-start-navigation", onNavigation);
    wc.once("destroyed", stop);
    wc.once("render-process-gone", stop);
    child.on("error", stop);
    child.once("exit", stop);
    child.stdin.on("error", stop);
    child.stderr.resume();
    const send = (value: Record<string, unknown>) => {
      if (active) child.stdin.write(JSON.stringify(value) + "\n");
    };
    const receive = async (line: string) => {
      const msg = JSON.parse(line);
      if (!current()) return stop();
      if (msg.id === grantId) {
        if (!msg.ok || typeof msg.token !== "string" || !msg.token ||
            !/^http:\/\/127\.0\.0\.1:\d+$/.test(msg.base_url)) return stop();
        clearTimeout(startup);
        grantResolve({base_url: msg.base_url, token: msg.token, target_id: tabId});
        this.changed();
        return;
      }
      if (typeof msg.id !== "string" || msg.id.length > 100) return stop();
      if (msg.target_id !== tabId || msg.document_id !== documentId) {
        send({id:msg.id, ok:false, error:"Read unavailable"}); return;
      }
      if (pages && msg.operation === "cancel_source") { pages.cancel(msg.id); return; }
      if (pages && msg.operation === "read_source" && typeof msg.url === "string") {
        try {
          const data = await pages.read(msg.id, msg.url, capture);
          if (!current()) return stop();
          send({id:msg.id, ok:true, data:{...data, document_id:documentId}});
        } catch {
          send({id:msg.id, ok:false, error:"Source unavailable"});
        }
        return;
      }
      if (!["observe","extract"].includes(msg.operation) || reading) {
        send({id:msg.id, ok:false, error:"Read unavailable"}); return;
      }
      reading = true;
      try {
        const data = await wc.executeJavaScriptInIsolatedWorld(1002, [{code:capture}]);
        if (!current()) return stop();
        send({id:msg.id, ok:true, data:{...data, url:publicUrl, document_id:documentId}});
      } catch {
        send({id:msg.id, ok:false, error:"Document unavailable"});
      } finally { reading = false; }
    };
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 65536) return stop();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) void receive(line).catch(stop);
    });
    send({id:grantId, operation:"grant", target_id:tabId, document_id:documentId, title:wc.getTitle().slice(0,256),
      url:publicUrl, allow_batch:allowBatch});
    return connected;
  }
}
