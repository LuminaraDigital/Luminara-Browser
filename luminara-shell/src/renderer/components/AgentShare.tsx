import { useEffect, useRef, useState } from "react";
import type { AgentSession, ShareInput, SharedRow, ShareStatus } from "../../shared/agent-share";

type Props = { space: string; kind: ShareInput["kind"]; rows: SharedRow[]; useDraft?: (text: string) => void };
export function AgentShare({ space, kind, rows, useDraft }: Props) {
  const [chosen, select] = useState<number[]>([]);
  const [includeText, include] = useState(false);
  const [propose, allow] = useState(false);
  const [session, set] = useState<AgentSession | null>(null);
  const [status, update] = useState<ShareStatus | null>(null);
  const [notice, say] = useState("");
  const [starting, wait] = useState(false);
  const api = window.luminaraShell;
  const serial = useRef(0);
  const current = useRef("");
  const stamp = JSON.stringify(rows);
  function clear() {
    serial.current++;
    if (current.current) void api.stopShare(current.current).catch(() => {});
    current.current = "";
  }
  useEffect(() => {
    select([]);
    set(null);
    update(null);
    wait(false);
    include(false);
    allow(false);
    say("");
    return clear;
  }, [space, stamp, !!useDraft]);
  useEffect(() => {
    if (!session) return;
    let live = true;
    const timer = setInterval(async () => {
      const result = await api.shareStatus(session.id).catch(() => null);
      if (!live) return;
      if (!result) {
        clear();
        set(null);
        say("Sharing ended.");
      }
      update(result);
    }, 1000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [session]);
  async function start() {
    const ticket = ++serial.current;
    wait(true);
    say("");
    try {
      const items = rows.flatMap(({ source, title, text }, i) =>
        chosen.includes(i) ? [{ source, title, text: includeText ? text : undefined }] : [],
      );
      const connection = await api.startShare(space, { items, kind, allowDraft: !!useDraft && propose });
      if (serial.current !== ticket) {
        void api.stopShare(connection.id);
        return;
      }
      current.current = connection.id;
      set(connection);
    } catch {
      say("Could not start sharing. Check the active Space.");
    } finally {
      if (serial.current === ticket) wait(false);
    }
  }
  if (!rows.length) return null;
  return (
    <details className="studio-card work" data-sharing={!!session || starting}>
      <summary>{session ? "Sharing with a local agent · stop or review" : "Share selected items with an agent"}</summary>
      <div role="status">{notice}</div>
      {session ? (
        <div className="work">
          <strong>
            {chosen.length} shared · {status?.reads ?? 0} reads · expires {new Date(session.expires).toLocaleTimeString()}
          </strong>
          <small>
            Only give these details to a trusted local MCP client. Anyone with this key can read this selection until sharing
            stops. Copies already received cannot be recalled.
          </small>
          <label>
            Streamable HTTP endpoint
            <input className="field-input" readOnly value={session.url} onFocus={(e) => e.target.select()} />
          </label>
          <details>
            <summary>Reveal authorization header</summary>
            <input
              className="field-input"
              aria-label="Authorization header"
              readOnly
              onFocus={(e) => e.target.select()}
              value={"Authorization: Bearer " + session.token}
            />
          </details>
          {rows.map(
            (row, i) =>
              chosen.includes(i) && (
                <small key={i}>
                  {row.source} · {row.title}
                  {includeText && <p>{row.text}</p>}
                </small>
              ),
          )}
          {status?.proposal && useDraft && (
            <article>
              <strong>Agent suggestion · review before saving</strong>
              <p>{status.proposal}</p>
              <button
                className="btn-primary"
                onClick={() => {
                  clear();
                  set(null);
                  useDraft(status.proposal!);
                }}
              >
                Keep as local draft
              </button>
            </article>
          )}
          <button
            className="btn-danger"
            onClick={() => {
              clear();
              set(null);
              update(null);
              say("Sharing stopped.");
            }}
          >
            Stop sharing
          </button>
        </div>
      ) : (
        <fieldset disabled={starting} className="work">
          <small>
            Grant one local agent five minutes of access to a copy of selected{" "}
            {kind === "mail" ? "subjects and sender addresses" : "page titles and origins"}. Opening another connection
            replaces this one. Leaving the view stops access.
          </small>
          <div className="work-options">
            {rows.map((row, i) => (
              <label key={i}>
                <input
                  type="checkbox"
                  checked={chosen.includes(i)}
                  disabled={!chosen.includes(i) && chosen.length >= 20}
                  onChange={(e) => select(e.target.checked ? [...chosen, i] : chosen.filter((n) => n !== i))}
                />
                {row.source} · {row.title}
              </label>
            ))}
          </div>
          <label>
            <input type="checkbox" checked={includeText} onChange={(e) => include(e.target.checked)} /> Include{" "}
            {kind === "mail" ? "message previews" : "captured excerpts"}
          </label>
          {includeText && chosen.map((i) => rows[i] && <p key={i}>{rows[i].text}</p>)}
          {useDraft && (
            <label>
              <input type="checkbox" checked={propose} onChange={(e) => allow(e.target.checked)} /> Allow one reply
              suggestion. Only you can save it.
            </label>
          )}
          <button className="btn-ghost" disabled={!chosen.length || starting} onClick={start}>
            Share {chosen.length} for 5 minutes
          </button>
        </fieldset>
      )}
    </details>
  );
}
