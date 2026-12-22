import type { IpcMainInvokeEvent } from "electron";
import type { ShellRuntimeContext } from "./ipc-handlers";
import { buildLiveLensTable } from "./bot-brain";
import { BoardReads } from "./board";
import { parseBoard, type Target } from "../shared/board";

type Register = <A extends unknown[], R>(channel: string, fn: (ev: IpcMainInvokeEvent, ...args: A) => R) => void;

export function registerLensIpc(ctx: ShellRuntimeContext, handleShell: Register) {
  let latest: ReturnType<typeof buildLiveLensTable> | undefined;
  const reads = new BoardReads(ctx);
  handleShell("board:grant", (_,space:string,targets:Target[])=>reads.grant(space,targets));
  handleShell("board:read", (_,grant:string,id:string)=>reads.read(grant,id));
  handleShell("board:stop", (_,grant:string)=>reads.revoke(grant));
  handleShell("board:file", (_,space:string,data?:string|null)=>{
    if (space!==ctx.getState().activeSpaceId) throw Error("Inactive Space");
    if (data===undefined) return ctx.store.files.read(space,"board");
    ctx.store.files.write(space,"board",data===null ? null : JSON.stringify(parseBoard(data)));
    return null;
  });
  handleShell("lens:history", (_ev, spaceId: string, action: string, timestamp: number) => {
    if (spaceId !== ctx.getState().activeSpaceId || !ctx.store.hasSpace(spaceId)) throw new Error("Inactive Space");
    const history = ctx.store.lensHistory;
    if (action === "list") return history.read(spaceId);
    if (action === "delete" && Number.isSafeInteger(timestamp)) return history.update(spaceId, timestamp);
    if (action === "save" && latest) return history.update(spaceId, timestamp, latest);
    throw new Error("Invalid history action");
  });
  handleShell("lens:build", async (_ev, { spaceId }: { spaceId: string }) => {
    const { spaceEpoch, activeSpaceId } = ctx.getState();
    if (activeSpaceId !== spaceId) throw Error("Inactive Space");
    const spaceTabs = ctx.getTabManager().listTabs().filter((t) => t.spaceId === spaceId);
    const snapMap = new Map();
    await Promise.all(
      spaceTabs.map(async (tab) => {
        const snap = await ctx.getTabManager().readTabSnapshot(tab.id);
        if (snap) snapMap.set(tab.id, snap);
      })
    );
    if (ctx.getState().spaceEpoch !== spaceEpoch || ctx.getState().activeSpaceId !== spaceId) throw Error("Inactive Space");
    latest = buildLiveLensTable(spaceId, spaceTabs, snapMap);
    return latest;
  });
  return (spaceId: string) => {
    if (latest?.spaceId === spaceId) latest = undefined;
    reads.purgeSpace(spaceId);
  };
}
