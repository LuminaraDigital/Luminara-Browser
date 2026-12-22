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

export interface RemyTrailNote {
  at: string;
  surface: Surface;
  title: string;
  action: string;
  result: string;
}

const SURFACES = new Set<string>(["desktop", "browser", "windows", "machine"]);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function isValidIsoTimestamp(s: string): boolean {
  const m = ISO_DATE_RE.exec(s);
  if (!m) return false;
  const [, y, mo, d, hh = "00", mm = "00", ss = "00"] = m;
  const yn = Number(y), mon = Number(mo), dn = Number(d), hn = Number(hh), mn = Number(mm), sn = Number(ss);
  if (mon < 1 || mon > 12 || dn < 1 || dn > 31 || hn > 23 || mn > 59 || sn > 60) return false;
  const utcDay = new Date(Date.UTC(yn, mon - 1, dn));
  return utcDay.getUTCFullYear() === yn && utcDay.getUTCMonth() === mon - 1 && utcDay.getUTCDate() === dn && !Number.isNaN(Date.parse(s));
}

export function mergeRemyTrail(raw: string, existing: RemyTrailNote[] = []): { notes: RemyTrailNote[]; added: number } {
  if (typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > 512 * 1024) {
    throw new Error("Trail file is too large.");
  }
  const parsed = JSON.parse(raw) as { schema?: unknown; notes?: unknown };
  if (!parsed || parsed.schema !== "luminara.remy/v1" || !Array.isArray(parsed.notes)) {
    throw new Error("Expected a luminara.remy/v1 trail JSON file.");
  }
  const seen = new Set(existing.map((n) => JSON.stringify([n.at, n.surface, n.title, n.action, n.result])));
  const merged = [...existing];
  let added = 0;
  for (const item of parsed.notes) {
    if (!item || typeof item !== "object") throw new Error("Invalid trail note.");
    const { at, surface, title, action, result } = item as Record<string, unknown>;
    const cleanAt = typeof at === "string" ? at.trim() : "";
    if (
      !cleanAt || cleanAt.length > 64 || !isValidIsoTimestamp(cleanAt) ||
      typeof surface !== "string" || !SURFACES.has(surface) ||
      typeof title !== "string" || title.length > 240 ||
      typeof action !== "string" || !action.trim() || action.length > 800 ||
      typeof result !== "string" || result.length > 1200
    ) {
      throw new Error("Invalid trail note fields.");
    }
    const clean: RemyTrailNote = { at: cleanAt, surface: surface as Surface, title, action, result };
    const key = JSON.stringify([clean.at, clean.surface, clean.title, clean.action, clean.result]);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(clean);
      added++;
    }
  }
  return { notes: merged.slice(-30), added };
}

export function parseRemyTrail(raw: string, existing: RemyTrailNote[] = []): RemyTrailNote[] {
  return mergeRemyTrail(raw, existing).notes;
}
