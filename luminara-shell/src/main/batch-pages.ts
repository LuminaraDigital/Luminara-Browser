import { randomUUID } from "node:crypto";
import { session, WebContentsView } from "electron";

interface SourceRead {
  url: string;
  view: WebContentsView;
  started: boolean;
  status: number;
  retryAfter: string;
}

/** Fetch only the requested public document. Page scripts and subresources cannot issue requests. */
export class BatchPages {
  private readonly isolated = session.fromPartition("batch-" + randomUUID(), {cache:false});
  private readonly reads = new Map<string, SourceRead>();
  private readonly byView = new Map<number, SourceRead>();

  constructor(private readonly origin: string) {
    this.isolated.setPermissionCheckHandler(() => false);
    this.isolated.setPermissionRequestHandler((_wc, _permission, done) => done(false));
    this.isolated.on("will-download", event => event.preventDefault());
    this.isolated.webRequest.onBeforeRequest((d, done) => {
      const read = this.byView.get(d.webContentsId ?? -1);
      if (!read || read.started || d.method !== "GET" || d.resourceType !== "mainFrame" || d.url !== read.url) {
        done({cancel:true});
        return;
      }
      read.started = true;
      done({});
    });
    this.isolated.webRequest.onBeforeSendHeaders((d, done) => {
      const headers = {...d.requestHeaders};
      for (const name of Object.keys(headers)) {
        if (/^(cookie|authorization|proxy-authorization|referer)$/i.test(name)) delete headers[name];
      }
      done({requestHeaders:headers});
    });
    this.isolated.webRequest.onHeadersReceived((d, done) => {
      const read = this.byView.get(d.webContentsId ?? -1);
      if (!read || d.resourceType !== "mainFrame") { done({cancel:true}); return; }
      read.status = d.statusCode;
      const headers = {...d.responseHeaders};
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === "retry-after") read.retryAfter = String(headers[name][0] ?? "").slice(0, 128);
        if (/^(set-cookie2?|www-authenticate|proxy-authenticate)$/i.test(name)) delete headers[name];
      }
      headers["Content-Security-Policy"] = ["default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; sandbox"];
      done({cancel:d.statusCode < 200 || d.statusCode >= 300, responseHeaders:headers});
    });
  }

  async read(id: string, source: string, script: string): Promise<Record<string, unknown>> {
    const url = new URL(source);
    if (url.origin !== this.origin || url.username || url.password || url.hash ||
        this.reads.size >= 8 || this.reads.has(id)) throw new Error("Source outside grant or reader busy");
    const view = new WebContentsView({webPreferences:{session:this.isolated, sandbox:true, contextIsolation:true,
      nodeIntegration:false, webSecurity:true, devTools:false, disableDialogs:true}});
    const wc = view.webContents;
    const viewId = wc.id;
    const read: SourceRead = {url:url.href, view, status:0, started:false, retryAfter:""};
    this.reads.set(id, read);
    this.byView.set(viewId, read);
    wc.setWindowOpenHandler(() => ({action:"deny"}));
    wc.on("will-navigate", event => event.preventDefault());
    wc.on("will-redirect", event => event.preventDefault());
    const timeout = setTimeout(() => this.cancel(id), 10000);
    try {
      await wc.loadURL(url.href);
      if (wc.isDestroyed() || wc.getURL() !== url.href || read.status < 200 || read.status >= 300) {
        throw new Error("Source document unavailable");
      }
      if (await wc.executeJavaScriptInIsolatedWorld(1002, [{code:`!!document.querySelector(
          'script:not([type="application/ld+json"]):not([type="application/json"]), iframe, object, embed, meta[http-equiv="refresh" i]'
        ) || !document.querySelector('table th')`}])) {
        return {url:url.href, http_status:read.status, handoff:true};
      }
      const data = await wc.executeJavaScriptInIsolatedWorld(1002, [{code:script}]);
      return {url:url.href, http_status:read.status, rows:data.rows, capture_issues:data.capture_issues};
    } catch {
      return {url:url.href, http_status:read.status, retry_after:read.retryAfter, failed:true};
    } finally {
      clearTimeout(timeout);
      this.cancel(id);
      this.byView.delete(viewId);
      this.reads.delete(id);
    }
  }

  cancel(id: string): void {
    const wc = this.reads.get(id)?.view.webContents;
    if (wc && !wc.isDestroyed()) wc.close({waitForBeforeUnload:false});
  }

  close(): void {
    for (const id of this.reads.keys()) this.cancel(id);
    this.isolated.webRequest.onBeforeRequest((_request, done) => done({cancel:true}));
    this.isolated.webRequest.onBeforeSendHeaders(null);
    this.isolated.webRequest.onHeadersReceived(null);
    void this.isolated.closeAllConnections().catch(() => {});
  }
}
