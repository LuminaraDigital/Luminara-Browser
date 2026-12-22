export type Message = {
  parent?: string;
  references?: string[];
  id: string;
  thread: string;
  refs: string[];
  from: string;
  to: string[];
  subject: string;
  text: string;
  at: number;
};
export type Draft = { body: string; revision: string; to: string; from: string; subject: string };
export type Mark = { until?: number; stopped?: boolean; draft?: Draft };
export type Mailbox = {
  schema: "luminara.mail/v1";
  account: string;
  aliases: string[];
  messages: Message[];
  marks: Record<string, Mark>;
  updated: number;
};
export type Service = "gmail" | "outlook";
export type ImapLogin = {user:string;host:string;password:string;smtpHost?:string;smtpPassword?:string;smtpPort?:465|587};
export type MailState = { box: Mailbox | null; connected: Service | "imap" | null; available: Service[]; canRequest?: boolean; smtpAvailable?:boolean };
export type MailReview = { id: string; expires: number; draft: Draft; provider:string };
export type MailCommand =
  | { action: "read" | "sync" | "disconnect" | "cancel" }
  | { action: "connect"; service: Service }
  | { action:"connect";service:"imap";login:ImapLogin }
  | { action: "save"; box: Mailbox };
export const blankMail = (account: string): Mailbox => ({
  schema: "luminara.mail/v1",
  account,
  aliases: [],
  messages: [],
  marks: {},
  updated: 0,
});
const day = 86400000;
export const address = (s: string) => (s.match(/<([^<>]+)>/)?.[1] ?? s).trim().toLowerCase();
const robot = (s: string) => /^(no[.-]?reply|mailer-daemon|notifications?|donotreply|postmaster)@/.test(address(s));
export const automatic = (m: Message) =>
  robot(m.from) ||
  /^(automatic reply|out of office|auto[- ]?reply|delivery status|read receipt|vacation reply)\b/i.test(m.subject);
const strings = (v: string[], n: number) =>
  Array.isArray(v) && v.length <= n && v.every((s) => typeof s === "string" && s.length <= 512);
function bounded(s: string, n: number) {
  if (typeof s !== "string" || s.length > n) throw Error("Invalid text");
  return s;
}
export function parseMail(raw: string): Mailbox {
  const b = JSON.parse(raw);
  if (
    b.schema !== "luminara.mail/v1" ||
    !strings(b.aliases, 20) ||
    !Array.isArray(b.messages) ||
    b.messages.length > 2000 ||
    !Number.isSafeInteger(b.updated) ||
    !b.marks ||
    typeof b.marks !== "object"
  )
    throw Error("Invalid mailbox");
  const ids = new Set<string>();
  const messages = b.messages.map((m: Message) => {
    if (
      !m.id ||
      ids.has(m.id) ||
      !Number.isSafeInteger(m.at) ||
      Math.abs(m.at) > 8e15 ||
      !strings(m.to, 100) ||
      !strings(m.refs, 100)
    )
      throw Error("Invalid message");
    ids.add(m.id);
    return {
      parent: m.parent ? bounded(m.parent, 512) : undefined,
      references: strings(m.references ?? [], 100) ? m.references : undefined,
      id: bounded(m.id, 512),
      thread: bounded(m.thread, 512),
      refs: m.refs,
      to: m.to,
      at: m.at,
      from: bounded(m.from, 512),
      subject: bounded(m.subject, 1000),
      text: bounded(m.text, 4000),
    };
  });
  const marks: Record<string, Mark> = {};
  if (Object.keys(b.marks).length>2000) throw Error("Too many markers");
  for (const [id, val] of Object.entries(b.marks)) {
    if (!id.startsWith("m:") || id.length > 520) throw Error("Invalid marker");
    const { until, stopped, draft: d } = val as Mark;
    if (until !== undefined && (!Number.isSafeInteger(until) || Math.abs(until) > 8e15)) throw Error("Invalid reminder");
    marks[id] = {
      until,
      stopped: stopped === true,
      draft: d
        ? {
            body: bounded(d.body, 8000),
            from: bounded(d.from, 512),
            to: bounded(d.to, 512),
            subject: bounded(d.subject, 1100),
            revision: bounded(d.revision, 512),
          }
        : undefined,
    };
  }
  return { schema: b.schema, account: bounded(b.account, 512), aliases: b.aliases, messages, marks, updated: b.updated };
}
export function prune(b: Mailbox, now: number): Mailbox {
  const messages = b.messages.filter((m) => m.at >= now - 30 * day);
  const ids = new Set(messages.map((m) => "m:" + m.id));
  // A provider deletion or retention cutoff must not silently remove the user's writing.
  const marks:Record<string,Mark>={};
  for(const [id,mark] of Object.entries(b.marks)) {
    if(ids.has(id))marks[id]=mark;
    else if(mark.draft)marks[id]={draft:mark.draft};
  }
  return { ...b, messages, marks };
}
export function conversations(b: Mailbox, now: number) {
  const roots = new Map<string, string>();
  const root = (x: string) => {
    let r = x;
    while (roots.has(r)) r = roots.get(r)!;
    if(r!==x)roots.set(x,r);
    return r;
  };
  for (const m of b.messages) {
    const id = root("m:" + m.id);
    for (const ref of [...m.refs.map((r) => "m:" + r), ...(m.thread ? ["t:" + m.thread] : [])]) {
      const parent = root(ref);
      if (id !== parent) roots.set(parent, id);
    }
  }
  const groups = new Map<string, Message[]>();
  for (const m of b.messages) {
    const id = root("m:" + m.id);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(m);
  }
  const me = new Set([b.account, ...b.aliases].map(address));
  return [...groups.values()]
    .map((messages) => {
      messages.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
      const last =
        messages
          .slice()
          .reverse()
          .find((m) => !automatic(m)) ?? messages[messages.length - 1];
      const mine = me.has(address(last.from));
      const recipient = mine ? last.to.find((a) => !me.has(address(a)) && !robot(a)) : last.from;
      const id = "m:" + last.id;
      const mark = b.marks[id] ?? {};
      const status =
        mark.until && mark.until > now
          ? "Later"
          : mark.stopped || automatic(last) || !recipient
            ? "All"
            : mine
              ? "Waiting for reply"
              : /\?|\b(please|could you|can you|let me know|confirm)\b/i.test(last.text)
                ? "Needs a reply"
                : "All";
      const prior = messages.filter((m) => m !== last && b.marks["m:" + m.id]?.draft);
      return { id, messages, last, recipient, status, mark, prior };
    })
    .sort((a, b) => b.last.at - a.last.at);
}
export type Thread = ReturnType<typeof conversations>[number];
export function proposal(b: Mailbox, t: Thread, body: string): Draft {
  return {
    from: b.account,
    to: t.recipient ?? "",
    subject: /^re:/i.test(t.last.subject) ? t.last.subject : "Re: " + t.last.subject,
    body,
    revision: t.last.id,
  };
}
export function sampleMail(now = Date.now()): Mailbox {
  const me = "you@example.test",
    alex = "Alex Rivera <alex@example.test>",
    kim = "Kim Chen <kim@example.test>";
  const msg = (
    id: string,
    from: string,
    to: string,
    subject: string,
    text: string,
    hours: number,
    refs: string[] = [],
  ): Message => ({ id, thread: "", refs, from, to: [to], subject, text, at: now - hours * 3600000 });
  return {
    ...blankMail(me),
    updated: now,
    messages: [
      msg("1", alex, me, "Studio visit", "Are you free for a walk through the new studio?", 76),
      msg("2", me, alex, "Re: Studio visit", "Could you send a date for the visit?", 48, ["1"]),
      msg("3", alex, me, "Automatic reply", "Away until Monday.", 47, ["2"]),
      msg("4", kim, me, "Spring catalogue", "Could you confirm the cover by Friday? I like the blue version.", 1),
      msg("5", "news@example.test", me, "Field notes", "The new issue is ready to read.", 4),
      msg("6", "sam@example.test", me, "Lunch next week", "Would Tuesday at noon work for you?", 7),
    ],
    marks: { "m:6": { until: now + day } },
  };
}
export function suggestion(raw: string, source: string) {
  const v = JSON.parse(raw);
  if (
    !["summary", "reply", "translation", "meeting"].includes(v.kind) ||
    typeof v.quote !== "string" ||
    v.quote.trim().length < 8 ||
    !source.includes(v.quote) ||
    !bounded(v.text, 4000).trim()
  )
    throw Error("Unverified suggestion");
  return { kind: String(v.kind), quote: String(v.quote), text: String(v.text) };
}
