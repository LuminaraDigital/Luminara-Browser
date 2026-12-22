import { blankMail, parseMail, prune, type Mailbox, type Message, type Service } from "../shared/mail";

export type Connection = {
  service: Service | "imap";
  login?: import("../shared/mail").ImapLogin;
  refresh: string;
  box: Mailbox;
  cursors: string[];
  attempts?: import("./mail-delivery").Attempt[];
};
const gmail = "https://gmail.googleapis.com/gmail/v1/users/me/";
const graph = "https://graph.microsoft.com/v1.0/me/";
const lifetime = 30 * 86400000;
export class MailError extends Error {
  constructor(public code: number) {
    super("Mail service " + code);
  }
}
type Get = <T>(url: string) => Promise<T>;
function verifyTrialAccount(account: string) {
  if (
    process.env.LUMINARA_MAIL_TRIAL === "1" &&
    (!account || account.toLowerCase() !== process.env.LUMINARA_TRIAL_SENDER?.toLowerCase())
  )
    throw Error("Select the designated test mailbox");
}
export function reader(service: Service, token: string, signal: AbortSignal, check: () => void): Get {
  return async <T>(url: string) => {
    const target = new URL(url);
    if (
      !target.href.startsWith(service === "gmail" ? gmail : graph) &&
      !(service === "outlook" && target.origin + target.pathname === graph.slice(0, -1))
    )
      throw Error("Unexpected address");
    for (let attempt = 0; ; attempt++) {
      check();
      signal.throwIfAborted();
      const r = await fetch(target, { redirect: "error", headers: { Authorization: "Bearer " + token }, signal });
      if (r.ok) return (await r.json()) as T;
      if (attempt >= 2 || ![502, 503, 504].includes(r.status) || r.headers.has("retry-after")) throw new MailError(r.status);
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  };
}
type Ref = { id: string };
type Gmail = Ref & {
  threadId: string;
  internalDate: string;
  snippet: string;
  labelIds: string[];
  payload: { headers: { name: string; value: string }[] };
};
type History = { messages?: Ref[]; history?: { messages?: Ref[] }[]; nextPageToken?: string; historyId?: string };
async function google(get: Get, prev: Connection | undefined, now: number) {
  const profile = await get<{ emailAddress: string; historyId: string }>(gmail + "profile");
  verifyTrialAccount(profile.emailAddress);
  if (prev && prev.box.account !== profile.emailAddress) throw Error("Account changed");
  const cursor = prev?.cursors[0];
  const changed = new Set<string>();
  let page = "",
    next = profile.historyId,
    pages = 0;
  do {
    if (++pages > 40) throw Error("Too many pages");
    const params = new URLSearchParams(cursor ? { startHistoryId: cursor } : { q: "newer_than:30d" });
    params.set("maxResults", "500");
    if (page) params.set("pageToken", page);
    const data = await get<History>(gmail + (cursor ? "history?" : "messages?") + params);
    for (const item of data.messages ?? []) changed.add(item.id);
    for (const event of data.history ?? []) for (const item of event.messages ?? []) changed.add(item.id);
    if (changed.size > 2000) throw Error("Too many messages");
    page = data.nextPageToken || "";
    if (cursor && data.historyId) next = data.historyId;
  } while (page);
  const rows = new Map((prev?.box.messages ?? []).map((m) => [m.id, m]));
  async function readMessage(id: string) {
    let m: Gmail;
    try {
      m = await get<Gmail>(
        gmail +
          "messages/" +
          encodeURIComponent(id) +
          "?format=full&fields=id,threadId,internalDate,labelIds,snippet,payload(headers)",
      );
    } catch (e) {
      if (e instanceof MailError && e.code === 404) {
        rows.delete(id);
        return;
      }
      throw e;
    }
    if (m.labelIds?.some((x) => ["TRASH", "SPAM", "DRAFT"].includes(x)) || Number(m.internalDate) < now - lifetime) {
      rows.delete(id);
      return;
    }
    const header = (key: string) => m.payload.headers.find((h) => h.name.toLowerCase() === key)?.value ?? "";
    rows.set(id, {
      id,
      thread: m.threadId,
      at: Number(m.internalDate),
      subject: header("subject").slice(0, 1000),
      from: header("from"),
      parent: header("reply-to") && header("reply-to") !== header("from") ? undefined : header("message-id"),
      references: header("references")
        .match(/<[^<>]+>/g)
        ?.slice(-20),
      to: header("to")
        .split(/,(?=[^,]*@)/)
        .map((s) => s.trim()),
      text: m.snippet || "",
      refs: [],
    });
  }
  const ids = [...changed];
  for (let i = 0; i < ids.length; i += 2) {
    const pair = await Promise.allSettled(ids.slice(i, i + 2).map(readMessage));
    const failure = pair.find((x) => x.status === "rejected");
    if (failure) throw failure.reason;
  }
  return { account: profile.emailAddress, cursors: [next], messages: [...rows.values()] };
}
type Person = { emailAddress?: { address?: string } };
type GraphMessage = {
  internetMessageId?: string;
  replyTo?: Person[];
  id: string;
  conversationId: string;
  subject: string;
  receivedDateTime: string;
  bodyPreview: string;
  from: Person;
  toRecipients: Person[];
  "@removed"?: unknown;
};
type GraphPage = { value: GraphMessage[]; "@odata.nextLink"?: string; "@odata.deltaLink"?: string };
async function microsoft(get: Get, prev: Connection | undefined, now: number) {
  const profile = await get<{ mail: string; userPrincipalName: string }>(
    graph.slice(0, -1) + "?%24select=mail,userPrincipalName",
  );
  verifyTrialAccount(profile.mail || profile.userPrincipalName);
  const cursors: string[] = [],
    messages: Message[] = [];
  for (const folder of ["inbox", "sentitems"]) {
    const prefix = folder + ":";
    const rows = new Map((prev?.box.messages ?? []).filter((m) => m.id.startsWith(prefix)).map((m) => [m.id, m]));
    const params = new URLSearchParams({
      $select: "id,conversationId,internetMessageId,replyTo,subject,receivedDateTime,bodyPreview,from,toRecipients",
      $filter: "receivedDateTime ge " + new Date(now - lifetime).toISOString(),
    });
    let page = prev?.cursors[cursors.length] || graph + "mailFolders/" + folder + "/messages/delta?" + params;
    for (let count = 0; ; count++) {
      if (count >= 200) throw Error("Too many pages");
      const data = await get<GraphPage>(page);
      for (const m of data.value) {
        const id = prefix + m.id;
        if (m["@removed"]) {
          rows.delete(id);
          continue;
        }
        rows.set(id, {
          id,
          thread: m.conversationId,
          parent:
            !m.replyTo?.length ||
            (m.replyTo.length === 1 && m.replyTo[0].emailAddress?.address === m.from?.emailAddress?.address)
              ? m.internetMessageId
              : undefined,
          at: Date.parse(m.receivedDateTime),
          subject: (m.subject ?? "").slice(0, 1000),
          from: m.from?.emailAddress?.address ?? "",
          to: (m.toRecipients ?? []).map((p) => p.emailAddress?.address ?? ""),
          text: m.bodyPreview ?? "",
          refs: [],
        });
      }
      if (data["@odata.deltaLink"]) {
        cursors.push(data["@odata.deltaLink"]);
        break;
      }
      if (!data["@odata.nextLink"]) throw Error("Incomplete sync");
      page = data["@odata.nextLink"];
    }
    messages.push(...rows.values());
  }
  return { account: profile.mail || profile.userPrincipalName, cursors, messages };
}
export async function sync(service: Service, get: Get, prev?: Connection, now = Date.now()) {
  const adapter = service === "gmail" ? google : microsoft;
  const result = await adapter(get, prev, now).catch((error) => {
    if (prev && error instanceof MailError && error.code === (service === "gmail" ? 404 : 410))
      return adapter(get, undefined, now);
    throw error;
  });
  if (!result.account || (prev && (prev.box.account !== result.account || prev.service !== service)))
    throw Error("Account changed");
  const box = prune({ ...(prev?.box ?? blankMail(result.account)), messages: result.messages, updated: now }, now);
  return { box: parseMail(JSON.stringify(box)), cursors: result.cursors };
}
