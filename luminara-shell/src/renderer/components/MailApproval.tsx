import { useEffect, useState } from "react";
import type { MailReview } from "../../shared/mail";

export function MailApproval({ space }: { space: string }) {
  const [request, set] = useState<MailReview | null>(null);
  const [notice, say] = useState("");
  const [busy, working] = useState(false);
  useEffect(() => {
    let alive = true;
    window.luminaraShell
      .mailReview(space, "list", "")
      .then((r) => {
        if (alive) set(r);
      })
      .catch(() => {
        if (alive) say("Mail review unavailable.");
      });
    return () => {
      alive = false;
    };
  }, [space]);
  if (!request) return notice ? <div role="status">{notice}</div> : null;
  const { draft, id, expires, provider } = request;
  async function decide(action: "deny" | "allow-once") {
    working(true);
    try {
      await window.luminaraShell.mailReview(space, action, id);
      say(action === "deny" ? "Reply denied. Local draft kept." : provider+" accepted the reply.");
    } catch {
      say("Delivery unconfirmed or approval expired. Check Sent and refresh before trying again.");
    } finally {
      set(null);
      working(false);
    }
  }
  return (
    <section className="approval-card work">
      <h3>Send this reply using {provider}?</h3>
      <strong>
        From {draft.from} · To {draft.to}
      </strong>
      <small>No Cc, Bcc or attachments · expires {new Date(expires).toLocaleTimeString()}</small>
      <b>{draft.subject}</b>
      <p>{draft.body}</p>
      <small>
        Allow once rechecks this conversation and authorizes one delivery. Editing the draft cancels the request.
      </small>
      <div className="work-row">
        <button className="btn-ghost" disabled={busy} onClick={() => decide("deny")}>
          Deny reply
        </button>
        <button className="btn-primary" disabled={busy} onClick={() => decide("allow-once")}>
          Allow once and send
        </button>
      </div>
    </section>
  );
}
