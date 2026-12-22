// Real clients and ephemeral TLS servers. No external account or external DNS.
import { createServer } from "node:tls";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { load } from "./work-module.mjs";
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lum-mail-test-"));
const openssl =
  process.env.OPENSSL_BIN || (process.platform === "win32" ? "C:/Program Files/Git/usr/bin/openssl.exe" : "openssl");
let cert, key;
try {
  fs.writeFileSync(path.join(temp, "local.cnf"), "[req]\ndistinguished_name=dn\n[dn]\nCN=mail.example.test\n");
  execFileSync(
    openssl,
    [
      "req",
      "-config",
      "local.cnf",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=mail.example.test",
      "-addext",
      "subjectAltName=DNS:mail.example.test",
      "-keyout",
      "key.pem",
      "-out",
      "cert.pem",
    ],
    { cwd: temp, stdio: "pipe" },
  );
  cert = fs.readFileSync(path.join(temp, "cert.pem"));
  key = fs.readFileSync(path.join(temp, "key.pem"));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
const sockets = new Set(),
  servers = [];
async function start(greeting, processLine) {
  const server = createServer({ key, cert }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setNoDelay(true);
    const say = (s) => socket.write(s + "\r\n");
    say(greeting);
    let pending = "";
    socket.on("data", (buf) => {
      pending += buf.toString();
      const lines = pending.split("\r\n");
      pending = lines.pop();
      for (const line of lines) processLine(line, say);
    });
  });
  servers.push(server);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}
let fetches = 0,
  captured = "",
  body = false;
let total = 1;
const caps = "IMAP4rev1 AUTH=PLAIN";
const preview = "Can you join?";
const imap = await start("* OK [CAPABILITY " + caps + "] local fixture", (line, say) => {
  const [tag, raw] = line.split(" ");
  const command = raw?.toUpperCase();
  if (!command) return say(lastTag + " OK authenticated");
  switch (command) {
    case "CAPABILITY":
      say("* CAPABILITY " + caps);
      break;
    case "AUTHENTICATE":
      lastTag = tag;
      return say("+ ");
    case "LOGIN":
    case "NOOP":
    case "LSUB":
      break;
    case "LIST":
      say('* LIST (\\HasNoChildren) "/" "INBOX"');
      break;
    case "EXAMINE":
      say("* FLAGS (\\Seen)");
      say("* " + total + " EXISTS");
      say("* 0 RECENT");
      say("* OK [UIDVALIDITY 42] generation");
      say("* OK [UIDNEXT " + (total + 1) + "] next");
      return say(tag + " OK [READ-ONLY] Examined");
    case "UID":
      if (line.includes(" SEARCH ")) say("* SEARCH " + Array.from({ length: total }, (_, i) => i + 1).join(" "));
      else if (line.includes(" FETCH ")) {
        fetches++;
        const requested = line
          .split(" ")[3]
          .split(",")
          .flatMap((part) => {
            const [start, end] = part.split(":").map(Number);
            return Array.from({ length: (end ?? start) - start + 1 }, (_, i) => start + i);
          });
        for (const uid of requested) {
          if (line.includes("BODYSTRUCTURE")) {
            const headers = "References: <old@example.test>\r\n\r\n";
            say(
              "* " +
                uid +
                " FETCH (UID " +
                uid +
                ' INTERNALDATE "' +
                new Date().toUTCString().slice(5, 16).replaceAll(" ", "-") +
                ' 12:00:00 +0000" ENVELOPE (NIL "Demo" ((NIL NIL "alex" "example.test")) NIL NIL ((NIL NIL "me" "example.test")) NIL NIL NIL "<a' +
                uid +
                '@example.test>") BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 13 1) BODY[HEADER.FIELDS (REFERENCES)] {' +
                headers.length +
                "}\r\n" +
                headers +
                ")",
            );
          } else {
            assert.match(line, /BODY\.PEEK\[1\]/);
            say("* " + uid + " FETCH (UID " + uid + " BODY[1]<0> {" + preview.length + "}\r\n" + preview + ")");
          }
        }
      } else throw Error("Unexpected IMAP operation");
      break;
    default:
      throw Error("Unexpected IMAP verb " + command);
  }
  say(tag + " OK done");
});
let lastTag = "";
const smtp = await start("220 mail.example.test ready", (line, say) => {
  if (body) {
    if (line === ".") {
      body = false;
      return say("250 queued");
    }
    captured += line + "\r\n";
    return;
  }
  if (line.startsWith("EHLO")) return say("250-local\r\n250 AUTH PLAIN");
  if (line.startsWith("AUTH PLAIN")) return say("235 accepted");
  if (line === "DATA") {
    body = true;
    return say("354 go");
  }
  if (line === "QUIT") return say("221 bye");
  if (!line.startsWith("MAIL FROM:") && !line.startsWith("RCPT TO:")) throw Error("Unexpected SMTP verb");
  say("250 OK");
});
const loop = (o, port) => ({ ...o, host: "127.0.0.1", port, tls: { ...o.tls, ca: cert } });
let connections = 0;
const { syncImap, sendSmtp, ImapSession } = load("main/mail-protocols", {
  "node:dns/promises": { lookup: async () => ({ address: "8.8.8.8" }) },
  imapflow: {
    ImapFlow: class extends ImapFlow {
      constructor(o) {
        super(loop(o, imap));
        connections++;
      }
    },
  },
  nodemailer: { createTransport: (o) => nodemailer.createTransport(loop(o, smtp)) },
});
const login = {
  user: "me@example.test",
  host: "mail.example.test",
  password: "fixture",
  smtpHost: "mail.example.test",
  smtpPassword: "fixture",
};
const signal = AbortSignal.timeout(60000);
const check = () => signal.throwIfAborted();
try {
  const result = await syncImap(login, undefined, signal, check);
  assert.equal(result.box.messages[0]?.text, preview);
  assert.equal(fetches, 2);
  const next = await syncImap(login, { ...result, service: "imap" }, signal, check);
  assert.equal(fetches, 2);
  assert.deepEqual(result.box.messages, next.box.messages);
  const session = new ImapSession();
  const lease = { session, space: "a", epoch: 1, current: check };
  const refresh = (scope, user = login) => syncImap(user, { ...next, service: "imap" }, signal, check, scope);
  try {
    const start = connections;
    await refresh(lease);
    await refresh(lease);
    assert.equal(connections, start + 1);
    await refresh({ ...lease, epoch: 2 });
    await refresh({ ...lease, space: "b", epoch: 2 });
    await refresh({ ...lease, space: "b", epoch: 2 }, { ...login, password: "rotated" });
    assert.equal(connections, start + 4);
    session.clear();
    await refresh(lease);
    assert.equal(connections, start + 5);
    const expired = {
      ...lease,
      current() {
        throw Error("Space changed");
      },
    };
    await refresh(expired);
    await new Promise((resolve) => setTimeout(resolve, 650));
    await refresh(lease);
    assert.equal(connections, start + 6);
    console.log("PASS TLS socket reuse, Space changes, credential rotation, cancel and expiry");
  } finally {
    session.clear();
  }
  const source = next.box.messages[0];
  await sendSmtp(
    login,
    {
      draft: { from: login.user, to: source.from, subject: "Re: Demo", body: "Yes" },
      parent: source.parent,
      references: source.references,
    },
    signal,
    check,
  );
  assert.match(captured, /To: alex@example.test/);
  assert.match(captured, /In-Reply-To: <a1@example.test>/);
  console.log("PASS TLS IMAP EXAMINE + PEEK, cached refresh, and SMTP delivery into isolated local sink");
  if (process.argv.includes("--record")) {
    total = 100;
    const checkpoint = { ...(await syncImap(login, undefined, signal, check)), service: "imap" };
    const trials = [];
    for (const added of [0, 5]) {
      total = 100 + added;
      for (let i = -2; i < 10; i++) {
        const run = { added };
        let expected;
        for (const variant of i % 2 ? ["full", "cached"] : ["cached", "full"]) {
          const requests = fetches;
          const start = performance.now();
          const synced = await syncImap(login, variant === "full" ? undefined : checkpoint, signal, check);
          run[variant] = performance.now() - start;
          run[variant + "Fetches"] = fetches - requests;
          assert.equal(synced.box.messages.length, total);
          if (expected) assert.deepEqual(synced.box.messages, expected);
          expected = synced.box.messages;
        }
        if (i >= 0) trials.push(run);
      }
    }
    fs.writeFileSync(
      "../docs/mail-tls-benchmark.json",
      JSON.stringify({ date: new Date().toISOString(), trials }, null, 2) + "\n",
    );
    for (const added of [0, 5]) {
      const filtered = trials.filter((t) => t.added === added);
      const median = (f) => {
        const v = filtered.map(f).sort((a, b) => a - b);
        return (v[4] + v[5]) / 2;
      };
      console.log({
        added,
        full: median((t) => t.full),
        cached: median((t) => t.cached),
        ratio: median((t) => t.full / t.cached),
        wins: filtered.filter((t) => t.full > t.cached).length,
      });
    }
  }
} finally {
  for (const socket of sockets) socket.destroy();
  for (const server of servers) server.close();
}
