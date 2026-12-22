import { remyOperator } from "./remy";
import type { RemyRequest } from "../shared/remy";
import { desktopPilot } from "./pi-desktop";
import type { PiRequest } from "../shared/pi-desktop";
import fs from "node:fs";
import path from "node:path";
import { app, safeStorage, dialog, type IpcMainInvokeEvent } from "electron";
import type { MachineAction, MachineInput, MachineState } from "../shared/machine";
import type { ShellRuntimeContext } from "./ipc-handlers";
import { launchGuarded, MachineManager, systemEngine, type Engine } from "./machine";
import { finishedDownloads, type FinishedDownload } from "./session-guards";

type Register = <A extends unknown[], R>(channel: string, fn: (ev: IpcMainInvokeEvent, ...args: A) => R) => void;

const guard = path.join(__dirname, "machine-guard.js");

/** Smoke runs and design work from source can swap in a scripted engine. Packaged builds ignore the variable. */
function smokeEngine(): Engine | null {
  const script = app.isPackaged ? undefined : process.env.LUMINARA_SMOKE_QEMU;
  if (!script) return null;
  return {
    launch: (args, env, folder) => launchGuarded(guard, process.execPath, [script, ...args], env, folder),
    image: async args => { if (args[0] === "create") fs.writeFileSync(args.at(-1)!, ""); return "{}"; }
  };
}

export function registerMachineIpc(ctx: ShellRuntimeContext, handleShell: Register) {
  const space = () => ctx.getState().activeSpaceId;
  const send = (channel: string, payload: unknown) => {
    const shell = ctx.getShellView()?.webContents;
    if (shell && !shell.isDestroyed()) shell.send(channel, payload);
  };
  function secure() {
    if (!safeStorage.isEncryptionAvailable() || (process.platform === "linux" && ["basic_text","unknown"].includes(safeStorage.getSelectedStorageBackend())))
      throw Error("Unlock OS secure storage.");
    return safeStorage;
  }
  const manager = new MachineManager(path.join(app.getPath("userData"), "machine"),
    () => smokeEngine() ?? systemEngine(guard), () => send("machine:state", manager.state(space())), process.platform, {
      encryptString: text => secure().encryptString(text),
      decryptString: bytes => secure().decryptString(bytes)
    });

  // Upgrade even Spaces the user doesn't visit during this launch.
  for (const { id } of ctx.store.getSpaces()) {
    try { manager.workspace.read(id); }
    catch { /* Machine state surfaces the error in the affected Space. */ }
  }
  const pilot = desktopPilot(manager, space, status => send("machine:pi-status", status));
  const remy = remyOperator(ctx,manager,() => pilot.stop());
  handleShell("remy:control", (_ev, spaceId: string, request: RemyRequest) => remy.call(spaceId, request));
  handleShell("machine:pi", (_ev, request: PiRequest) => { if (request.task !== undefined) remy.stopGuest(); return pilot.run(request); });
  // The BaseWindow is created just after IPC registration. Keep it alive if the save fails.
  setImmediate(() => {
    const win = ctx.getWindow();
    const id=space();
    if(id&&manager.workspace.preload(id)&&manager.workspace.suspended(id))
      void manager.start(id,true,true,true,true).catch(()=>send("shell:toast","Open Machine to resume the desktop manually."));
    let closing = false;
    win?.on("close", event => {
      if (!manager.savingRequired) return;
      event.preventDefault();
      if (closing) return;
      closing = true;
      pilot.stop(); remy.stopGuest();
      void manager.stop("you").then(() => {
        closing = false;
        if (!manager.savingRequired && !win.isDestroyed()) win.close();
        else send("shell:toast", "Machine could not suspend. Check the desktop before closing.");
      });
    });
  });
  app.on("will-quit", remy.stop);
  app.on("will-quit", () => pilot.stop());

  finishedDownloads.on("risky", (download: FinishedDownload) => {
    if (!ctx.store.hasSpace(download.spaceId)) return;
    manager.offer(download.spaceId, download.path, download.from);
    send("shell:toast", `${path.basename(download.path)} can be opened in a disposable machine.`);
  });
  app.on("will-quit", () => manager.abandon());

  const pick = async (title: string, filters: Electron.FileFilter[]) => {
    const result = await dialog.showOpenDialog({ title, filters, properties: ["openFile"] });
    return result.canceled ? null : result.filePaths[0];
  };

  handleShell("machine:act", async (_ev, action: MachineAction, value?: string): Promise<MachineState> => {
    const spaceId = space();
    if (action === "pick-image") {
      const file = await pick("Choose a system image", [{ name: "System images", extensions: ["iso", "qcow2", "img", "raw"] }]);
      if (file) manager.setImage(file);
    } else if (action === "pick-file") {
      const file = await pick("Choose a file to open in the machine", []);
      if (file) manager.setFile(spaceId, file);
    } else if (action === "use-waiting") manager.useWaiting(spaceId, String(value));
    else if (action === "clear-file") manager.setFile(spaceId, null);
    else if (action === "preload") manager.workspace.preload(spaceId,value==="on");
    else if (action === "forget-tasks" && manager.state(spaceId).phase === "idle") manager.workspace.forget(spaceId);
    else if (action === "start") await manager.start(spaceId, value === "software" || value === "saved-software", value === "saved" || value === "saved-software", value === "desktop");
    else if (action === "stop") {
      if (manager.state(spaceId).phase !== "elsewhere") { remy.stopGuest(); pilot.stop(); await manager.stop("you"); }
    } else if (action === "extend") manager.extend(spaceId);
    else if (action === "save-receipt") {
      const receipt = manager.receipt(spaceId);
      const result = await dialog.showSaveDialog({ title: "Save receipt",
        defaultPath: `machine-receipt-${receipt.endedAt.slice(0, 10)}.json`, filters: [{ name: "JSON", extensions: ["json"] }] });
      if (!result.canceled && result.filePath) {
        await fs.promises.writeFile(result.filePath, JSON.stringify(receipt, null, 2) + "\n");
        if (spaceId === space()) send("shell:toast", "Machine receipt saved.");
      }
    } else if (action !== "state") throw new Error("Invalid machine action");
    return manager.state(space());
  });
  handleShell("machine:input", (_ev, inputs: MachineInput[]) => {
    if (Array.isArray(inputs) && inputs.some(input => input?.type !== "move")) pilot.stop();
    remy.stopGuest();
    return manager.input(space(), inputs);
  });
  handleShell("machine:frame", (_ev, last: string) => manager.frame(space(), String(last)));
  if (manager.leftovers) setTimeout(() => send("shell:toast", "Files from an earlier machine are still locked. Restart your computer to clear them."), 4000);
  return {
    ...remy,
    purgeSpace: async (id: string) => {
      pilot.stopSpace(id);
      remy.stopSpace(id);
      await manager.purgeSpace(id);
    }
  };
}
