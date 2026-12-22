import { createHash } from "node:crypto";
import type { PageSnapshot } from "./bot-brain";
import type { RoutineItem, SettingsPublic } from "../shared/types";

// The fingerprint covers the model input, not the rendered appearance of a page.
export function routineKey(item: RoutineItem, snap: PageSnapshot | null, settings: SettingsPublic) {
  if (!item.onlyChanges || !snap?.captured || !snap.textExcerpt.trim() || !settings.model) return undefined;
  const { provider, model, baseUrl, ollamaHost } = settings;
  const { url, title, textExcerpt, prices, ratings, wordCount, headings, webMcpTools } = snap;
  return createHash("sha256")
    .update(
      JSON.stringify([
        "routine/v1",
        item.spaceId,
        item.botId,
        item.instruction,
        provider,
        model,
        baseUrl,
        ollamaHost,
        url,
        title,
        textExcerpt,
        prices,
        ratings,
        wordCount,
        headings,
        webMcpTools,
      ]),
    )
    .digest("hex");
}

export function singleRun<T>(run: (id: string) => Promise<T>) {
  const running = new Map<string, Promise<T>>();
  return (id: string) => {
    let p = running.get(id);
    if (!p) {
      p = Promise.resolve()
        .then(() => run(id))
        .finally(() => running.delete(id));
      running.set(id, p);
    }
    return p;
  };
}
