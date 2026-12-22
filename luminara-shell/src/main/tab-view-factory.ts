import path from "node:path";
import { BrowserWindow, WebContentsView, type BaseWindow } from "electron";
import type { TabRecord } from "../shared/types";
import { attachWindowShortcuts, type ShortcutHost } from "./window-shortcuts";
import { attachTabContextMenu } from "./tab-context-menu";
import { attachLogins } from "./logins";
import type { SharedTab } from "./shared-tab";

import { isAllowedWebNavigation } from "./web-navigation";

export interface TabViewFactoryOpts {
  parent: BaseWindow;
  canOpenPopup: () => boolean;
  trackPopup: (child: BrowserWindow) => void;
  record: TabRecord;
  partition: string;
  webPreloadPath: string;
  shortcutHost: ShortcutHost;
  allowDataHtml: boolean;
  isReplayGuarded: () => boolean;
  isTabInspected?: () => boolean;
  isRecordingTab: (tabId: string) => boolean;
  onOpenNewTab: (spaceId: string, url: string, background: boolean) => void;
  onRecordedNavStep: (tabId: string, url: string) => void;
  onCaptureMemory: (tabId: string) => void;
  onChanged: () => void;
  onToast: (message: string) => void;
  onInspectRea?: (tabId: string) => void;
  sharing: SharedTab;
}

export function createManagedWebView(opts: TabViewFactoryOpts): WebContentsView {
  const { record } = opts;
  const view = new WebContentsView({
    webPreferences: {
      partition: opts.partition,
      preload: path.resolve(opts.webPreloadPath),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });

  const wc = view.webContents;
  attachWindowShortcuts(wc, opts.shortcutHost, false);
  attachTabContextMenu(wc, {
    loginItems: attachLogins(wc, record.spaceId, () => opts.isReplayGuarded() ||
      opts.isRecordingTab(record.id) || opts.sharing.target === record.id || Boolean(opts.isTabInspected?.()), opts.onToast),
    spaceId: record.spaceId,
    onShare: allowBatch => opts.sharing.copyConnection(record.id, wc, opts.onToast, allowBatch),
    onInspectRea: opts.onInspectRea ? () => opts.onInspectRea!(record.id) : undefined,
    onOpenLinkNewTab: opts.onOpenNewTab
  });

  wc.setWindowOpenHandler(({ url, disposition, frameName, postBody }) => {
    if (opts.isReplayGuarded() || !isAllowedWebNavigation(url, false)) return { action: "deny" };
    // Reopening just the URL loses window.opener, form data and the handle
    // used by apps that navigate a blank sign-in window asynchronously.
    const popup = disposition === "new-window" || url === "about:blank" ||
      Boolean(postBody || (frameName && frameName.toLowerCase() !== "_blank"));
    if (popup && disposition !== "background-tab") {
      if (!opts.canOpenPopup() || opts.sharing.target === record.id ||
          opts.isTabInspected?.() || opts.isRecordingTab(record.id)) return { action: "deny" };
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          webPreferences: { session: wc.session, sandbox: true, contextIsolation: true,
            nodeIntegration: false, webSecurity: true, allowRunningInsecureContent: false }
        },
        createWindow(options) {
          const win = new BrowserWindow({
            ...options, parent: opts.parent, show: false, frame: true, fullscreenable: false,
            width: 560, height: 720, center: true, title: "Luminara"
          });
          win.removeMenu();
          const child = win.webContents;
          opts.trackPopup(win);
          child.setWindowOpenHandler(() => ({ action: "deny" }));
          win.on("page-title-updated", event => event.preventDefault());
          child.on("will-navigate", (event, next) => {
            if (!isAllowedWebNavigation(next, false)) event.preventDefault();
          });
          child.on("will-redirect", (event, next) => {
            if (!isAllowedWebNavigation(next, false)) event.preventDefault();
          });
          child.on("did-navigate", (_, next) => win.setTitle(new URL(next).origin + " | Luminara"));
          child.on("did-fail-load", (_, code, _desc, _url, main) => {
            if (main && code !== -3) opts.onToast("Could not load the pop-up. Close it and try again.");
          });
          win.show();
          return child;
        }
      };
    }
    opts.onOpenNewTab(record.spaceId, url, disposition === "background-tab");
    return { action: "deny" };
  });

  wc.on("will-navigate", (ev, url) => {
    if (!isAllowedWebNavigation(url, opts.allowDataHtml)) ev.preventDefault();
  });

  wc.on("did-start-loading", () => {
    record.loading = true;
    opts.onChanged();
  });

  wc.on("did-finish-load", () => {
    if (opts.isRecordingTab(record.id) && !wc.isDestroyed()) {
      wc.send("luminara:teach-toggle", true);
    }
  });

  wc.on("did-stop-loading", () => {
    record.loading = false;
    record.canGoBack = wc.navigationHistory.canGoBack();
    record.canGoForward = wc.navigationHistory.canGoForward();
    opts.onChanged();
    opts.onCaptureMemory(record.id);
  });

  wc.on("did-fail-load", (_ev, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    record.loading = false;
    opts.onChanged();
    opts.onToast(`Could not load ${url || record.url}: ${desc}`);
  });

  wc.on("render-process-gone", (_ev, details) => {
    record.loading = false;
    opts.onChanged();
    opts.onToast(`Tab renderer stopped (${details.reason}). Click Reload to recover.`);
  });

  wc.on("page-title-updated", (_ev, title) => {
    record.title = title || record.title;
    opts.onChanged();
  });

  wc.on("page-favicon-updated", (_ev, favicons) => {
    if (favicons.length > 0) {
      record.faviconUrl = favicons[0];
      opts.onChanged();
    }
  });

  wc.on("did-navigate", (_ev, url) => {
    record.url = url;
    record.canGoBack = wc.navigationHistory.canGoBack();
    record.canGoForward = wc.navigationHistory.canGoForward();
    if (opts.isRecordingTab(record.id)) opts.onRecordedNavStep(record.id, url);
    opts.onChanged();
  });

  wc.on("did-navigate-in-page", (_ev, url, isMainFrame) => {
    if (!isMainFrame) return;
    record.url = url;
    record.canGoBack = wc.navigationHistory.canGoBack();
    record.canGoForward = wc.navigationHistory.canGoForward();
    opts.onChanged();
  });

  return view;
}
