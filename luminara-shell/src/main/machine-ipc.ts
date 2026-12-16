import {remyOperator} from "./remy";
import type {RemyRequest} from "../shared/remy";
import fs from "node:fs";
import path from "node:path";
import { app, dialog, type IpcMainInvokeEvent } from "electron";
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
  const manager = new MachineManager(path.join(app.getPath("userData"), "machine"),
    () => smokeEngine() ?? systemEngine(guard), () => send("machine:state", manager.state(space())));

  const remy = remyOperator(ctx,manager);
  handleShell("remy:control", (_ev,spaceId:string,request:RemyRequest)=>remy.call(spaceId,request));
  app.on("will-quit",remy.stop);
  finishedDownloads.on("risky", (download: FinishedDownload) => {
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
    else if (action === "start") await manager.start(spaceId, value === "software");
    else if (action === "stop") {
      if (manager.state(spaceId).phase !== "elsewhere") { remy.stopGuest(); await manager.stop("you"); }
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
  handleShell("machine:input", (_ev, inputs: MachineInput[]) => { remy.stopGuest(); return manager.input(space(), inputs); });
  handleShell("machine:frame", (_ev, last: string) => manager.frame(space(), String(last)));
  if (manager.leftovers) setTimeout(() => send("shell:toast", "Files from an earlier machine are still locked. Restart your computer to clear them."), 4000);
  return remy;
}
