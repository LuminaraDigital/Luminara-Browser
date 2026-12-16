import { shell, type IpcMainInvokeEvent } from "electron";
import type { SettingsPublic, SettingsUpdate } from "../shared/types";
import { validateEndpointUrl } from "./llm-client";
import {
  DEFAULT_LSI_URL,
  DEFAULT_MESH_HUB_URL,
  DEFAULT_SUITE_URL,
  fetchStackStatus,
  pollSuiteDeviceLogin,
  startSuiteDeviceLogin
} from "./stack-bridge";

export interface StackIpcContext {
  store: {
    getPublicSettings: () => SettingsPublic;
    getDecryptedApiKey: () => string;
    updateSettings: (patch: SettingsUpdate) => SettingsPublic;
  };
  broadcastSnapshot: () => void;
}

type HandleShellFn = <TArgs = unknown, TRes = unknown>(
  channel: string,
  handler: (ev: IpcMainInvokeEvent, args: TArgs) => TRes | Promise<TRes>
) => void;

export function registerStackIpc(ctx: StackIpcContext, handleShell: HandleShellFn): void {
  const configuredSuite = () => process.env.LUMINARA_SUITE_URL || DEFAULT_SUITE_URL;

  handleShell("stack:status", () => {
    const cfg = ctx.store.getPublicSettings();
    const storedKey = cfg.provider === "luminara" ? ctx.store.getDecryptedApiKey() : "";
    const apiKey = storedKey || (process.env.LUMINARA_SUITE_API_KEY ?? "").trim();
    return fetchStackStatus({
      apiKey,
      ollamaHost: cfg.ollamaHost,
      suiteUrl: configuredSuite(),
      lsiUrl: process.env.LUMINARA_LSI_URL || DEFAULT_LSI_URL,
      hubUrl: process.env.LUMINARA_MESH_HUB_URL || DEFAULT_MESH_HUB_URL,
      distillUrl: process.env.LUMINARA_DISTILL_URL || ""
    });
  });

  handleShell("stack:suite-device-start", () => startSuiteDeviceLogin(configuredSuite()));

  handleShell("stack:suite-device-poll", async (_ev, args: { deviceCode: string }) => {
    const { result, accessToken } = await pollSuiteDeviceLogin(args?.deviceCode ?? "", configuredSuite());
    if (result.state === "approved" && accessToken) {
      const updated = ctx.store.updateSettings({
        provider: "luminara",
        model: "luminara-code",
        baseUrl: "",
        apiKey: accessToken
      });
      ctx.broadcastSnapshot();
      return {
        ...result,
        saved: true,
        apiKeyHint: updated.apiKeyHint
      };
    }
    return result;
  });

  handleShell("stack:open-suite-verification", async (_ev, args: { url: string }) => {
    try {
      const target = validateEndpointUrl(String(args?.url ?? ""));
      const suiteOrigin = validateEndpointUrl(configuredSuite()).origin;
      if (target.origin !== suiteOrigin) {
        return { ok: false, error: "Verification URL origin does not match configured Luminara Suite." };
      }
      await shell.openExternal(target.toString());
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Invalid verification URL" };
    }
  });
}
