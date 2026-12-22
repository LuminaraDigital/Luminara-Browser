import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
const require = createRequire(import.meta.url);
function load(name, fixture) {
  const result = buildSync({
    entryPoints: ["src/" + name + ".ts"],
    write: false,
    bundle: true,
    format: "cjs",
    platform: "node",
    external: ["electron","undici","imapflow","nodemailer"],
  });
  const mod = { exports: {} };
  if (fixture) {
    new Function("module","require","fetch","process",result.outputFiles[0].text)(
      mod, id => id==="electron" ? {shell:fixture.shell} : require(id), fixture.fetch, {env:fixture.env});
  } else new Function("module", "require", result.outputFiles[0].text)(mod, require);
  return mod.exports;
}
const { BoardReads, observe } = load("main/board");
const { parseBoard, emptyBoard, record, boardStatus } = load("shared/board");
const { SpaceFiles } = load("main/space-files");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lum-files-"));
try {
  const cipher = { isAvailable: () => true, encrypt: (s) => Buffer.from(s), decrypt: (b) => b.toString() };
  const f = new SpaceFiles(dir, cipher);
  f.write("a", "board", "hello");
  assert.equal(f.read("a", "mail"), null);
  assert.equal(f.read("b", "board"), null);
  cipher.isAvailable = () => false;
  assert.throws(() => f.write("a", "board", "new"));
  assert.throws(() => f.read("a", "board"));
  f.write("a", "board", null);
  assert.equal(f.read("a", "board"), null);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
const url = "https://www.instagram.com/p/abc/?edition=2";
const target = { id: "one", url },
  state = { activeSpaceId: "a", spaceEpoch: 0 };
let calls = 0,
  now = 0,
  text = "I tested the product.",
  hook = () => {};
const tabs = {
  listTabs: () => [{ ...target, spaceId: "a" }],
  readTabSnapshot: async () => {
    calls++;
    hook();
    return { url, title: "Post", textExcerpt: text, captured: true };
  },
};
const reads = new BoardReads({ getState: () => state, getTabManager: () => tabs }, () => now);
const grant = () => reads.grant("a", [target]);
assert.throws(() => reads.grant("b", [target]));
assert.throws(() => reads.grant("a", [{ ...target, url: url + "1" }]));
let g = grant();
const r = await reads.read(g, "one");
assert.equal(r.excerpt, text);
await assert.rejects(reads.read(g, "one"));
g = grant();
hook = () => reads.revoke(g);
await assert.rejects(reads.read(g, "one"));
g = grant();
hook = () => state.spaceEpoch++;
await assert.rejects(reads.read(g, "one"));
hook = () => {};
g = grant();
now += 30001;
await assert.rejects(reads.read(g, "one"));
text = "Too many requests";
await reads.read(grant(), "one");
const before = calls;
assert.match((await reads.read(grant(), "one")).gap, /Rate/);
assert.equal(calls, before);
for (const t of ["", "log in to continue", "post has been removed"]) assert.ok(observe(url, "", t).gap);
assert.ok(observe("https://instagram.com/new/abc", "", r.excerpt).gap);
let b = record({ ...emptyBoard(), question: "tested?" }, url, r);
Object.assign(b.leads[0], { state: "accepted", note: "Tested" });
assert.equal(boardStatus(parseBoard(JSON.stringify(b))), "Reviewed");
assert.equal(boardStatus(record(b, url, r)), "Reviewed");
assert.match(boardStatus(record(b, url, observe(url, "Post", "Different passage"))), /Partial/);
const stale = record(b, url, observe(url, "", "", "Unavailable"));
assert.equal(stale.leads[0].excerpt, r.excerpt);
assert.match(boardStatus(stale), /Partial/);
b.leads[0].quote = "made up";
assert.throws(() => parseBoard(JSON.stringify(b)));
assert.throws(() => parseBoard('{"schema":"luminara.board/v2"}'));
console.log("Research permissions, stale evidence, recovery, isolation and imports passed");
const { conversations, parseMail, proposal, sampleMail, suggestion, prune } = load("shared/mail");
const { sync, reader, MailError } = load("main/mail-sync");
const clock = Date.now(),
  box = sampleMail(clock);
const threads = conversations(box, clock);
assert.equal(threads.length, 4);
const waiting = threads.find((t) => t.status === "Waiting for reply");
assert.equal(waiting.last.id, "2");
assert.equal(threads.filter((t) => t.status === "Later").length, 1);
assert.equal(threads.filter((t) => t.status === "Needs a reply").length, 1);
box.marks[waiting.id] = { draft: proposal(box, waiting, "Hello"), stopped: true };
assert.equal(conversations(box, clock).filter((t) => t.status === "Waiting for reply").length, 0);
box.messages.push({ ...box.messages[0], refs: ["2"], at: clock, id: "7" });
const changed = conversations(parseMail(JSON.stringify(box)), clock)[0];
assert.equal(changed.prior.length, 1);
assert.equal(changed.mark.draft, undefined);
assert.equal(prune(box, clock + 31 * 86400000).messages.length, 0);
assert.throws(() => parseMail(JSON.stringify({ ...box, messages: [...box.messages, box.messages[0]] })));
assert.throws(() => suggestion('{"kind":"reply","text":"no","quote":"fictional"}', "actual source"));
const graphProfile = { mail: "a@example.test" };
const msg = { id: "a", receivedDateTime: new Date(clock).toISOString(), subject: "Hi", conversationId: "t" };
const pages = [
  graphProfile,
  { value: [msg], "@odata.nextLink": "page2" },
  { value: [msg], "@odata.deltaLink": "i" },
  { value: [], "@odata.deltaLink": "s" },
];
const graph = await sync("outlook", async () => pages.shift());
assert.deepEqual(graph.cursors, ["i", "s"]);
assert.equal(graph.box.messages.length, 1);
const delta = [
  graphProfile,
  { value: [{ id: "a", "@removed": {} }], "@odata.deltaLink": "i2" },
  { value: [], "@odata.deltaLink": "s2" },
];
const removed = await sync("outlook", async () => delta.shift(), { ...graph, service: "outlook" });
assert.equal(removed.box.messages.length, 0);
const profile = { emailAddress: "a@example.test", historyId: "10" };
const gmail = [
  profile,
  { messages: [{ id: "1" }], nextPageToken: "p2" },
  { messages: [{ id: "1" }] },
  { threadId: "t", internalDate: clock, snippet: "hello", payload: { headers: [{ name: "From", value: "Friend" }] } },
];
const first = await sync("gmail", async () => gmail.shift());
assert.equal(first.box.messages.length, 1);
const expired = [profile, new MailError(404), profile, {}];
const rebuilt = await sync(
  "gmail",
  async () => {
    const x = expired.shift();
    if (x instanceof Error) throw x;
    return x;
  },
  { ...first, service: "gmail" },
);
assert.equal(rebuilt.box.messages.length, 0);
await assert.rejects(reader("outlook", "fake", new AbortController().signal, () => {})("https://example.org/"));
console.log("Threads, reminders, draft invalidation, provider pagination, cursor recovery and expiry passed");
const { deliver, preview: approve, mime } = load("main/mail-delivery");
const sendBox = sampleMail(clock);
const thread = conversations(sendBox, clock)[0];
thread.last.thread = "thread";
thread.last.parent = "<inbound@example.test>";
sendBox.marks[thread.id] = { draft: proposal(sendBox, thread, "Hello") };
const decision = approve(sendBox, thread.id, "a", 1, clock);
const mimeText = Buffer.from(mime(decision.envelope), "base64url").toString();
assert.ok(mimeText.includes("To: kim@example.test\r\n"));
assert.ok(mimeText.includes("In-Reply-To: <inbound@example.test>"));
let attempts = [],
  sends = 0;
const commit = (rows) => {
  attempts = rows;
};
const lose = async () => {
  sends++;
  throw Error("ack lost");
};
const attempt = (epoch, time) => deliver(decision, sendBox, "a", epoch, attempts, commit, lose, time);
await assert.rejects(attempt(2, clock));
await assert.rejects(attempt(1, clock + 120001));
sendBox.marks[thread.id].draft.body = "edited";
await assert.rejects(attempt(1, clock));
assert.equal(sends, 0);
sendBox.marks[thread.id].draft.body = "Hello";
await assert.rejects(attempt(1, clock));
await assert.rejects(attempt(1, clock));
assert.equal(attempts[0].state, "unknown");
assert.equal(sends, 1);
sendBox.marks[thread.id].draft.to = "wrong@example.test";
assert.throws(() => approve(sendBox, thread.id, "a", 1, clock));
console.log("Gmail preview, expiry, edited payload, wrong recipient and lost acknowledgement passed");
const {routineKey,singleRun}=load("main/routine-checkpoint");
const routine={id:"work",spaceId:"work",instruction:"Compare",onlyChanges:true};
const snap={captured:true,textExcerpt:"Open",url};
const settings={provider:"ollama",model:"test"};
const key=routineKey(routine,snap,settings);
assert.ok(key);
assert.equal(routineKey(routine,{...snap,tabId:"other"},settings),key);
assert.notEqual(routineKey(routine,{...snap,textExcerpt:"Closed"},settings),key);
assert.notEqual(routineKey(routine,snap,{...settings,model:"new"}),key);
assert.equal(routineKey({...routine,onlyChanges:false},snap,settings),undefined);
assert.equal(routineKey(routine,null,settings),undefined);
let executions=0;
const run=singleRun(async()=>++executions);
const values=await Promise.all(Array.from({length:1000},()=>run("work")));
assert.equal(executions,1);
assert.ok(values.every(v=>v===1));
assert.equal(await run("work"),2);
const resume=parseBoard(JSON.stringify({...emptyBoard(),question:"test",pending:[url,url+"2"]}));
assert.deepEqual(record(resume,url,r).pending,[url+"2"]);
const {importCopy}=load("renderer/portable");
const data=sampleMail(clock);
const digest=(await import("node:crypto")).createHash("sha256").update(JSON.stringify(data)).digest("hex");
const copy=()=>new File([JSON.stringify({schema:"luminara.portable/v1",data,sha256:digest})],"mail.json");
assert.equal(parseMail(await importCopy(copy())).messages.length,6);
data.messages[0].text="changed";
await assert.rejects(importCopy(copy()));
console.log("Routine reuse, 1,000 simultaneous requests, checkpoint resume and damaged imports passed");
assert.equal(prune(box,clock+31*86400000).marks[waiting.id].draft.body,"Hello");
// Paired deterministic fixture. Each account deliberately reuses the other account's IDs.
for(const account of ["a@example.test","b@example.test"]){
  const corpus={...sampleMail(clock),account,marks:{},messages:[]};
  for(let i=0;i<250;i++){
    const me=i%2===0;
    corpus.messages.push({id:String(i),thread:"",refs:[],from:me?account:"alex@example.test",
      to:[me?"alex@example.test":account],subject:"Same subject",at:clock-i,text:me?"Please confirm":"Can you help?"});
  }
  const result=conversations(parseMail(JSON.stringify(corpus)),clock);
  assert.equal(result.length,250);
  for(const item of result)assert.equal(item.status,Number(item.last.id)%2===0?"Waiting for reply":"Needs a reply");
}
for(let i=0;i<30;i++){
  const question="Where is reference"+i+"?";
  const text="Other text. The appendix contains reference"+i+".";
  const board=record({...emptyBoard(),question},url,observe(url,"Post",text));
  assert.equal(board.leads[0].quote,"The appendix contains reference"+i+".");
  assert.equal(board.leads[0].state,"open");
}
for(const changed of [0,1,100,1000]){
  const baseline=Array.from({length:1000},(_,i)=>routineKey(routine,{...snap,url:url+i},settings));
  for(let seed=0;seed<10;seed++){
    const misses=baseline.filter((k,i)=>k!==routineKey(routine,{...snap,url:url+i,
      textExcerpt:(i+seed)%1000<changed?"Changed":snap.textExcerpt},settings));
    assert.equal(misses.length,changed);
  }
}
console.log("500 synthetic conversations, 30 passage matches and 40 revision trials passed");

const ipc = new Map(), records = new Map(), scopes = [];
let sent = 0;
const fixture = {
  env: {LUMINARA_GMAIL_CLIENT_ID:"fixture",LUMINARA_GMAIL_CLIENT_SECRET:"fixture",LUMINARA_GMAIL_DELIVERY:"reviewed"},
  shell: {async openExternal(href) {
    const params = new URL(href).searchParams;
    assert.equal(params.get("code_challenge_method"),"S256");
    scopes.push(params.get("scope"));
    const redirect = new URL(params.get("redirect_uri"));
    assert.equal(redirect.hostname,"127.0.0.1");
    redirect.searchParams.set("code","fake");
    redirect.searchParams.set("state","invalid");
    assert.equal((await fetch(redirect,{redirect:"error"})).status,400);
    redirect.searchParams.set("state",params.get("state"));
    await fetch(redirect,{redirect:"error"});
  }},
  async fetch(input,opts){
    const endpoint = new URL(input);
    assert.equal(opts.redirect,"error");
    if(endpoint.hostname==="oauth2.googleapis.com")return Response.json({access_token:"fixture-token",refresh_token:"fixture-refresh"});
    assert.equal(endpoint.hostname,"gmail.googleapis.com");
    if(endpoint.pathname.endsWith("/profile"))return Response.json(profile);
    if(endpoint.pathname.endsWith("/messages"))return Response.json({messages:[{id:"1"}]});
    if(endpoint.pathname.endsWith("/messages/1"))return Response.json({
      threadId:"thread",internalDate:clock,snippet:"Could you confirm?",payload:{headers:[
        {name:"From",value:"sam@example.test"},{name:"Subject",value:"Visit"},{name:"Message-ID",value:"<1@example.test>"}]}
    });
    if(endpoint.pathname.endsWith("/history"))return Response.json({historyId:"11"});
    assert.ok(endpoint.pathname.endsWith("/send"));
    assert.equal(JSON.parse(records.get("connection")).attempts[0].state,"unknown");
    sent++;
    return Response.json({id:"receipt"});
  }
};
const {registerMail}=load("main/mail-ipc",fixture);
const context={getState:()=>({activeSpaceId:"a",spaceEpoch:1}),store:{
  getPublicSettings:()=>({encryptionAvailable:true}),
  files:{read:(_,k)=>records.get(k)??null,write:(_,k,v)=>v===null?records.delete(k):records.set(k,v)}
}};
registerMail(context,(channel,handler)=>ipc.set(channel,handler));
const mail=(cmd,space="a")=>ipc.get("mail:command")(null,space,cmd);
const review=(action,id)=>ipc.get("mail:review")(null,"a",action,id);
await assert.rejects(mail({action:"read"},"b"));
const account=await mail({action:"connect",service:"gmail"});
assert.ok(!JSON.stringify(account).includes("fixture-refresh"));
assert.ok(!scopes[0].includes("gmail.send"));
const convo=conversations(account.box,clock)[0];
account.box.marks[convo.id]={draft:proposal(account.box,convo,"Yes")};
await mail({action:"save",box:account.box});
const denied=await review("request",convo.id);
await review("deny",denied.id);
await assert.rejects(review("allow-once",denied.id));
assert.equal(sent,0);
const allowed=await review("request",convo.id);
await review("allow-once",allowed.id);
assert.equal(sent,1);
assert.ok(scopes[1].includes("gmail.send"));
assert.equal(JSON.parse(records.get("connection")).attempts[0].state,"accepted");
await assert.rejects(review("allow-once",allowed.id));
await assert.rejects(review("request",convo.id));
await mail({action:"disconnect"});
assert.equal(records.size,0);
console.log("Mock OAuth, loopback state validation, IPC account isolation, one-use approval and deletion passed");
