import { setTimeout as wait } from "node:timers/promises";
import { requestedText, attachmentLocation, apps, chord, keys, strokes, type Action, type PiRequest, type PiStatus } from "../shared/pi-desktop";
import type { MachineInput } from "../shared/machine";
import type { MachineManager } from "./machine";
import { randomBytes } from "node:crypto";
import { decide, surface, filesVisible } from "./pi-vision";

export function desktopPilot(manager: MachineManager, space: () => string, publish: (status: PiStatus) => void) {
  let active: { controller: AbortController; session: number; owner: string; history: string[] } | null = null;

  function stop(session?: number) {
    if (!active || (session !== undefined && session !== active.session)) return;
    const { controller, session: id, history, owner } = active;
    active = null;
    controller.abort();
    if (owner === space()) publish({ session: id, running: false, history, message: "Stopped · You have control" });
  }
  function stopSpace(targetSpace: string) {
    if (active?.owner === targetSpace) stop();
  }

  async function run({ session, task, resume }: PiRequest) {
    if (task === undefined) return stop(session);
    const owner = space(), state = manager.state(owner);
    if (active || state.phase !== "running" || session !== state.startedAt || typeof task !== "string" || !task.trim() || task.length > 600)
      throw Error("Start one task at a time in the current machine.");
    const history: string[] = [], controller = new AbortController(), { signal } = controller;
    const previous = resume === undefined ? undefined : state.memory?.find(t => t.at === resume && t.task === task);
    if (resume !== undefined && (!previous || !state.persistent)) throw Error("Task no longer available.");
    // A resumed task owns the original selector entry, including during another interruption.
    const at = previous?.at ?? Date.now();
    const sameDesktop = previous?.session === (state.desktopId ?? session);
    if (previous && sameDesktop) history.push(...previous.steps.slice(-5));
    let file = previous?.file;
    const checkpoint = (result: string) => {
      if (state.persistent) manager.checkpoint(owner, { at, session, task, steps: history.slice(-12), result, file });
    };
    active = { controller, session, owner, history };
    const guard = () => {
      signal.throwIfAborted();
      if (space() !== owner || !manager.isRunning(owner, session)) throw Error("Machine changed. Pi stopped.");
    };
    const show = (message: string, running = true) => {
      guard();
      try { checkpoint(running ? "Interrupted · " + message : message); }
      catch {
        if (running) throw Error("Task memory could not be written. Check available space.");
        message += " · Task memory unavailable.";
      }
      publish({ session, running, history: [...history], message });
    };
    const sleep = (ms: number) => wait(ms, undefined, { signal });
    const input = async (events: MachineInput[]) => {
      guard();
      await manager.input(owner, events);
    };
    const capture = async () => {
      guard();
      const frame = await manager.frame(owner, "");
      guard();
      if (!frame) throw Error("No picture from the machine.");
      return frame;
    };
    const type = async (text: string) => {
      for (const stroke of strokes(text)) { await input(stroke); await sleep(58); }
    };
    // A cold office launch can show a splash, then return to the file manager for several seconds.
    const waitForOffice = async () => {
      show("Waiting for LibreOffice…");
      for (let i = 0; i < (state.full ? 210 : 45); i++) {
        await sleep(1000);
        const { rgb } = await capture();
        let bright = 0;
        for (let j = 0; j < rgb.length; j += 303) if (rgb[j] > 222 && rgb[j+1] > 222 && rgb[j+2] > 222) bright++;
        if (bright * 303 > rgb.length * 0.52) { await sleep(1100); return; }
      }
    };
    const inspect = async () => {
      for (let n = 0; n < 3; n++) {
        show("Checking for dialogs…");
        let kind: string;
        try { kind = await surface(await capture(), signal); }
        catch {
          guard();
          if (n === 2) throw Error("Local vision is unavailable. Resume after checking Ollama.");
          show("Reconnecting to local vision…");
          await sleep(1500);
          continue;
        }
        if (kind === "tip") {
          history.push("Dismiss tip");
          await input(chord("Escape"));
        } else if (kind !== "loading") return kind;
        await sleep(1200);
      }
      throw Error("Still waiting for the desktop. Resume when ready.");
    };
    const launcher = async (before: string) => {
      await input(chord("AltLeft","F2"));
      if (!state.full) {
        await sleep(950);
        if ((await capture()).id === before) throw Error("No launcher appeared. Wait for the Linux desktop or open the app manually.");
        return;
      }
      show("Waiting for the app launcher…");
      for (let i = 0; i < 4; i++) {
        await sleep(1500);
        const picture = await capture();
        if (picture.id !== before && await surface(picture,signal,true) === "launcher") return;
      }
      throw Error("Pi could not confirm an empty app launcher. Check the desktop before retrying.");
    };
    const typed = new Set<string>();
    const timeout = setTimeout(() => stop(session), 5 * 60_000);
    try {
      const saving = /^(?:please )?save (?:a |the |my )?(?:writer copy|document|file|copy)(?: to luminara)?[.!]?$/i.test(task);
      if (saving && !state.persistent) throw Error("Start with Keep files enabled to save a Writer copy.");
      if (saving && !/^debian-live-.*-lxde\.iso$/i.test(state.image?.name ?? "")) throw Error("Save manually to the LUMINARA drive on this system.");
      const folder = "/media/user/LUMINARA/";
      const restored = file && await manager.workspace.verified(owner, file) ? file : undefined;
      if (saving && !restored) {
        if (file) throw Error("Could not find the earlier copy. Check LUMINARA before saving again.");
        const current = await inspect();
        const pending = current === "saveAs" && sameDesktop && previous?.steps.includes("Save As");
        if (!pending && current !== "writer") throw Error("Bring the Writer document to the front and resume.");
        const name = "pi" + randomBytes(3).toString("hex") + ".odt";
        if (await manager.workspace.verified(owner, name)) throw Error("Name in use. Try saving a new copy.");
        history.push("Save As");
        if (!pending) {
          show("Preparing a new copy…");
          await input(chord("ControlLeft","ShiftLeft","KeyS"));
          await sleep(1400);
          let dialog = await inspect();
          for (let n=0; state.full && n<6 && (dialog==="writer" || dialog==="other"); n++) {
            show("Waiting for the filename field…");
            await sleep(2200);
            dialog = await inspect();
          }
          if (dialog !== "saveAs") throw Error("Check the Save As dialog. No name entered.");
        }
        await input(chord("ControlLeft","KeyA"));
        await type(folder + name);
        await sleep(650);
        file = name;
        show("Saving " + name + "…");
        await input(chord("Enter"));
        for (let j = 0; j < 40; j++) {
          await sleep(1000);
          if (await manager.workspace.verified(owner, name)) {
            history.push("Found copy on drive");
            show("Saved " + name + " on LUMINARA. Select this task to reopen it.", false);
            return;
          }
          if (j === 3 && await inspect() !== "writer") throw Error("Check the save dialog. Pi will not approve replacements.");
        }
        throw Error("Could not verify the copy on LUMINARA. Check the drive before closing.");
      }
      if (restored) {
        show("Reopening " + restored + "…");
        const before = await capture();
        await launcher(before.id);
        await type("libreoffice " + folder + restored);
        await input(chord("Enter"));
        history.push("Open " + restored);
        await waitForOffice();
        show(await inspect() === "writer" ? "Writer opened. Check " + restored + " before editing." : "Check the desktop before continuing.", false);
        return;
      }
      if (previous) {
        if (sameDesktop) {
          const literal = requestedText(task);
          if (literal && history.includes("Type requested text")) typed.add(literal);
        } else {
          history.push("Fresh desktop. Recheck previous progress: " + previous.steps.slice(-4).join(", "));
        }
      }
      const attached = /^(?:please )?(?:open|view|show|read) (?:my |the )?(?:attached |shared |selected )?(?:file|document)\.?$/i.test(task.trim());
      if (attached && !state.file) throw Error("No file attached. Choose one in setup before starting the machine.");
      const app = /^(?:please )?(?:open|launch|start) (?:the )?(?:libreoffice )?(writer|calc|calculator|files|file manager)\.?$/i.exec(task.trim())?.[1].toLowerCase();
      const location = attached && state.file ? attachmentLocation(state.image?.name ?? "", state.file.name) : null;
      let observeOnly = /^(?:describe|read|summari[sz]e|what|which|where|is |are |how many|tell me)/i.test(task.trim()) && !attached;
      let first: Action | undefined = attached || app ? { action: "launch", value: attached || app === "file manager" ? "files" : app } : undefined;
      let repeats = 0;
      for (let i = 0; i < 12; i++) {
        show("Looking at the desktop…");
        const frame = await capture();
        let next = first;
        if (!next) {
          try {
            next = await decide(frame, task, history, signal, observeOnly);
          }
          catch (error) {
            if (!(error instanceof Error) || !/could not locate|could not read the model|vision unavailable|could not interpret/.test(error.message)) throw error;
            await sleep(1100);
            show("Checking keyboard alternatives…");
            next = await decide(await capture(), task, history, signal, observeOnly, true);
          }
        }
        first = undefined;
        guard();
        const { action, value = "", x, y } = next;
        if (action === "done" || action === "ask") {
          const literal = requestedText(task);
          if (action === "done" && literal) {
            if (!typed.has(literal)) { show("Pi could not confirm the requested text. Check the document.", false); return; }
            show("Reading back the document…");
            const check = await decide(await capture(), "Transcribe the visible document body exactly into value. No toolbars or commentary.", [], signal, true);
            const content = check.value ?? "";
            const matches = check.action === "done" ? content.split(literal).length - 1 : 0;
            show(matches === 1 ? "Pi read the requested text on screen." : matches > 1
              ? "Text sent. Pi found multiple matches. Check the document before typing again."
              : "Text sent. Pi could not verify one exact copy on screen.", false);
            return;
          }
          show((action === "ask" ? "Over to you · " : "Pi · ") + (value || "Check the desktop."), false);
          return;
        }
        if (action === "type" && typed.has(value)) {
          show("Text already entered. Check the document before continuing.", false);
          return;
        }
        const description = action === "click" || action === "double" ? (action === "double" ? "Double-click" : "Click") + " at " + x + ", " + y
          : action === "type" ? "Type requested text" : action === "launch" ? "Open " + value
          : action === "key" ? "Press " + value : action === "wait" ? "Wait for desktop" : "Scroll " + value;
        repeats = history.at(-1) === description ? repeats + 1 : 0;
        if (repeats >= 2) {
          if (action === "wait" && repeats < 5) { await sleep(2000); continue; }
          if (action !== "wait" && !observeOnly && !history.includes("Retry with keyboard")) {
            history.push("Retry with keyboard");
            show("Trying a keyboard alternative…");
            first = await decide(await capture(), task, history, signal, false, true);
            if (first.action !== action || first.value !== value) { repeats = 0; continue; }
          }
          throw Error("Pi paused after repeated steps. Check the desktop and resume.");
        }
        show(description);
        await sleep(360);
        if (action === "launch") {
          if (app && state.full && value === "files" && await filesVisible(frame, signal)) {
            show("File manager is already open.", false);
            return;
          }
          await launcher(frame.id);
          await type(apps[value as keyof typeof apps]);
          await input(chord("Enter"));
          if (app) observeOnly = true;
          if (app && state.full && value === "files") {
            history.push(description);
            show("Waiting for the file manager…");
            for (let j = 0; j < 6; j++) {
              await sleep(2200);
              if (await filesVisible(await capture(), signal)) {
                show("File manager is open.",false);
                return;
              }
            }
            throw Error("Pi could not verify the file manager. Check the desktop.");
          }
          if (location && value === "files") {
            history.push(description);
            show("Finding YOUR FILE…");
            await sleep(2600);
            const before = await capture();
            await input(chord("ControlLeft", "KeyL"));
            await sleep(450);
            if ((await capture()).id === before.id) throw Error("Select YOUR FILE in the guest file manager.");
            show("Opening the attached document…");
            await type(location);
            await input(chord("Enter"));
            await sleep(950);
            history.push("Find YOUR FILE");
            show("Selecting the document…");
            const folder = await capture();
            await input(chord("Home"));
            await sleep(500);
            if ((await capture()).id === folder.id) throw Error("Select the file in YOUR FILE to continue.");
            await input(chord("Enter"));
            history.push("Open attachment");
            observeOnly = true;
            if (/\.(txt|csv|odt|ods|docx|xlsx)$/i.test(state.file?.name ?? "")) await waitForOffice();
            else await sleep(4000);
            continue;
          }
        } else if (action === "key") await input(chord(...keys[value]));
        else if (action === "type") {
          await sleep(550);
          await type(value);
          typed.add(value);
          if (/^(?:please )?(?:type|enter|write) /i.test(task.trim()) && !/\bthen\b/i.test(task)) observeOnly = true;
        }
        else if (action === "scroll") await input([{ type: "wheel", up: value === "up" }]);
        else if (action === "click" || action === "double") {
          await input([{ type: "move", x: x! / 1000, y: y! / 1000 }]);
          await sleep(150);
          for (let j = 0; j < (action === "double" ? 2 : 1); j++) {
            await input([{ type: "button", button: 0, down: true }]);
            try { await sleep(55); }
            finally {
              if (manager.isRunning(owner, session)) await manager.input(owner, [{ type: "button", button: 0, down: false }]);
            }
            await sleep(90);
          }
        }
        history.push(description);
        show("Checking the result…");
        if (action === "launch" && (value === "writer" || value === "calc")) {
          await waitForOffice();
          if (await inspect() === "blocked") throw Error("Check the dialog before continuing.");
        }
        else if (action === "key" && value === "new") await sleep(4500);
        else await sleep(action === "launch" ? state.full ? 7000 : 3000 : 1100);
      }
      show("Step limit reached. Review the desktop before continuing.", false);
    } catch (error) {
      if (!signal.aborted && space() === owner && manager.isRunning(owner, session))
        show(error instanceof Error ? error.message : "Pi stopped. Try again.", false);
    } finally {
      clearTimeout(timeout);
      if (active?.controller === controller) active = null;
    }
  }
  return { run, stop, stopSpace };
}
