// Run from luminara-shell with: node scripts/test-rea.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-rea-test-"));

function encodeClientFrame(opcode, payload, { masked = true, fin = true } = {}) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const maskBit = masked ? 0x80 : 0;
  let header;
  if (buf.length < 126) header = Buffer.from([(fin ? 0x80 : 0) | opcode, maskBit | buf.length]);
  else if (buf.length < 65_536) {
    header = Buffer.allocUnsafe(4);
    header[0] = (fin ? 0x80 : 0) | opcode; header[1] = maskBit | 126;
    header.writeUInt16BE(buf.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = (fin ? 0x80 : 0) | opcode; header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(buf.length), 2);
  }
  if (!masked) return Buffer.concat([header, buf]);
  const key = crypto.randomBytes(4);
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ key[i & 3];
  return Buffer.concat([header, key, out]);
}

function connectRawWs(wsUrl, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString("base64");
    const socket = net.connect(Number(u.port), u.hostname);
    socket.on("error", reject);
    let raw = Buffer.alloc(0);
    let upgraded = false;
    const messages = [], waiters = [], frames = [];
    let closed = false;
    const parse = () => {
      while (raw.length >= 2) {
        const opcode = raw[0] & 0x0f;
        let len = raw[1] & 0x7f, off = 2;
        if (len === 126) { if (raw.length < 4) return; len = raw.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (raw.length < 10) return; len = Number(raw.readBigUInt64BE(2)); off = 10; }
        if (raw.length < off + len) return;
        const text = raw.subarray(off, off + len).toString("utf8");
        raw = raw.subarray(off + len);
        frames.push({ opcode, text });
        if (opcode === 0x1) { if (waiters.length) waiters.shift()(text); else messages.push(text); }
      }
    };
    socket.on("close", () => { closed = true; while (waiters.length) waiters.shift()(null); });
    socket.on("data", (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      if (!upgraded) {
        const end = raw.indexOf("\r\n\r\n");
        if (end === -1) return;
        const statusLine = raw.subarray(0, end).toString("utf8").split("\r\n")[0];
        raw = raw.subarray(end + 4);
        if (!statusLine.includes("101")) { socket.destroy(); return resolve({ statusLine, socket: null }); }
        upgraded = true; parse();
        resolve({
          statusLine, frames,
          send: (t) => socket.write(encodeClientFrame(0x1, t)),
          sendRaw: (b) => socket.write(b),
          next: (ms = 3000) => new Promise((res, rej) => {
            if (messages.length) return res(messages.shift());
            if (closed) return res(null);
            const t = setTimeout(() => rej(new Error("WS receive timeout")), ms);
            waiters.push((m) => { clearTimeout(t); res(m); });
          }),
          close: () => socket.end(encodeClientFrame(0x8, Buffer.from([0x03, 0xe8])))
        });
      } else parse();
    });
    const headers = { Host: u.host, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key, ...extraHeaders };
    socket.write(`GET ${u.pathname} HTTP/1.1\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n\r\n");
  });
}

function makeMockTarget(url = "https://app.example.com/dashboard") {
  let currentUrl = url, attached = false, destroyed = false, detachCount = 0;
  const msgCbs = new Set(), detachCbs = new Set(), navCbs = new Set(), closeCbs = new Set();
  const adapter = {
    id: "tab_1", getUrl: () => currentUrl, getTitle: () => "Example App",
    isDestroyed: () => destroyed, isLoadingMainFrame: () => false,
    isDebuggerAttached: () => attached,
    attachDebugger: () => { attached = true; },
    detachDebugger: () => { if (attached) { attached = false; detachCount++; } },
    sendCommand: async (method, params) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1", url: currentUrl } } };
      if (method === "Network.getCookies") return { cookies: [{ name: "sid" }] };
      if (method === "Network.getResponseBody") return { body: `body:${params.requestId}`, base64Encoded: false };
      return {};
    },
    onMessage: (cb) => { msgCbs.add(cb); return () => msgCbs.delete(cb); },
    onDetach: (cb) => { detachCbs.add(cb); return () => detachCbs.delete(cb); },
    onMainFrameNavigate: (cb) => { navCbs.add(cb); return () => navCbs.delete(cb); },
    onClose: (cb) => { closeCbs.add(cb); return () => closeCbs.delete(cb); }
  };
  return {
    adapter, stats: () => ({ attached, detachCount }),
    emitMessage: (m, p) => msgCbs.forEach((cb) => cb(m, p)),
    emitNav: (next) => { currentUrl = next; navCbs.forEach((cb) => cb(next)); }
  };
}

try {
  const electronStub = path.join(tmpDir, "electron.cjs");
  fs.writeFileSync(electronStub, "module.exports = {};");
  const mainMods = ["rea-ws", "rea-cdp-proxy", "rea-client", "rea-discovery", "rea-redact", "rea-target", "rea-governance", "mutation-firewall"];
  await Promise.all([
    ...mainMods.map((name) => build({
      entryPoints: [path.join(rootDir, "src/main", `${name}.ts`)],
      outfile: path.join(tmpDir, `${name}.cjs`),
      bundle: true, platform: "node", format: "cjs", target: "node22",
      alias: { electron: electronStub }
    })),
    build({
      entryPoints: [path.join(rootDir, "src/shared/rea.ts")],
      outfile: path.join(tmpDir, "rea-shared.cjs"),
      bundle: true, platform: "node", format: "cjs", target: "node22"
    })
  ]);

  const { acceptLoopbackWebSocket } = require(path.join(tmpDir, "rea-ws.cjs"));
  const { startScopedCdpProxy, sanitizeCdpEvent } = require(path.join(tmpDir, "rea-cdp-proxy.cjs"));
  const { ReaMcpClient, redactSecret } = require(path.join(tmpDir, "rea-client.cjs"));
  const disc = require(path.join(tmpDir, "rea-discovery.cjs"));
  const redact = require(path.join(tmpDir, "rea-redact.cjs"));
  const targetMod = require(path.join(tmpDir, "rea-target.cjs"));
  const gov = require(path.join(tmpDir, "rea-governance.cjs"));
  const { MutationFirewallManager } = require(path.join(tmpDir, "mutation-firewall.cjs"));
  const shared = require(path.join(tmpDir, "rea-shared.cjs"));

  // 1. Shared helpers, $ref resolution, history, redaction
  assert.equal(shared.inferCaptureFormat("a.saz"), "saz");
  assert.equal(shared.inferCaptureFormat("a.qlog"), "qlog");
  assert.equal(shared.inferCaptureFormat("a.mitm"), "mitmproxy");
  assert.equal(shared.inferCaptureFormat("a.har"), "har");
  assert.deepEqual(shared.buildInspectViewArgs("ev_" + "a".repeat(64)), {
    source: { kind: "retained-evidence", evidence_id: "ev_" + "a".repeat(64) },
    view: { kind: "summary" }
  });
  const refRoot = {
    $defs: {
      a: { $ref: "#/$defs/b" },
      b: { enum: ["har", "saz"], type: "string" },
      "a/b~c": { type: "string", minLength: 2 },
      cyc: { $ref: "#/$defs/cyc" }
    }
  };
  assert.deepEqual(shared.resolveSchemaRef({ $ref: "#/$defs/a", description: "fmt" }, refRoot), { enum: ["har", "saz"], type: "string", description: "fmt" });
  assert.deepEqual(shared.resolveSchemaRef({ $ref: "#/$defs/a~1b~0c" }, refRoot), { type: "string", minLength: 2 });
  assert.equal(shared.resolveSchemaRef({ $ref: "#/$defs/constructor" }, refRoot).$ref, "#/$defs/constructor");
  assert.ok(shared.resolveSchemaRef({ $ref: "#/$defs/cyc" }, refRoot)); // does not hang
  assert.equal(shared.isSafeImageData("image/png", "iVBORw0KGgo="), true);
  assert.equal(shared.isSafeImageData("image/svg+xml", "PHN2Zz4="), false);
  const sum = shared.extractReaSummary(JSON.stringify({ evidence: { evidence_id: "ev_1", normalized_result: { parent_evidence_id: "ev_parent" }, limitations: ["a"] }, unknowns: ["b"] }));
  assert.equal(sum.parentEvidenceId, "ev_parent");
  assert.equal(sum.limitationCount, 1);
  assert.equal(sum.unknownCount, 1);

  // History serialize/parse round-trip + summary validation + Space mismatch
  const serialized = shared.serializeReaHistory("sp1", [
    {
      id: "r1", spaceId: "sp1", toolName: "t", status: "running", startedAt: 1000, untrusted: true,
      content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }, { type: "text", text: "ok" }],
      argsPreview: "{}"
    }
  ]);
  const parsedHist = shared.parseReaHistory(serialized, "sp1");
  assert.equal(parsedHist.length, 1);
  assert.equal(parsedHist[0].status, "cancelled");
  assert.equal(parsedHist[0].content[0].type, "other");
  assert.equal(shared.parseReaHistory(serialized, "sp2").length, 0);
  const badSumHist = shared.parseReaHistory(JSON.stringify({
    schema: shared.REA_HISTORY_SCHEMA, spaceId: "sp1",
    runs: [{ id: "r2", toolName: "t", status: "ok", startedAt: 1, content: [], summary: { evidenceId: 123, limitationCount: "bad", unknownCount: 2 } }]
  }), "sp1");
  assert.equal(badSumHist[0].summary.evidenceId, undefined);
  assert.equal(badSumHist[0].summary.limitationCount, 0);
  assert.equal(badSumHist[0].summary.unknownCount, 2);

  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const extraTok = "extraSecretToken123";
  const secretSample = `jwt=${jwt} auth=Bearer abcdef1234567890 key=sk-proj-1234567890abcdef1234 tok=${extraTok} url=https://a.test/cb?code=xyz999&page=2&token=tok123\nCookie: a=1; session=SECRET_VAL; csrf=XYZ_VAL\n`;
  const r = redact.redactReaSecrets(secretSample, extraTok);
  assert.ok(!r.text.includes(jwt) && r.text.includes("[REDACTED:JWT]"));
  assert.ok(!r.text.includes("abcdef1234567890") && r.text.includes("Bearer [REDACTED]"));
  assert.ok(!r.text.includes("sk-proj-1234567890") && r.text.includes("[REDACTED:KEY]"));
  assert.ok(!r.text.includes(extraTok), "extraSecret must be redacted");
  assert.ok(!r.text.includes("SECRET_VAL") && !r.text.includes("XYZ_VAL"), "Full multi-cookie line must be redacted");
  assert.ok(r.text.includes("code=REDACTED") && r.text.includes("token=REDACTED") && r.text.includes("page=2"));
  assert.ok(r.count >= 6);
  assert.equal(redact.scrubUrlQuery("https://a.test/x?api_key=secret&tab=home"), "https://a.test/x?api_key=REDACTED&tab=home");
  assert.equal(redact.scrubUrlQuery("https://user:pass@a.test/path"), "https://a.test/path");
  assert.equal(redact.scrubUrlQuery("https://a.test/cb#access_token=tok99&state=ok"), "https://a.test/cb#access_token=REDACTED&state=ok");
  assert.equal(redact.scrubUrlQuery("https://a.test/#/cb?id_token=id99&v=1"), "https://a.test/#/cb?id_token=REDACTED&v=1");

  // CDP event sanitization (ExtraInfo, redirectResponse, postData, urlFragment, sensitive headers, frameNavigated)
  const extraEv = sanitizeCdpEvent("Network.requestWillBeSentExtraInfo", {
    headers: { "x-api-key": "k", "x-csrf-token": "c", "x-amz-security-token": "a", "Location": "https://a.test/r?token=sec", "Accept": "*/*" },
    associatedCookies: [{ cookie: { name: "sid", value: "v" } }],
    blockedCookies: [{ cookie: { name: "b" } }],
    exemptedCookies: [{ cookie: { name: "e" } }],
    cookieLine: "sid=v",
    headersText: "raw"
  });
  assert.equal(extraEv.headers["x-api-key"], undefined);
  assert.equal(extraEv.headers["x-csrf-token"], undefined);
  assert.equal(extraEv.headers["x-amz-security-token"], undefined);
  assert.equal(extraEv.headers.Location, "https://a.test/r?token=REDACTED");
  assert.equal(extraEv.headers.Accept, "*/*");
  assert.deepEqual(extraEv.associatedCookies, []);
  assert.deepEqual(extraEv.blockedCookies, []);
  assert.deepEqual(extraEv.exemptedCookies, []);
  assert.equal(extraEv.cookieLine, undefined);
  assert.equal(extraEv.headersText, undefined);
  const reqEv = sanitizeCdpEvent("Network.requestWillBeSent", {
    request: { url: "https://a.test/login", urlFragment: "#access_token=abc&x=1", postData: "password=123", postDataEntries: [{ bytes: "eA==" }], headers: {} },
    redirectResponse: { url: "https://a.test/o?code=1", headers: { "www-authenticate": "Bearer", location: "https://a.test/cb?code=2" }, headersText: "raw" }
  });
  assert.equal(reqEv.request.postData, "[REDACTED]");
  assert.equal(reqEv.request.postDataEntries, undefined);
  assert.equal(reqEv.request.urlFragment, "#access_token=REDACTED&x=1");
  assert.equal(reqEv.redirectResponse.url, "https://a.test/o?code=REDACTED");
  assert.equal(reqEv.redirectResponse.headers["www-authenticate"], undefined);
  assert.equal(reqEv.redirectResponse.headers.location, "https://a.test/cb?code=REDACTED");
  const navEv = sanitizeCdpEvent("Page.frameNavigated", { frame: { url: "https://a.test/p?token=secret", urlFragment: "#access_token=fragsec&k=1" } });
  assert.equal(navEv.frame.url, "https://a.test/p?token=REDACTED");
  assert.equal(navEv.frame.urlFragment, "#access_token=REDACTED&k=1");
  const spaEv = sanitizeCdpEvent("Page.navigatedWithinDocument", { url: "https://a.test/spa?code=c123" });
  assert.equal(spaEv.url, "https://a.test/spa?code=REDACTED");

  // JSON-safe redaction: document.cookie, quoted Cookie headers, sensitive JSON keys, and truncated raw JSON
  const jsCookieJson = JSON.stringify({ source: 'document.cookie = "sid=SECRET_123"; console.log(1);' });
  const rJs = redact.redactReaSecrets(jsCookieJson);
  const pJs = JSON.parse(rJs.text);
  assert.ok(!rJs.text.includes("SECRET_123") && pJs.source.includes("console.log(1)"));
  const quotedHdrJson = JSON.stringify({ note: 'Cookie: a="foo"; session=SECRET_XYZ' });
  const rHdr = redact.redactReaSecrets(quotedHdrJson);
  assert.doesNotThrow(() => JSON.parse(rHdr.text));
  assert.ok(!rHdr.text.includes("SECRET_XYZ"));
  const keyJson = JSON.stringify({ cookie: "sid=SECRET_1", "set-cookie": "sid=SECRET_2; HttpOnly", authorization: "Bearer abc", ok: "keep" });
  const rKey = redact.redactReaSecrets(keyJson);
  const pKey = JSON.parse(rKey.text);
  assert.equal(pKey.cookie, "[REDACTED]");
  assert.equal(pKey["set-cookie"], "[REDACTED]");
  assert.equal(pKey.authorization, "[REDACTED]");
  assert.equal(pKey.ok, "keep");
  const truncRaw = '{"note":"Cookie: a=\\"foo';
  const rTrunc = redact.redactReaSecrets(truncRaw);
  assert.ok(rTrunc.text.includes('\\"'), "Raw fallback must not break escaped quote");
  console.log("[test-rea] 1/7 shared helpers, $ref, history, and secret redaction passed");

  // 2. Node semver, discovery priority, config, catalog cache, governance
  for (const [v, ok] of [["20.19.0", false], ["22.18.9", false], ["22.19.0", true], ["23.0.0", false], ["24.10.0", false], ["24.11.0", true], ["25.0.0", false], ["26.0.0", true]]) {
    assert.equal(disc.isSupportedNodeVersion(v), ok, `node ${v}`);
  }
  assert.equal(disc.supportsNativeSqlite("24.14.0"), false);
  assert.equal(disc.supportsNativeSqlite("24.15.0"), true);
  assert.equal(disc.supportsNativeSqlite("26.0.0"), true);
  assert.equal(disc.discoverReaBinary({ env: {}, homeDir: path.join(tmpDir, "none"), appPath: path.join(tmpDir, "a"), userDataPath: path.join(tmpDir, "u") }).installed, false);
  const fakeApp = path.join(tmpDir, "app");
  const fakeBundled = path.join(fakeApp, "rea-runtime", "node_modules", "rea-agents", "scripts", "rea.mjs");
  fs.mkdirSync(path.dirname(fakeBundled), { recursive: true });
  fs.writeFileSync(fakeBundled, "// bundled");
  fs.writeFileSync(path.join(fakeApp, "rea-runtime", "node_modules", "rea-agents", "package.json"), JSON.stringify({ name: "rea-agents", version: "6.5.0" }));
  assert.equal(disc.discoverReaBinary({ env: {}, homeDir: path.join(tmpDir, "none"), appPath: fakeApp }).source, "bundled");
  const missingOv = disc.discoverReaBinary({ overridePath: path.join(tmpDir, "nope.mjs"), env: {}, appPath: fakeApp });
  assert.equal(missingOv.installed, false);
  assert.equal(missingOv.source, "override-missing");
  assert.match(disc.computeFileSha256(fakeBundled), /^[a-f0-9]{64}$/);
  assert.equal(disc.computeFileSha256(path.join(tmpDir, "missing")), null);

  // findOnPath honors env.PATH and skips relative "." entries
  const binDir = path.join(tmpDir, "fakebin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeNodeBin = path.join(binDir, process.platform === "win32" ? "node.exe" : "node");
  fs.writeFileSync(fakeNodeBin, "stub", { mode: 0o755 });
  assert.deepEqual(disc.findOnPath("node", process.platform, { PATH: "." }), []);
  assert.equal(disc.findOnPath("node", process.platform, { PATH: binDir, PATHEXT: ".EXE" }).length, 1);
  const isFakeNode = (exe) => path.resolve(exe).toLowerCase() === path.resolve(fakeNodeBin).toLowerCase();
  const rtPref = disc.resolveNodeRuntime(process.platform, {
    skipCache: true,
    env: { PATH: binDir, PATHEXT: ".EXE" },
    probe: (exe) => (isFakeNode(exe) ? "24.15.0" : "24.23.0")
  });
  assert.equal(rtPref.version, "24.23.0", "Newer semver with SQLite should win over older system Node");
  const rtNoFuse = disc.resolveNodeRuntime(process.platform, {
    skipCache: true,
    env: { PATH: binDir, PATHEXT: ".EXE" },
    probe: (exe) => (isFakeNode(exe) ? "24.15.0" : null)
  });
  assert.equal(rtNoFuse.source, "system");

  const cleanEnv = targetMod.sanitizeProviderEnv({ REA_GHIDRA_DIR: "C:\\ghidra", PATH: "evil", NODE_OPTIONS: "--inspect" });
  assert.deepEqual(cleanEnv, { REA_GHIDRA_DIR: "C:\\ghidra" });
  assert.equal(targetMod.sanitizeReaConfig({ entryPath: "bad\0path" }).entryPath, "");
  const cfgFile = path.join(tmpDir, "cfg.json");
  targetMod.writeReaConfig(cfgFile, { entryPath: "", providerEnv: cleanEnv, ephemeral: true, retentionDays: 30, redactOutputs: false, noticeAcceptedAt: 123 });
  const loadedCfg = targetMod.readReaConfig(cfgFile);
  assert.equal(loadedCfg.ephemeral, true);
  assert.equal(loadedCfg.retentionDays, 30);
  assert.equal(loadedCfg.redactOutputs, false);
  const cacheFile = path.join(tmpDir, "cat.json");
  const key = targetMod.statCatalogKey(fakeBundled, "6.5.0");
  targetMod.writeCatalogCache(cacheFile, key, [{ name: "foo", inputSchema: { type: "object" } }]);
  assert.equal(targetMod.readCatalogCache(cacheFile, key).length, 1);
  assert.equal(targetMod.readCatalogCache(cacheFile, { ...key, version: "6.6.0" }), null);

  const avail = gov.parseBinarySessionAvailability(JSON.stringify({
    result: {
      open: { name: "sample.exe" },
      tool_availability: { groups: [
        { names: ["a", "b", "__proto__", "constructor", "prototype"], available: false, reason: "target_required", remediation: "Call open_binary" },
        { names: ["c"], available: true, effects: ["writesFilesystem"] },
        { names: ["p"], available: true, effects: ["mutatesSession"] }
      ] }
    }
  }));
  assert.equal(avail.activeBinaryOpen, true);
  assert.equal(avail.activeBinaryName, "sample.exe");
  assert.equal(avail.availability.a.reason, "target_required");
  assert.equal(Object.prototype.hasOwnProperty.call(avail.availability, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(avail.availability, "constructor"), false);
  assert.equal(shared.toolRequiresApproval({ name: "c", inputSchema: {} }, avail.availability.c, true).required, true);
  assert.equal(shared.toolRequiresApproval({ name: "p", inputSchema: {}, annotations: { readOnlyHint: false } }, avail.availability.p, true).required, false);
  assert.equal(shared.toolRequiresApproval({ name: "p", inputSchema: {}, annotations: { readOnlyHint: false } }, undefined, false).required, true);
  assert.equal(shared.toolRequiresApproval({ name: "ro", inputSchema: {}, annotations: { readOnlyHint: true } }, undefined, true).required, false);
  assert.equal(shared.toolRequiresApproval({ name: "d", inputSchema: {}, annotations: { destructiveHint: true } }, undefined, true).required, true);
  assert.match(gov.buildApprovalDetails("open_binary", ["launchesProcess"], "{}").why, /Machine VM/);

  // Audit log CRUD + MAX_REA_AUDIT cap
  const memFiles = new Map();
  const fakeFiles = {
    read: (s, k) => memFiles.get(`${s}:${k}`) ?? null,
    write: (s, k, v) => { if (v === null) memFiles.delete(`${s}:${k}`); else memFiles.set(`${s}:${k}`, v); }
  };
  for (let i = 0; i < shared.MAX_REA_AUDIT + 5; i++) {
    gov.appendAuditEntry(fakeFiles, "sp1", { action: "call", toolName: `t${i}`, status: "ok" });
  }
  assert.equal(gov.readAuditLog(fakeFiles, "sp1").length, shared.MAX_REA_AUDIT);
  assert.equal(gov.readAuditLog(fakeFiles, "sp1")[0].toolName, `t${shared.MAX_REA_AUDIT + 4}`);
  gov.clearAuditLog(fakeFiles, "sp1");
  assert.equal(gov.readAuditLog(fakeFiles, "sp1").length, 0);
  const now = Date.now();
  const pruned = gov.pruneExpiredRuns([
    { id: "old", startedAt: now - 10 * 86400_000, status: "ok" },
    { id: "new", startedAt: now - 1000, status: "ok" },
    { id: "run", startedAt: now - 30 * 86400_000, status: "running" }
  ], 7, now);
  assert.deepEqual(pruned.map((x) => x.id), ["new", "run"]);
  console.log("[test-rea] 2/7 discovery, Node semver, config, cache, and governance passed");

  // 3. MutationFirewallManager.requestToolApproval
  const fw = new MutationFirewallManager({ timeoutMs: 5000 });
  const pAllow = fw.requestToolApproval({ title: "t", domain: "local-rea", origin: "rea://open_binary", method: "REA", path: "/open_binary", why: "w", diffPreview: "Bearer secret1234567890", tabId: null });
  const pending = fw.getPending();
  assert.equal(pending.length, 1);
  assert.ok(!pending[0].diffPreview.includes("secret1234567890"));
  fw.resolveDecision(pending[0].id, "always-site");
  assert.equal(await pAllow, true);
  assert.equal(fw.listAllowlisted().length, 0, "rea:// must never enter HTTP allowlist");
  const ac = new AbortController();
  const pAbort = fw.requestToolApproval({ title: "t2", domain: "local-rea", origin: "rea://x", method: "REA", path: "/x", why: "w", diffPreview: "{}", tabId: null, signal: ac.signal });
  ac.abort();
  assert.equal(await pAbort, false);
  assert.equal(fw.getPending().length, 0);
  console.log("[test-rea] 3/7 approval card gating passed");

  // 4. RFC 6455 loopback WebSocket
  const wsServer = http.createServer((_req, res) => res.end("no"));
  wsServer.on("upgrade", (req, socket, head) => {
    let conn = null;
    conn = acceptLoopbackWebSocket(req, socket, head, {
      maxPayloadBytes: 200_000,
      onMessage: (text) => queueMicrotask(() => conn?.sendText(`echo:${text}`)),
      onClose: () => undefined
    });
  });
  await new Promise((r) => wsServer.listen(0, "127.0.0.1", r));
  const wsPort = wsServer.address().port;
  assert.match((await connectRawWs(`ws://127.0.0.1:${wsPort}/`, { Origin: "https://evil.test" })).statusLine, /403/);
  const c1 = await connectRawWs(`ws://127.0.0.1:${wsPort}/`);
  c1.send("hello"); assert.equal(await c1.next(), "echo:hello");
  const big = "A".repeat(70_000); c1.send(big); assert.equal(await c1.next(), `echo:${big}`);
  c1.sendRaw(encodeClientFrame(0x1, "p1-", { fin: false }));
  c1.sendRaw(encodeClientFrame(0x0, "p2", { fin: true }));
  assert.equal(await c1.next(), "echo:p1-p2");
  c1.close();
  const c2 = await connectRawWs(`ws://127.0.0.1:${wsPort}/`);
  c2.sendRaw(encodeClientFrame(0x1, "bad", { masked: false }));
  assert.equal(await c2.next(), null);
  wsServer.close();
  console.log("[test-rea] 4/7 RFC 6455 codec passed");

  // 5. Scoped single-tab CDP proxy (incl. origin-scoped Network.getResponseBody, URL scrubbing, session ownership, probe bounds)
  const mock = makeMockTarget("https://app.example.com/dashboard?token=initial_secret");
  let revokedReason = "";
  const proxy = await startScopedCdpProxy(mock.adapter, { onRevoked: (r) => { revokedReason = r; } });
  const httpOrigin = proxy.wsUrl.replace("ws://", "http://").split("/devtools/")[0];
  assert.equal(await new Promise((r) => http.get(`${httpOrigin}/json/list`, (res) => { res.resume(); r(res.statusCode); })), 404);
  // Ephemeral HTTP discovery lease: 200 without Origin, 403 with Origin, back to 404 after release
  const lease = proxy.acquireHttpDiscovery(5000);
  const discBody = await new Promise((r) => http.get(`${lease.httpUrl}/json/list`, (res) => { let b = ""; res.on("data", (d) => b += d); res.on("end", () => r({ code: res.statusCode, b })); }));
  assert.equal(discBody.code, 200);
  const discTargets = JSON.parse(discBody.b);
  assert.equal(discTargets.length, 1);
  assert.ok(!discTargets[0].url.includes("initial_secret"), "targetInfo url must be scrubbed");
  assert.equal(await new Promise((r) => http.get(`${lease.httpUrl}/json/list`, { headers: { Origin: "https://evil.test" } }, (res) => { res.resume(); r(res.statusCode); })), 403);
  lease.release();
  assert.equal(await new Promise((r) => http.get(`${httpOrigin}/json/list`, (res) => { res.resume(); r(res.statusCode); })), 404);
  // Concurrent WS upgrade after /json/version must NOT close /json/list before both are served
  const raceLease = proxy.acquireHttpDiscovery(5000);
  assert.equal(await new Promise((r) => http.get(`${raceLease.httpUrl}/json/version`, (res) => { res.resume(); r(res.statusCode); })), 200);
  const bystanderWs = await connectRawWs(proxy.wsUrl);
  assert.equal(await new Promise((r) => http.get(`${raceLease.httpUrl}/json/list`, (res) => { res.resume(); r(res.statusCode); })), 200, "/json/list must survive concurrent WS upgrade before completion");
  const ownerWs = await connectRawWs(proxy.wsUrl);
  assert.equal(await new Promise((r) => http.get(`${httpOrigin}/json/list`, (res) => { res.resume(); r(res.statusCode); })), 404, "Discovery should close once both endpoints and WS upgrade complete");
  bystanderWs.close();
  ownerWs.close();
  raceLease.release();
  assert.match((await connectRawWs(proxy.wsUrl.slice(0, -4) + "0000")).statusLine, /403/);
  const ws = await connectRawWs(proxy.wsUrl);
  const wsOther = await connectRawWs(proxy.wsUrl);
  const rpc = async (msg, sock = ws) => { sock.send(JSON.stringify(msg)); return JSON.parse(await sock.next()); };
  const sid = (await rpc({ id: 1, method: "Target.attachToTarget", params: { targetId: proxy.targetId, flatten: true } })).result.sessionId;
  // Another WS client cannot detach client A's session
  assert.equal((await rpc({ id: 99, method: "Target.detachFromTarget", params: { sessionId: sid } }, wsOther)).error.code, -32001);
  wsOther.close();
  // Untracked requestId blocked
  assert.equal((await rpc({ id: 2, sessionId: sid, method: "Network.getResponseBody", params: { requestId: "unknown" } })).error.code, -32601);
  // Same-origin tracked request allowed, headers & query scrubbed
  mock.emitMessage("Network.requestWillBeSent", { requestId: "r_same", request: { url: "https://app.example.com/api?token=abc&ok=1", headers: { Authorization: "Bearer x", Accept: "*/*" } } });
  const evSame = JSON.parse(await ws.next());
  assert.equal(evSame.params.request.headers.Authorization, undefined);
  assert.equal(evSame.params.request.url, "https://app.example.com/api?token=REDACTED&ok=1");
  assert.equal((await rpc({ id: 3, sessionId: sid, method: "Network.getResponseBody", params: { requestId: "r_same" } })).result.body, "body:r_same");
  // Cross-origin tracked request body blocked
  mock.emitMessage("Network.requestWillBeSent", { requestId: "r_cross", request: { url: "https://cdn.other.test/secret.json", headers: {} } });
  await ws.next();
  assert.equal((await rpc({ id: 4, sessionId: sid, method: "Network.getResponseBody", params: { requestId: "r_cross" } })).error.code, -32601);
  // Active & probe methods blocked
  for (const m of ["Runtime.evaluate", "Page.navigate", "Input.dispatchMouseEvent", "Network.getCookies", "Debugger.setBreakpointByUrl"]) {
    assert.equal((await rpc({ id: 5, sessionId: sid, method: m })).error.code, -32601);
  }
  mock.emitNav("https://bank.other.com/");
  assert.equal(proxy.isActive(), false);
  assert.equal(revokedReason, "cross-origin-navigation");
  assert.equal(mock.stats().detachCount, 1);

  // Probe mode still blocks Debugger.evaluateOnCallFrame, cross-origin response bodies, and empty Network.getCookies urls
  const probeMock = makeMockTarget();
  const probeProxy = await startScopedCdpProxy(probeMock.adapter, { allowProbes: true });
  const pws = await connectRawWs(probeProxy.wsUrl);
  const prpc = async (msg) => { pws.send(JSON.stringify(msg)); return JSON.parse(await pws.next()); };
  const psid = (await prpc({ id: 1, method: "Target.attachToTarget", params: { targetId: probeProxy.targetId } })).result.sessionId;
  assert.equal((await prpc({ id: 2, sessionId: psid, method: "Debugger.evaluateOnCallFrame", params: { callFrameId: "1", expression: "1+1" } })).error.code, -32601);
  assert.equal((await prpc({ id: 3, sessionId: psid, method: "Network.getCookies", params: { urls: [] } })).error.code, -32602);
  assert.equal((await prpc({ id: 31, sessionId: psid, method: "DOMStorage.getDOMStorageItems", params: { storageId: { securityOrigin: "https://evil.other", isLocalStorage: true } } })).error.code, -32602);
  assert.equal((await prpc({ id: 32, sessionId: psid, method: "IndexedDB.requestDatabaseNames", params: { securityOrigin: "https://evil.other" } })).error.code, -32602);
  assert.equal((await prpc({ id: 33, sessionId: psid, method: "CacheStorage.requestCacheNames", params: { securityOrigin: "https://app.example.com" } })).error, undefined);
  probeMock.emitMessage("Network.requestWillBeSent", { requestId: "r_x", request: { url: "https://evil.other/x", headers: {} } });
  await pws.next();
  assert.equal((await prpc({ id: 4, sessionId: psid, method: "Network.getResponseBody", params: { requestId: "r_x" } })).error.code, -32601);
  probeProxy.stop();
  console.log("[test-rea] 5/7 scoped CDP proxy, probe bounds, and session ownership passed");

  // 6. MCP client: pagination, server-initiated ping, cancellation, env allowlist, tree kill, crash stderr
  const fakeScript = path.join(tmpDir, "fake-rea.mjs");
  const cancelFlag = path.join(tmpDir, "cancelled.txt");
  fs.writeFileSync(fakeScript, `
    import fs from "node:fs";
    import readline from "node:readline";
    const rl = readline.createInterface({ input: process.stdin });
    const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
    rl.on("line", (line) => {
      const m = JSON.parse(line);
      if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-03-26", serverInfo: { name: "fake-rea", version: "0.1.0" }, capabilities: { tools: {} } } });
      if (m.method === "tools/list") {
        if (!m.params?.cursor) return send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "env_check", inputSchema: { type: "object" }, outputSchema: { type: "object" } }], nextCursor: "p2" } });
        return send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "slow", inputSchema: { type: "object" } }, { name: "crash", inputSchema: { type: "object" } }] } });
      }
      if (m.method === "notifications/cancelled") { fs.writeFileSync(${JSON.stringify(cancelFlag)}, String(m.params?.requestId ?? "")); return; }
      if (m.method === "tools/call" && m.params.name === "env_check") {
        // Send a server-initiated request sharing the same id before responding.
        send({ jsonrpc: "2.0", id: m.id, method: "ping", params: {} });
        return setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ g: process.env.REA_GHIDRA_DIR ?? null, bad: process.env.EVIL_VAR ?? null }) }] } }), 20);
      }
      if (m.method === "tools/call" && m.params.name === "crash") {
        process.stderr.write("fatal boom detail\\n");
        process.exit(2);
      }
    });
  `);
  let killedPid = null;
  const client = new ReaMcpClient({
    entryPath: fakeScript,
    nodeCommand: { command: process.execPath, env: { PATH: process.env.PATH } },
    extraEnv: { REA_GHIDRA_DIR: "/opt/ghidra", EVIL_VAR: "nope" },
    killTreeFn: (pid) => { killedPid = pid; try { process.kill(pid); } catch {} }
  });
  const info = await client.start();
  assert.equal(info.tools.length, 3, "Paginated tools/list should collect both pages");
  assert.equal("outputSchema" in info.tools[0], false);
  const envOut = JSON.parse((await client.callTool("env_check", {}, Number.NaN).promise).content[0].text);
  assert.deepEqual(envOut, { g: "/opt/ghidra", bad: null });
  const slowHandle = client.callTool("slow", {}, 10_000);
  slowHandle.cancel();
  await assert.rejects(() => slowHandle.promise, (e) => e.name === "AbortError");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(fs.existsSync(cancelFlag), true, "notifications/cancelled should be sent");
  await assert.rejects(() => client.callTool("slow", {}, 500).promise, /timed out/i);
  client.stop();
  assert.ok(killedPid && killedPid > 0, "killTreeFn must be invoked");
  let exitDetail = "";
  const crashClient = new ReaMcpClient({
    entryPath: fakeScript,
    nodeCommand: { command: process.execPath, env: { PATH: process.env.PATH } },
    onExit: (d) => { exitDetail = d; }
  });
  await crashClient.start();
  await assert.rejects(() => crashClient.callTool("crash", {}).promise, /fatal boom detail/);
  assert.match(exitDetail, /fatal boom detail/);
  assert.equal(redactSecret("tok=abcdef1234567890", "abcdef1234567890"), "tok=[REDACTED]");
  console.log("[test-rea] 6/7 MCP client pagination, ping guard, cancellation, timeout, crash, and tree kill passed");

  // 7. Live rea-agents@6.5.0 preset schema contract & binary_session test
  const localRea = disc.discoverReaBinary({});
  if (localRea.installed && localRea.entryPath) {
    const liveClient = new ReaMcpClient({ entryPath: localRea.entryPath, nodeCommand: { command: process.execPath, env: process.env } });
    try {
      const liveInfo = await liveClient.start();
      const byName = new Map(liveInfo.tools.map((t) => [t.name, t]));
      assert.ok(liveInfo.tools.length >= 200, `Expected >=200 tools, got ${liveInfo.tools.length}`);
      const autoInjected = new Set(["cdp_endpoint", "target_id"]);
      const checkVal = (val, rawSchema, root, label) => {
        const s = shared.resolveSchemaRef(rawSchema, root);
        const variants = s.oneOf ?? s.anyOf;
        if (variants && variants.length > 0) {
          const ok = variants.some((v) => { try { checkVal(val, v, root, label); return true; } catch { return false; } });
          assert.ok(ok, `${label}: value does not match any oneOf/anyOf variant`);
          return;
        }
        if (s.const !== undefined) assert.equal(val, s.const, `${label}: expected const ${s.const}`);
        if (Array.isArray(s.enum)) assert.ok(s.enum.includes(val), `${label}: expected one of ${s.enum.join(", ")}`);
        if (s.type === "string") assert.equal(typeof val, "string", `${label}: expected string`);
        if (s.type === "boolean") assert.equal(typeof val, "boolean", `${label}: expected boolean`);
        if (s.type === "integer") assert.ok(typeof val === "number" && Number.isInteger(val), `${label}: expected integer`);
        if (s.type === "number") assert.equal(typeof val, "number", `${label}: expected number`);
        if (s.type === "object" && s.properties) {
          assert.ok(val && typeof val === "object" && !Array.isArray(val), `${label}: expected object`);
          for (const rk of s.required ?? []) assert.ok(rk in val, `${label}: missing required "${rk}"`);
          for (const [k, v] of Object.entries(val)) {
            assert.ok(k in s.properties, `${label}: unknown nested key "${k}"`);
            checkVal(v, s.properties[k], root, `${label}.${k}`);
          }
        }
      };
      for (const preset of shared.REA_PRESET_CONTRACTS) {
        const tool = byName.get(preset.tool);
        assert.ok(tool, `Preset ${preset.id} references missing REA tool "${preset.tool}"`);
        const props = tool.inputSchema.properties ?? {};
        for (const [key, val] of Object.entries(preset.sampleArgs)) {
          assert.ok(key in props, `Preset ${preset.id} (${preset.tool}) passes unknown arg "${key}"; allowed: ${Object.keys(props).join(", ")}`);
          checkVal(val, props[key], tool.inputSchema, `${preset.id}.${key}`);
        }
        for (const req of tool.inputSchema.required ?? []) {
          if (autoInjected.has(req)) continue;
          assert.ok(req in preset.sampleArgs, `Preset ${preset.id} (${preset.tool}) is missing required arg "${req}"`);
        }
      }
      const bsRes = await liveClient.callTool("binary_session", {}).promise;
      assert.equal(bsRes.isError, false);
      const parsedAvail = gov.parseBinarySessionAvailability(bsRes.content[0].text);
      assert.ok(Object.keys(parsedAvail.availability).length >= 150, "binary_session should map tool_availability");
      assert.equal(shared.toolRequiresApproval(byName.get("inspect_web_page"), parsedAvail.availability.inspect_web_page, true).required, false, "inspect_web_page should not require Approval Card once availability loads");
      assert.equal(shared.toolRequiresApproval(byName.get("open_binary"), parsedAvail.availability.open_binary, true).required, true, "open_binary should require Approval Card");
      assert.equal(shared.toolRequiresApproval(byName.get("export_web_scripts"), parsedAvail.availability.export_web_scripts, true).required, true, "export_web_scripts should require Approval Card");

      const liveMock = makeMockTarget();
      const liveProxy = await startScopedCdpProxy(liveMock.adapter);
      try {
        const lt = await liveClient.callTool("list_browser_targets", { cdp_endpoint: liveProxy.wsUrl }).promise;
        assert.equal(lt.isError, false, lt.content[0]?.text);
        assert.ok(lt.content[0].text.includes(liveProxy.targetId));
        assert.ok(!lt.content[0].text.includes(liveProxy.token));
      } finally {
        liveProxy.stop();
      }
      console.log(`[test-rea] 7/7 live rea-agents@${liveInfo.serverVersion} (${liveInfo.tools.length} tools, ${shared.REA_PRESET_CONTRACTS.length} presets, ${Object.keys(parsedAvail.availability).length} availability entries, list_browser_targets) passed`);
    } finally {
      liveClient.stop();
    }
  } else {
    console.log("[test-rea] 7/7 live rea-agents contract check skipped (not installed locally)");
  }

  console.log("ALL_REA_TESTS_PASSED");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
