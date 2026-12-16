import { MAX_CHAT_SOURCES, type SettingsPublic } from "./types";

export interface Evidence {
  title: string;
  location: string;
  excerpt: string;
  capturedAt: string;
}
export interface Review {
  model: string;
  status: "pending" | "answered" | "failed" | "stopped" | "timeout" | "setup";
  text: string;
}
export interface Round {
  question: string;
  sourceCount: number;
  provider: string;
  startedAt: string;
  reviews: Review[];
}
export interface Research {
  schema: "luminara.research/v1";
  sources: Evidence[];
  rounds: Round[];
}
export interface CouncilRequest {
  id: string;
  spaceId: string;
  destination: string;
  question: string;
  sources: Evidence[];
  model: string;
  seconds: number;
}

export function destination(s: SettingsPublic) {
  const endpoint = s.provider === "ollama" ? s.ollamaHost || "http://127.0.0.1:11434"
    : ["custom", "luminara"].includes(s.provider) ? s.baseUrl : "";
  if (!endpoint) return s.provider;
  try {
    const url = new URL(endpoint);
    if (url.username || url.password || url.search || url.hash) return "";
    return s.provider + " · " + url.origin + url.pathname;
  } catch { return ""; }
}

function bounded(value: unknown, max: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && !value.trim())) throw Error("Invalid field");
  return value;
}

export function readSources(input: unknown): Evidence[] {
  if (!Array.isArray(input) || !input.length || input.length > MAX_CHAT_SOURCES) throw Error("Invalid sources");
  return input.map(s => ({
    title: bounded(s.title, 240), location: bounded(s.location, 500),
    excerpt: bounded(s.excerpt, 1400), capturedAt: bounded(s.capturedAt, 40)
  }));
}

export function readResearch(raw: string): Research {
  if (raw.length > 4_000_000) throw Error("Large file");
  const data = JSON.parse(raw);
  if (data.schema !== "luminara.research/v1" || !Array.isArray(data.rounds) || data.rounds.length > 10) throw Error("Invalid research");
  const sources = readSources(data.sources);
  const rounds = data.rounds.map((r: Round) => {
    if (!Number.isInteger(r.sourceCount) || r.sourceCount < 1 || r.sourceCount > sources.length ||
        !Array.isArray(r.reviews) || r.reviews.length < 2 || r.reviews.length > 3) throw Error("Invalid round");
    const models = new Set<string>();
    const reviews = r.reviews.map((m: Review): Review => {
      const model = bounded(m.model, 160).trim();
      if (models.has(model.toLowerCase()) || !["pending","answered","failed","setup","timeout","stopped"].includes(m.status)) throw Error("Invalid member");
      models.add(model.toLowerCase());
      return { model, status: m.status === "pending" ? "stopped" : m.status, text: bounded(m.text, 16000, true) };
    });
    return { question: bounded(r.question, 1200), sourceCount: r.sourceCount, reviews,
      provider: bounded(r.provider, 600), startedAt: bounded(r.startedAt, 40) };
  });
  return { schema: data.schema, sources, rounds };
}

export function position(review: Review, sources: Evidence[]) {
  if (review.status !== "answered") return null;
  try {
    const p = JSON.parse(review.text.trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\x60{3}$/, ""));
    if (!["yes","no","uncertain"].includes(p.stance)) return null;
    const reason = bounded(p.reason, 6000);
    const quote = bounded(p.quote ?? "", 1400, true).trim();
    const next = bounded(p.next ?? "", 1200, true).trim();
    const source = Number.isInteger(p.source) ? sources[p.source - 1] : undefined;
    const matched = !!source && quote.length >= 12 && source.excerpt.includes(quote);
    return { stance: String(p.stance), reason, quote, source: source ? Number(p.source) : null, matched, next };
  } catch { return null; }
}

export function analyse(round: Round, sources: Evidence[]) {
  const evidence = sources.slice(0, round.sourceCount);
  const positions = round.reviews.map(r => position(r, evidence));
  const yes = positions.filter(p => p?.stance === "yes").length;
  const no = positions.filter(p => p?.stance === "no").length;
  const complete = yes + no === positions.length;
  const verdict = yes && no ? "Disagreement" : complete ? "Agreement · " + (yes ? "yes" : "no")
    : yes + no >= 2 ? "Partial agreement" : "Unresolved";
  const excerpts = new Set(positions.map(p => p?.matched && p.source ? evidence[p.source - 1].excerpt : "").filter(Boolean));
  const gaps = [];
  if (yes && no && positions.some(p => p?.matched && p.stance === "yes" &&
    positions.some(q => q?.matched && q.stance === "no" && q.quote === p.quote))) {
    gaps.push("Opposing answers cite the same words. Compare their interpretations.");
  }
  if (positions.some(p => !p?.matched)) gaps.push("Missing or unmatched quotations");
  if (positions.some(p => p?.stance === "uncertain")) gaps.push("Uncertain judgment");
  if (excerpts.size === 1 && positions.length > 1) gaps.push("Only one distinct excerpt matched");
  if (round.reviews.some(r => r.status === "pending")) return { verdict: "Reviewing", positions, gaps: [] };
  return { verdict, positions, gaps };
}

// Lexical fallback only. Do not infer support from a word match.
export function localPassages(question: string, sources: Evidence[]) {
  const words = (v: string) => v.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const ignore = new Set(["the","is","are","that","this","do","does","can","will","with","from","and","for","was","have","has"]);
  const terms = new Set(words(question).filter(w => !ignore.has(w) && (w.length > 2 || /\d/.test(w))));
  const seen = new Set<string>();
  const passages = sources.flatMap((s,i) => {
    if (seen.has(s.excerpt)) return [];
    seen.add(s.excerpt);
    const matches = s.excerpt.split(/(?<=[.!?])\s+/).map(text => {
      const hits = [...new Set(words(text))].filter(w => terms.has(w));
      return { source: i+1, text, hits };
    });
    const best = matches.sort((a,b) => b.hits.length - a.hits.length)[0];
    return best?.hits.length ? [best] : [];
  });
  return passages.sort((a,b) => b.hits.length - a.hits.length).slice(0,3);
}

export function changesSinceReview(rounds: Round[], index: number, sources: Evidence[]) {
  const round = rounds[index];
  const previous = rounds.slice(0, index).reverse().find(r =>
    r.question === round.question && r.provider === round.provider);
  if (!previous) return [];
  return round.reviews.flatMap(review => {
    const earlier = previous.reviews.find(m => m.model === review.model);
    if (!earlier) return [];
    const from = position(earlier, sources.slice(0, previous.sourceCount));
    const to = position(review, sources.slice(0, round.sourceCount));
    if (!from || !to || from.stance === to.stance) return [];
    const context = previous.sourceCount === round.sourceCount ? "same excerpts" : "different evidence set";
    return [`${review.model} changed from ${from.stance} to ${to.stance} · ${context}`];
  });
}
