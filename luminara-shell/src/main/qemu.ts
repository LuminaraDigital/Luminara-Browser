/** QEMU process driver. Control and display use the child's own stdin/stdout, so no port is ever opened. */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import type { MachineInput, MachineProfile } from "../shared/machine";

/** The overlay and the copied file live here. Nothing else on the host is visible to the machine. */
export interface RunPaths { overlay: string | null; inbox: string | null }

export const isDiscImage = (image: string) => image.toLowerCase().endsWith(".iso");
export const diskFormat = (image: string) => image.toLowerCase().endsWith(".qcow2") ? "qcow2" : "raw";

export function accelerators(platform: NodeJS.Platform): string[] {
  const native = platform === "win32" ? "whpx" : platform === "darwin" ? "hvf" : "kvm";
  return [native, "tcg"];
}

/** Block devices are JSON, so commas, colons and drive letters in user paths are never parsed as options. */
export function machineArgs(profile: MachineProfile, paths: RunPaths, accel: string): string[] {
  const drive = (node: object) => ["-blockdev", JSON.stringify(node)];
  const boot = isDiscImage(profile.image)
    ? [...drive({ driver: "raw", "node-name": "boot", "read-only": true,
        file: { driver: "file", filename: profile.image, "read-only": true } }),
       "-device", "ide-cd,drive=boot,bootindex=0"]
    : [...drive({ driver: "qcow2", "node-name": "boot", file: { driver: "file", filename: paths.overlay } }),
       "-device", "ide-hd,drive=boot,bootindex=0"];
  const inbox = paths.inbox
    ? [...drive({ driver: "vvfat", label: "YOUR FILE", "node-name": "inbox", dir: paths.inbox, "read-only": true }),
       "-device", "usb-storage,drive=inbox,bus=usb.0"]
    : [];
  return [
    "-name", "Luminara machine", "-no-user-config", "-nodefaults",
    "-machine", "q35", "-accel", accel, ...(accel === "whpx" ? [] : ["-cpu", accel === "tcg" ? "max" : "host"]),
    "-m", String(profile.memoryMb), "-smp", String(profile.cpus),
    "-display", "none", "-vga", "std", "-nic", "none",
    // Keys use the board's own PS/2 keyboard. A USB one loses letters when typing is fast.
    "-device", "qemu-xhci,id=usb", "-device", "usb-tablet,bus=usb.0",
    ...boot, ...inbox, "-qmp", "stdio"
  ];
}

/** A disk image may name other host files as its backing store. Refuse it rather than expose them. */
export function assertSelfContained(infoJson: string): void {
  const info = JSON.parse(infoJson) as Record<string, any>;
  if (info["backing-filename"] || info["full-backing-filename"] || info["format-specific"]?.data?.["data-file"]) {
    throw new Error("This image depends on other files on your computer. Choose a self-contained image.");
  }
}

const KEYS: Record<string, string> = {
  Enter: "ret", Escape: "esc", Backspace: "backspace", Tab: "tab", Space: "spc", Minus: "minus", Equal: "equal",
  BracketLeft: "bracket_left", BracketRight: "bracket_right", Backslash: "backslash", Semicolon: "semicolon",
  Quote: "apostrophe", Backquote: "grave_accent", Comma: "comma", Period: "dot", Slash: "slash",
  IntlBackslash: "less", CapsLock: "caps_lock", ShiftLeft: "shift", ShiftRight: "shift_r", ControlLeft: "ctrl",
  ControlRight: "ctrl_r", AltLeft: "alt", AltRight: "alt_r", MetaLeft: "meta_l", MetaRight: "meta_r",
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", Home: "home", End: "end",
  PageUp: "pgup", PageDown: "pgdn", Insert: "insert", Delete: "delete", ContextMenu: "menu",
  NumpadEnter: "kp_enter", NumpadAdd: "kp_add", NumpadSubtract: "kp_subtract", NumpadMultiply: "kp_multiply",
  NumpadDivide: "kp_divide", NumpadDecimal: "kp_decimal", NumLock: "num_lock"
};

export function qcode(code: string): string | null {
  const simple = /^Key([A-Z])$/.exec(code)?.[1].toLowerCase() ?? /^Digit(\d)$/.exec(code)?.[1];
  if (simple) return simple;
  if (/^F([1-9]|1[0-2])$/.test(code)) return code.toLowerCase();
  const pad = /^Numpad(\d)$/.exec(code)?.[1];
  return pad ? `kp_${pad}` : Object.hasOwn(KEYS, code) ? KEYS[code] : null;
}

export function inputEvents(input: MachineInput): object[] {
  if (input?.type === "move") {
    const axis = (value: number) => Math.round(Math.min(1, Math.max(0, Number(value) || 0)) * 32767);
    return [{ type: "abs", data: { axis: "x", value: axis(input.x) } }, { type: "abs", data: { axis: "y", value: axis(input.y) } }];
  }
  if (input?.type === "button") {
    const button = ["left", "middle", "right"][input.button];
    return button ? [{ type: "btn", data: { button, down: input.down === true } }] : [];
  }
  if (input?.type === "wheel") {
    const button = input.up ? "wheel-up" : "wheel-down";
    return [true, false].map(down => ({ type: "btn", data: { button, down } }));
  }
  if (input?.type === "key") {
    const data = qcode(String(input.code));
    return data ? [{ type: "key", data: { key: { type: "qcode", data }, down: input.down === true } }] : [];
  }
  return [];
}

const MAX_LINE = 1 << 20;

/** Minimal QEMU Machine Protocol client: one JSON object per line. */
export class Qmp {
  private next = 1;
  private buffer = "";
  private readonly waiting = new Map<number, { done: (value: unknown) => void; fail: (error: Error) => void }>();
  private greet!: () => void;
  private greetFail!: (error: Error) => void;
  readonly ready: Promise<void>;
  private ended = false;
  private last: Promise<unknown> = Promise.resolve();
  /** Commands sent or waiting their turn. */
  backlog = 0;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    const greeting = new Promise<void>((resolve, reject) => { this.greet = resolve; this.greetFail = reject; });
    this.ready = greeting.then(() => this.run("qmp_capabilities")).then(() => undefined);
    this.ready.catch(() => undefined);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.receive(chunk));
    child.stdin.on("error", () => this.end());
    child.once("error", () => this.end());
    child.once("exit", () => this.end());
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    if (this.buffer.length > MAX_LINE) { this.child.stdin.end(); return; }
    for (const line of lines) {
      let message: any;
      try { message = JSON.parse(line); } catch { continue; }
      if (message?.QMP) this.greet();
      const call = this.waiting.get(message?.id);
      if (!call) continue;
      this.waiting.delete(message.id);
      if (message.error) call.fail(new Error(String(message.error.desc ?? "Machine command failed")));
      else call.done(message.return);
    }
  }

  private end(): void {
    this.ended = true;
    const error = new Error("The machine stopped.");
    this.greetFail(error);
    for (const call of this.waiting.values()) call.fail(error);
    this.waiting.clear();
  }

  /**
   * One command at a time. QEMU on Windows drops stdin bytes when a command arrives before the previous
   * reply, which corrupts the stream for good: keys stick and the machine stops listening.
   */
  run(execute: string, args?: object, timeoutMs = 10_000): Promise<unknown> {
    this.backlog++;
    const reply = this.last.then(() => this.send(execute, args, timeoutMs)).finally(() => { this.backlog--; });
    this.last = reply.catch(() => undefined);
    return reply;
  }

  private send(execute: string, args: object | undefined, timeoutMs: number): Promise<unknown> {
    if (this.ended) return Promise.reject(new Error("The machine stopped."));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error("The machine did not answer.")); }, timeoutMs);
      const settle = <T,>(fn: (value: T) => void) => (value: T) => { clearTimeout(timer); fn(value); };
      this.waiting.set(id, { done: settle(resolve), fail: settle(reject) });
      this.child.stdin.write(JSON.stringify({ execute, arguments: args, id }) + "\n");
    });
  }
}

/** Candidate engine locations, most specific first. The folder is never taken from a page or a profile. */
export function engineCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const exe = platform === "win32" ? "qemu-system-x86_64.exe" : "qemu-system-x86_64";
  const tools = platform === "win32" ? path.win32 : path.posix;
  const folders = [
    ...(platform === "win32" ? [tools.join(env.ProgramFiles ?? "C:\\Program Files", "qemu")] : ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"]),
    ...(env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":")
  ];
  return folders.filter(folder => tools.isAbsolute(folder)).map(folder => tools.join(folder, exe));
}
