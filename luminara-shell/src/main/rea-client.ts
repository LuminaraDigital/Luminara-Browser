import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ReaJsonSchema, ReaToolAnnotation, ReaToolDef } from "../shared/rea";
import { discoverReaBinary, REA_INSTALL_HINT, redactSecret, resolveNodeRuntime } from "./rea-discovery";
import { sanitizeProviderEnv } from "./rea-target";
export { discoverReaBinary, REA_INSTALL_HINT, redactSecret, resolveNodeRuntime };
export type { ReaDiscoveryOptions, ReaDiscoveryResult } from "./rea-discovery";

const MAX_LINE_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_CHARS = 4096;
const INIT_TIMEOUT_MS = 20_000;
const LIST_TIMEOUT_MS = 45_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const MCP_PROTOCOL_VERSION = "2025-03-26";

export interface ReaMcpToolCallResult {
  isError: boolean;
  untrusted: boolean;
  content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
}

export interface ReaMcpClientOptions {
  entryPath: string;
  nodeCommand?: { command: string; env?: NodeJS.ProcessEnv };
  extraEnv?: Record<string, string | undefined>;
  cwd?: string;
  onExit?: (detail: string) => void;
  spawnFn?: typeof spawn;
  killTreeFn?: (pid: number) => void;
  initTimeoutMs?: number;
  listTimeoutMs?: number;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTool(raw: unknown): ReaToolDef | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name) return null;
  const inputSchema = isRecord(raw.inputSchema) ? (raw.inputSchema as ReaJsonSchema) : { type: "object" };
  const annotations = isRecord(raw.annotations) ? (raw.annotations as ReaToolAnnotation) : undefined;
  return {
    name: raw.name,
    title: typeof raw.title === "string" ? raw.title : undefined,
    description: typeof raw.description === "string" ? raw.description : undefined,
    inputSchema,
    annotations
  };
}

/** Stdio JSON-RPC 2.0 MCP client for a single local REA server process. */
export class ReaMcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private stderrTail = "";
  private stopped = false;
  public tools: ReaToolDef[] = [];
  public serverName: string | null = null;
  public serverVersion: string | null = null;

  constructor(private readonly opts: ReaMcpClientOptions) {}

  get connected(): boolean {
    return Boolean(this.child && !this.stopped && this.child.exitCode === null && !this.child.killed);
  }

  async start(): Promise<{ tools: ReaToolDef[]; serverName: string | null; serverVersion: string | null }> {
    if (this.connected) {
      return { tools: this.tools, serverName: this.serverName, serverVersion: this.serverVersion };
    }
    this.stopped = false;
    this.stderrTail = "";
    const isScript = /\.(m?js|cjs)$/i.test(this.opts.entryPath);
    const runtime = this.opts.nodeCommand ?? (() => {
      const resolved = resolveNodeRuntime();
      if (!resolved.supported || !resolved.command) {
        throw new Error(resolved.error ?? "No supported Node.js runtime found.");
      }
      return { command: resolved.command, env: resolved.env };
    })();
    const command = isScript ? runtime.command : this.opts.entryPath;
    const args = isScript ? [this.opts.entryPath, "mcp"] : ["mcp"];
    const providerEnv = sanitizeProviderEnv(this.opts.extraEnv);
    const env = { ...(runtime.env ?? process.env), ...providerEnv };
    const spawner = this.opts.spawnFn ?? spawn;

    const child = spawner(command, args, {
      cwd: this.opts.cwd ?? path.dirname(this.opts.entryPath),
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"]
    }) as ChildProcessWithoutNullStreams;
    this.child = child;

    const decoder = new StringDecoder("utf8");
    let lineBuf = "";
    let scanOffset = 0;

    child.stdout.on("data", (chunk: Buffer) => {
      const piece = decoder.write(chunk);
      if (!piece) return;
      lineBuf += piece;
      let nl = lineBuf.indexOf("\n", scanOffset);
      while (nl !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        scanOffset = 0;
        if (line) this.handleLine(line);
        nl = lineBuf.indexOf("\n", 0);
      }
      scanOffset = lineBuf.length;
      if (lineBuf.length > MAX_LINE_BYTES) {
        this.failAll(new Error("REA response exceeded 64 MiB frame limit."));
        this.stop();
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS);
    });

    child.stdin.on("error", () => {
      // Handled via child exit/error.
    });

    child.once("error", (err) => {
      const msg = `Could not start REA: ${err.message}`;
      this.failAll(new Error(msg));
      this.child = null;
      if (!this.stopped) {
        this.stopped = true;
        this.opts.onExit?.(msg);
      }
    });

    child.once("close", (code, signal) => {
      const tail = this.stderrTail.trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 300);
      const detail = `REA exited (${signal ?? code ?? "unknown"})${tail ? `: ${tail}` : ""}`;
      this.failAll(new Error(detail));
      this.child = null;
      if (!this.stopped) {
        this.stopped = true;
        this.opts.onExit?.(detail);
      }
    });

    try {
      const init = await this.request(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "luminara-browser", version: "1.0.0" }
        },
        this.opts.initTimeoutMs ?? INIT_TIMEOUT_MS
      );
      if (isRecord(init) && isRecord(init.serverInfo)) {
        this.serverName = typeof init.serverInfo.name === "string" ? init.serverInfo.name : null;
        this.serverVersion = typeof init.serverInfo.version === "string" ? init.serverInfo.version : null;
      }
      this.notify("notifications/initialized", {});

      const collected: ReaToolDef[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 50; page++) {
        const res = await this.request(
          "tools/list",
          cursor ? { cursor } : {},
          this.opts.listTimeoutMs ?? LIST_TIMEOUT_MS
        );
        if (!isRecord(res) || !Array.isArray(res.tools)) {
          throw new Error("REA returned an invalid tools/list response.");
        }
        for (const item of res.tools) {
          const tool = normalizeTool(item);
          if (tool) collected.push(tool);
        }
        cursor = typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined;
        if (!cursor) break;
      }
      this.tools = collected;
      return { tools: this.tools, serverName: this.serverName, serverVersion: this.serverVersion };
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS
  ): { requestId: number; promise: Promise<ReaMcpToolCallResult>; cancel: () => void } {
    const id = this.nextId++;
    const promise = this.requestWithId(id, "tools/call", { name, arguments: args }, timeoutMs).then((res) => {
      if (!isRecord(res)) {
        return { isError: true, untrusted: true, content: [{ type: "text", text: "Empty tool result." }] };
      }
      const rawContent = Array.isArray(res.content) ? res.content : [];
      const content: { type: string; text?: string; mimeType?: string; data?: string }[] = rawContent
        .filter((c): c is Record<string, unknown> => isRecord(c) && typeof c.type === "string")
        .map((c) => ({
          type: String(c.type),
          text: typeof c.text === "string" ? c.text : undefined,
          mimeType: typeof c.mimeType === "string" ? c.mimeType : undefined,
          data: typeof c.data === "string" ? c.data : undefined
        }));
      if (content.length === 0 && res.structuredContent !== undefined) {
        content.push({ type: "text", text: JSON.stringify(res.structuredContent, null, 2), mimeType: undefined, data: undefined });
      }
      return {
        isError: res.isError === true,
        untrusted: true,
        content
      };
    });
    const cancel = () => {
      const entry = this.pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      this.notify("notifications/cancelled", { requestId: id, reason: "User cancelled" });
      const err = new Error("Tool call cancelled.");
      err.name = "AbortError";
      entry.reject(err);
    };
    return { requestId: id, promise, cancel };
  }

  stop(): void {
    this.stopped = true;
    this.failAll(new Error("REA connection closed."));
    const child = this.child;
    this.child = null;
    if (child) {
      const pid = child.pid;
      try { child.stdin.end(); } catch { /* ignore */ }
      if (pid && pid > 0 && this.opts.killTreeFn) {
        try { this.opts.killTreeFn(pid); } catch { /* ignore */ }
      } else if (pid && pid > 0 && process.platform === "win32") {
        try {
          const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
          const killer = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
            shell: false,
            stdio: "ignore"
          });
          killer.on("error", () => { try { child.kill(); } catch { /* ignore */ } });
          killer.unref();
        } catch {
          try { child.kill(); } catch { /* ignore */ }
        }
      } else if (pid && pid > 0 && process.platform !== "win32") {
        try { process.kill(-pid, "SIGTERM"); } catch { try { child.kill(); } catch { /* ignore */ } }
        const force = setTimeout(() => {
          try { if (child.exitCode === null) process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
        }, 1500);
        force.unref();
      } else {
        try { child.kill(); } catch { /* ignore */ }
      }
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    } catch {
      // Ignored; exit handler surfaces broken pipe.
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return this.requestWithId(this.nextId++, method, params, timeoutMs);
  }

  private requestWithId(
    id: number,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    if (!this.child || this.stopped || this.child.stdin.destroyed) {
      return Promise.reject(new Error("REA is not connected."));
    }
    const safeTimeout = Number.isFinite(timeoutMs) ? Math.max(500, Math.min(timeoutMs, 2_147_483_000)) : DEFAULT_CALL_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        this.notify("notifications/cancelled", { requestId: id, reason: "Timeout" });
        reject(new Error(`REA ${method} timed out after ${Math.round(safeTimeout / 1000)}s.`));
      }, safeTimeout);
      timer.unref();
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { return; }
    if (!isRecord(parsed) || typeof parsed.id !== "number" || "method" in parsed) return;
    const entry = this.pending.get(parsed.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(parsed.id);
    if (isRecord(parsed.error)) {
      const msg = typeof parsed.error.message === "string" ? parsed.error.message : "REA returned an RPC error.";
      entry.reject(new Error(msg));
      return;
    }
    entry.resolve(parsed.result);
  }

  private failAll(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }
}
