/** Lifecycle of a disposable or persistent machine, scoped to a single Space. */
import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { halt, engineEnv } from "./machine-engine";
export { engineEnv, launchGuarded, systemEngine } from "./machine-engine";
import { DEFAULT_PROFILE, formatBytes, readProfile, type MachineFrame, type MachineInput,
  type MachinePhase, type MachineProfile, type MachineReceipt, type MachineState, type MachineStep } from "../shared/machine";
import { accelerators, assertSelfContained, diskFormat, sendInput, isDiscImage, machineArgs, Qmp } from "./qemu";
import { Drives } from "./machine-drives";
import { bindingConfig, DesktopSnapshot, type Vault } from "./desktop-snapshot";
import { Workspace } from "./workspace";
import { Screen } from "./screen";

export interface Engine {
  launch(args: string[], env: NodeJS.ProcessEnv, folder: string): ChildProcessWithoutNullStreams;
  /** Runs qemu-img and returns stdout. */
  image(args: string[]): Promise<string>;
}

import { copyAndHash, MAX_FILE_BYTES } from "./machine-copy";
export { MAX_FILE_BYTES };
const MAX_OVERLAY_BYTES = 8 * 1024 ** 3;
const MAX_STEPS = 60;
const MAX_WAITING = 5;
const EXTEND_MS = 15 * 60_000;
const MAX_LEASE_MS = 4 * 3600_000;

interface Desk {
  file: { path: string; name: string; bytes: number } | null;
  waiting: { id: string; path: string; name: string; from: string }[];
  steps: MachineStep[];
  receipt: MachineReceipt | null;
  error: string;
}

interface Run {
  drives?: Drives; workspace?: string; extra?: string; desktop?: DesktopSnapshot; suspended?: boolean;
  spaceId: string; phase: "starting" | "running" | "closing"; folder: string;
  child: ChildProcessWithoutNullStreams | null; qmp: Qmp | null; screen: Screen;
  startedAt: number; endsAt: number; acceleration: string; imageStamp: string; imageName: string;
  file: MachineReceipt["file"]; ended: MachineReceipt["endedBy"] | null; stderr: string;
  bufferedInput?: { events: object[]; sent: Promise<void> };
  frame: Promise<MachineFrame | null> | null; closed: Promise<void> | null; started: Promise<void> | null;
}

const message = (error: unknown) => error instanceof Error ? error.message : "The machine could not start.";
const stamp = (file: string) => { const s = fs.statSync(file); return `${s.size}:${s.mtimeMs}`; };
const remove = (folder: string) => {
  try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* reported below */ }
  return !fs.existsSync(folder);
};

export class MachineManager {
  readonly workspace: Workspace;
  private readonly desks = new Map<string, Desk>();
  private readonly runs: string;
  private readonly profilePath: string;
  private profile: MachineProfile = DEFAULT_PROFILE;
  private profileError = "";
  private run: Run | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  readonly leftovers: number;

  constructor(root: string, private readonly findEngine: () => Engine | null, private readonly changed: () => void,
    private readonly platform: NodeJS.Platform = process.platform, vault?: Vault) {
    this.workspace = new Workspace(root,vault);
    this.runs = path.join(root, "runs");
    this.profilePath = path.join(root, "profile.json");
    fs.mkdirSync(this.runs, { recursive: true, mode: 0o700 });
    // A crash or power cut can strand a run. Only one shell owns this profile, so every folder here is stale.
    this.leftovers = fs.readdirSync(this.runs).filter(name => !remove(path.join(this.runs, name))).length;
    if (fs.existsSync(this.profilePath)) {
      try { this.profile = readProfile(fs.readFileSync(this.profilePath, "utf8")); }
      catch (error) { this.profileError = message(error); }
    }
  }

  private desk(spaceId: string): Desk {
    let desk = this.desks.get(spaceId);
    if (!desk) this.desks.set(spaceId, desk = { file: null, waiting: [], steps: [], receipt: null, error: "" });
    return desk;
  }

  private step(spaceId: string, text: string, tone?: "warn"): void {
    const desk = this.desk(spaceId);
    desk.steps = [...desk.steps.slice(-(MAX_STEPS - 1)), { at: Date.now(), text, tone }];
    this.changed();
  }

  /** One Space never sees another Space's file, steps, receipt or screen. */
  state(spaceId: string): MachineState {
    const desk = this.desk(spaceId);
    const mine = this.run?.spaceId === spaceId ? this.run : null;
    const phase: MachinePhase = mine ? mine.phase : this.run ? "elsewhere" : "idle";
    let memory: MachineState["memory"] = [];
    let memoryError = "";
    if (!mine || mine.workspace) {
      try { memory = this.workspace.history(spaceId,mine?.startedAt); }
      catch { memoryError = "Pi tasks could not be read. Unlock secure storage or restore the task backup or use disposable mode."; }
    }
    let image: MachineState["image"] = null;
    try {
      if (this.profile.image) image = { name: path.basename(this.profile.image), bytes: fs.statSync(this.profile.image).size };
    } catch { /* moved or deleted: ask again */ }
    return {
      resources: { cpus: this.profile.cpus, memoryMb: this.profile.memoryMb, minutes: this.profile.minutes },
      warm:mine?.desktop?.warm,preload:this.workspace.preload(spaceId),
      desktopId: mine?.desktop?.desktopId, full: !!mine?.desktop, checkpointAt:this.workspace.time(spaceId), checkpointing:!!mine?.desktop?.pending,
      suspended: mine?.phase !== "running" && this.workspace.suspended(spaceId), legacy: this.workspace.legacy(spaceId),
      persistent: Boolean(mine?.workspace), memory,
      phase, image, engineReady: this.findEngine() !== null,
      file: desk.file && { name: desk.file.name, bytes: desk.file.bytes },
      waiting: desk.waiting.map(({ id, name, from }) => ({ id, name, from })),
      startedAt: mine?.startedAt ?? 0, endsAt: mine?.endsAt ?? 0, acceleration: mine?.acceleration ?? "",
      steps: desk.steps, receipt: desk.receipt, error: desk.error || this.profileError || memoryError
    };
  }

  setImage(file: string): void {
    if (this.run) throw new Error("Close the machine before changing its system image.");
    if (!/\.(iso|img|raw|qcow2)$/i.test(file) || !fs.statSync(file).isFile()) {
      throw new Error("Choose an ISO, IMG, RAW or QCOW2 image.");
    }
    const next = { ...this.profile, image: path.resolve(file) };
    const temp = this.profilePath + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.profilePath);
    this.profile = next;
    this.profileError = "";
    this.changed();
  }

  setFile(spaceId: string, file: string | null): void {
    if (this.run?.spaceId === spaceId) throw new Error("Close the machine before changing its file.");
    const desk = this.desk(spaceId);
    desk.error = "";
    if (!file) desk.file = null;
    else {
      const info = fs.statSync(file);
      if (!info.isFile()) throw new Error("Choose a single file.");
      if (info.size > MAX_FILE_BYTES) throw new Error(`Choose a file smaller than ${formatBytes(MAX_FILE_BYTES)}.`);
      desk.file = { path: path.resolve(file), name: path.basename(file), bytes: info.size };
    }
    this.changed();
  }

  /** Remember a finished download that should not run on the host. It is never opened without a Start. */
  offer(spaceId: string, file: string, from: string): void {
    const desk = this.desk(spaceId);
    desk.waiting = [{ id: randomUUID(), path: file, name: path.basename(file), from }, ...desk.waiting.filter(w => w.path !== file)].slice(0, MAX_WAITING);
    this.changed();
  }

  useWaiting(spaceId: string, id: string): void {
    const desk = this.desk(spaceId);
    const item = desk.waiting.find(w => w.id === id);
    if (!item) throw new Error("That download is no longer listed.");
    desk.waiting = desk.waiting.filter(w => w !== item);
    if (!fs.existsSync(item.path)) { this.changed(); throw new Error("That download was moved or deleted."); }
    this.setFile(spaceId, item.path);
  }

  async start(spaceId: string, software = false, persistent = false, full = false, warm=false): Promise<void> {
    if(full&&!warm&&this.run?.spaceId===spaceId&&this.run.desktop?.warm){
      this.run.desktop.resume();this.changed();return this.run.started??Promise.resolve();
    }
    if (this.run) throw new Error("A machine is already open.");
    const engine = this.findEngine();
    if (!engine) throw new Error("Install QEMU first.");
    if (!this.profile.image || !fs.existsSync(this.profile.image)) throw new Error("Choose a system image first.");
    const desk = this.desk(spaceId);
    if (full && (!isDiscImage(this.profile.image) || !this.workspace.vault)) throw Error("Choose a live ISO and unlock secure storage.");
    if (full) persistent = software = true;
    if (persistent && !full && this.workspace.suspended(spaceId)) throw Error("Resume your suspended desktop first.");
    if (persistent && desk.file) throw Error("Remove the attachment before connecting your saved drive.");
    if (persistent) this.workspace.read(spaceId);
    if (persistent && !this.workspace.vault) throw Error("Unlock OS secure storage before starting a saved drive.");
    const dir = this.workspace.folder(spaceId);
    if (persistent && !fs.existsSync(path.join(dir,"drives.key"))) {
      this.workspace.drive(spaceId);
      this.workspace.extra(spaceId);
    }
    Object.assign(desk, { steps: [], receipt: null, error: "" });
    const folder = path.join(this.runs, randomUUID());
    const imageStamp = stamp(this.profile.image);
    const drives = persistent ? new Drives(dir,folder,this.workspace.vault!,engine,full,this.workspace.legacy(spaceId)) : undefined;
    const [workspace,extra] = drives?.disks ?? [];
    const desktop = full ? new DesktopSnapshot(this.workspace.vault!,drives!,bindingConfig(dir,this.profile,imageStamp)) : undefined;
    if(warm&&desktop?.restoring)desktop.warm="preparing";
    else if(warm)throw Error("No recovery point.");
    const run: Run = this.run = {
      drives, desktop, extra, workspace, spaceId, phase: "starting", folder, child: null, qmp: null, screen: new Screen(folder, this.platform),
      startedAt: Date.now(), endsAt: Date.now() + this.profile.minutes * 60_000, acceleration: "",
      imageName: path.basename(this.profile.image), imageStamp,
      file: null, ended: null, stderr: "", frame: null, closed: null, started: null
    };
    await (run.started = this.prepare(run, engine, desk, software));
  }

  private async prepare(run: Run, engine: Engine, desk: Desk, software: boolean): Promise<void> {
    const { spaceId } = run;
    try {
      fs.mkdirSync(run.folder, { mode: 0o700 });
      this.step(spaceId, "Made an empty working folder");
      if (run.drives) {
        this.step(spaceId,"Opening encrypted drives");
        await run.drives.prepare(bindingConfig(run.drives.dir,this.profile,run.imageStamp));
        if(run.drives.interrupted)this.step(spaceId,run.desktop?.restoring?"Interrupted save skipped · Restoring the last complete checkpoint":"Interrupted save skipped · No complete desktop to restore","warn");
        this.workspace.active = {space:spaceId,drives:run.drives};
      }
      let inbox: string | null = null;
      if (desk.file) {
        inbox = path.join(run.folder, "file");
        fs.mkdirSync(inbox);
        run.file = { name: desk.file.name, ...await copyAndHash(desk.file.path, path.join(inbox, desk.file.name), () => run.ended !== null) };
        this.step(spaceId, `Copied ${desk.file.name} in, read-only`);
      }
      let overlay: string | null = null;
      if (!isDiscImage(this.profile.image)) {
        const format = diskFormat(this.profile.image);
        assertSelfContained(await engine.image(["info", "--output=json", "-f", format, this.profile.image]));
        overlay = path.join(run.folder, "changes.qcow2");
        await engine.image(["create", "-q", "-f", "qcow2", "-F", format, "-b", this.profile.image, overlay]);
        this.step(spaceId, "Set aside a throwaway layer for changes");
      }
      await this.boot(run, engine, { overlay, inbox }, software);
      if (run.ended) throw new Error("The machine was closed while starting.");
      run.phase = "running";
      run.startedAt = Date.now();
      run.endsAt = run.startedAt + this.profile.minutes * 60_000;
      if (run.desktop) run.desktop.next = Date.now()+60000;
      this.timer = setInterval(() => this.check(), 1000);
      this.step(spaceId, run.acceleration === "tcg" ? "Started without hardware acceleration, so it will be slow" : "Started with hardware acceleration",
        run.acceleration === "tcg" ? "warn" : undefined);
    } catch (error) {
      if (!run.ended) desk.error = message(error);
      run.ended ??= "start failure";
      await (run.closed = this.dispose(run));
    }
  }

  private async boot(run: Run, engine: Engine, paths: { overlay: string | null; inbox: string | null }, software: boolean): Promise<void> {
    let failure: unknown;
    for (const accel of software ? ["tcg"] : accelerators(this.platform)) {
      if (run.ended) return;
      const secret = await run.drives?.key();
      const child = engine.launch(machineArgs(this.profile, { ...paths, layers:run.drives?.layers, secret:secret?.object, workspace: run.workspace, extra: run.extra, paused: run.desktop?.restoring }, accel), engineEnv(run.folder), run.folder);
      run.child = child;
      run.stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { run.stderr = (run.stderr + chunk.toString()).slice(-2000); });
      const qmp = run.qmp = new Qmp(child);
      let late = false;
      const timeout = setTimeout(() => { late = true; halt(child); }, 20_000);
      try {
        const configured=qmp.ready.finally(()=>{
          clearTimeout(timeout);
          secret?.close();
        }).then(async()=>{
          if(run.drives?.layers){
            await run.drives.layers.track(qmp);
            if(!run.desktop?.restoring)await qmp.run("cont");
          }
        });
        if (run.desktop?.restoring) {
          // Verify immutable layers and prepare the reader alongside QEMU startup.
          // No migration command can pass the configuration gate on failure.
          configured.catch(()=>{});
          this.step(run.spaceId,"Verifying and restoring the encrypted desktop");
          const cancel=()=>run.desktop?.resume();
          child.once("exit",cancel);
          const timeout=setTimeout(()=>{if(run.desktop?.warm)void this.stop("time limit")},600000);
          try {await run.desktop.restore(qmp,()=>this.step(run.spaceId,"Ready to resume · Desktop paused"),()=>!!run.ended||this.run!==run,configured)}
          finally {clearTimeout(timeout);child.off("exit",cancel)}
          this.workspace.reconcile(run.spaceId);
        } else await configured;
        if (child.exitCode !== null) throw new Error("The machine stopped.");
        run.acceleration = accel;
        child.once("exit", () => { if (this.run === run && run.child === child) void this.stop("machine"); });
        return;
      } catch (error) {
        failure = !run.desktop?.restoring && run.stderr.trim() ? new Error(`The engine refused to start: ${run.stderr.trim().split("\n").pop()}`) : error;
        halt(child);
        if (late) throw new Error("The engine took too long to start.");
      } finally { clearTimeout(timeout); }
    }
    throw failure;
  }

  private check(): void {
    const run = this.run;
    if (!run || run.phase !== "running") return;
    if (Date.now() >= run.endsAt) { void this.stop("time limit"); return; }
    run.desktop?.tick(run.qmp!, (text,tone)=>this.step(run.spaceId,text,tone));
    const overlay = path.join(run.folder, "changes.qcow2");
    try { if (fs.statSync(overlay).size > MAX_OVERLAY_BYTES) void this.stop("storage limit"); } catch { /* disc images have no overlay */ }
  }

  isRunning(spaceId: string, session: number): boolean {
    return this.run?.spaceId === spaceId && this.run.phase === "running" && this.run.startedAt === session;
  }

  private owned(spaceId: string): Run {
    if (this.run?.spaceId !== spaceId || this.run.phase !== "running") throw new Error("No machine is open in this Space.");
    return this.run;
  }

  extend(spaceId: string): void {
    const run = this.owned(spaceId);
    run.endsAt = Math.min(run.endsAt + EXTEND_MS, run.startedAt + MAX_LEASE_MS);
    this.step(spaceId, "You added time");
  }

  async input(spaceId: string, inputs: MachineInput[]): Promise<void> {
    const run = this.owned(spaceId);
    return sendInput(run,inputs,()=>this.run===run&&!run.ended&&run.phase==="running");
  }

  /** The view asks for each picture, so a slow view slows capture instead of queueing frames. */
  frame(spaceId: string, last: string): Promise<MachineFrame | null> {
    // The display may have one last poll in flight when suspension begins.
    if (this.run?.spaceId === spaceId && this.run.phase === "closing") return Promise.resolve(null);
    const run = this.owned(spaceId);
    if (run.desktop?.paused) return run.desktop.ready.then(()=>this.run === run && !run.ended ? this.frame(spaceId,last) : null);
    run.frame ??= run.screen.capture(run.qmp!).finally(() => { run.frame = null; });
    return run.frame.then(frame => frame?.id === last ? null : frame);
  }

  get savingRequired() { return !!this.run?.desktop && this.run.phase !== "starting"; }

  stop(endedBy: MachineReceipt["endedBy"]): Promise<void> {
    const run = this.run;
    if (!run) return Promise.resolve();
    run.ended ??= endedBy;
    if (run.phase === "starting") {
      run.desktop?.resume();
      // Preparation owns the folder, so it also cleans up once it notices.
      halt(run.child);
      return run.started ?? Promise.resolve();
    }
    return run.closed ??= this.suspendThenClose(run);
  }

  private async suspendThenClose(run: Run) {
    if (run.desktop?.pending) { run.phase = "closing"; await run.desktop.pending; }
    if (run.desktop && run.ended !== "machine") {
      run.phase = "closing";
      this.step(run.spaceId,"Saving open windows and encrypting memory…");
      try {
        await run.desktop.save(run.qmp!);
        run.suspended = true;
      } catch (error) {
        if (run.child?.exitCode === null && run.child.signalCode === null) {
          run.phase = "running";
          run.closed = run.ended = null;
          run.endsAt = Math.max(run.endsAt, Date.now() + 300000);
          this.desk(run.spaceId).error = "Could not suspend. Save files and retry. " + message(error);
          this.step(run.spaceId,"Suspension failed","warn");
          return;
        }
      }
    }
    if (run.desktop && run.ended === "machine") {
      if (run.qmp?.poweredOff) {
        try { await run.drives!.keepFiles(); }
        catch { this.desk(run.spaceId).error = "Guest shut down. Could not commit the latest files. Check your last recovery point."; }
      } else this.desk(run.spaceId).error = "Machine stopped unexpectedly. Only the last completed checkpoint is available.";
    }
    await this.dispose(run);
  }

  private async dispose(run: Run): Promise<void> {
    const answers = run.phase === "running" || !!run.suspended;
    run.phase = "closing";
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.step(run.spaceId, { "you": "You closed the machine", "time limit": "Time ran out, so the machine closed",
      "storage limit": "The machine wrote too much, so it was closed", "machine": "The machine shut itself down",
      "start failure": "The machine did not start" }[run.ended!]);
    const child = run.child;
    if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise<void>(resolve => child.once("exit", () => resolve()));
      if (answers) await Promise.race([run.qmp!.run("quit").catch(() => undefined), new Promise(r => setTimeout(r, 1500))]);
      const kill = setTimeout(() => halt(child), answers ? 1500 : 0);
      await Promise.race([gone, new Promise(r => setTimeout(r, 5000))]);
      clearTimeout(kill);
    }
    await Promise.race([run.frame?.catch(() => undefined), new Promise(r => setTimeout(r, 1000))]);
    run.screen.close();
    this.workspace.active = undefined;
    const deleted = remove(run.folder);
    let imageUnchanged = false;
    try { imageUnchanged = stamp(this.profile.image) === run.imageStamp; } catch { /* image moved */ }
    const desk = this.desk(run.spaceId);
    this.step(run.spaceId, deleted ? run.workspace ? "Kept LUMINARA and Pi tasks. Removed temporary files." : "Deleted everything the machine wrote" : "Some working files could not be deleted yet", deleted ? undefined : "warn");
    desk.receipt = {
      schema: "luminara.machine-receipt/v1", image: run.imageName, file: run.file,
      startedAt: new Date(run.startedAt).toISOString(), endedAt: new Date().toISOString(), endedBy: run.ended!,
      network: "off", shared: run.file ? "one read-only copy" : "nothing", acceleration: run.acceleration,
      suspended: run.suspended, persistent: Boolean(run.workspace), imageUnchanged, workingFilesDeleted: deleted, steps: desk.steps
    };
    desk.file = null;
    this.run = null;
    this.changed();
  }

  checkpoint(spaceId: string, item: import("../shared/machine").PiCheckpoint) {
    if (!this.run?.workspace || this.run.spaceId !== spaceId || this.run.startedAt !== item.session) return;
    this.workspace.record(spaceId, { ...item, updatedAt: Date.now(), session: this.run.desktop?.desktopId ?? item.session });
    this.changed();
  }

  receipt(spaceId: string): MachineReceipt {
    const receipt = this.desk(spaceId).receipt;
    if (!receipt) throw new Error("There is no receipt to save.");
    return receipt;
  }
  async purgeSpace(spaceId: string): Promise<void> {
    if (this.run?.spaceId === spaceId) { this.run.desktop = undefined; await this.stop("you"); }
    this.desks.delete(spaceId);
    this.workspace.purge(spaceId);
  }
  /** App exit: the guard kills the engine and deletes the folder after this process is gone. */
  abandon(): void {
    if (this.timer) clearInterval(this.timer);
    const run = this.run;
    this.run = null;
    if (!run) return;
    run.screen.close();
    if (run.child) halt(run.child); else remove(run.folder);
  }
}
