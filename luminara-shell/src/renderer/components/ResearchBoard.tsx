import { useEffect, useRef, useState } from "react";
import type { SettingsPublic, TabRecord } from "../../shared/types";
import { destination, position } from "../../shared/council";
import { SocialSearch } from "./SocialSearch";
import { AgentShare } from "./AgentShare";
import { socialTarget } from "../../shared/social";
import { boardStatus, boardText, emptyBoard, parseBoard, record, webAddress, type Board, type Lead } from "../../shared/board";
import { triggerDownload } from "../download";
import { importCopy, exportCopy } from "../portable";
import "../styles/work.css";

type Props = { space: string; tabs: TabRecord[]; settings: SettingsPublic; open: (url: string) => void };
export function ResearchBoard({ space, tabs, settings, open }: Props) {
  const api = window.luminaraShell;
  const [b, set] = useState(emptyBoard);
  const [selected, pick] = useState<string[]>([]);
  const [busy, working] = useState(false);
  const [ready, loaded] = useState(false);
  const [persist, remember] = useState(false);
  const [status, say] = useState("");
  const [incoming, preview] = useState<Board | null>(null);
  const [confirm, confirmDelete] = useState(false);
  const generation = useRef(0),
    grant = useRef(""),
    job = useRef("");
  const eligible = tabs.filter((t) => t.spaceId === space && webAddress(t.url));
  const targets = eligible.filter((t) => selected.includes(JSON.stringify([t.id, t.url])));
  const endpoint = destination(settings);
  const key = (l: Lead) => JSON.stringify(["review-v1", endpoint, settings.model, b.question, l.hash]);
  function cancel() {
    generation.current++;
    if (grant.current) void api.stopBoard(grant.current);
    if (job.current) void api.stopCouncil(job.current);
    grant.current = job.current = "";
  }
  useEffect(() => {
    let alive = true;
    api
      .boardFile(space)
      .then((raw) => {
        if (!alive) return;
        if (raw) {
          set(parseBoard(raw));
          remember(true);
        }
        loaded(true);
      })
      .catch(() => {
        if (alive) say("Board locked or unreadable. Saved data has been preserved.");
      });
    return () => {
      alive = false;
      cancel();
    };
  }, [space]);
  function change(next: Board, save = persist) {
    set(next);
    confirmDelete(false);
    if (save) void api.boardFile(space, JSON.stringify(next)).catch(() => say("Could not save. Export a copy before leaving."));
  }
  function edit(l: Lead, patch: Partial<Lead>) {
    change({ ...b, leads: b.leads.map((x) => (x === l ? { ...x, ...patch } : x)) });
  }
  async function investigate(list: TabRecord[], selection = false) {
    working(true);
    const run = ++generation.current;
    let next = b,
      token = "";
    try {
      token = await api.grantBoard(
        space,
        list.map(({ id, url }) => ({ id, url, selection })),
      );
      if (run !== generation.current) return;
      grant.current = token;
      const pending = [...new Set([...(b.pending ?? []), ...list.map((t) => t.url)])];
      if (pending.length > 5 || new Set([...b.leads.map((l) => l.url), ...pending]).size > 100) throw Error("Board full");
      next = { ...b, pending };
      change(next);
      const queue = list.slice();
      const worker = async () => {
        while (queue.length && run === generation.current) {
          const tab = queue.shift()!;
          say("Reading " + new URL(tab.url).hostname);
          const r = await api.readBoard(token, tab.id);
          if (run !== generation.current) return;
          next = record(next, tab.url, r);
          change(next);
        }
      };
      const completed = await Promise.allSettled([worker(), worker()]);
      if (run !== generation.current) return;
      if (completed.some((x) => x.status === "rejected")) throw Error("Partial");
      pick([]);
      say("Read " + list.length + " pages locally. Check each passage before accepting.");
    } catch {
      if (run === generation.current) say("Stopped. Check the selected tabs, remove duplicate URLs or retry the remaining pages.");
    } finally {
      if (token) void api.stopBoard(token);
      if (run === generation.current) {
        working(false);
        grant.current = "";
      }
    }
  }
  const reviewable=b.leads.filter(l=>!l.gap&&l.excerpt&&l.state==="open"&&l.modelKey!==key(l)).slice(0,5);
  async function review(list:Lead[]) {
    const run = ++generation.current;
    working(true);
    let updated=b;
    try {
      for (const [index,l] of list.entries()) {
        say("Reviewing "+(index+1)+" of "+list.length+"…");
        const sources = [{ title: l.title, location: new URL(l.url).origin, excerpt: l.excerpt, capturedAt: l.at }];
        job.current = crypto.randomUUID();
        const result = await api.reviewCouncil({
          sources, model:settings.model, question:b.question, destination:endpoint, seconds:45, id:job.current, spaceId:space
        });
        if (run !== generation.current) return;
        const p = position(result, sources);
        if (!p?.matched) throw Error();
        updated={...updated,leads:updated.leads.map(x=>x===l?{...x,state:"open",quote:p.quote,
          suggestion:p.stance+" · "+p.reason+" "+p.next,modelKey:key(l).slice(0,2000)}:x)};
        change(updated);
      }
      say("Quotes matched. Check whether they support each claim.");
    } catch {
      if (run === generation.current) say("Review stopped at an unverified result. Earlier matches kept. Continue manually or retry.");
    } finally {
      if (run === generation.current) {
        working(false);
        job.current = "";
      }
    }
  }
  const pending = eligible.filter((t) => b.leads.some((l) => l.url === t.url && !!l.gap));
  const resume = (b.pending ?? []).flatMap((url) => eligible.filter((t) => t.url === url).slice(0, 1));
  const checked = b.leads.filter((l) => l.state === "accepted").length;
  return (
    <details className="studio-card work" data-board="">
      <summary>Research Board · {boardStatus(b)}</summary>
      <div role="status">{status}</div>
      {busy && (
        <button
          className="btn-danger"
          onClick={() => {
            cancel();
            working(false);
            say("Stopped. Completed readings kept.");
          }}
        >
          Stop
        </button>
      )}
      <fieldset disabled={busy || !ready}>
        <label>
          What do you want to verify?
          <input
            className="field-input"
            value={b.question}
            maxLength={1200}
            placeholder="Which plans include offline access?"
            onChange={(e) =>
              change({ ...b, question: e.target.value, leads: b.leads.map((l) => ({ ...l, state: "open", suggestion: "", modelKey: "" })) })
            }
          />
        </label>
        <small>
          Choose up to five open pages. Read title, URL, up to 1,400 characters and eight related social links per page once within 30 seconds. No model calls during capture.
        </small>
        <SocialSearch space={space}/>
        {!!b.pending?.length && (
          <article>
            <strong>Unfinished readings</strong>
            {b.pending.map((url) => (
              <small key={url}>{url}</small>
            ))}
            <div className="work-row">
              <button className="btn-primary" disabled={!resume.length} onClick={() => investigate(resume)}>
                Resume {resume.length} open pages
              </button>
              <button className="btn-ghost" onClick={() => change({ ...b, pending: [] })}>
                Clear pending list
              </button>
            </div>
          </article>
        )}
        <div className="work-options">
          {eligible.map((t) => {
            const id = JSON.stringify([t.id, t.url]);
            return (
              <label key={id} title={t.url}>
                <input
                  type="checkbox"
                  checked={selected.includes(id)}
                  disabled={!selected.includes(id) && (targets.length >= 5 || targets.some((x) => x.url === t.url))}
                  onChange={(e) => pick(e.target.checked ? [...selected, id] : selected.filter((x) => x !== id))}
                />
                {new URL(t.url).hostname} · {t.title} {t.hibernated ? "(sleeping)" : t.loading ? "(loading)" : ""}
              </label>
            );
          })}
        </div>
        <div className="work-row">
          <button className="btn-primary" disabled={!b.question.trim() || !targets.length || !!b.pending?.length} onClick={() => investigate(targets)}>
            Investigate selected tabs ({targets.length})
          </button>
          {!!pending.length && (
            <button className="btn-ghost" onClick={() => investigate([...new Map(pending.map((t) => [t.url, t])).values()].slice(0, 5))}>
              Retry open gaps (up to 5)
            </button>
          )}
          <button
            className="btn-ghost"
            disabled={persist || !settings.encryptionAvailable}
            onClick={() => {
              remember(true);
              change(b, true);
            }}
          >
            {persist ? "Auto-save on" : "Save in this Space"}
          </button>
        </div>
        <small>
          {persist ? "Encrypted checkpoints stay until deleted." : "Unsaved work clears when you leave Lens."} Exports include full URLs and excerpts.{" "}
          {checked} accepted.
        </small>
        <AgentShare space={space} kind="research" rows={b.leads.filter(l=>!l.gap).map(l=>({title:l.title,source:new URL(l.url).origin,text:l.excerpt}))}/>
        {reviewable.length>1 && settings.model && endpoint && b.question.trim() && <details>
          <summary>Review new evidence together · {reviewable.length} sources</summary>
          <p>Each call shares the question and one page’s title, origin, capture time and excerpt. Stops at the first unverified result.</p>
          {reviewable.map(l=><div key={l.url}>{new URL(l.url).origin} · {l.title}</div>)}
          <button className="btn-ghost" onClick={()=>review(reviewable)}>Send to {endpoint} · {settings.model} (up to {reviewable.length} calls)</button>
        </details>}
        {(["Findings", "Still checking", "Couldn’t read"] as const).map((group) => {
          const items = b.leads.filter((l) => (l.gap ? "Couldn’t read" : l.state === "accepted" ? "Findings" : "Still checking") === group);
          return (
            !!items.length && (
              <section key={group}>
                <h3>
                  {group} · {items.length}
                </h3>
                {items.map((l) => {
                  const tab = eligible.find((t) => t.url === l.url);
                  return (
                    <article key={l.url}>
                      <button className="btn-ghost" title={l.url} onClick={() => open(l.url)}>
                        {l.title}
                      </button>
                      <small>
                        {new URL(l.url).hostname} · {l.adapter} · {l.at} · {l.state}
                      </small>
                      {!tab && <strong>Source unavailable · saved reading only</strong>}
                      {l.gap && <strong>{l.gap}. Any earlier text below is stale.</strong>}
                      {socialTarget(new URL(l.url)) && <small>Visible text only. Audio and video have not been verified.</small>}
                      {tab && socialTarget(new URL(l.url))?.kind && (
                        <details>
                          <summary>Wrong passage or missing text?</summary>
                          <small>Highlight a passage in the source tab and return here. Check the result before accepting it. This replaces the current reading.</small>
                          <button className="btn-ghost" onClick={() => investigate([tab], true)}>Read highlighted text</button>
                        </details>
                      )}
                      {!!l.links?.length && <details><summary>Related pages · {l.links.length}</summary>
                        {l.links.map(url=><div key={url}><button className="btn-ghost" onClick={()=>void api.openTab(space,url,null,true).catch(()=>say("Could not open page."))}>
                          Open in background · {url}</button></div>)}</details>}
                      <p>{l.excerpt}</p>
                      {l.suggestion && <p>Model suggestion · {l.suggestion}</p>}
                      <textarea
                        className="field-input"
                        aria-label="Exact quote"
                        placeholder="Paste an exact supporting quote"
                        value={l.quote}
                        maxLength={1400}
                        onChange={(e) => edit(l, { quote: e.target.value, state: "open" })}
                      />
                      <input
                        className="field-input"
                        aria-label="Finding or next question"
                        placeholder="Finding, next question or reason to defer"
                        value={l.note}
                        maxLength={1200}
                        onChange={(e) => edit(l, { note: e.target.value, state: "open" })}
                      />
                      <div className="work-row">
                        <button
                          className="btn-primary"
                          disabled={!l.note.trim() || !l.quote.trim() || !l.excerpt.includes(l.quote) || !!l.gap || !b.question.trim()}
                          onClick={() => edit(l, { state: "accepted" })}
                        >
                          Accept finding
                        </button>
                        <button className="btn-ghost" disabled={!l.note.trim()} onClick={() => edit(l, { state: "deferred" })}>
                          Defer
                        </button>
                        {tab && (
                          <button className="btn-ghost" onClick={() => investigate([tab])}>
                            Refresh source
                          </button>
                        )}
                        <button className="btn-ghost" onClick={() => change({ ...b, leads: b.leads.filter((x) => x !== l) })}>
                          Remove source
                        </button>
                      </div>
                      {settings.model && endpoint && !l.gap && (
                        <button className="btn-ghost" disabled={!b.question.trim() || l.modelKey === key(l)} onClick={() => review([l])}>
                          {l.modelKey === key(l)
                            ? "Already reviewed"
                            : "Send question, title, origin and excerpt to " + endpoint + " · " + settings.model + " (1 call)"}
                        </button>
                      )}
                    </article>
                  );
                })}
              </section>
            )
          );
        })}
        <div className="work-row">
          <button className="btn-ghost" onClick={() => void exportCopy("board.json", b).catch(() => say("Export failed."))}>
            Export board
          </button>
          <button
            className="btn-ghost"
            onClick={() => triggerDownload("evidence.jsonl", b.leads.map((l) => JSON.stringify(l)).join("\n"), "application/x-ndjson")}
          >
            Evidence JSONL
          </button>
          <button
            className="btn-ghost"
            onClick={() =>
              triggerDownload(
                "findings.md",
                boardText(b)
                  .split("\n")
                  .map((line) => "    " + line)
                  .join("\n"),
                "text/markdown",
              )
            }
          >
            Export findings
          </button>
          <label>
            Import board{" "}
            <input
              type="file"
              accept=".json"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                try {
                  if (!file) throw Error();
                  preview(parseBoard(await importCopy(file)));
                } catch {
                  preview(null);
                  say("Invalid board. Nothing replaced.");
                }
              }}
            />
          </label>
          {incoming && (
            <button
              className="btn-ghost"
              onClick={() => {
                change({ ...incoming, leads: incoming.leads.map((l) => ({ ...l, state: "open", modelKey: "" })) });
                preview(null);
                pick([]);
              }}
            >
              Replace with {incoming.leads.length} imported sources for review
            </button>
          )}
          <button
            className="btn-danger"
            onClick={async () => {
              if (!confirm) return confirmDelete(true);
              try {
                await api.boardFile(space, null);
                remember(false);
                change(emptyBoard(), false);
                pick([]);
                preview(null);
                say("Board deleted.");
              } catch {
                say("Could not delete saved board.");
              }
            }}
          >
            {confirm ? "Confirm delete board" : "Delete board"}
          </button>
        </div>
      </fieldset>
    </details>
  );
}
