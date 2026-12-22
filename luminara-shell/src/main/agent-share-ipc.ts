import type { IpcMainInvokeEvent } from "electron";
import type { ShareInput } from "../shared/agent-share";
import type { ShellRuntimeContext } from "./ipc-handlers";
import { startAgent } from "./agent-share";

type Register = <A extends unknown[], R>(channel: string, fn: (event: IpcMainInvokeEvent, ...args: A) => R) => void;

export function registerAgentShare(ctx: ShellRuntimeContext, handle: Register) {
  let session: Awaited<ReturnType<typeof startAgent>> | undefined,
    revision = 0;
  let detach: (() => void) | undefined;
  function stop() {
    revision++;
    detach?.();
    detach = undefined;
    session?.stop();
    session = undefined;
  }
  handle("agent-share:start", async ({ sender }, space: string, input: ShareInput) => {
    if (ctx.getState().activeSpaceId !== space) throw Error("Inactive Space");
    stop();
    const generation = revision,
      epoch = ctx.getState().spaceEpoch;
    sender.once("did-start-navigation", stop);
    sender.once("render-process-gone", stop);
    detach = () => {
      sender.removeListener("did-start-navigation", stop);
      sender.removeListener("render-process-gone", stop);
    };
    const valid = () =>
      revision === generation &&
      !sender.isDestroyed() &&
      ctx.getState().spaceEpoch === epoch &&
      ctx.getState().activeSpaceId === space &&
      ctx.getShellView()?.webContents === sender;
    const next = await startAgent(input, valid).catch((error) => {
      if (generation === revision) stop();
      throw error;
    });
    if (!valid()) {
      next.stop();
      throw Error("Expired");
    }
    session = next;
    return next.connection;
  });
  handle("agent-share:status", (_, id: string) => (session?.connection.id === id ? session.status() : null));
  handle("agent-share:stop", (_, id: string) => {
    if (session?.connection.id === id) stop();
  });
  return stop;
}
