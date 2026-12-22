// One temporary Ethereal test mailbox. No personal configuration or real recipients.
import { load } from "./work-module.mjs";
import { randomUUID } from "node:crypto";
import nodemailer from "nodemailer";
import fs from "node:fs";
import { lookup } from "node:dns/promises";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

const report = { date: new Date().toISOString(), timings: {} };
const benchmark = process.argv.includes("--benchmark");
const trials = [];
const { startAgent } = load("main/agent-share");
async function suggest(message) {
  const items = [{ title: message.subject, source: message.from, text: message.text }];
  const agent = await startAgent({ kind: "mail", allowDraft: true, items }, () => true);
  let id = 0;
  try {
    const call = async (method, params = {}) => {
      const r = await fetch(agent.connection.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + agent.connection.token },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      assert.equal(r.status, 200);
      return (await r.json()).result;
    };
    await call("initialize", { protocolVersion: "2025-06-18" });
    await call("tools/list");
    const invoke = async (name, args) => JSON.parse((await call("tools/call", { name, arguments: args })).content[0].text);
    const [row] = await invoke("search_selection", { query: "confirm" });
    const item = await invoke("read_selection", { index: row.index });
    const match = /^Can you confirm ([0-9a-f-]+)\?$/.exec(item.text);
    assert.ok(match);
    await invoke("propose_reply", { text: "Confirmed " + match[1] });
    return agent.status().proposal;
  } finally {
    agent.stop();
  }
}
let stage = "provision";
async function timed(name, fn) {
  stage = name;
  const t = performance.now();
  try {
    return await fn();
  } finally {
    report.timings[name] = Math.round(performance.now() - t);
    console.log(name, report.timings[name]);
  }
}
const handlers = new Map(),
  files = new Map();
const mail = (cmd) => handlers.get("mail:command")(null, "fixture", cmd);
const review = (action, id) => handlers.get("mail:review")(null, "fixture", action, id);
const { conversations, proposal } = load("shared/mail");
const { registerMail } = load(
  "main/mail-ipc",
  { electron: { shell: {} } },
  { process: { env: { LUMINARA_SMTP_DELIVERY: "reviewed" } } },
);
registerMail(
  {
    getState: () => ({ activeSpaceId: "fixture", spaceEpoch: 1 }),
    store: {
      getPublicSettings: () => ({ encryptionAvailable: true }),
      files: { read: (_, k) => files.get(k), write: (_, k, v) => (v === null ? files.delete(k) : files.set(k, v)) },
    },
  },
  (key, fn) => handlers.set(key, fn),
);

try {
  if (process.env.ETHEREAL_API_KEY || process.env.ETHEREAL_API) throw Error("Custom provider disabled");
  const account = await timed("provision", () => nodemailer.createTestAccount("https://api.nodemailer.com"));
  const { user, pass: password, smtp, imap } = account;
  assert.ok(smtp.host === "smtp.ethereal.email" && imap.host === "imap.ethereal.email" && user.endsWith("@ethereal.email"));
  assert.ok(smtp.port === 587);
  const login = { user, host: imap.host, password, smtpHost: smtp.host, smtpPassword: password, smtpPort: 587 };
  const seed = nodemailer.createTransport({
    host: (await lookup(smtp.host)).address,
    tls: { servername: smtp.host },
    port: 587,
    secure: false,
    requireTLS: true,
    connectionTimeout: 12000,
    socketTimeout: 20000,
    auth: { user, pass: password },
  });
  for (const mode of benchmark ? ["reconnect", "reuse", "reuse", "reconnect"] : ["reuse"]) {
    report.timings = {};
    const marker = randomUUID(),
      sender = "fixture@example.test",
      body = "Confirmed " + marker;
    await timed("seed", () =>
      seed.sendMail({
        from: sender,
        to: user,
        subject: "Controlled round trip " + trials.length,
        text: "Can you confirm " + marker + "?",
      }),
    );
    // Cold first read for both modes. The control closes the idle socket between
    // stages without clearing the UID cache, draft, approval or replay ledger.
    await mail({ action: "disconnect" });
    const resetSocket = async () => {
      if (mode === "reconnect") await mail({ action: "cancel" });
    };
    const start = performance.now();
    const state = await timed("read", () => mail({ action: "connect", service: "imap", login }));
    await resetSocket();
    const thread = conversations(state.box, Date.now()).find((t) => t.last.from === sender && t.last.text.includes(marker));
    assert.ok(thread && state.canRequest);
    const suggestion = await timed("agent", () => suggest(thread.last));
    assert.equal(suggestion, body);
    state.box.marks[thread.id] = { draft: proposal(state.box, thread, suggestion) };
    await timed("save", () => mail({ action: "save", box: state.box }));
    const pending = await timed("request", () => review("request", thread.id));
    assert.ok(
      pending.draft.to === sender && pending.draft.body === body && pending.provider === "SMTP · smtp.ethereal.email",
    );
    await timed("approveAndDispatch", () => review("allow-once", pending.id));
    await resetSocket();
    await assert.rejects(review("allow-once", pending.id));
    report.replayRejected = true;
    await timed("verifyReceipt", async () => {
      for (let i = 0; i < 3; i++) {
        if (i) await wait(1500);
        const result = await mail({ action: "sync" });
        const matches = result.box.messages.filter((m) => m.text === body && m.from === user && m.to.includes(sender));
        if (matches.length === 1) {
          assert.ok(matches[0].refs.includes(thread.last.parent));
          return;
        }
      }
      throw Error("Receipt missing");
    });
    report.totalMs = Math.round(performance.now() - start);
    report.verified = true;
    trials.push({ mode, ...report });
    console.log(mode, report);
  }
  fs.writeFileSync(
    benchmark ? "../docs/live-mail-reuse.json" : "../docs/live-mail-single.json",
    JSON.stringify(trials, null, 2) + "\n",
  );
} catch (error) {
  console.error("Failed stage", stage, error.code || error.name, error.cause?.code || "", report.timings);
  process.exitCode = 1;
} finally {
  await mail({ action: "disconnect" });
  assert.equal(files.size, 0);
}
