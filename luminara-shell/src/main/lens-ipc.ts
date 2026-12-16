import type { IpcMainInvokeEvent } from "electron";
import type { ShellRuntimeContext } from "./ipc-handlers";
import { buildLiveLensTable } from "./bot-brain";

type Register = <A extends unknown[], R>(channel: string, fn: (ev: IpcMainInvokeEvent, ...args: A) => R) => void;

export function registerLensIpc(ctx: ShellRuntimeContext, handleShell: Register) {
  let latest: ReturnType<typeof buildLiveLensTable> | undefined;
  handleShell("lens:history", (_ev, spaceId: string, action: string, timestamp: number) => {
    if (spaceId !== ctx.getState().activeSpaceId || !ctx.store.getSpaces().some(s => s.id === spaceId)) throw new Error("Inactive Space");
    const history = ctx.store.lensHistory;
    if (action === "list") return history.read(spaceId);
    if (action === "delete" && Number.isSafeInteger(timestamp)) return history.update(spaceId, timestamp);
    if (action === "save" && latest) return history.update(spaceId, timestamp, latest);
    throw new Error("Invalid history action");
  });
  handleShell("lens:build", async (_ev, { spaceId }: { spaceId: string }) => {
    const spaceTabs = ctx.getTabManager().listTabs().filter((t) => t.spaceId === spaceId);
    const snapMap = new Map();
    await Promise.all(
      spaceTabs.map(async (tab) => {
        const snap = await ctx.getTabManager().readTabSnapshot(tab.id);
        if (snap) snapMap.set(tab.id, snap);
      })
    );
    latest = buildLiveLensTable(spaceId, spaceTabs, snapMap);
    return latest;
  });
}
