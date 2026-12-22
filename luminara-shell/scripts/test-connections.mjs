import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { load } from "./work-module.mjs";
{
  let tick,
    calls = 0,
    sharing = false;
  const document = { visibilityState: "hidden", querySelector: () => sharing };
  const { startRefresh } = load(
    "renderer/hooks/useMailRefresh",
    {},
    {
      document,
      setInterval(fn, ms) {
        assert.equal(ms, 300000);
        tick = fn;
        return 7;
      },
      clearInterval(id) {
        assert.equal(id, 7);
        tick = null;
      },
    },
  );
  const stop = startRefresh(() => calls++);
  tick();
  document.visibilityState = "visible";
  sharing = true;
  tick();
  assert.equal(calls, 0);
  sharing = false;
  tick();
  assert.equal(calls, 1);
  stop();
  assert.equal(tick, null);
}
{
  const sender = new EventEmitter();
  sender.isDestroyed = () => false;
  const handlers = {};
  const stop = load("main/agent-share-ipc").registerAgentShare(
    {
      getState: () => ({ activeSpaceId: "a", spaceEpoch: 1 }),
      getShellView: () => ({ webContents: sender }),
    },
    (channel, fn) => (handlers[channel] = fn),
  );
  try {
    for (const event of ["did-start-navigation", "render-process-gone"]) {
      const grant = await handlers["agent-share:start"]({ sender }, "a", {
        kind: "research",
        items: [{ title: "T", source: "S" }],
      });
      assert.equal(handlers["agent-share:status"]({}, grant.id).reads, 0);
      sender.emit(event);
      assert.equal(handlers["agent-share:status"]({}, grant.id), null);
      assert.equal(sender.listenerCount("did-start-navigation"), 0);
    }
  } finally {
    stop();
  }
}
assert.equal(load("shared/social").socialTarget(new URL("https://github.com/settings/profile")).kind, null);
const { startAgent } = load("main/agent-share");
let clock = 0,
  active = true;
const start = (kind, allowDraft) =>
  startAgent(
    { kind, items: [{ title: "Studio", source: "example.test", sensitive: "private" }], allowDraft },
    () => active,
    () => clock,
  );
let server = await start("research", true);
async function post(method, params = {}, headers = {}) {
  const { url, token } = server.connection;
  return fetch(url, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 5, method, params }),
  });
}
const rpc = async (method, params) => (await post(method, params)).json();
const tool = (name, args) => rpc("tools/call", { name, arguments: args });
try {
  assert.equal((await post("ping", {}, { Origin: "http://localhost" })).status, 403);
  assert.equal((await post("ping", {}, { Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await rpc("initialize", { protocolVersion: "2025-06-18" })).result.protocolVersion, "2025-06-18");
  assert.deepEqual(
    (await rpc("tools/list")).result.tools.map((t) => t.name),
    ["search_selection", "read_selection", "read_many"],
  );
  assert.equal((await tool("read_many", { indices: [1, 2] })).error.code, -32602);
  assert.equal((await tool("read_many", { indices: [1, 1] })).error.code, -32602);
  assert.equal((await tool("propose_reply", { text: "No" })).error.code, -32602);
  const item = await tool("read_selection", { index: 1 });
  assert.deepEqual(JSON.parse(item.result.content[0].text), { title: "Studio", source: "example.test" });
  assert.equal((await tool("read_selection", { index: 2 })).error.code, -32602);
  assert.equal((await tool("send", {})).error.code, -32602);
  clock = 300001;
  assert.equal(server.status(), null);
  server.stop();
  server = await start("mail", true);
  assert.ok((await tool("propose_reply", { text: "Hi" })).result);
  assert.equal(server.status().proposal, "Hi");
  assert.ok((await tool("propose_reply", { text: "Again" })).error);
  active = false;
  assert.equal(server.status(), null);
  assert.equal((await post("tools/list")).status, 403);
} finally {
  server.stop();
}
console.log("PASS loopback MCP negotiation, selection, authentication, origin, consent, proposal, revocation and expiry");

const credentials = {
  user: "me@example.test",
  host: "imap.example.test",
  password: "fake-in",
  smtpHost: "smtp.example.test",
  smtpPassword: "fake-out",
};
let generation = 1,
  ids = [1, 2],
  reads = 0,
  delivered = 0;
const clockNow = Date.now();
class FakeImap {
  constructor(opts) {
    assert.equal(opts.secure, true);
    assert.equal(opts.tls.rejectUnauthorized, true);
    assert.equal(opts.auth.pass, "fake-in");
    assert.equal(opts.servername, credentials.host);
  }
  on() {}
  async connect() {}
  async list() {
    return [{ path: "Sent", specialUse: "\\Sent" }];
  }
  async mailboxOpen(folder, opts) {
    assert.ok(opts.readOnly);
    this.folder = folder;
    return { readOnly: true, uidValidity: BigInt(generation) };
  }
  async search(criteria, opts) {
    assert.ok(opts.uid);
    assert.equal(criteria.deleted, false);
    return this.folder === "INBOX" ? ids : [1];
  }
  async fetchAll(uids, query, opts) {
    reads++;
    assert.ok(opts.uid);
    return uids.map((uid) => {
      if (query.bodyParts) {
        assert.equal(query.bodyParts[0].maxLength, 4096);
        return { uid, bodyParts: new Map([["1", Buffer.from("Can=20you=20confirm?")]]) };
      }
      const sent = this.folder === "Sent";
      return {
        uid,
        internalDate: new Date(clockNow + uid),
        envelope: {
          from: [{ address: sent ? credentials.user : "team@example.test" }],
          to: [{ address: sent ? "alex@example.test" : credentials.user }],
          subject: "Hello",
          messageId: "<" + uid + this.folder + "@example.test>",
        },
        bodyStructure:
          uid === 1
            ? { type: "text/plain", encoding: "quoted-printable" }
            : { type: "text/plain", disposition: "attachment" },
      };
    });
  }
  close() {}
}
const mocks = {
  electron: { shell: {} },
  imapflow: { ImapFlow: FakeImap },
  "node:dns/promises": { lookup: async () => ({ address: "8.8.8.8" }) },
  nodemailer: {
    createTransport(opts) {
      assert.equal(opts.auth.pass, "fake-out");
      assert.equal(opts.port, 465);
      assert.equal(opts.tls.servername, credentials.smtpHost);
      assert.equal(opts.secure, true);
      return {
        close() {},
        async sendMail({ envelope, raw }) {
          assert.deepEqual(envelope.to, ["team@example.test"]);
          assert.ok(raw.toString().includes("In-Reply-To: <1INBOX@example.test>"));
          delivered++;
          return { accepted: envelope.to, rejected: [] };
        },
      };
    },
  },
};
const { syncImap, validateLogin } = load("main/mail-protocols", mocks);
assert.throws(() => validateLogin({ ...credentials, host: "127.0.0.1" }));
assert.throws(() => validateLogin({ ...credentials, smtpPort: 25 }));
assert.equal(validateLogin({ ...credentials, smtpPort: 587 }).smtpPort, 587);
const { sendSmtp } = load("main/mail-protocols", {
  ...mocks,
  nodemailer: {
    createTransport(options) {
      assert.equal(options.port, 587);
      assert.equal(options.secure, false);
      assert.equal(options.requireTLS, true);
      assert.equal(options.tls.rejectUnauthorized, true);
      assert.equal(options.tls.servername, credentials.smtpHost);
      return {
        close() {},
        async sendMail() {
          throw Error("STARTTLS unavailable");
        },
      };
    },
  },
});
await assert.rejects(
  sendSmtp(
    { ...credentials, smtpPort: 587 },
    {
      draft: { from: credentials.user, to: "fixture@example.test", subject: "Test", body: "Test" },
      parent: "<parent@example.test>",
      references: [],
    },
    new AbortController().signal,
    () => {},
  ),
  /STARTTLS unavailable/,
);
const signal = new AbortController().signal;
const first = await syncImap(credentials, undefined, signal, () => {});
assert.equal(first.box.messages.length, 3);
assert.equal(first.box.messages[0].text, "Can you confirm?");
assert.equal(first.box.messages[1].text, "");
const count = reads;
const old = { ...first, service: "imap" };
await syncImap(credentials, old, signal, () => {});
assert.equal(reads, count);
ids = [1];
const partial = await syncImap(credentials, old, signal, () => {});
assert.equal(partial.box.messages.length, 2);
generation++;
const fresh = await syncImap(credentials, old, signal, () => {});
assert.notEqual(fresh.box.messages[0].id, first.box.messages[0].id);
assert.ok(reads > count);
const { conversations, proposal } = load("shared/mail");
const records = new Map(),
  handlers = new Map();
const ctx = {
  getState: () => ({ spaceEpoch: 1, activeSpaceId: "a" }),
  store: {
    getPublicSettings: () => ({ encryptionAvailable: true }),
    files: { read: (_, k) => records.get(k), write: (_, k, v) => (v === null ? records.delete(k) : records.set(k, v)) },
  },
};
let graphSends = 0;
mocks.electron.shell.openExternal = async (href) => {
  const params = new URL(href).searchParams;
  const callback = new URL(params.get("redirect_uri"));
  assert.equal(callback.hostname, "127.0.0.1");
  callback.searchParams.set("code", "fixture");
  callback.searchParams.set("state", params.get("state"));
  await fetch(callback, { redirect: "error" });
};
const fakeFetch = async (url, opts) => {
  const u = new URL(url);
  if (u.hostname === "login.microsoftonline.com")
    return Response.json({ access_token: "fixture", refresh_token: "fixture" });
  assert.equal(u.hostname, "graph.microsoft.com");
  if (u.pathname.endsWith("/sendMail")) {
    assert.equal(opts.headers["Content-Type"], "text/plain");
    assert.match(Buffer.from(opts.body, "base64").toString(), /To: team@example.test/);
    graphSends++;
    return new Response(null, { status: 202 });
  }
  if (u.pathname.endsWith("/me")) return Response.json({ mail: credentials.user });
  const value = u.pathname.includes("inbox")
    ? [
        {
          id: "1",
          conversationId: "test",
          receivedDateTime: new Date().toISOString(),
          subject: "Hello",
          internetMessageId: "<m@example.test>",
          from: { emailAddress: { address: "team@example.test" } },
        },
      ]
    : [];
  return Response.json({ value, "@odata.deltaLink": u.href });
};
const { registerMail } = load("main/mail-ipc", mocks, {
  process: {
    env: {
      LUMINARA_SMTP_DELIVERY: "reviewed",
      LUMINARA_OUTLOOK_CLIENT_ID: "fixture",
      LUMINARA_OUTLOOK_DELIVERY: "reviewed",
    },
  },
  fetch: fakeFetch,
});
registerMail(ctx, (key, fn) => handlers.set(key, fn));
const mail = (cmd) => handlers.get("mail:command")(null, "a", cmd);
const review = (action, id) => handlers.get("mail:review")(null, "a", action, id);
for (const service of ["imap", "outlook"]) {
  const state = await mail({ action: "connect", service, login: credentials });
  assert.ok(state.canRequest);
  assert.ok(!JSON.stringify(state).includes("fake-in"));
  assert.ok(!JSON.stringify(state).includes("fake-out"));
  const thread = conversations(state.box, clockNow).find((t) => t.last.from === "team@example.test");
  state.box.marks[thread.id] = { draft: proposal(state.box, thread, "Agreed.") };
  await mail({ action: "save", box: state.box });
  const decision = await review("request", thread.id);
  if (service === "imap") {
    generation++;
    await assert.rejects(review("allow-once", decision.id));
    assert.equal(delivered, 0);
    generation--;
  } else await review("deny", decision.id);
  const approved = await review("request", thread.id);
  await review("allow-once", approved.id);
  await assert.rejects(review("allow-once", approved.id));
  await mail({ action: "disconnect" });
  assert.equal(records.size, 0);
}
assert.equal(delivered, 1);
assert.equal(graphSends, 1);
const trialEnv = {
  LUMINARA_MAIL_TRIAL: "1",
  LUMINARA_TRIAL_SENDER: "wrong@example.test",
  LUMINARA_TRIAL_RECIPIENT: "wrong-recipient@example.test",
  LUMINARA_OUTLOOK_CLIENT_ID: "fixture",
  LUMINARA_OUTLOOK_DELIVERY: "reviewed",
};
load("main/mail-ipc", mocks, { process: { env: trialEnv }, fetch: fakeFetch }).registerMail(ctx, (key, fn) =>
  handlers.set(key, fn),
);
await assert.rejects(mail({ action: "connect", service: "outlook" }));
assert.equal(records.size, 0);
trialEnv.LUMINARA_TRIAL_SENDER = credentials.user;
const trialBox = (await mail({ action: "connect", service: "outlook" })).box;
const [trialThread] = conversations(trialBox, Date.now());
trialBox.marks[trialThread.id] = { draft: proposal(trialBox, trialThread, "Fixture only") };
await mail({ action: "save", box: trialBox });
await assert.rejects(review("request", trialThread.id), /designated test pair/);
trialEnv.LUMINARA_TRIAL_RECIPIENT = "team@example.test";
const trialDecision = await review("request", trialThread.id);
await review("deny", trialDecision.id);
await mail({ action: "disconnect" });
assert.equal(graphSends, 1);
console.log("PASS trial sender and recipient restrictions");
console.log("PASS mock IMAP/SMTP and Outlook, attachment exclusion, deletion, UID generation, approval and receipt checks");
