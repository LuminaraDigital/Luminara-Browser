import { useState } from "react";
import { parseBoard, type Lead } from "../../shared/board";
import { triggerDownload } from "../download";
import type { Draft } from "../../shared/mail";

type Props = {
  space: string;
  draft: Draft;
  edit: (body: string) => void;
  discard: () => void;
  request?: () => void;
};

export function DraftEditor({ space, draft, edit, request, discard }: Props) {
  const [sources, set] = useState<Lead[]>([]);
  const [notice, say] = useState("");
  async function load() {
    set([]);
    try {
      const raw = await window.luminaraShell.boardFile(space);
      const accepted = raw ? parseBoard(raw).leads.filter((l) => l.state === "accepted" && !l.gap) : [];
      set(accepted);
      say(
        accepted.length
          ? "Check the quote before adding it. Only the passage and site origin will be copied."
          : "Accept a finding on a saved Research Board in this Space first.",
      );
    } catch {
      say("Could not open the saved board.");
    }
  }
  return (
    <article>
      <strong>Local draft</strong>
      <small>
        From {draft.from} · To {draft.to} · {draft.subject}
      </small>
      <textarea rows={6} aria-label="Draft reply" className="field-input" maxLength={8000} value={draft.body} onChange={(e) => edit(e.target.value)} />
      <details
        onToggle={(e) => {
          if (e.currentTarget.open) void load();
        }}
      >
        <summary>Add a quote from the Research Board</summary>
        <small role="status">{notice}</small>
        {sources.map((l) => {
          const quote = "“" + l.quote + "” (" + new URL(l.url).origin + ")";
          const body = [draft.body, quote].filter(Boolean).join("\n\n");
          return (
            <article key={l.url}>
              <small>
                {l.title} · {l.at}
              </small>
              <p>{quote}</p>
              <button className="btn-ghost" disabled={body.length > 8000 || draft.body.includes(quote)} onClick={() => edit(body)}>
                {body.length > 8000 ? "Shorten draft to add quote" : "Add quote"}
              </button>
            </article>
          );
        })}
      </details>
      <div className="work-row">
        <button className="btn-ghost" onClick={() => triggerDownload("reply.txt", draft.body, "text/plain")}>
          Download reply
        </button>
        {request && (
          <button className="btn-primary" disabled={!draft.body.trim()} onClick={request}>
            Review in Approval Inbox
          </button>
        )}
        <button className="btn-ghost" onClick={discard}>
          Discard draft
        </button>
      </div>
    </article>
  );
}
