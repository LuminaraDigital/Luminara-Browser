import { useEffect, useRef, useState, useMemo } from "react";
import type { SettingsPublic, Space } from "../../shared/types";
import { destination } from "../../shared/council";
import { parseMail, proposal, sampleMail, type Mailbox, type MailCommand, type MailState, type Mark } from "../../shared/mail";
import { indexMail } from "../../shared/mail-index";
import { DraftEditor } from "./DraftEditor";
import { useMailRefresh } from "../hooks/useMailRefresh";
import { importCopy, exportCopy } from "../portable";
import "../styles/work.css";
import "../styles/mail.css";
import { RecoveredDrafts } from "./RecoveredDrafts";
import { ImapSetup } from "./ImapSetup";
import { AgentShare } from "./AgentShare";

const labels = ["All", "Needs a reply", "Waiting for reply", "Later"];
const when = (n: number) => new Date(n).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
export function MailView({ space, settings, review }: { space: Space; settings: SettingsPublic; review: () => void }) {
  const api = window.luminaraShell;
  const [state, set] = useState<MailState>({ box: null, available: [], connected: null });
  const [busy, working] = useState(true);
  const [auto, poll] = useState(false);
  const [notice, say] = useState("Opening mail…");
  const [filter, select] = useState("All"),
    [query, search] = useState("");
  const [current, choose] = useState("");
  const [sample, trial] = useState(false);
  const [confirm, warn] = useState(false);
  const [undo, backup] = useState<Mailbox | null>(null);
  const [incoming, preview] = useState<Mailbox | null>(null);
  const [now, tick] = useState(Date.now);
  const [kind, task] = useState("summary");
  const [answer, show] = useState<{ text: string; quote: string; kind: string } | null>(null);
  const [later, schedule] = useState("");
  const [alias, changeAlias] = useState("");
  const generation = useRef(0);
  const box = state.box;
  const endpoint = destination(settings);
  const { rows, search: find } = useMemo(() => indexMail(box, now), [box, now]);
  const visible = useMemo(() => find(filter, query), [find, filter, query]);
  const [limit, expand] = useState(30);
  const t = rows.find((x) => x.id === current);
  const content = t?.messages.map((m) => m.text).join("\n\n").slice(-8000) ?? "";
  const draft = t?.mark.draft;
  const pick = (id: string) => { choose(id); show(null); schedule(""); warn(false); };
  async function command(cmd: MailCommand, automatic = false) {
    const id = ++generation.current;
    working(true);
    say(cmd.action === "connect" ? "Finish sign-in in your browser." : cmd.action === "sync" ? "Checking for changes…" : "");
    try {
      const updated = await api.mail(space.id, cmd);
      if (id !== generation.current) return;
      set(updated);
      say(cmd.action === "sync" ? "Mail is up to date." : "");
      if (automatic) { tick(Date.now()); return; }
      expand(30); changeAlias(updated.box?.aliases.join(", ") ?? ""); pick("");
      backup(null); trial(false); preview(null); search(""); select("All"); tick(Date.now());
      if (cmd.action === "disconnect") say("Local data removed. Revoke provider access in account settings.");
    } catch {
      if (id === generation.current) poll(false);
      if (id === generation.current) say("Could not update mail. Check your connection or sign-in. Previous data was preserved.");
    } finally {
      if (id === generation.current) working(false);
    }
  }
  useEffect(() => {
    poll(false);
    void command({ action: "read" });
    const timer = setInterval(() => tick(Date.now()), 30000);
    return () => {
      clearInterval(timer);
      generation.current++;
      void api.mail(space.id, { action: "cancel" }).catch(() => {});
    };
  }, [space.id]);
  useMailRefresh(auto && !!state.connected && !busy && !current && !undo && !confirm && alias === box?.aliases.join(", "),
    () => void command({ action: "sync" }, true));
  function update(next: Mailbox, history = true) {
    poll(false);
    if (history) backup(box);
    set({ ...state, box: next });
    if (!sample) void api.mail(space.id, { action: "save", box: next }).catch(() => say("Local save failed. Export your changes before leaving."));
  }
  function mark(patch: Mark, history = true) {
    if (!box || !t) return;
    update({ ...box, marks: { ...box.marks, [t.id]: { ...t.mark, ...patch } } }, history);
  }
  async function help() {
    const id = ++generation.current;
    working(true);
    show(null);
    say("Checking the selected conversation…");
    try {
      const result = await api.mailHelp(space.id, endpoint, settings.model, kind, content);
      if (id === generation.current) {
        show(result);
        say("Check the suggestion against the original message.");
      }
    } catch {
      if (id === generation.current) say("Needs review. No verified result returned. You can still draft manually.");
    } finally {
      if (id === generation.current) working(false);
    }
  }
  return (
    <div className="stage-scroll">
      <main className="stage-wide work mail">
        <header className="work-row">
          <div style={{ flex: 1 }}>
            <span className="kicker">{space.name}</span>
            <h2 className="section-heading">Mail</h2>
          </div>
          {box && (
            <small>
              {sample ? "Sample · unsaved" : state.connected ? "Read only · " + state.connected : "Offline copy"} · {box.account} · {when(box.updated)}
            </small>
          )}
          {state.connected && (
            <button disabled={busy} className="btn-primary" onClick={() => command({ action: "sync" })}>
              Refresh mail
            </button>
          )}
          {busy && (
            <button className="btn-ghost" onClick={() => command({ action: "cancel" })}>
              Cancel
            </button>
          )}
        </header>
        <div role="status">{notice}</div>
        {state.connected && (
          <label>
            <input type="checkbox" checked={auto} disabled={busy || !!undo} onChange={(e) => poll(e.target.checked)} /> Check every 5 minutes while the
            mail list is open. Pauses while reading or sharing and turns off after edits.
          </label>
        )}
        {!box && !busy && (
          <section className="studio-card work">
            <h3>Find the conversations that need you</h3>
            <p>
              Try a fictional inbox or connect one account to this Space. Mail reads the last 30 days of headers and short previews, up to 2,000 messages.
              Outlook uses Inbox and Sent. Refresh when you want an update.
            </p>
            <small>
              Connected mail, drafts and sign-in tokens are encrypted on this device. Disconnect to erase them. Drafts stay local unless you approve
              delivery.
            </small>
            <div className="work-row">
              <button className="btn-primary" onClick={() => { trial(true); set({ ...state, box: sampleMail() }); say(""); }}>
                Try sample mail
              </button>
              {state.available.map((service) => (
                <button key={service} disabled={!settings.encryptionAvailable} className="btn-ghost" onClick={() => command({ action: "connect", service })}>
                  Connect {service === "gmail" ? "Gmail" : "Outlook"}
                </button>
              ))}
              <label>
                Open exported mail{" "}
                <input
                  type="file"
                  accept=".json"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    try {
                      if (!f) throw Error();
                      preview(parseMail(await importCopy(f)));
                    } catch {
                      preview(null);
                      say("Unsupported mail file.");
                    }
                  }}
                />
              </label>
            </div>
            {settings.encryptionAvailable ? (
              <ImapSetup smtp={!!state.smtpAvailable} connect={command} />
            ) : (
              <small>Unlock device encryption to connect an account.</small>
            )}
            {!state.available.length && <small>Google and Microsoft sign-in are not configured in this build.</small>}
            {incoming && (
              <button className="btn-ghost" onClick={() => command({ action: "save", box: incoming })}>
                Save offline copy · {incoming.account} · {incoming.messages.length} messages
              </button>
            )}
          </section>
        )}
        {box && (
          <fieldset disabled={busy}>
            <div className="work-row">
              {labels.map((label) => (
                <button
                  className={filter === label ? "btn-primary" : "btn-ghost"}
                  key={label}
                  aria-pressed={filter === label}
                  onClick={() => {
                    select(label);
                    expand(30);
                    pick("");
                  }}
                >
                  {label} ({rows.filter((r) => label === "All" || r.status === label).length})
                </button>
              ))}
              {undo && (
                <button
                  className="btn-ghost"
                  onClick={() => {
                    update(undo, false);
                    backup(null);
                    pick("");
                  }}
                >
                  Undo
                </button>
              )}
            </div>
            {!t && (
              <AgentShare
                space={space.id}
                kind="mail"
                rows={visible.slice(0, limit).map((r) => ({ title: r.last.subject, source: r.last.from, text: r.last.text }))}
              />
            )}
            <div className={"mail-panes" + (t ? " reading" : "")}>
              <section className="mail-list studio-card">
                <input
                  className="field-input"
                  type="search"
                  aria-label="Search mail"
                  placeholder="Search conversations"
                  value={query}
                  onChange={(e) => {
                    search(e.target.value);
                    expand(30);
                    pick("");
                  }}
                />
                {!visible.length && <p>No matching conversations.</p>}
                {visible.slice(0, limit).map((r) => (
                  <button key={r.id} aria-current={r.id === current ? "true" : undefined} onClick={() => pick(r.id)}>
                    <strong>{r.last.from}</strong>
                    <span>{r.last.subject || "(No subject)"}</span>
                    <small>{r.last.text.slice(0, 100)}</small>
                    <small>
                      {when(r.last.at)} · {r.mark.draft ? "Draft · " : ""}
                      {r.status === "All" ? box.account : r.status}
                    </small>
                  </button>
                ))}
                {visible.length > limit && <button onClick={() => expand(limit + 30)}>Show more conversations</button>}
              </section>
              {!t ? (
                <section className="studio-card mail-empty">Select a conversation to read it here.</section>
              ) : (
                <section className="studio-card work mail-reader" key={t.id}>
                  <div>
                    <button className="btn-ghost" onClick={() => pick("")}>
                      ← Back to list
                    </button>
                  </div>
                  <h3>{t.last.subject || "(No subject)"}</h3>
                  <AgentShare
                    space={space.id}
                    kind="mail"
                    rows={[{ title: t.last.subject, source: t.last.from, text: content }]}
                    useDraft={draft ? undefined : (body) => mark({ draft: proposal(box, t, body) })}
                  />
                  <small>
                    {box.account} ·{" "}
                    {t.status === "Waiting for reply"
                      ? "Your last message to " + t.recipient + " on " + when(t.last.at) + " has no personal reply."
                      : t.status === "Later"
                        ? "Reminder " + when(t.mark.until!)
                        : t.status === "Needs a reply"
                          ? "The latest message appears to ask a question."
                          : "Conversation"}
                  </small>
                  {t.messages.map((m) => (
                    <article key={m.id}>
                      <strong>{m.from}</strong>
                      <small>
                        To {m.to.join(", ")} · {when(m.at)}
                      </small>
                      <p>{m.text || "No plain-text preview available. Open the original in your mail app."}</p>
                    </article>
                  ))}
                  <div className="work-row">
                    <button className="btn-ghost" onClick={() => mark({ stopped: !t.mark.stopped, until: undefined })}>
                      {t.mark.stopped ? "Resume tracking" : "Stop tracking"}
                    </button>
                    {t.mark.until ? (
                      <button className="btn-ghost" onClick={() => mark({ until: undefined })}>
                        Clear reminder
                      </button>
                    ) : (
                      <>
                        <input type="datetime-local" aria-label="Remind me at" value={later} onChange={(e) => schedule(e.target.value)} />
                        <button
                          className="btn-ghost"
                          disabled={!(Date.parse(later) > now)}
                          onClick={() => mark({ until: Date.parse(later), stopped: false })}
                        >
                          Remind me
                        </button>
                      </>
                    )}
                  </div>
                  {settings.model && endpoint ? (
                    <div className="work">
                      <div className="work-row">
                        <select className="field-input" aria-label="Assistant task" value={kind} onChange={(e) => task(e.target.value)}>
                          <option value="summary">Summarise</option>
                          <option value="reply">Help me reply</option>
                          <option value="translation">Translate to English</option>
                          <option value="meeting">Suggest meeting details</option>
                        </select>
                      </div>
                      <small>One model call with up to 8,000 characters of the displayed conversation. No bookings or sends.</small>
                      <button className="btn-ghost" onClick={help}>
                        Send previews to {endpoint} · {settings.model}
                      </button>
                      {answer && (
                        <article>
                          <strong>Suggested {answer.kind}</strong>
                          <p>{answer.text}</p>
                          <small>Source · {answer.quote}</small>
                          {answer.kind === "reply" && !draft && (
                            <button className="btn-ghost" onClick={() => mark({ draft: proposal(box, t, answer.text) })}>
                              Use as local draft
                            </button>
                          )}
                        </article>
                      )}
                    </div>
                  ) : (
                    <small>Set up a model in Preferences for optional summaries and reply suggestions.</small>
                  )}
                  {t.prior.map((m) => (
                    <details key={m.id}>
                      <summary>Earlier draft · check newer replies first</summary>
                      <p>{box.marks["m:" + m.id].draft?.body}</p>
                    </details>
                  ))}
                  {draft ? (
                    <DraftEditor
                      space={space.id}
                      draft={draft}
                      edit={(body) => {
                        backup(null);
                        mark({ draft: { ...draft, body } }, false);
                      }}
                      discard={() => mark({ draft: undefined })}
                      request={
                        state.canRequest
                          ? async () => {
                              try {
                                if (await api.mailReview(space.id, "request", t.id)) review();
                              } catch {
                                say("Cannot prepare this reply. Refresh and check the sender and reply address.");
                              }
                            }
                          : undefined
                      }
                    />
                  ) : (
                    <button className="btn-primary" onClick={() => mark({ draft: proposal(box, t, "") })}>
                      Draft reply
                    </button>
                  )}
                </section>
              )}
            </div>
            <RecoveredDrafts box={box} update={update} />
            <details>
              <summary>Account and data</summary>
              <small>Own addresses, separated by commas. Exports contain unencrypted messages and drafts. Sign-in details stay on this device.</small>
              <div className="work-row">
                <input
                  className="field-input"
                  placeholder="Other addresses you use"
                  aria-label="Aliases"
                  value={alias}
                  onChange={(e) => changeAlias(e.target.value)}
                />
                <button
                  className="btn-ghost"
                  onClick={() =>
                    update({
                      ...box,
                      aliases: alias
                        .split(",")
                        .map((s) => s.trim().slice(0, 512))
                        .filter(Boolean)
                        .slice(0, 20),
                    })
                  }
                >
                  Save aliases
                </button>
                <button className="btn-ghost" onClick={() => void exportCopy("mail.json", box).catch(() => say("Export failed."))}>
                  Export mail
                </button>
                <button
                  className="btn-danger"
                  onClick={() => (sample ? command({ action: "read" }) : confirm ? command({ action: "disconnect" }) : warn(true))}
                >
                  {sample ? "Leave sample mail" : confirm ? "Confirm erase local mail and drafts" : "Disconnect and erase"}
                </button>
              </div>
            </details>
          </fieldset>
        )}
      </main>
    </div>
  );
}
