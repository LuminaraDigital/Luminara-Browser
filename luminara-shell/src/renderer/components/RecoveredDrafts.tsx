import type { Mailbox } from "../../shared/mail";
import { triggerDownload } from "../download";

export function RecoveredDrafts({ box, update }: { box: Mailbox; update: (b: Mailbox) => void }) {
  const ids = new Set(box.messages.map(m => "m:" + m.id));
  const orphaned = Object.entries(box.marks).filter(([id, mark]) => mark.draft && !ids.has(id));
  if (!orphaned.length) return null;
  return <details>
    <summary>Drafts without a current message ({orphaned.length})</summary>
    <small>The original messages are no longer in the local mailbox. These drafts cannot be sent.</small>
    {orphaned.map(([id, { draft }]) => draft && <article key={id}>
      <b>{draft.subject}</b>
      <p>{draft.body}</p>
      <div className="work-row">
        <button className="btn-ghost" onClick={() => triggerDownload("draft.txt", draft.body, "text/plain")}>Download draft</button>
        <button className="btn-ghost" onClick={() => {
          const marks = { ...box.marks };
          delete marks[id];
          update({ ...box, marks });
        }}>Discard draft</button>
      </div>
    </article>)}
  </details>;
}
