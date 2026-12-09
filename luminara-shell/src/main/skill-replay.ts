import { setTimeout as delay } from "node:timers/promises";
import type { WebContents } from "electron";
import type { WebSkill } from "../shared/types";
import { buildReplayStep } from "./page-scripts";

function webUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export async function replaySkill(
  wc: WebContents,
  skill: WebSkill,
  signal: AbortSignal,
  waitForLoad: () => Promise<void>,
  startGuard: () => void
): Promise<{ ok: boolean; message: string }> {
  const steps = skill.steps;
  const first = webUrl(steps[0]?.url ?? "");
  let completed = 0;
  const stop = () => { if (!wc.isDestroyed()) wc.stop(); };
  const failed = (why: string) => ({ ok: false, message: `${why} (${completed}/${steps.length} steps completed.)` });
  signal.addEventListener("abort", stop, { once: true });
  try {
    await waitForLoad();
    signal.throwIfAborted();
    const start = wc.getURL();
    if (!first || webUrl(start)?.origin !== first.origin) {
      return failed("Open the recorded site before replaying this skill.");
    }
    startGuard();
    let previous = start;
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index];
      signal.throwIfAborted();
      if (wc.isLoadingMainFrame()) await waitForLoad();
      signal.throwIfAborted();
      const expected = webUrl(step.url)?.href;
      const current = wc.getURL();
      if (!expected || wc.isLoadingMainFrame()) return failed("Could not verify the recorded page.");
      if (step.action === "navigate") {
        if (current !== expected) {
          if (current !== previous) return failed("The tab navigated to an unexpected page.");
          const timeout = setTimeout(stop, 5000);
          try {
            await wc.loadURL(expected);
          } finally {
            clearTimeout(timeout);
          }
        }
        signal.throwIfAborted();
        if (wc.getURL() !== expected) return failed("Navigation did not reach the recorded page.");
      } else {
        if (current !== expected) return failed("Open the recorded page before replaying this step.");
        const next = steps[index + 1];
        const followingSubmit = next?.action === "submit" && next.url === step.url ? next.selector : undefined;
        const ran = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: buildReplayStep(step, expected, followingSubmit) }], true);
        if (ran === "submitted") {
          index++;
          completed++;
        } else if (ran !== true) return failed("Could not complete the recorded action.");
      }
      completed += 1;
      previous = expected;
      if (completed < steps.length) await delay(120, undefined, { signal });
    }
    signal.throwIfAborted();
    return { ok: true, message: `Replayed ${completed}/${steps.length} steps from "${skill.name}".` };
  } catch {
    return failed(signal.aborted ? "Replay stopped." : "Replay could not finish.");
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
