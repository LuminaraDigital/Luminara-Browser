import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const UNIT_ONLY = process.env.LUMINARA_SMOKE_UNIT_ONLY === "1";

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

// 1. Static hygiene check: zero .innerHTML and every file strictly < 450 lines
console.log("[smoke] 1/5 Checking static hygiene (zero .innerHTML, <450 lines per file)...");
const srcFiles = walkFiles(path.join(rootDir, "src")).filter((f) => /\.(ts|tsx|html|js|css)$/.test(f));
for (const file of srcFiles) {
  const text = fs.readFileSync(file, "utf8");
  assert.equal(
    /\.innerHTML\b/.test(text),
    false,
    `Forbidden .innerHTML found in ${path.relative(rootDir, file)}`
  );
  const lineCount = text.split(/\r?\n/).length;
  assert.ok(
    lineCount < 450,
    `File ${path.relative(rootDir, file)} exceeds 450 lines (${lineCount})`
  );
}
console.log(`[smoke] Checked ${srcFiles.length} source files: 0 .innerHTML, all < 450 lines.`);
if (process.argv.includes("--lint-only")) process.exit(0);

// 2. Verify compiled artifacts exist
console.log("[smoke] 2/5 Verifying dist/ build outputs...");
const requiredDist = [
  "dist/main/index.js",
  "dist/main/machine-guard.js",
  "dist/main/checkpoint-worker.js",
  "dist/main/shell-preload.js",
  "dist/main/web-preload.js",
  "dist/renderer/index.html"
];
for (const rel of requiredDist) {
  assert.ok(fs.existsSync(path.join(rootDir, rel)), `Missing build output: ${rel}`);
}
const distAssetFiles = fs.readdirSync(path.join(rootDir, "dist/renderer/assets"));
assert.ok(distAssetFiles.some((n) => /^luminara-logo-.*\.png$/.test(n)), "Bundled luminara-logo PNG missing from dist/renderer/assets");
assert.ok(distAssetFiles.some((n) => /^luminara-icon-256-.*\.png$/.test(n)), "Bundled luminara-icon-256 PNG missing from dist/renderer/assets");
for (const assetRel of ["src/renderer/assets/luminara-logo.png", "src/renderer/assets/luminara-icon-256.png"]) {
  const buf = fs.readFileSync(path.join(rootDir, assetRel));
  assert.equal(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), true, `${assetRel} is not a PNG`);
  assert.equal(buf[25], 6, `${assetRel} must be RGBA color type (6) for transparent dark/light surfaces`);
}

// 3. Compile & unit-test main process modules via esbuild into temp dir
console.log("[smoke] 3/5 Running unit tests on privacy-shield, mutation-firewall, store, bot-brain, session-guards...");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-v4-smoke-"));
const electronStubPath = path.join(tmpDir, "electron-stub.cjs");
fs.writeFileSync(electronStubPath, "module.exports = { session: { fromPartition: () => ({}) } };", "utf8");
const modulesToTest = ["privacy-shield", "mutation-firewall", "store", "bot-brain", "session-guards", "llm-client", "stack-bridge"];
await Promise.all(
  [...modulesToTest, "lens-report", "council"].map((name) =>
    build({
      entryPoints: [path.join(rootDir, "src", name === "council" ? "shared" : name === "lens-report" ? "renderer" : "main", name + ".ts")],
      outfile: path.join(tmpDir, `${name}.cjs`),
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      alias: { electron: electronStubPath }
    })
  )
);

{
  const { analyse, readResearch, localPassages, changesSinceReview } = require(path.join(tmpDir, "council.cjs"));
  const source = { title: "Trial", location: "https://example.org", capturedAt: "2026-12-16", excerpt: "The sample comprised 72 adults." };
  const vote = (model, stance, number = 1) => ({ model, status: "answered",
    text: JSON.stringify({ stance, source: number, reason: "Observed", quote: source.excerpt }) });
  const round = { provider: "custom", question: "Did it work?", startedAt: "2026-12-16", sourceCount: 1,
    reviews: [vote("a","yes"), vote("b","yes")] };
  const book = { schema: "luminara.research/v1", sources: [source], rounds: [round] };
  assert.deepEqual(readResearch(JSON.stringify(book)), book);
  assert.equal(localPassages("Were there 72 adults?", [source,source]).length, 1);
  assert.deepEqual(localPassages("children", [source]), []);
  assert.throws(() => readResearch(JSON.stringify({ ...book, schema: "new" })));
  assert.throws(() => readResearch(JSON.stringify({ ...book, sources: [] })));
  assert.equal(analyse(round, [source]).verdict, "Agreement · yes");
  const changed = { ...round, reviews: [vote("a","no"), vote("b","yes")] };
  assert.match(analyse(changed,[source]).gaps[0], /same words/);
  assert.deepEqual(changesSinceReview([round, changed], 1, [source]), ["a changed from yes to no · same excerpts"]);
  assert.deepEqual(changesSinceReview([round, { ...changed, question: "A different question?" }], 1, [source]), []);
  round.reviews[1] = vote("b","no",2);
  const conflict = analyse(round, [source,source]);
  assert.equal(conflict.verdict, "Disagreement");
  assert.equal(conflict.positions[1].matched, false);
  round.reviews[1] = vote("b","uncertain");
  assert.equal(analyse(round, [source]).verdict, "Unresolved");
  round.reviews[1].text = "not json";
  assert.equal(analyse(round, [source]).positions[1], null);
  round.reviews[1].status = "pending";
  assert.equal(readResearch(JSON.stringify(book)).rounds[0].reviews[1].status, "stopped");
}
const shieldMod = require(path.join(tmpDir, "privacy-shield.cjs"));
const firewallMod = require(path.join(tmpDir, "mutation-firewall.cjs"));
const storeMod = require(path.join(tmpDir, "store.cjs"));
const brainMod = require(path.join(tmpDir, "bot-brain.cjs"));
{
  const { lensReport, lensReview, priceSignals } = require(path.join(tmpDir, "lens-report.cjs"));
  const url = "https://example.org/plan";
  const tabs = ["a", "b"].map(id => ({ id, url, title:"Plan", webMcpTools:[], hibernated:false }));
  const snap = { url, captured:true, prices:["$10"], ratings:[], headings:[], wordCount:5, webMcpTools:[] };
  const table = brainMod.buildLiveLensTable("work", tabs, new Map(tabs.map(tab => [tab.id, snap])));
  const current = brainMod.buildLiveLensTable("work", tabs, new Map([
    ["b", snap], ["a", { ...snap, prices:["$12"] }]
  ]));
  current.rows.reverse();
  const report = lensReport(current, table);
  assert.equal(report.schema, "luminara.lens/v1");
  assert.deepEqual(report.results.map(r => r.status), ["Unchanged", "Changed"]);
  assert.deepEqual(lensReview(report, true), { unchangedCount:1, results:[report.results[1]] });
  assert.equal(lensReview(report, false).results.length, 2);
  assert.equal(lensReview(lensReport(table, table), true).results.length, 0);
  assert.equal(lensReview(lensReport(table, {...table, spaceId:"home"}), true).results.length, 2);
  const gaps = lensReport({...current, rows:[
    {...current.rows[0], captured:false}, {...current.rows[1], captured:false, hibernated:true},
    {...current.rows[1], tabId:"new"}
  ]}, table);
  assert.deepEqual(lensReview(gaps, true).results.map(r => r.status), ["Unavailable", "Sleeping", "New tab"]);
  assert.deepEqual(report.results[1].changes, [{ field:"prices", before:["$10"], after:["$12"] }]);
  assert.equal(lensReport(current, {...table, spaceId:"home"}).baselineAt, null);
  const read = patch => lensReport({...current, rows:[{...current.rows[1], ...patch}]}, table).results[0];
  assert.equal(read({url:url + "/other"}).status, "Navigated");
  assert.equal(read({tabId:"c"}).status, "New tab");
  assert.equal(read({captured:false}).current, null);
  assert.deepEqual(read({captured:false, hibernated:true}).changes, []);
  const saved = {...table, saved:true, rows:[table.rows[0]]};
  const reopened = {...current, rows:[{...current.rows[1], tabId:"reopened"}]};
  assert.equal(priceSignals(reopened, saved).size, 1);
  assert.equal(priceSignals(reopened, {...table, saved:true}).size, 0);
  for (const prices of [[], ["€12"], ["$12/mo"], ["$12", "$9"]]) {
    assert.equal(priceSignals({...reopened, rows:[{...reopened.rows[0], prices}]}, saved).size, 0);
  }
  const dir = path.join(tmpDir, "lens-store");
  const codec = { isAvailable: () => true, encrypt: s => Buffer.from(s).reverse(), decrypt: b => b.reverse().toString() };
  const archive = new storeMod.LocalStore(dir, codec).lensHistory;
  for (let i = 1; i <= 11; i++) archive.update("work", i, {...table, generatedAt:i});
  const restored = new storeMod.LocalStore(dir, codec).lensHistory;
  assert.equal(restored.read("work").length, 10);
  assert.equal(restored.read("work")[0].generatedAt, 11);
  assert.deepEqual(restored.read("home"), []);
  assert.throws(() => restored.update("home", table.generatedAt, table));
  assert.throws(() => new storeMod.LocalStore(dir, {...codec, isAvailable:()=>false}).lensHistory.read("work"));
  assert.equal(restored.update("work", 11).length, 9);
  console.log("[smoke] Live Lens history, isolation, retention and price comparisons PASS");
}
const guardsMod = require(path.join(tmpDir, "session-guards.cjs"));
const stackMod = require(path.join(tmpDir, "stack-bridge.cjs"));
const { callLlmProvider, detectOllamaModels, permittedResolution } = require(path.join(tmpDir, "llm-client.cjs"));
assert.equal(permittedResolution("localhost", "::1"), true);
assert.equal(permittedResolution("127.0.0.1", "127.0.0.1"), true);
assert.equal(permittedResolution("example.org", "192.168.1.10"), false);
assert.equal(permittedResolution("example.org", "::ffff:127.0.0.1"), false);
assert.equal(permittedResolution("example.org", "1.1.1.1"), true);
assert.equal(
  await callLlmProvider({ provider: "luminara", model: "", baseUrl: "", ollamaHost: "", apiKey: "", systemPrompt: "", history: [], userMessage: "hi", signal: AbortSignal.timeout(1000) }),
  null,
  "Luminara AI without a key must ask for setup, not call the network"
);

// Unit Test A: Privacy Shield v3 (first-party preservation, GET/mainFrame-only stripping, redirect-loop break)
assert.ok(shieldMod.TRACKER_DOMAINS.length >= 80, "Expected 80+ tracker domains");
const shield = new shieldMod.PrivacyShieldManager();
assert.equal(
  shield.evaluateRequest("https://stats.doubleclick.net/collect", "https://news.ycombinator.com", "xhr", "tab_1").action,
  "block"
);
assert.equal(
  shield.evaluateRequest("https://js.hubspot.com/embed.js", "https://example.org", "script", "tab_1").action,
  "block",
  "Third-party tracker must be blocked"
);
assert.equal(
  shield.evaluateRequest("https://js.hubspot.com/app.js", "https://app.hubspot.com/dashboard", "script", "tab_1").action,
  "allow",
  "First-party hubspot asset on hubspot.com must NEVER be blocked"
);
assert.equal(
  shield.evaluateRequest("https://browser.sentry.io/api", "https://sentry.io/issues", "xhr", "tab_1").action,
  "allow",
  "First-party sentry asset on sentry.io must NEVER be blocked"
);
assert.equal(
  shield.evaluateRequest("https://example.org/api?utm_source=x", "https://example.org", "xhr", "tab_1", "POST").action,
  "allow",
  "POST/XHR query params must never be stripped"
);
const stripRes = shield.evaluateRequest(
  "https://example.org/pricing?plan=pro&si=keepme&utm_source=x&fbclid=abc123&gclid=xyz",
  "https://previous-site.invalid",
  "mainFrame",
  "tab_1",
  "GET"
);
assert.equal(stripRes.action, "redirect");
assert.equal(stripRes.redirectURL, "https://example.org/pricing?plan=pro&si=keepme");
// Redirect loop breaker: immediate repeat of same cleaned URL within 5s must allow
const loopRes = shield.evaluateRequest(
  "https://example.org/pricing?plan=pro&si=keepme&utm_source=loop",
  "https://example.org",
  "mainFrame",
  "tab_1",
  "GET"
);
assert.equal(loopRes.action, "allow", "Redirect loop must be broken within 5s window");

shield.toggleDomain("example.org");
assert.equal(shield.isDomainPaused("example.org"), true);
assert.equal(
  shield.evaluateRequest("https://stats.doubleclick.net/pixel", "https://example.org", "image", "tab_1").action,
  "allow"
);
shield.toggleDomain("example.org");
console.log("[smoke]   PrivacyShieldManager PASS (first-party safe, GET mainFrame strip, loop break, domain toggle)");

// Unit Test B: Mutation Firewall (multipart scrubbing, ping/cspReport ignored, cancelTab, allow/deny/timeout)
const cards = [];
const fw = new firewallMod.MutationFirewallManager({
  timeoutMs: 250,
  alwaysGuard: true,
  onCardCreated: (c) => cards.push(c)
});

assert.equal(
  fw.shouldIntercept({
    url: "https://example.org/beacon",
    method: "POST",
    resourceType: "ping",
    tabId: "tab_1",
    botId: null,
    botName: "Page",
    botColor: "#199473",
    isBotInitiated: true
  }),
  false,
  "ping resource type must be ignored"
);

const multipartBody = [
  "--bound123",
  'Content-Disposition: form-data; name="username"',
  "",
  "alice",
  "--bound123",
  'Content-Disposition: form-data; name="password"',
  "",
  "ultra-secret-pass",
  "--bound123",
  'Content-Disposition: form-data; name="note"',
  "",
  "Token Bearer eyJsecret123456789",
  "--bound123--"
].join("\r\n");

const p1 = fw.requestApproval({
  url: "https://shop.example.org/api/checkout",
  method: "POST",
  resourceType: "xhr",
  tabId: "tab_1",
  botId: "remy",
  botName: "Remy",
  botColor: "#16A095",
  isBotInitiated: true,
  uploadData: [{ bytes: Buffer.from(multipartBody) }]
});
assert.equal(cards.length, 1);
assert.equal(cards[0].diffPreview.includes("ultra-secret-pass"), false, "Multipart password leaked!");
assert.equal(cards[0].diffPreview.includes("eyJsecret123456789"), false, "Multipart token leaked!");
assert.equal(cards[0].diffPreview.includes("username: alice"), true);
fw.resolveDecision(cards[0].id, "allow-once");
assert.equal(await p1, true);

// Test cancelTab cleans up pending card immediately
const pCancel = fw.requestApproval({
  url: "https://shop.example.org/api/delete",
  method: "DELETE",
  tabId: "tab_close_me",
  botId: "pi",
  botName: "Pi",
  botColor: "#7C4DFF",
  isBotInitiated: true
});
assert.equal(fw.cancelTab("tab_close_me"), 1);
assert.equal(await pCancel, false);

// Test always-allow-site and timeout
const pAlways = fw.requestApproval({
  url: "https://trusted.example.org/api/save",
  method: "PUT",
  tabId: "tab_2",
  botId: "dana",
  botName: "Dana",
  botColor: "#2E7CF6",
  isBotInitiated: true
});
fw.resolveDecision(cards[cards.length - 1].id, "always-site");
assert.equal(await pAlways, true);

const pTimeout = fw.requestApproval({
  url: "https://slow.example.org/api/submit",
  method: "POST",
  tabId: "tab_2",
  botId: "remy",
  botName: "Remy",
  botColor: "#16A095",
  isBotInitiated: true
});
assert.equal(await pTimeout, false);
console.log("[smoke]   MutationFirewallManager PASS (multipart scrub, ping ignore, cancelTab, allow/always/timeout)");

// Unit Test C: LocalStore enc:v1 prefix + no plaintext disk write when OS encryption unavailable
const storeDirEnc = path.join(tmpDir, "userdata-enc");
const storeEnc = new storeMod.LocalStore(storeDirEnc, {
  isAvailable: () => true,
  encrypt: (s) => Buffer.from(`ENC:${s}`, "utf8"),
  decrypt: (b) => b.toString("utf8").replace(/^ENC:/, "")
});
const pubEnc = storeEnc.updateSettings({ provider: "openrouter", apiKey: "sk-or-test-987654" });
assert.equal(pubEnc.drawerOpen, false);
storeEnc.recordMemory("work", "https://example.org/first", "First visit", "Private excerpt");
assert.equal(storeEnc.getMemories().length, 0);
assert.equal(storeEnc.getPublicSettings().homeScene, "Drift");
assert.throws(() => storeEnc.updateSettings({ homeScene: "unknown" }), /Unknown background/);
storeEnc.updateSettings({ railCollapsed: true, drawerOpen: true, rememberPages: true, homeScene: "Fjord" });
storeEnc.recordMemory("work", "https://example.org/path?private=query#fragment", "Visit", "Private excerpt");
const testCipher = {
  isAvailable: () => true,
  encrypt: s => Buffer.from(`ENC:${s}`),
  decrypt: b => b.toString().slice(4)
};
const stateFile = path.join(storeDirEnc, "luminara-v4-state.json");
const configFile = path.join(storeDirEnc, "luminara-v4-config.json");
const sealedBefore = JSON.parse(fs.readFileSync(stateFile, "utf8")).sealedMemories;
const locked = new storeMod.LocalStore(storeDirEnc, {
  ...testCipher, decrypt: () => { throw new Error("Simulated OS vault failure"); }
});
assert.equal(locked.getPublicSettings().memoriesLocked, true);
locked.recordMemory("work", "https://example.org/new", "New visit", "");
locked.createSpace("Locked profile", "#117A5E");
assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).sealedMemories, sealedBefore);
const restored = new storeMod.LocalStore(storeDirEnc, testCipher);
assert.equal(restored.getPublicSettings().homeScene, "Fjord");
assert.equal(restored.getPublicSettings().drawerOpen, true);
assert.equal(restored.getPublicSettings().railCollapsed, true);
assert.equal(restored.getMemories()[0].url, "https://example.org/path");
assert.ok(!fs.readFileSync(path.join(storeDirEnc, "luminara-v4-state.json"), "utf8").includes("Private excerpt"));
fs.mkdirSync(`${stateFile}.tmp`);
assert.throws(() => restored.updateSettings({ clearMemories: true }), /Could not write/);
assert.throws(() => restored.createSpace("Failed save", "#117A5E"), /Could not write/);
assert.equal(restored.getMemories().length, 1);
assert.equal(restored.getSpaces().some(space => space.name === "Failed save"), false);
fs.renameSync(`${stateFile}.tmp`, `${stateFile}.held`);
fs.mkdirSync(`${configFile}.tmp`);
assert.throws(() => restored.updateSettings({ rememberPages: false }), /Could not write/);
assert.equal(restored.getPublicSettings().rememberPages, true);
fs.renameSync(`${configFile}.tmp`, `${configFile}.held`);
restored.updateSettings({ clearMemories: true });
assert.equal(new storeMod.LocalStore(storeDirEnc, testCipher).getMemories().length, 0);
restored.recordMemory("work", "https://example.org/jwt", "JWT", "auth eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvcmdfMSJ9.sigpart123456");
assert.equal(restored.getMemories()[0].snippet.includes("eyJhbGciOiJIUzI1NiJ9"), false);
assert.equal(restored.getMemories()[0].snippet.includes("[redacted]"), true);
restored.updateSettings({ clearMemories: true });
const unreadableDir = path.join(tmpDir, "userdata-unreadable");
fs.mkdirSync(unreadableDir);
const unreadableState = path.join(unreadableDir, "luminara-v4-state.json");
fs.writeFileSync(unreadableState, "{incomplete");
const unreadable = new storeMod.LocalStore(unreadableDir, testCipher);
assert.throws(() => unreadable.createSpace("Must not replace", "#117A5E"), /could not be read/);
assert.throws(() => unreadable.updateSettings({ clearMemories: true }), /could not be read/);
assert.equal(fs.readFileSync(unreadableState, "utf8"), "{incomplete");
const invalidShape = '{"memories":null}';
fs.writeFileSync(unreadableState, invalidShape);
const invalidStore = new storeMod.LocalStore(unreadableDir, testCipher);
assert.equal(invalidStore.getPublicSettings().memoriesLocked, true);
assert.throws(() => invalidStore.updateSettings({ clearMemories: true }), /could not be read/);
assert.equal(fs.readFileSync(unreadableState, "utf8"), invalidShape);
const invalidEntry = '{"memories":[null]}';
fs.writeFileSync(unreadableState, invalidEntry);
const invalidEntries = new storeMod.LocalStore(unreadableDir, testCipher);
assert.equal(invalidEntries.getPublicSettings().memoriesLocked, true);
assert.throws(() => invalidEntries.updateSettings({ clearMemories: true }), /could not be read/);
assert.equal(fs.readFileSync(unreadableState, "utf8"), invalidEntry);
const malformedVault = JSON.stringify({ sealedMemories: testCipher.encrypt("[null]").toString("base64"), memories: [] });
fs.writeFileSync(unreadableState, malformedVault);
const invalidVault = new storeMod.LocalStore(unreadableDir, testCipher);
assert.equal(invalidVault.getPublicSettings().memoriesLocked, true);
assert.deepEqual(invalidVault.getMemories(), []);
assert.equal(fs.readFileSync(unreadableState, "utf8"), malformedVault);
assert.equal(pubEnc.hasApiKey, true);
assert.equal(pubEnc.encryptionAvailable, true);
assert.equal(storeEnc.getDecryptedApiKey(), "sk-or-test-987654");
const diskEnc = JSON.parse(fs.readFileSync(path.join(storeDirEnc, "luminara-v4-config.json"), "utf8"));
assert.ok(diskEnc.encryptedApiKeyBase64.startsWith("enc:v1:"), "Disk secret must use enc:v1 prefix");
storeEnc.updateSettings({ provider: "custom", baseUrl: "https://example.org" });
assert.equal(storeEnc.getDecryptedApiKey(), "");

const storeDirNoEnc = path.join(tmpDir, "userdata-noenc");
const storeNoEnc = new storeMod.LocalStore(storeDirNoEnc, {
  isAvailable: () => false,
  encrypt: () => Buffer.alloc(0),
  decrypt: () => ""
});
const pubNoEnc = storeNoEnc.updateSettings({ provider: "openai", apiKey: "sk-plain-must-not-write" });
assert.equal(pubNoEnc.hasApiKey, true);
assert.equal(pubNoEnc.encryptionAvailable, false);
assert.equal(storeNoEnc.getDecryptedApiKey(), "sk-plain-must-not-write");
const rawDiskNoEnc = fs.readFileSync(path.join(storeDirNoEnc, "luminara-v4-config.json"), "utf8");
assert.equal(rawDiskNoEnc.includes("sk-plain-must-not-write"), false, "Plaintext key written to disk!");
assert.equal(JSON.parse(rawDiskNoEnc).encryptedApiKeyBase64, "");

// Deleting the Space that holds the ONLY memory must clear sealedMemories on disk so reload sees []
{
  const delDir = path.join(tmpDir, "userdata-del-last-mem");
  const delStore = new storeMod.LocalStore(delDir, testCipher);
  delStore.updateSettings({ rememberPages: true });
  const onlySpace = delStore.createSpace("Vault Only", "#117A5E");
  delStore.recordMemory(onlySpace.id, "https://secret.example/doc", "Secret Doc", "Classified note");
  assert.equal(delStore.getMemories().length, 1);
  const delStateFile = path.join(delDir, "luminara-v4-state.json");
  assert.ok(JSON.parse(fs.readFileSync(delStateFile, "utf8")).sealedMemories.length > 0);
  // markDeletingSpace immediately blocks in-flight writes before deleteSpace removes the Space on disk
  delStore.markDeletingSpace(onlySpace.id);
  assert.equal(delStore.hasSpace(onlySpace.id), false);
  assert.throws(() => delStore.files.write(onlySpace.id, "rea-audit", '{"mid":true}'), /Unknown Space/);
  delStore.recordMemory(onlySpace.id, "https://secret.example/mid", "Mid Delete", "Must ignore");
  assert.equal(delStore.getMemories().length, 1);
  delStore.deleteSpace(onlySpace.id);
  assert.equal(delStore.getMemories().length, 0);
  assert.equal(JSON.parse(fs.readFileSync(delStateFile, "utf8")).sealedMemories, "");
  assert.throws(() => delStore.files.write(onlySpace.id, "rea-audit", '{"late":true}'), /Unknown Space/);
  const reloadedDelStore = new storeMod.LocalStore(delDir, testCipher);
  assert.deepEqual(reloadedDelStore.getMemories(), []);
}
console.log("[smoke]   LocalStore PASS (enc:v1 atomic storage, deleteSpace sealedMemories clear, zero plaintext disk fallback)");

// Unit Test D: BotBrain, SSRF endpoint validation, localhost URLs, step secret scrubbing, permission policy
const pibotBuiltin = path.resolve(rootDir, "../vendor/PiBot/packages/teams/builtin");
const brain = new brainMod.BotBrain(pibotBuiltin);
assert.ok(brain.getBots().length >= 4);
{
  const page = { captured: true, tabId: "a", title: "Report", url: "https://user:pass@example.org/report?secret#token",
    domain: "example.org", prices: [], headings: [], webMcpTools: [], textExcerpt: "x".repeat(700) + "beyond" };
  const reply = await brain.respond({
    req: { requestId: "offline", botId: "remy", mode: "execute", prompt: "Read", history: [], sourceTabIds: ["a", "b", "c"] },
    settings: { provider: "anthropic" }, apiKey: "", totalTrackersBlocked: 0,
    snapshots: [{ ...page, tabId: "b", captured: false }, page, { ...page, tabId: "c", hibernated: true }]
  });
  const check = reply.receipt.sourceCheck;
  assert.equal(check.schema, "luminara.chat-sources/v1");
  assert.equal(check.omitted, 2);
  assert.equal(reply.receipt.tabsRead, 1);
  assert.deepEqual(check.sources, [{ marker: "[S1]", referenced: true,
    context: "Report (https://example.org/report)\nExcerpt: " + "x".repeat(700) }]);
  assert.deepEqual(check.unmatched, []);
  assert.deepEqual(check.matchingExcerpts, []);
  const repeated = await brain.respond({
    req: { requestId: "repeated", botId: "remy", mode: "execute", prompt: "Compare", history: [],
      sourceTabIds: ["a", "b", "c", "d", "e", "f"] },
    settings: { provider: "anthropic" }, apiKey: "", totalTrackersBlocked: 0,
    snapshots: [page, { ...page, tabId: "b", url: "https://other.org/", textExcerpt: "x".repeat(700) + "different" },
      { ...page, tabId: "c", textExcerpt: "x".repeat(699) + "y" },
      { ...page, tabId: "d", textExcerpt: "Menu" }, { ...page, tabId: "e", textExcerpt: "Menu" },
      { ...page, tabId: "f", prices: ["$19"] }]
  });
  assert.deepEqual(repeated.receipt.sourceCheck.matchingExcerpts, [["[S1]", "[S2]", "[S6]"]]);
  assert.match(repeated.receipt.sourceCheck.sources[5].context, /\$19/);
}
assert.equal(brainMod.formatSearchUrl("localhost:3000/app", "duckduckgo"), "http://localhost:3000/app");
assert.equal(brainMod.formatSearchUrl("openai.com", "duckduckgo"), "https://openai.com");
assert.throws(() => brainMod.validateHttpUrl("https://"), /valid/i);
assert.throws(() => brainMod.validateHttpUrl("javascript:alert(1)"), /http/i);
assert.equal(brainMod.validateHttpUrl("example.org"), "https://example.org/");
assert.throws(() => brainMod.validateEndpointUrl("http://169.254.169.254/latest/meta-data"), /Blocked/i);
assert.throws(() => brainMod.validateEndpointUrl("https://[fe80::1]/v1"), /Blocked/i);
assert.throws(() => brainMod.validateEndpointUrl("https://[fd00:ec2::254]/v1"), /Blocked/i);
assert.throws(() => brainMod.validateEndpointUrl("http://evil.example.com/v1"), /HTTPS/i);
assert.equal(brainMod.validateEndpointUrl("http://127.0.0.1:11434").hostname, "127.0.0.1");

assert.equal(
  brainMod.sanitizeRecordedStep({ action: "input", label: "Password", selector: "input[type=password]", valuePreview: "hunter2" }),
  null
);
const scrubbedStep = brainMod.sanitizeRecordedStep({
  action: "input",
  label: "Notes",
  selector: "#notes",
  valuePreview: "Key is sk-live-secret99999999"
});
assert.equal(scrubbedStep.valuePreview.includes("sk-live-secret99999999"), false);
assert.equal(scrubbedStep.valuePreview.includes("[redacted]"), true);

assert.equal(guardsMod.isWebPermissionAllowed("geolocation"), false);
assert.equal(guardsMod.isWebPermissionAllowed("media"), false);
assert.equal(guardsMod.isWebPermissionAllowed("notifications"), false);
assert.equal(guardsMod.isWebPermissionAllowed("fullscreen"), true);
assert.equal(guardsMod.isWebPermissionAllowed("clipboard-sanitized-write"), true);
const fakeFrame = { url: "file:///C:/Luminara/dist/renderer/index.html" };
const fakeShell = { id: 1, mainFrame: fakeFrame };
assert.equal(guardsMod.isTrustedShellSender({ sender: { id: 1 }, senderFrame: fakeFrame }, fakeShell, "file:///c:/Luminara/dist/renderer/index.html"), true);
assert.equal(guardsMod.isTrustedShellSender({ sender: { id: 1 }, senderFrame: { url: "https://evil.example/" } }, fakeShell, "file:///c:/Luminara/dist/renderer/index.html"), false);
assert.equal(guardsMod.isTrustedShellSender({ sender: { id: 2 }, senderFrame: fakeFrame }, fakeShell, "file:///C:/Luminara/dist/renderer/index.html"), false);
const scrubbedJwt = brainMod.sanitizeRecordedStep({
  action: "input",
  label: "Notes",
  selector: "#notes",
  valuePreview: "lm_live_a1b2c3d4e5f6g7h8 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvcmdfMSJ9.sigpart123456"
});
assert.equal(scrubbedJwt.valuePreview.includes("lm_live_"), false);
assert.equal(scrubbedJwt.valuePreview.includes("eyJhbGciOiJIUzI1NiJ9"), false);
console.log("[smoke]   BotBrain + Security Guards PASS (SSRF block, localhost routing, step redaction, permissions)");

// Unit Test E: Stack Bridge (fetchStackStatus, RFC 8628 Device Login, Ollama luminara-* sort, 422 Firewall error)
const stackSeen = [];
const pollSeq = [
  { code: 400, body: { error: "authorization_pending" } },
  { code: 400, body: { error: "slow_down", interval: 9 } },
  { code: 200, body: { access_token: "lm_live_device_approved_123456" } }
];
const mockSrv = http.createServer((req, res) => {
  stackSeen.push({ path: req.url, auth: req.headers.authorization || "" });
  const send = (code, obj) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  if (req.url === "/api/health" || req.url === "/api/v1/health") return send(200, { ok: true });
  if (req.url === "/api/tags") {
    return send(200, { models: [{ name: "llama3.2" }, { name: "luminara-code:latest" }, { name: "luminara-mini:v5" }] });
  }
  if (req.url === "/api/oauth/device/code") {
    return send(200, { device_code: "lm_dev_code_99", user_code: "WXYZ-1234", verification_uri: "https://luminarasuite.com/device", interval: 4 });
  }
  if (req.url === "/api/oauth/device/token") {
    const next = pollSeq.shift() || { code: 400, body: { error: "expired_token" } };
    return send(next.code, next.body);
  }
  if (req.url === "/api/providers/luminara/v1/chat/completions") {
    return send(422, { error: { code: "TOOL_FIREWALL_BLOCKED", reason: "Confirm external action lm_live_secret_key_99 Bearer tok_secret_value123" } });
  }
  return send(404, { error: "not found" });
});
await new Promise((resolve) => mockSrv.listen(0, "127.0.0.1", resolve));
try {
  const port = mockSrv.address().port;
  const base = `http://127.0.0.1:${port}`;
  const ollama = await detectOllamaModels(base);
  assert.equal(ollama.available, true);
  assert.deepEqual(ollama.models, ["luminara-code:latest", "luminara-mini:v5", "llama3.2"]);

  const st = await stackMod.fetchStackStatus({ apiKey: "lm_live_secret_key_99", ollamaHost: base, suiteUrl: base, lsiUrl: base, hubUrl: base });
  assert.equal(st.ok, true);
  assert.deepEqual(st.links.local_ollama.luminaraModels, ["luminara-code:latest", "luminara-mini:v5"]);
  assert.equal(stackSeen.filter((s) => s.path.includes("health")).every((s) => s.auth === ""), true);

  const started = await stackMod.startSuiteDeviceLogin(base);
  assert.equal(started.ok, true);
  assert.equal(started.userCode, "WXYZ-1234");
  assert.equal((await stackMod.pollSuiteDeviceLogin("lm_dev_code_99", base)).result.state, "authorization_pending");
  const slowed = await stackMod.pollSuiteDeviceLogin("lm_dev_code_99", base);
  assert.equal(slowed.result.state, "slow_down");
  assert.equal(slowed.result.interval, 9);
  const approved = await stackMod.pollSuiteDeviceLogin("lm_dev_code_99", base);
  assert.equal(approved.result.state, "approved");
  assert.equal(approved.accessToken, "lm_live_device_approved_123456");

  await assert.rejects(
    () => callLlmProvider({ provider: "luminara", model: "luminara-code", baseUrl: `${base}/api/providers/luminara/v1`, ollamaHost: base, apiKey: "lm_live_secret_key_99", systemPrompt: "sys", history: [], userMessage: "hi", signal: AbortSignal.timeout(3000) }),
    (err) => {
      assert.match(err.message, /TOOL_FIREWALL_BLOCKED/);
      assert.equal(err.message.includes("lm_live_secret_key_99"), false);
      assert.equal(err.message.includes("tok_secret_value123"), false);
      assert.equal(err.message.includes("[REDACTED]"), true);
      return true;
    }
  );
  console.log("[smoke]   StackBridge PASS (health, RFC 8628 device flow, Ollama sort, 422 firewall parse)");
} finally {
  await new Promise((resolve) => mockSrv.close(resolve));
}

// 4. Boot REAL Electron binary unless LUMINARA_SMOKE_UNIT_ONLY=1
if (UNIT_ONLY) {
  console.log("[smoke] 4/5 LUMINARA_SMOKE_UNIT_ONLY=1 set - skipping Electron GUI launch.");
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log("[smoke] 5/5 UNIT-ONLY CHECKS PASSED.");
} else {
  console.log("[smoke] 4/5 Launching real Electron runtime smoke check (BaseWindow + sandboxed shellView + WebContentsView)...");
const electronExe = require("electron");
const electronEnv = { ...process.env, LUMINARA_SMOKE_TEST: "1" };
delete electronEnv.ELECTRON_RUN_AS_NODE;
const smokeProfile = path.join(tmpDir, "smoke-profile");
fs.mkdirSync(path.join(smokeProfile, "luminara-v4-config.json.tmp"), { recursive: true });
fs.writeFileSync(path.join(smokeProfile, "luminara-v4-config.json.tmp", "smoke-sentinel"), "isolated settings failure fixture");
electronEnv.LUMINARA_SMOKE_QEMU = path.join(__dirname, "fake-qemu.mjs");
const machineImage = path.join(smokeProfile, "smoke.iso");
fs.mkdirSync(path.join(smokeProfile, "machine"));
fs.writeFileSync(machineImage, "");
fs.writeFileSync(path.join(smokeProfile, "machine", "profile.json"), JSON.stringify({ schema: "luminara.sandbox/v1", backend: "qemu", image: machineImage }));

const electronResult = await new Promise((resolve, reject) => {
  const child = spawn(electronExe, [rootDir, `--user-data-dir=${smokeProfile}`], {
    cwd: rootDir,
    env: electronEnv,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  const killTimer = setTimeout(() => {
    child.kill();
    reject(new Error(`Electron smoke test timed out.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
  }, 120_000);

  child.stdout.on("data", (d) => {
    stdout += d.toString();
  });
  child.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  child.on("close", (code) => {
    clearTimeout(killTimer);
    resolve({ code, stdout, stderr });
  });
});

assert.equal(
  electronResult.code,
  0,
  `Electron exited with ${electronResult.code}\nSTDOUT:\n${electronResult.stdout}\nSTDERR:\n${electronResult.stderr}`
);
const okLine = electronResult.stdout.split(/\r?\n/).find((line) => line.includes('"SMOKE_OK"'));
assert.ok(okLine, `Missing SMOKE_OK marker in Electron output:\n${electronResult.stdout}`);
console.log(`[smoke] 5/5 Real Electron smoke verified: ${okLine.trim()}`);

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log("[smoke] ALL CHECKS PASSED.");
}
