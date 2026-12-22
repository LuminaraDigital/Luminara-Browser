import { lookup } from "node:dns/promises";
import { createHash } from "node:crypto";
import ipaddr from "ipaddr.js";
import { ImapFlow, type MessageStructureObject, type FetchMessageObject } from "imapflow";
import { createTransport } from "nodemailer";
import { blankMail, parseMail, prune, type ImapLogin, type Message } from "../shared/mail";
import type { Connection } from "./mail-sync";
import { mime, type Envelope } from "./mail-delivery";

const hostname = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
export function validateLogin(input: ImapLogin): ImapLogin {
  const { user, host, password, smtpHost, smtpPassword, smtpPort } = input;
  if (typeof user !== "string" || !/^[\w.+%-]+@[\w.-]+\.[a-z]{2,63}$/i.test(user) || user.length > 254)
    throw Error("Invalid account");
  function check(domain: string, secret: string) {
    if (
      typeof domain !== "string" ||
      !hostname.test(domain) ||
      typeof secret !== "string" ||
      !secret ||
      secret.length > 1024 ||
      /[\r\n\0]/.test(secret)
    )
      throw Error("Invalid connection");
  }
  check(host, password);
  if (smtpPort !== undefined && smtpPort !== 465 && smtpPort !== 587) throw Error("Unsupported SMTP port");
  if (smtpHost || smtpPassword || smtpPort) check(smtpHost ?? "", smtpPassword ?? "");
  return { user, host, password, smtpHost, smtpPassword, smtpPort };
}
async function publicAddress(host: string) {
  const { address } = await lookup(host);
  if (ipaddr.process(address).range() !== "unicast") throw Error("Public mail host required");
  return address;
}
function plain(node?: MessageStructureObject, depth = 0): MessageStructureObject | undefined {
  if (
    !node ||
    depth > 8 ||
    node.disposition?.toLowerCase() === "attachment" ||
    node.parameters?.name ||
    node.dispositionParameters?.filename
  )
    return;
  if (node.type.toLowerCase() === "text/plain") return node;
  if (!node.type.toLowerCase().startsWith("multipart/")) return;
  for (const child of node.childNodes ?? []) {
    const found = plain(child, depth + 1);
    if (found) return found;
  }
}
export function decodePreview(buf: Buffer, node: MessageStructureObject) {
  const encoding = node.encoding?.toLowerCase();
  if (encoding === "base64") buf = Buffer.from(buf.toString("ascii"), "base64");
  if (encoding === "quoted-printable")
    buf = Buffer.from(
      buf
        .toString("latin1")
        .replace(/=\r?\n/g, "")
        .replace(/=([0-9A-F]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16))),
      "latin1",
    );
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(node.parameters?.charset ?? "utf-8");
  } catch {
    decoder = new TextDecoder();
  }
  return decoder.decode(buf).replace(/\0/g, "").trim().slice(0, 1400);
}
const mid = (v: string | undefined) => v?.trim().match(/^<[^<>\s]+@[^<>\s]+>$/)?.[0];
type Reader = Pick<ImapFlow, "list" | "mailboxOpen" | "search" | "fetchAll">;
export async function scanImap(
  client: Reader,
  login: ImapLogin,
  previous: Connection | undefined,
  check: () => void,
  now = Date.now(),
) {
  if (previous && (previous.service !== "imap" || previous.box.account !== login.user)) throw Error("Account mismatch");
  check();
  const sent = (await client.list()).find((f) => f.specialUse === "\\Sent" && f.path.toUpperCase() !== "INBOX");
  const messages: Message[] = [],
    cursors: string[] = [];
  const cache = new Map(previous?.box.messages.map((m) => [m.id, m]));
  const cutoff = now - 30 * 86400000;
  for (const folder of sent ? ["INBOX", sent.path] : ["INBOX"]) {
    check();
    const info = await client.mailboxOpen(folder, { readOnly: true });
    if (!info.uidValidity || !info.readOnly) throw Error("Read-only folder required");
    const generation = createHash("sha256")
      .update(JSON.stringify([login.host, folder, String(info.uidValidity)]))
      .digest("hex");
    cursors.push(generation);
    check();
    const ids = await client.search({ since: new Date(cutoff), deleted: false, draft: false }, { uid: true });
    if (!Array.isArray(ids) || ids.length + messages.length > 2000) throw Error("Invalid mailbox size");
    const key = (uid: number) => generation + ":" + uid;
    const missing: number[] = [];
    for (const uid of ids) {
      const cached = cache.get(key(uid));
      if (cached) messages.push(cached);
      else missing.push(uid);
    }
    for (let i = 0; i < missing.length; i += 40) {
      check();
      const batch = missing.slice(i, i + 40);
      const meta = await client.fetchAll(
        batch,
        { uid: true, envelope: true, internalDate: true, bodyStructure: true, headers: ["references"] },
        { uid: true },
      );
      if (meta.length !== batch.length || new Set(meta.map((m) => m.uid)).size !== batch.length)
        throw Error("Mailbox changed during sync");
      const parts = new Map<string, FetchMessageObject[]>();
      const byUid = new Map<number, Message>();
      for (const m of meta) {
        const e = m.envelope;
        if (!e || !m.internalDate || !batch.includes(m.uid)) throw Error("Incomplete message");
        const from = e.from?.[0]?.address ?? "";
        const references = (m.headers?.toString().match(/<[^<>\s]+@[^<>\s]+>/g) ?? []).slice(-20);
        const refs = [...new Set([...references, mid(e.inReplyTo), mid(e.messageId)].filter((v): v is string => !!v))];
        const parent =
          e.from?.length === 1 && (!e.replyTo?.length || (e.replyTo.length === 1 && e.replyTo[0].address === from))
            ? mid(e.messageId)
            : undefined;
        const row: Message = {
          id: key(m.uid),
          at: new Date(m.internalDate).getTime(),
          thread: mid(e.messageId) ?? "",
          refs,
          from,
          to: (e.to ?? []).map((r) => r.address ?? ""),
          subject: (e.subject ?? "").slice(0, 1000),
          text: "",
          parent,
          references,
        };
        messages.push(row);
        byUid.set(m.uid, row);
        const node = plain(m.bodyStructure);
        if (!node) continue;
        const part = node.part || "1";
        if (!/^\d+(?:\.\d+)*$/.test(part)) continue;
        parts.set(part, [...(parts.get(part) ?? []), m]);
      }
      for (const [part, rows] of parts) {
        check();
        const bodies = await client.fetchAll(
          rows.map((m) => m.uid),
          { uid: true, bodyParts: [{ key: part, start: 0, maxLength: 4096 }] },
          { uid: true },
        );
        for (const m of rows) {
          const buffer = bodies.find((b) => b.uid === m.uid)?.bodyParts?.get(part);
          if (!buffer) throw Error("Missing preview");
          byUid.get(m.uid)!.text = decodePreview(buffer, plain(m.bodyStructure)!);
        }
      }
    }
  }
  check();
  const box = prune({ ...(previous?.box ?? blankMail(login.user)), messages, updated: now }, now);
  return { box: parseMail(JSON.stringify(box)), cursors };
}
// A single idle connection, never a cached authorization decision or search result.
export class ImapSession {
  private idle?: { client: ImapFlow; key: string; expires: number; timer: NodeJS.Timeout };
  clear() {
    const old = this.idle;
    this.idle = undefined;
    if (old) {
      clearInterval(old.timer);
      old.client.close();
    }
  }
  take(key: string) {
    const old = this.idle;
    if (old && old.key === key && old.client.usable && Date.now() < old.expires) {
      clearInterval(old.timer);
      this.idle = undefined;
      return old.client;
    }
    this.clear();
  }
  park(key: string, client: ImapFlow, current: () => void) {
    this.clear();
    const expires = Date.now() + 25000;
    const timer = setInterval(() => {
      if (this.idle?.timer !== timer) return;
      try {
        current();
        if (!client.usable || Date.now() >= expires) this.clear();
      } catch {
        this.clear();
      }
    }, 500);
    timer.unref();
    this.idle = { client, key, expires, timer };
  }
}
type Lease = { session: ImapSession; space: string; epoch: number; current: () => void };
async function newClient(login: ImapLogin, check: () => void) {
  const host = await publicAddress(login.host);
  check();
  return new ImapFlow({
    host,
    servername: login.host,
    port: 993,
    secure: true,
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    auth: { user: login.user, pass: login.password },
    logger: false,
    disableAutoIdle: true,
    disableBinary: true,
    disableCompression: true,
    connectionTimeout: 15000,
    socketTimeout: 30000,
    maxLineLength: 1024 * 1024,
    maxLiteralSize: 1024 * 1024,
  });
}
export async function syncImap(
  input: ImapLogin,
  previous: Connection | undefined,
  signal: AbortSignal,
  check: () => void,
  lease?: Lease,
): Promise<Awaited<ReturnType<typeof scanImap>>> {
  const login = validateLogin(input);
  check();
  const key = createHash("sha256")
    .update(JSON.stringify([lease?.space, lease?.epoch, login.host, login.user, login.password]))
    .digest("hex");
  const reused = lease?.session.take(key);
  const client = reused ?? (await newClient(login, check));
  let parked = false;
  const close = () => client.close();
  if (!reused) client.on("error", close);
  signal.addEventListener("abort", close, { once: true });
  try {
    if (!reused) await client.connect();
    const result = await scanImap(client, login, previous, check);
    check();
    if (lease && client.usable) {
      lease.session.park(key, client, lease.current);
      parked = true;
    }
    return result;
  } catch (error) {
    check();
    // Only retry a disconnected read. SMTP dispatch never runs in this function.
    if (reused && !client.usable) return syncImap(input, previous, signal, check);
    throw error;
  } finally {
    signal.removeEventListener("abort", close);
    if (!parked) client.close();
  }
}
export async function sendSmtp(input: ImapLogin, reply: Envelope, signal: AbortSignal, check: () => void) {
  const login = validateLogin(input);
  if (!login.smtpHost || !login.smtpPassword || reply.draft.from !== login.user) throw Error("No SMTP account");
  const host = await publicAddress(login.smtpHost);
  check();
  const transport = createTransport({
    host,
    port: login.smtpPort ?? 465,
    secure: login.smtpPort !== 587,
    requireTLS: login.smtpPort === 587,
    tls: { servername: login.smtpHost, rejectUnauthorized: true, minVersion: "TLSv1.2" },
    auth: { user: login.user, pass: login.smtpPassword },
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 15000,
    socketTimeout: 30000,
  });
  const close = () => transport.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    const info = await transport.sendMail({
      envelope: { from: login.user, to: [reply.draft.to] },
      raw: Buffer.from(mime(reply), "base64url"),
    });
    if (info.accepted.length !== 1 || info.rejected.length) throw Error("Unconfirmed");
  } finally {
    signal.removeEventListener("abort", close);
    transport.close();
  }
}
