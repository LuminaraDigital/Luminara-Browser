import { load } from "./work-module.mjs";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import os from "node:os";
import fs from "node:fs";
const { blankMail, conversations } = load("shared/mail");
const { indexMail } = load("shared/mail-index");
const { scanImap } = load("main/mail-protocols");
const now = Date.UTC(2026, 11, 17, 12);
const trials = [];
const median = (values) => {
  const v = [...values].sort((a, b) => a - b);
  return (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2;
};
const stats = (values) => ({
  medianMs: median(values),
  p95Ms: [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1],
});
function corpus(seed) {
  const box = blankMail("owner@example.test");
  for (let i = 0; i < 500; i++) {
    const project = ["catalogue", "outdoors", "studio", "office", "invoice"][(i + seed) % 5];
    for (let j = 0; j < 3; j++) {
      const sent = (i + j) % 2 === 0;
      box.messages.push({
        id: i + "-" + j,
        refs: [],
        thread: String(i),
        at: now - (i * 3 - j + 3) * 120000,
        from: sent ? box.account : "colleague" + i + "@example.test",
        to: sent ? ["colleague" + i + "@example.test"] : [box.account],
        subject: "Planning " + project + " " + i,
        text: "Can you review the new budget for " + project + "? " + "Details of the next project meeting. ".repeat(5),
      });
    }
  }
  return box;
}
// Same operations used by the pre-index MailView on every filter or text change.
function original(box, label, q) {
  return conversations(box, now).filter(
    (t) =>
      (label === "All" || t.status === label) &&
      t.messages.some((m) => [m.subject, m.text, m.from, ...m.to].join(" ").toLowerCase().includes(q.toLowerCase().trim())),
  );
}
const queries = Array.from("catalogue", (_, i) => ["All", "catalogue".slice(0, i + 1)]).concat([
  ["Needs a reply", "catalogue"],
  ["Waiting for reply", "studio"],
  ["All", "EXAMPLE.test"],
  ["All", "missing"],
]);
function searchRun(box, optimized, list) {
  const index = optimized ? indexMail(box, now) : null;
  return list.map(([label, q]) => (index ? index.search(label, q) : original(box, label, q)).map((t) => t.id));
}
async function pair(name, seed, before, after) {
  const results = {};
  for (const variant of seed % 2 ? ["after", "before"] : ["before", "after"]) {
    const start = performance.now();
    const value = await (variant === "before" ? before() : after());
    results[variant] = { ms: performance.now() - start, value };
  }
  const { before: b, after: a } = results;
  assert.deepEqual(a.value, b.value);
  if (seed >= 0)
    trials.push({
      name,
      seed,
      before: b.ms,
      after: a.ms,
      ratio: b.ms / a.ms,
      output: createHash("sha256").update(JSON.stringify(b.value)).digest("hex"),
    });
}
const auth = { host: "mail.example.test", user: "owner@example.test" };
function fakeServer(seed) {
  let commands = 0;
  return {
    count: () => commands,
    async list() {
      commands++;
      return [];
    },
    async mailboxOpen() {
      commands++;
      return { readOnly: true, uidValidity: 1n };
    },
    async search() {
      commands++;
      return Array.from({ length: 500 }, (_, i) => i + 1 + seed);
    },
    async fetchAll(ids, q) {
      commands++;
      return ids.map((uid) =>
        q.bodyParts
          ? { uid, bodyParts: new Map([["1", Buffer.from("Meeting information for " + uid)]]) }
          : {
              uid,
              internalDate: new Date(now - uid * 10000),
              envelope: {
                messageId: "<m" + uid + "@example.test>",
                from: [{ address: "a@example.test" }],
                subject: "Review " + uid,
              },
              bodyStructure: { type: "text/plain" },
            },
      );
    },
  };
}
for (let seed = -2; seed < 10; seed++) {
  const box = corpus(seed + 2);
  for (const list of [queries.slice(0, 1), queries]) {
    await pair(
      "search-" + list.length,
      seed,
      () => searchRun(box, false, list),
      () => searchRun(box, true, list),
    );
  }
  const prior = await scanImap(fakeServer(seed + 2), auth, undefined, () => {}, now);
  const previous = { ...prior, service: "imap" };
  for (const changes of [0, 5, 500]) {
    const before = fakeServer(seed + 2 + changes),
      after = fakeServer(seed + 2 + changes);
    await pair(
      "imap-" + changes,
      seed,
      () => scanImap(before, auth, undefined, () => {}, now),
      () => scanImap(after, auth, previous, () => {}, now),
    );
    if (seed >= 0) Object.assign(trials.at(-1), { fullCommands: before.count(), incrementalCommands: after.count() });
  }
}
const { startAgent } = load("main/agent-share");
for (let seed = -2; seed < 10; seed++) {
  const items = Array.from({ length: 20 }, (_, i) => ({
    title: "Result " + i,
    source: "https://example.test",
    text: ("Sample " + seed + " " + i + " ").repeat(70),
  }));
  const session = await startAgent({ items, kind: "research", allowDraft: false }, () => true);
  let id = 0;
  const call = async (name, args) => {
    const response = await fetch(session.connection.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + session.connection.token,
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    return JSON.parse(body.result.content[0].text);
  };
  const indices = items.map((_, i) => i + 1);
  try {
    await call("search_selection", { query: "Result" });
    await call("search_selection", { query: "Result" });
    await pair(
      "mcp-20",
      seed,
      async () => {
        const result = [];
        for (const index of indices) result.push(await call("read_selection", { index }));
        return result;
      },
      () => call("read_many", { indices }),
    );
    assert.equal(session.status().reads, 42);
  } finally {
    session.stop();
  }
}
const summary = {};
for (const name of new Set(trials.map((t) => t.name))) {
  const group = trials.filter((t) => t.name === name);
  summary[name] = {
    before: stats(group.map((t) => t.before)),
    after: stats(group.map((t) => t.after)),
    medianRatio: median(group.map((t) => t.ratio)),
    wins: group.filter((t) => t.ratio > 1).length,
    fullCommands: group[0].fullCommands,
    incrementalCommands: group[0].incrementalCommands,
  };
}
const report = {
  date: new Date().toISOString(),
  node: process.version,
  platform: os.platform(),
  arch: os.arch(),
  summary,
  trials,
};
if (process.argv.includes("--record"))
  fs.writeFileSync("../docs/work-benchmark.json", JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(summary, null, 2));
