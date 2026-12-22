import { createHash, randomUUID } from "node:crypto";
import { address, conversations, proposal, type Draft, type Mailbox } from "../shared/mail";

export type Envelope = { draft: Draft; thread: string; parent: string; references: string[] };
export type Decision = {
  id: string;
  expires: number;
  digest: string;
  envelope: Envelope;
  message: string;
  space: string;
  epoch: number;
};
export type Attempt = { digest: string; state: "unknown" | "accepted"; at: number };
const safe = (value: string) => /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(value);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function envelope(box: Mailbox, message: string, now: number): Envelope {
  const thread = conversations(box, now).find((t) => t.id === message);
  const d = thread?.mark.draft;
  if (!thread || !d || !d.body.trim() || !thread.last.thread || !thread.last.parent) throw Error("Stale draft");
  const expected = proposal(box, thread, d.body);
  if (
    d.from !== expected.from ||
    d.to !== expected.to ||
    d.subject !== expected.subject ||
    d.revision !== expected.revision ||
    !safe(d.from) ||
    !safe(address(d.to)) ||
    /[\r\n\0]/.test(d.to + d.subject) ||
    d.subject.length > 300 ||
    (!/^[^<>]*<[^<>]+>$/.test(d.to) && !safe(d.to)) ||
    address(d.to) === address(d.from)
  )
    throw Error("Review recipients");
  const { parent, references = [] } = thread.last;
  if (![...references, parent].every((v) => /^<[^<>\s\x00-\x1f]+@[^<>\s\x00-\x1f]+>$/.test(v)))
    throw Error("Invalid reply headers");
  return { draft: { ...expected, to: address(expected.to) }, thread: thread.last.thread, parent, references };
}
export function preview(box: Mailbox, message: string, space: string, epoch: number, now = Date.now()): Decision {
  const value = envelope(box, message, now);
  return { id: randomUUID(), space, epoch, message, envelope: value, expires: now + 120000, digest: hash([space, value]) };
}
export function mime({ draft: d, parent, references }: Envelope) {
  const subject = Array.from(d.subject)
    .reduce<string[]>(
      (lines, c) => {
        if (Buffer.byteLength(lines[lines.length - 1] + c) > 42) lines.push("");
        lines[lines.length - 1] += c;
        return lines;
      },
      [""],
    )
    .map((s) => "=?UTF-8?B?" + Buffer.from(s).toString("base64") + "?=")
    .join("\r\n ");
  const body = Buffer.from(d.body.replace(/\r?\n/g, "\r\n"))
    .toString("base64")
    .match(/.{1,76}/g)!
    .join("\r\n");
  return Buffer.from(
    [
      "From: " + d.from,
      "To: " + d.to,
      "Subject: " + subject,
      "In-Reply-To: " + parent,
      "References: " + [...new Set([...references, parent])].join("\r\n "),
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      body,
    ].join("\r\n"),
  ).toString("base64url");
}
export async function deliver(
  decision: Decision,
  box: Mailbox,
  space: string,
  epoch: number,
  attempts: Attempt[],
  commit: (attempts: Attempt[]) => void,
  send: (value: Envelope) => Promise<void>,
  now = Date.now(),
) {
  const current = preview(box, decision.message, space, epoch, now);
  if (
    decision.space !== space ||
    decision.epoch !== epoch ||
    decision.expires <= now ||
    decision.digest !== current.digest ||
    attempts.some((a) => a.digest === decision.digest)
  )
    throw Error("Approval invalid");
  const attempt: Attempt = { digest: current.digest, state: "unknown", at: now };
  commit([...attempts, attempt]);
  await send(current.envelope);
  commit([...attempts, { ...attempt, state: "accepted" }]);
}
