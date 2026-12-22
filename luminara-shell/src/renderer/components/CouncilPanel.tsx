import { useEffect, useRef, useState } from "react";
import { researchSearchUrl } from "../../shared/research-search";
import { analyse, changesSinceReview, localPassages, destination, readResearch, type Research, type Round } from "../../shared/council";
import { MAX_CHAT_SOURCES, type SettingsPublic, type TabRecord } from "../../shared/types";
import { triggerDownload } from "../download";
import { AgentMarkdown } from "./AgentMarkdown";
import "../styles/council.css";

const drafts = new Map<string, string>();
const sessions = new Map<string, Research>();
const empty = (): Research => ({ schema: "luminara.research/v1", sources: [], rounds: [] });
if (typeof window !== "undefined") {
  window.addEventListener("luminara:space-purged", (e) => {
    const id = String((e as CustomEvent).detail);
    drafts.delete(id);
    sessions.delete(id);
  });
}

interface Props {
  space: string;
  settings: SettingsPublic;
  tabs: TabRecord[];
  selected: string[];
  draft: string;
}

export function CouncilPanel({ space, settings, tabs, selected, draft }: Props) {
  const [book, setBook] = useState(() => sessions.get(space) ?? empty());
  const latest = useRef(book);
  const [ids, select] = useState(selected);
  const [question, setQuestion] = useState(drafts.get(space) ?? draft.slice(0, 1200));
  const purgedRef = useRef(false);
  const ask = (text: string) => { if (!purgedRef.current) drafts.set(space, text); setQuestion(text); };
  const [models, choose] = useState([settings.model, "", ""]);
  const [seconds, limit] = useState(45);
  const [notice, report] = useState("");
  const [busy, setBusy] = useState(false);
  const [filter, search] = useState("");
  const jobs = useRef(new Set<string>());
  const active = useRef(true);
  const questionField = useRef<HTMLTextAreaElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const target = destination(settings);
  const members = models.map(m => m.trim()).filter(Boolean);
  const distinct = new Set(members.map(m => m.toLowerCase())).size === members.length;
  const checked = tabs.filter(t => ids.includes(t.id));
  const passages = localPassages(question, book.sources);
  const remaining = MAX_CHAT_SOURCES - book.sources.length;
  const openLink = (url: string) => void window.luminaraShell.openTab(space, url, null, false).catch(() => report("Could not open link."));
  const citeSources = book.sources.map((s, i) => ({ marker: `[S${i + 1}]`, context: `${s.title}\n${s.location}` }));
  const stop = () => jobs.current.forEach(id => void window.luminaraShell.stopCouncil(id));

  function save(value: Research) {
    latest.current = value;
    if (!purgedRef.current) sessions.set(space, value);
    setBook(value);
  }

  useEffect(() => {
    active.current = true;
    purgedRef.current = false;
    const running = jobs.current;
    const onPurged = (e: Event) => {
      if (String((e as CustomEvent).detail) === space) {
        purgedRef.current = true;
        drafts.delete(space);
        sessions.delete(space);
      }
    };
    window.addEventListener("luminara:space-purged", onPurged);
    return () => {
      window.removeEventListener("luminara:space-purged", onPurged);
      active.current = false;
      running.forEach(id => void window.luminaraShell.stopCouncil(id));
      if (running.size && !purgedRef.current) {
        const b = latest.current;
        sessions.set(space, { ...b, rounds: b.rounds.map(r => ({ ...r, reviews: r.reviews.map(m =>
          m.status === "pending" ? { ...m, status: "stopped" as const } : m) })) });
      }
    };
  }, [space]);

  async function capture() {
    setBusy(true);
    try {
      const additions = await window.luminaraShell.captureCouncil(space, checked.map(t => t.id));
      if (!active.current) return;
      const fresh = additions.filter(a => !book.sources.some(s => s.location === a.location && s.excerpt === a.excerpt));
      if (fresh.length) save({ ...book, sources: [...book.sources, ...fresh] });
      report(`Added ${fresh.length}. Skipped ${checked.length - fresh.length} unavailable or already captured pages.`);
      select([]);
      search("");
    } catch { report("Capture failed. Check the current Space and open pages."); }
    finally { setBusy(false); }
  }

  async function load(file: File) {
    setBusy(true);
    try {
      if (file.size > 4_000_000) throw Error();
      const data = readResearch(await file.text());
      if (!active.current) return;
      save(data);
      select([]);
      ask(data.rounds.at(-1)?.question ?? "");
      report("Imported locally. File contents and model identities are unverified.");
    } catch { report("Could not read this file. Choose a v1 research JSON under 4 MB."); }
    finally { setBusy(false); }
  }

  async function run() {
    if (busy || jobs.current.size) return;
    const round: Round = { provider: settings.provider, question: question.trim(), sourceCount: book.sources.length,
      startedAt: new Date().toISOString(), reviews: members.map(model => ({ model, status: "pending", text: "" })) };
    const update = () => save({ ...book, rounds: [...book.rounds, { ...round, reviews: [...round.reviews] }] });
    setBusy(true);
    report("");
    update();
    requestAnimationFrame(() => results.current?.scrollIntoView({ block: "nearest" }));
    await Promise.all(members.map(async (model, i) => {
      const id = crypto.randomUUID();
      jobs.current.add(id);
      try {
        round.reviews[i] = await window.luminaraShell.reviewCouncil({ id, model, seconds, spaceId: space,
          destination: target, sources: book.sources, question: round.question });
      } catch { round.reviews[i] = { model, status: "failed", text: "" }; }
      finally {
        jobs.current.delete(id);
        if (active.current) update();
      }
    }));
    if (active.current) setBusy(false);
  }

  function refine(value: string) {
    ask(value);
    questionField.current?.focus();
    questionField.current?.scrollIntoView({ block: "center" });
  }

  return <section className="council" aria-label="Model Council">
    <strong>Model Council</strong>
    <div>One question, shared evidence, independent answers. Switching tabs or closing this panel stops pending reviews. Reopen Council in this Space to resume research.</div>
    {!book.sources.length && <label>Import a research package into this Space
      <input type="file" accept=".json" disabled={busy} onChange={e => {
        const file = e.target.files?.[0];
        if (file) void load(file);
        e.target.value = "";
      }} />
    </label>}
    {remaining > 0 && <details open={!book.sources.length}>
      <summary>Select open tabs · {checked.length}/{remaining}</summary>
      {tabs.length === 0 && <p>Open a web page or import a package.</p>}
      {tabs.map(t => <label key={t.id}>
        <input type="checkbox" checked={ids.includes(t.id)}
          disabled={busy || (!ids.includes(t.id) && checked.length >= remaining)}
          onChange={e => select(e.target.checked ? [...ids, t.id] : ids.filter(i => i !== t.id))} />
        {t.title || t.url}
      </label>)}
      <button className="pill" disabled={busy || !checked.length || checked.length > remaining} onClick={capture}>Capture selected tabs</button>
    </details>}
    {notice && <div role="status">{notice}</div>}
    {!!book.sources.length && <>
      <strong>Frozen evidence · {book.sources.length}/{MAX_CHAT_SOURCES}</strong>
      <input aria-label="Find in evidence" placeholder="Find in excerpts offline" value={filter} onChange={e => search(e.target.value)} />
      {book.sources.map((s, i) => {
        const hit = !filter || s.excerpt.toLowerCase().includes(filter.toLowerCase());
        return <details key={i} open={!!filter && hit}>
          <summary>[S{i+1}] {s.title}{filter && (hit ? " · match" : " · no match")}
            {book.sources.slice(0,i).some(prev => prev.excerpt === s.excerpt) && " · repeated excerpt"}</summary>
          <div>{s.location} · {s.capturedAt}</div><p>{s.excerpt}</p>
        </details>;
      })}
      <div>Review before sharing. All frozen passages, titles, locations and times go with the question. Exports also contain answers.</div>
      <div>
        <button className="pill" onClick={() => triggerDownload("luminara-research.json", JSON.stringify(book), "application/json")}>Export JSON</button>
        <button className="pill" disabled={busy} onClick={() => {
          sessions.delete(space);
          latest.current = empty();
          setBook(latest.current);
          report(""); drafts.delete(space); setQuestion(""); search(""); select([]);
        }}>Clear session</button>
      </div>
      <label>Yes or no question
        <textarea ref={questionField} rows={3} maxLength={1200} value={question} disabled={busy}
          placeholder="Does the evidence support this claim?" onChange={e => ask(e.target.value)} />
      </label>
      <details>
        <summary>Investigate locally · {passages.length} matching passages</summary>
        <p>Ranked by question words, with identical excerpts counted once. Matches may contradict the claim.</p>
        {passages.map(p => <blockquote key={p.source}>[S{p.source}] {p.text}</blockquote>)}
        {!passages.length && <p>No matching terms. Try a keyword or capture another page.</p>}
        <p>To look for missing evidence, edit the question above and search. Only the question goes to the search engine. Select any new tabs to capture them.</p>
        <button className="pill" disabled={busy || !question.trim()} onClick={() => {
          void window.luminaraShell.openTab(space, researchSearchUrl(question.trim(), settings.searchEngine), null, false)
            .catch(() => report("Could not open search results."));
        }}>Search {settings.searchEngine} for this question</button>
      </details>
      <strong>{target || "Check your provider endpoint in AI Setup"}</strong>
      <div>Enter distinct model IDs supported by this provider. Each request may incur charges. No chat history or earlier answers are sent.</div>
      {models.map((m,i) => <input key={i} value={m} disabled={busy} maxLength={160} aria-label={`Model ${i+1}`}
        placeholder={`Model ${i+1}${i===2 ? " (optional)" : ""}`}
        onChange={e => choose(models.map((v,j) => i===j ? e.target.value : v))} />)}
      {!distinct && <div>Choose different model IDs.</div>}
      <label>Deadline per model <select disabled={busy} value={seconds} onChange={e => limit(Number(e.target.value))}>
        {[15,45,90,180].map(s => <option key={s} value={s}>{s} seconds</option>)}
      </select></label>
      {book.rounds.length >= 10 && <div>Round limit reached. Export before starting a new session.</div>}
      <button className="btn-primary" disabled={busy || !target || !distinct || members.length < 2 || !question.trim() || book.rounds.length >= 10}
        onClick={run}>Send to {members.length} models</button>
      <div ref={results} aria-live="polite">
        {busy && jobs.current.size > 0 && <button className="btn-danger" onClick={stop}>Stop pending reviews</button>}
        {[...book.rounds].reverse().map((r,i) => {
          const { verdict, positions, gaps } = analyse(r, book.sources);
          return <article key={r.startedAt + (book.rounds.length-i)}>
            <strong>Round {book.rounds.length-i} · {verdict}</strong>
            <p>{r.question}</p>
            <div>{r.provider} · {r.startedAt} · S1-S{r.sourceCount}</div>
            <p>Agreement describes model positions. A matching quote only confirms that the text appears in the excerpt.</p>
            {changesSinceReview(book.rounds, book.rounds.length-i-1, book.sources).map(change =>
              <p key={change}><strong>{change}</strong></p>)}
            {gaps.map(g => <div key={g}>• {g}</div>)}
            {r.reviews.map((m,j) => {
              const p = positions[j];
              return <div className="review" key={j}>
                <strong>{m.model} · {p?.stance ?? (m.status === "answered" ? "Unstructured answer" : m.status)}</strong>
                {p ? <>
                  <AgentMarkdown content={p.reason} compact sources={citeSources} onOpenUrl={openLink} />
                  <div>{p.source && `[S${p.source}] `}{p.matched ? "Quote found" : "Quote missing or unmatched"}</div>
                  {p.quote && <blockquote>{p.quote}</blockquote>}
                  {p.next && <><p>{p.next}</p><button className="pill" disabled={busy} onClick={() => refine(p.next)}>Use follow-up</button></>}
                </> : m.text && <AgentMarkdown content={m.text} compact sources={citeSources} onOpenUrl={openLink} />}
              </div>;
            })}
            {r.reviews.some(m => ["failed","timeout","setup","stopped"].includes(m.status)) &&
              <div>
                <p>Completed reviews are saved in this session. Check AI Setup before retrying.</p>
                <strong>Offline matches from this round</strong>
                {localPassages(r.question, book.sources.slice(0,r.sourceCount)).map(p =>
                  <blockquote key={p.source}>[S{p.source}] {p.text}</blockquote>)}
                <p>Keyword matches only. Use Investigate locally to refine the search.</p>
              </div>}
            <button className="pill" disabled={busy} onClick={() => refine(r.question)}>Revisit question</button>
          </article>;
        })}
      </div>
    </>}
  </section>;
}
