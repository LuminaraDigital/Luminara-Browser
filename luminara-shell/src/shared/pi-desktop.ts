import type { MachineInput } from "./machine";

export type PiStatus = { session: number; running: boolean; history: string[]; message: string };
export type PiRequest = { session: number; task?: string; resume?: number };
export const apps = { files: "pcmanfm", writer: "libreoffice --writer", calc: "libreoffice --calc", calculator: "galculator" };
export const actions = ["launch", "click", "double", "key", "type", "scroll", "wait", "done", "ask"] as const;
export type Action = { action: typeof actions[number]; value?: string; x?: number; y?: number };
export const keys: Record<string, string[]> = {
  enter: ["Enter"], escape: ["Escape"], tab: ["Tab"], up: ["ArrowUp"], down: ["ArrowDown"],
  left: ["ArrowLeft"], right: ["ArrowRight"], backspace: ["Backspace"], space: ["Space"],
  selectAll: ["ControlLeft", "KeyA"], find: ["ControlLeft", "KeyF"], open: ["ControlLeft", "KeyO"],
  new: ["ControlLeft", "KeyN"], undo: ["ControlLeft", "KeyZ"], home: ["Home"], end: ["End"]
};

export function requestedText(task: string): string | undefined {
  const matches = [...task.matchAll(/\b(?:type|enter|write|insert)\s+["“]([^"”]+)["”]/gi)];
  return matches.length === 1 ? matches[0][1] : undefined;
}

export function validateAction(raw: Action, goal: string): Action {
  if (!raw || !actions.includes(raw.action) || (raw.value !== undefined && typeof raw.value !== "string"))
    throw Error("Pi could not interpret the next step.");
  const { action, value = "", x, y } = raw;
  if (action === "click" || action === "double") {
    if (![x, y].every(n => typeof n === "number" && Number.isFinite(n) && n > 0 && n < 1000))
      throw Error("Pi could not locate that target.");
  }
  if ((action === "key" && !Object.hasOwn(keys, value)) || (action === "launch" && !Object.hasOwn(apps, value))
      || (action === "scroll" && !["up", "down"].includes(value))) throw Error("That control is unavailable.");
  if (action === "type" && (!value.trim() || value.length > 240 || !goal.includes(value)))
    throw Error("Include the exact text to type in your task.");
  const quoted = requestedText(goal);
  if (action === "type" && quoted && quoted !== value) {
    if (!quoted.includes(value) || quoted.length > 240) throw Error("Pi could not match the quoted text.");
    return { action, value: quoted };
  }
  return { action, value: value.slice(0, 480), x, y };
}

export function attachmentLocation(image: string, name: string): string | null {
  if (!/^debian-live-.*-lxde\.iso$/i.test(image) || !/^[a-z0-9 _().-]{1,140}\.(txt|csv|odt|ods|pdf|png|jpg|jpeg|docx|xlsx)$/i.test(name)) return null;
  return "/media/user/YOUR FILE/";
}

export const chord = (...codes: string[]): MachineInput[] => [
  ...codes.map(code => ({ type: "key" as const, code, down: true })),
  ...codes.reverse().map(code => ({ type: "key" as const, code, down: false }))
];

// Physical US layout. Never use the host clipboard or interpolate user text in launcher commands.
export function strokes(text: string): MachineInput[][] {
  const base = "1234567890-=[]\\;',./ ";
  const shifted = "!@#$%^&*()_+{}|:\"<>?";
  const code = ["Digit1","Digit2","Digit3","Digit4","Digit5","Digit6","Digit7","Digit8","Digit9","Digit0",
    "Minus","Equal","BracketLeft","BracketRight","Backslash","Semicolon","Quote","Comma","Period","Slash","Space"];
  return Array.from(text, c => {
    const shift = /[A-Z]/.test(c) || shifted.includes(c);
    const key = /[a-z]/i.test(c) ? "Key" + c.toUpperCase() : code[(shift ? shifted : base).indexOf(c)];
    if (!key) throw Error("Type this text manually. Pi currently uses a US keyboard layout.");
    return shift ? chord("ShiftLeft", key) : chord(key);
  });
}
