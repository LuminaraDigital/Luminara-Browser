import { localPassages } from "./council";
import { related } from "./social";
export type Target = { id: string; url: string; selection?: boolean };
export type Reading = { excerpt: string; title: string; hash: string; at: string; adapter: string; gap: string; links?: string[] };
export type Lead = Reading & {
  url: string;
  note: string;
  quote: string;
  state: "open" | "accepted" | "deferred";
  suggestion: string;
  modelKey: string;
};
export type Board = { schema: "luminara.board/v1"; question: string; leads: Lead[]; pending?: string[] };
export const emptyBoard = (): Board => ({ schema: "luminara.board/v1", question: "", leads: [] });
export function webAddress(raw: string) {
  try {
    const u = new URL(raw);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password && raw.length <= 4096;
  } catch {
    return false;
  }
}
export function parseBoard(raw: string): Board {
  const b = JSON.parse(raw);
  const field = (s: unknown, n: number) => {
    if (typeof s !== "string" || s.length > n) throw Error("Invalid field");
    return s;
  };
  if (b.schema !== "luminara.board/v1" || !Array.isArray(b.leads) || b.leads.length > 100) throw Error("Invalid board");
  const seen = new Set();
  const leads = b.leads.map((l: Lead): Lead => {
    const url = field(l.url, 4096);
    if (!webAddress(url) || seen.has(url) || !["open", "accepted", "deferred"].includes(l.state)) throw Error("Invalid source");
    seen.add(url);
    if (l.state === "accepted" && (!l.quote.trim() || !l.excerpt.includes(l.quote) || l.gap)) throw Error("Missing evidence");
    if (l.state !== "open" && !l.note.trim()) throw Error("Missing reason");
    return {
      url,
      state: l.state,
      title: field(l.title, 240),
      excerpt: field(l.excerpt, 1400),
      hash: field(l.hash, 64),
      at: field(l.at, 40),
      adapter: field(l.adapter, 80),
      links: Array.isArray(l.links) ? related(url, l.links) : [],
      gap: field(l.gap, 200),
      note: field(l.note, 1200),
      quote: field(l.quote, 1400),
      suggestion: field(l.suggestion, 8000),
      modelKey: field(l.modelKey, 2000),
    };
  });
  const pending = b.pending ?? [];
  if (!Array.isArray(pending) || pending.length > 5 || !pending.every((u: unknown) => typeof u === "string" && webAddress(u)))
    throw Error("Invalid checkpoint");
  return { schema: b.schema, question: field(b.question, 1200), leads, pending };
}

export function record(b: Board, url: string, r: Reading): Board {
  const old = b.leads.find((l) => l.url === url);
  if (!old && b.leads.length >= 100) throw Error("Board full");
  const fresh: Lead = { url, ...r, state: "open", note: old?.note ?? "", quote: "", suggestion: "", modelKey: "" };
  if (old && r.gap) Object.assign(fresh, old, { gap: r.gap, state: "open", suggestion: "", modelKey: "" });
  else if (old && old.hash === r.hash && old.excerpt === r.excerpt && old.adapter === r.adapter) Object.assign(fresh, old, r);
  else fresh.quote = localPassages(b.question, [{ title: r.title, location: url, excerpt: r.excerpt, capturedAt: r.at }])[0]?.text ?? "";
  return {
    ...b,
    pending: b.pending?.filter((u) => u !== url),
    leads: old ? b.leads.map((l) => (l === old ? fresh : l)) : [...b.leads, fresh],
  };
}
export function boardStatus(b: Board) {
  if (b.pending?.length) return "Partial · " + b.pending.length + " pending";
  if (!b.leads.length) return "No sources yet";
  const open = b.leads.filter((l) => l.state === "open").length;
  return open ? "Partial · " + open + " to check" : b.leads.some((l) => l.state === "deferred") ? "Partial · deferred questions" : "Reviewed";
}
export function boardText(b: Board) {
  return [b.question, boardStatus(b), ...b.leads.map((l) => [l.state, l.title, l.url, l.at, l.gap, l.note, l.quote].filter(Boolean).join("\n"))].join(
    "\n\n",
  );
}
