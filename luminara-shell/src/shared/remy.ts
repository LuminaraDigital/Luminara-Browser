import { checked, type Gesture } from "./remy-actions";
export type Surface = "desktop" | "browser" | "windows" | "machine";
export interface Choice { label: string; action: string }
export interface Observation {
  id: string;
  surface: Surface;
  title: string;
  text: string;
  choices: Choice[];
  expires: number;
  image?: string;
}
export interface Suggestion { gesture?:Gesture; index: number; reason: string; point?: [number, number] }
export type RemyRequest =
  | { op:"windows" }
  | { op:"desktop" }
  | { op: "gesture"; id:string; gesture:Gesture }
  | { op: "research"; id:string; goal:string; destination:string; steps:number }
  | { op: "observe"; surface: Surface; target: string }
  | { op: "suggest"; id: string; goal: string; destination: string }
  | { op: "approve"; id: string; index: number }
  | { op: "stop" };
export interface RemyReply {
  error?: string;
  windows?: { id: string; label: string }[];
  view?: Observation;
  suggestion?: Suggestion;
  result?: string;
  history?: string[];
}
export type RemyCall = (space: string, request: RemyRequest) => Promise<RemyReply>;

export function suggestion(raw: string, choices: Choice[], vision: boolean, goal=""): Suggestion {
  const parsed = JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\x60{3}$/, ""));
  const { index, reason, point } = parsed;
  if (!Number.isInteger(index) || index < -1 || index >= choices.length || typeof reason !== "string" || !reason.trim())
    throw Error("Unknown action");
  if(parsed.gesture!=null) {
    if(!vision || index!==-1 || point!=null) throw Error("Conflicting action");
    const gesture=checked(parsed.gesture);
    if(gesture.kind==="type" && !goal.includes('"'+gesture.text+'"')) throw Error("Quote the exact text");
    return {index,reason:reason.slice(0,800),gesture};
  }
  if (point !== undefined && point !== null) {
    if (!vision || index !== -1 || !Array.isArray(point) || point.length !== 2 ||
        !point.every(n => Number.isInteger(n) && n >= 0 && n <= 1000)) throw Error("Invalid point");
    return { index: choices.length, reason: reason.slice(0, 800), point: [point[0],point[1]] };
  }
  return { index, reason: reason.slice(0, 800) };
}

export function localChoice(goal: string, choices: Choice[]) {
  const terms = new Set(goal.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu));
  let best = 0, index = -1;
  choices.forEach((c,i) => {
    const text = (c.action + " " + c.label).toLowerCase();
    const score = [...terms].filter(t => text.includes(t)).length;
    if (score > best) { index = i; best = score; }
  });
  return index;
}
