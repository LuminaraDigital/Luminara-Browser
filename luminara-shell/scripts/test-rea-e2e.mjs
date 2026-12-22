// Real Electron E2E test: WebContents + electronCdpTarget + startScopedCdpProxy + real rea-agents (6.x/7.x)
// Run from luminara-shell with: npm run test:rea:e2e
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

if (!process.versions.electron) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-rea-e2e-"));
  try {
    const res = spawnSync(require("electron"), [__filename, temp], {
      cwd: rootDir, stdio: "inherit", timeout: 180_000
    });
    if (res.error) throw res.error;
    process.exit(res.status ?? 1);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

const { app, BrowserWindow } = require("electron");
const tmpDir = process.argv[2];
app.setPath("userData", path.join(tmpDir, "profile"));

const FAKE_JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyX2UyZSIsInJvbGUiOiJhZG1pbiJ9.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const SESSION_COOKIE = "SUPER_SECRET_SESSION_COOKIE_999";

function startServer(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve({ server: s, port: s.address().port, url: `http://127.0.0.1:${s.address().port}` }));
  });
}

app.whenReady().then(async () => {
  for (const mod of ["rea-cdp-proxy", "rea-target", "rea-client", "rea-discovery", "rea-redact"]) {
    buildSync({
      entryPoints: [path.join(rootDir, "src/main", `${mod}.ts`)],
      outfile: path.join(tmpDir, `${mod}.cjs`),
      bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron"]
    });
  }
  buildSync({
    entryPoints: [path.join(rootDir, "src/shared", "rea-parsers.ts")],
    outfile: path.join(tmpDir, "rea-parsers.cjs"),
    bundle: true, platform: "node", format: "cjs", target: "node22"
  });
  const { startScopedCdpProxy } = require(path.join(tmpDir, "rea-cdp-proxy.cjs"));
  const { electronCdpTarget } = require(path.join(tmpDir, "rea-target.cjs"));
  const { ReaMcpClient } = require(path.join(tmpDir, "rea-client.cjs"));
  const { discoverReaBinary, resolveNodeRuntime } = require(path.join(tmpDir, "rea-discovery.cjs"));
  const { redactReaSecrets } = require(path.join(tmpDir, "rea-redact.cjs"));
  const { parseReaDiff, parseLedgerSummary, parseUnknownsList } = require(path.join(tmpDir, "rea-parsers.cjs"));

  const disc = discoverReaBinary({ appPath: rootDir, userDataPath: app.getPath("userData") });
  if (!disc.installed || !disc.entryPath) {
    if (process.env.ALLOW_SKIP_REA === "1") {
      console.log("[test-rea-e2e] SKIP: rea-agents not installed locally.");
      app.exit(0);
    } else {
      console.error("[test-rea-e2e] FAIL: rea-agents not installed locally (set ALLOW_SKIP_REA=1 to skip).");
      app.exit(1);
    }
    return;
  }
  const node = resolveNodeRuntime(process.platform, { reaVersion: disc.version ?? undefined });
  assert.equal(node.supported, true, node.error);

  let thirdPartyHits = 0;
  let profileHits = 0;
  const serverB = await startServer((req, res) => {
    if (req.url === "/third-party.json") {
      thirdPartyHits++;
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      res.end(JSON.stringify({ secretThirdParty: "CROSS_ORIGIN_BODY_XYZ" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<!doctype html><title>Other Origin</title><h1>Other</h1>");
  });

  const serverA = await startServer((req, res) => {
    if (req.url === "/redirect-out") {
      res.writeHead(302, { Location: `${serverB.url}/other-page` });
      res.end();
      return;
    }
    if (req.url === "/app.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end(`
        window.luminaraFixtureRun = async () => {
          const r = await fetch('/api/profile?token=url_secret_123&page=1');
          const d = await r.json();
          document.getElementById('out').textContent = d.user;
          fetch('${serverB.url}/third-party.json').catch(() => {});
        };
        document.getElementById('go').addEventListener('click', window.luminaraFixtureRun);
      `);
      return;
    }
    if (req.url && req.url.startsWith("/api/profile")) {
      profileHits++;
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": `sid=${SESSION_COOKIE}; HttpOnly; Path=/`
      });
      res.end(JSON.stringify({ user: "alice", token: FAKE_JWT }));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html",
      "Set-Cookie": `sid=${SESSION_COOKIE}; HttpOnly; Path=/`
    });
    res.end(`<!doctype html><title>Signed-In App</title><body><h1>Dashboard</h1><button id="go">Load profile</button><div id="out"></div><script src="/app.js"></script></body>`);
  });

  const win = new BrowserWindow({ show: false, paintWhenInitiallyHidden: true, width: 900, height: 640, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
  const wc = win.webContents;
  await win.loadURL(serverA.url);
  if (wc.isLoadingMainFrame()) {
    await new Promise((r) => wc.once("did-stop-loading", r));
  }

  // Verify DevTools/already-attached conflict rejects cleanly
  wc.debugger.attach("1.3");
  await assert.rejects(() => startScopedCdpProxy(electronCdpTarget("e2e", wc)), /Close DevTools/i);
  wc.debugger.detach();

  let revoked = "";
  const proxy = await startScopedCdpProxy(electronCdpTarget("e2e", wc), {
    userAgent: wc.getUserAgent(),
    onRevoked: (r) => { revoked = r; }
  });
  const client = new ReaMcpClient({ entryPath: disc.entryPath, nodeCommand: { command: node.command, env: node.env } });

  try {
    const info = await client.start();
    console.log(`[test-rea-e2e] connected rea@${info.serverVersion} (${info.tools.length} tools) via ${node.source} Node ${node.version}`);

    // 1. list_browser_targets
    const listRes = await client.callTool("list_browser_targets", { cdp_endpoint: proxy.wsUrl }).promise;
    assert.equal(listRes.isError, false, listRes.content[0]?.text);
    const listText = listRes.content[0].text;
    assert.ok(listText.includes(proxy.targetId) && listText.includes("Signed-In App"));
    assert.ok(!listText.includes(proxy.token));

    // 2. inspect_web_page with script sources (plus capture evidence_id for 7.x resource read & compare)
    const inspRes = await client.callTool("inspect_web_page", {
      cdp_endpoint: proxy.wsUrl, target_id: proxy.targetId,
      allowed_origins: [serverA.url], include_script_sources: true, observation_ms: 800
    }).promise;
    assert.equal(inspRes.isError, false, inspRes.content[0]?.text);
    const inspText = inspRes.content[0].text;
    const inspJson = JSON.parse(inspText);
    const inspEvId = inspJson.evidence?.evidence_id ?? inspJson.evidence_id ?? inspJson.delivery?.evidence_id ?? inspJson.summary?.evidence_id;
    let inspFullText = inspText;
    if (inspJson.delivery && inspEvId && client.supportsResources) {
      inspFullText = (await client.readResource(`rea://evidence/${encodeURIComponent(inspEvId)}`)).text;
      console.log("[test-rea-e2e] resources/read complete inspect_web_page OK");
    }
    assert.ok(inspFullText.includes("luminaraFixtureRun") || inspFullText.includes("/app.js"), "inspect_web_page should capture /app.js");
    assert.ok(!inspFullText.includes(SESSION_COOKIE), "HttpOnly session cookie must not leak");
    assert.ok(!inspFullText.includes(proxy.token), "CDP secret token must not leak");
    console.log("[test-rea-e2e] inspect_web_page OK");

    // 3. observe_web_session while user clicks button in real Chromium
    const obsHandle = client.callTool("observe_web_session", {
      cdp_endpoint: proxy.wsUrl, target_id: proxy.targetId,
      allowed_origins: [serverA.url], observation_ms: 2000
    });
    await new Promise((r) => setTimeout(r, 400));
    await wc.executeJavaScript("document.getElementById('go').click()");
    const obsRes = await obsHandle.promise;
    assert.equal(obsRes.isError, false, obsRes.content[0]?.text);
    assert.ok(profileHits >= 1, "Click should have triggered /api/profile");
    assert.ok(thirdPartyHits >= 1, "Click should have triggered cross-origin /third-party.json");
    assert.equal(await wc.executeJavaScript("document.getElementById('out').textContent"), "alice");
    const obsText = obsRes.content[0].text;
    const scrubbed = redactReaSecrets(obsText, proxy.token).text;
    assert.ok(!obsText.includes("url_secret_123"), "Query token must be scrubbed in CDP stream");
    assert.ok(!obsText.includes(SESSION_COOKIE), "HttpOnly cookie must not leak in CDP stream");
    assert.ok(!scrubbed.includes(FAKE_JWT), "JWT must not leak after redaction");
    assert.ok(!obsText.includes("CROSS_ORIGIN_BODY_XYZ"), "Cross-origin response body must not appear");
    console.log("[test-rea-e2e] observe_web_session (live click) OK");

    // 4. capture_web_screenshot
    const shotRes = await client.callTool("capture_web_screenshot", {
      cdp_endpoint: proxy.wsUrl, target_id: proxy.targetId, allowed_origins: [serverA.url]
    }, 10_000).promise;
    assert.equal(shotRes.isError, false, shotRes.content[0]?.text);
    assert.ok(shotRes.content.some((c) => c.type === "image" || (c.text && c.text.length > 50)));
    console.log("[test-rea-e2e] capture_web_screenshot OK");

    // 5. inspect_web_event_listeners (requires ephemeral http:// discovery window in rea-agents@6.5.0)
    const lisLease = proxy.acquireHttpDiscovery(10_000);
    const lisRes = await client.callTool("inspect_web_event_listeners", {
      cdp_endpoint: lisLease.httpUrl, target_id: proxy.targetId, allowed_origins: [serverA.url], selector: "#go"
    }).promise.finally(() => lisLease.release());
    assert.equal(lisRes.isError, false, lisRes.content[0]?.text);
    assert.ok(lisRes.content[0].text.toLowerCase().includes("click"), "inspect_web_event_listeners should report click listener");
    console.log("[test-rea-e2e] inspect_web_event_listeners OK");

    // 6. observe_web_execution (requires ephemeral http:// discovery window in rea-agents@6.5.0)
    const covLease = proxy.acquireHttpDiscovery(10_000);
    const covRes = await client.callTool("observe_web_execution", {
      cdp_endpoint: covLease.httpUrl, target_id: proxy.targetId, allowed_origins: [serverA.url], observation_ms: 600
    }).promise.finally(() => covLease.release());
    assert.equal(covRes.isError, false, covRes.content[0]?.text);
    console.log("[test-rea-e2e] observe_web_execution OK");

    // 7. discover_webmcp_tools
    const wmcpRes = await client.callTool("discover_webmcp_tools", {
      cdp_endpoint: proxy.wsUrl, target_id: proxy.targetId, allowed_origins: [serverA.url]
    }).promise;
    assert.equal(wmcpRes.isError, false, wmcpRes.content[0]?.text);
    console.log("[test-rea-e2e] discover_webmcp_tools OK");

    // 7b. binary_session (complete) & export_web_scripts (to fresh non-existent child directory)
    const bsTool = info.tools.find((t) => t.name === "binary_session");
    const bsArgs = bsTool?.inputSchema?.properties && "detail" in bsTool.inputSchema.properties ? { detail: "complete" } : {};
    const bsRes = await client.callTool("binary_session", bsArgs).promise;
    assert.equal(bsRes.isError, false, bsRes.content[0]?.text);
    assert.ok(bsRes.content[0].text.includes("tool_availability"));
    if (bsArgs.detail === "complete") assert.ok(bsRes.content[0].text.includes("mutatesSession"), "binary_session complete must include effects");
    if (client.supportsResources && inspEvId && !inspJson.delivery) {
      const rr = await client.readResource(`rea://evidence/${encodeURIComponent(inspEvId)}`);
      assert.ok(rr.text.includes(inspEvId));
      console.log("[test-rea-e2e] resources/read OK");
    }
    const capPath = path.join(tmpDir, "capture.json");
    const scriptsOut = path.join(tmpDir, "exported-scripts-child");
    fs.writeFileSync(capPath, inspFullText, "utf8");
    const exScripts = await client.callTool("export_web_scripts", { capture_path: capPath, output_directory: scriptsOut }).promise;
    assert.equal(exScripts.isError, false, exScripts.content[0]?.text);
    assert.ok(fs.existsSync(scriptsOut), "export_web_scripts should create fresh child output directory");
    console.log("[test-rea-e2e] binary_session & export_web_scripts OK");

    // 7c. REA 7.x live workflows: compare_web_captures, inspect_artifact + compare_artifacts,
    // record_unknown + list_unknowns, populated ledger, guidance search/read, prompts/get,
    // export_environment_bundle (dry-run + real), and capture_browser_scenario (launch mode).
    const majorVer = Number.parseInt((info.serverVersion ?? "0").split(".")[0], 10) || 0;
    if (majorVer >= 7) {
      const inspRes2 = await client.callTool("inspect_web_page", {
        cdp_endpoint: proxy.wsUrl, target_id: proxy.targetId,
        allowed_origins: [serverA.url], include_script_sources: false, observation_ms: 400
      }).promise;
      assert.equal(inspRes2.isError, false, inspRes2.content[0]?.text);
      const j2 = JSON.parse(inspRes2.content[0].text);
      const inspEvId2 = j2.evidence?.evidence_id ?? j2.evidence_id ?? j2.delivery?.evidence_id ?? j2.summary?.evidence_id;
      assert.ok(inspEvId && inspEvId2, "Both inspect_web_page calls must return an evidence_id");
      const wcCmp = await client.callTool("compare_web_captures", {
        before: { inspection: { kind: "retained-evidence", evidence_id: inspEvId } },
        after: { inspection: { kind: "retained-evidence", evidence_id: inspEvId2 } }
      }).promise;
      assert.equal(wcCmp.isError, false, wcCmp.content[0]?.text);
      console.log("[test-rea-e2e] compare_web_captures OK");

      const d1 = path.join(tmpDir, "rel-v1");
      const d2 = path.join(tmpDir, "rel-v2");
      fs.mkdirSync(d1); fs.mkdirSync(d2);
      fs.writeFileSync(path.join(d1, "same.txt"), "same");
      fs.writeFileSync(path.join(d1, "old.txt"), "old");
      fs.writeFileSync(path.join(d1, "mod.txt"), "v1");
      fs.writeFileSync(path.join(d2, "same.txt"), "same");
      fs.writeFileSync(path.join(d2, "new.txt"), "new");
      fs.writeFileSync(path.join(d2, "mod.txt"), "v2");
      const ia1 = JSON.parse((await client.callTool("inspect_artifact", { path: d1, detail: "summary" }).promise).content[0].text);
      const ia2 = JSON.parse((await client.callTool("inspect_artifact", { path: d2, detail: "summary" }).promise).content[0].text);
      const aId1 = ia1.parameters?.parent_evidence_id ?? ia1.normalized_result?.parent_evidence_id ?? ia1.evidence_id;
      const aId2 = ia2.parameters?.parent_evidence_id ?? ia2.normalized_result?.parent_evidence_id ?? ia2.evidence_id;
      const aCmp = await client.callTool("compare_artifacts", {
        left: { kind: "retained-evidence", evidence_id: aId1 },
        right: { kind: "retained-evidence", evidence_id: aId2 }
      }).promise;
      assert.equal(aCmp.isError, false, aCmp.content[0]?.text);
      const aCmpNorm = JSON.parse(aCmp.content[0].text).normalized_result;
      const parsedDiff = parseReaDiff([aCmpNorm]);
      assert.equal(parsedDiff.status, "changed");
      assert.equal(parsedDiff.counts.added, 1);
      assert.equal(parsedDiff.counts.removed, 1);
      assert.deepEqual(parsedDiff.added, ["new.txt [content]"]);
      assert.deepEqual(parsedDiff.removed, ["old.txt [content]"]);
      assert.ok(parsedDiff.changed.some((c) => c.startsWith("mod.txt")));
      console.log("[test-rea-e2e] inspect_artifact + compare_artifacts OK");

      const recUnk = await client.callTool("record_unknown", {
        question: "Does /api/profile enforce rate limiting?", severity: "medium", domain: "auth",
        supporting_evidence_ids: [aId1]
      }).promise;
      assert.equal(recUnk.isError, false, recUnk.content[0]?.text);
      const listUnk = parseUnknownsList((await client.callTool("list_unknowns", { limit: 20 }).promise).content[0].text);
      assert.ok(listUnk.items.some((u) => u.question === "Does /api/profile enforce rate limiting?" && u.domain === "auth"));
      console.log("[test-rea-e2e] record_unknown + list_unknowns OK");

      const ledger = parseLedgerSummary((await client.callTool("get_evidence_bundle", { detail: "summary", limit: 50 }).promise).content[0].text);
      assert.ok(ledger.total >= 4 && ledger.records.some((r) => r.operation === "inspect_artifact" && r.subject === "rel-v2"));
      console.log(`[test-rea-e2e] populated get_evidence_bundle (${ledger.total} records) OK`);

      const sg = JSON.parse((await client.callTool("search_guidance", { query: "source map", limit: 2 }).promise).content[0].text);
      assert.ok(Array.isArray(sg.matches) && sg.matches.length >= 1);
      const rgs = JSON.parse((await client.callTool("read_guidance_section", { locator: sg.matches[0].locator }).promise).content[0].text);
      assert.ok(typeof rgs.content === "string" && rgs.content.length > 20);
      const promptRes = await client.getPrompt("investigate_feature", { feature: "profile fetch" });
      assert.ok(promptRes.text.includes("profile fetch"));
      console.log("[test-rea-e2e] search_guidance, read_guidance_section & prompts/get OK");

      const harPath = path.join(tmpDir, "e2e.har");
      fs.writeFileSync(harPath, JSON.stringify({
        log: {
          version: "1.2", creator: { name: "e2e", version: "1" },
          entries: [{
            startedDateTime: "2026-12-18T00:00:00.000Z", time: 5,
            request: { method: "GET", url: "https://api.example.test/items", httpVersion: "HTTP/1.1", headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
            response: { status: 200, statusText: "OK", httpVersion: "HTTP/1.1", headers: [{ name: "content-type", value: "application/json" }], cookies: [], content: { size: 10, mimeType: "application/json", text: '[{"id":1}]' }, redirectURL: "", headersSize: -1, bodySize: 10 },
            cache: {}, timings: { send: 1, wait: 3, receive: 1 }
          }]
        }
      }));
      const harCap = JSON.parse((await client.callTool("inspect_web_network_capture", { capture_path: harPath, format: "har", detail: "summary" }).promise).content[0].text);
      const harId = harCap.parameters?.parent_evidence_id ?? harCap.normalized_result?.parent_evidence_id ?? harCap.evidence_id;
      const envDir = path.join(tmpDir, "agent-env-out");
      const envDry = await client.callTool("export_environment_bundle", { source: { kind: "retained-evidence", evidence_id: harId }, output_directory: envDir, name: "e2e-demo", dry_run: true }).promise;
      assert.equal(envDry.isError, false, envDry.content[0]?.text);
      assert.equal(fs.existsSync(envDir), false, "dry_run must not write output_directory");
      const envReal = await client.callTool("export_environment_bundle", { source: { kind: "retained-evidence", evidence_id: harId }, output_directory: envDir, name: "e2e-demo", dry_run: false }).promise;
      assert.equal(envReal.isError, false, envReal.content[0]?.text);
      assert.ok(fs.existsSync(path.join(envDir, "README.md")), "export_environment_bundle should write README.md");
      console.log("[test-rea-e2e] export_environment_bundle (dry_run + real write) OK");

      const chromePath = [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "/usr/bin/chromium", "/usr/bin/google-chrome"
      ].find((p) => fs.existsSync(p));
      if (chromePath) {
        const hitsBefore = profileHits;
        const scenRes = await client.callTool("capture_browser_scenario", {
          browser: { mode: "launch", executable_path: chromePath },
          start_url: { url: serverA.url },
          capture: { at_end: ["url"] },
          actions: [
            { step_id: "click-go", action: "click", timeout_ms: 15000, locator: { kind: "css", selector: "#go" } },
            { step_id: "wait-out", action: "wait_for_timeout", duration_ms: 400 }
          ]
        }, 45_000).promise;
        assert.equal(scenRes.isError, false, scenRes.content[0]?.text);
        assert.ok(profileHits > hitsBefore, `capture_browser_scenario click should hit /api/profile (before=${hitsBefore}, after=${profileHits})`);
        console.log("[test-rea-e2e] capture_browser_scenario (launch mode) OK");
      } else {
        console.log("[test-rea-e2e] capture_browser_scenario SKIP (no Chrome/Edge executable found)");
      }
    }

    // 8. export_evidence_bundle (with redaction check)
    const bundlePath = path.join(tmpDir, "bundle.json");
    const expRes = await client.callTool("export_evidence_bundle", { path: bundlePath, overwrite: true }).promise;
    assert.equal(expRes.isError, false, expRes.content[0]?.text);
    const bundleRaw = fs.readFileSync(bundlePath, "utf8");
    assert.ok(bundleRaw.length > 100);
    assert.ok(!bundleRaw.includes(proxy.token), "Exported bundle must not contain CDP token");
    assert.ok(!bundleRaw.includes(SESSION_COOKIE), "Exported bundle must not contain HttpOnly session cookie");
    const bundleRedacted = redactReaSecrets(bundleRaw, proxy.token).text;
    assert.ok(!bundleRedacted.includes(FAKE_JWT), "Redacted bundle must not contain JWT");
    assert.ok(!bundleRedacted.includes("url_secret_123"), "Redacted bundle must not contain query token");
    JSON.parse(bundleRedacted);
    console.log("[test-rea-e2e] export_evidence_bundle OK");

    if (majorVer >= 7) {
      const resetRes1 = await client.callTool("reset_investigation", {}).promise;
      assert.equal(resetRes1.isError, false, resetRes1.content[0]?.text);
      const impOk = await client.callTool("import_evidence_bundle", { path: bundlePath }).promise;
      assert.equal(impOk.isError, false, impOk.content[0]?.text);
      const impJson = JSON.parse(impOk.content[0].text).result;
      assert.ok(impJson && typeof impJson.imported === "number" && impJson.imported > 0, `Expected imported > 0, got ${impOk.content[0].text}`);

      const tampered = JSON.parse(bundleRaw);
      assert.ok(Array.isArray(tampered.records) && tampered.records.length > 0, "Exported bundle must contain records");
      tampered.records[0].normalized_result = { tampered: true };
      const tamperedPath = path.join(tmpDir, "bundle-tampered.json");
      fs.writeFileSync(tamperedPath, JSON.stringify(tampered), "utf8");
      const resetRes2 = await client.callTool("reset_investigation", {}).promise;
      assert.equal(resetRes2.isError, false, resetRes2.content[0]?.text);
      const impBad = await client.callTool("import_evidence_bundle", { path: tamperedPath }).promise;
      assert.equal(impBad.isError, true, `Tampered bundle must be rejected, got: ${impBad.content[0]?.text}`);
      console.log(`[test-rea-e2e] reset + import_evidence_bundle (fresh imported=${impJson.imported}, tampered rejected) OK`);
    }

    // 9. Same-origin 302 HTTP redirect to cross-origin URL auto-detaches proxy and releases debugger
    await win.loadURL(`${serverA.url}/redirect-out`).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(proxy.isActive(), false, "Proxy must detach on cross-origin 302 redirect");
    assert.equal(revoked, "cross-origin-navigation");
    assert.equal(wc.debugger.isAttached(), false, "Electron debugger must be detached");
    console.log("[test-rea-e2e] cross-origin 302 redirect auto-detach OK");

    console.log("ALL_REA_E2E_PASSED");
  } finally {
    client.stop();
    proxy.stop();
    win.destroy();
    serverA.server.close();
    serverB.server.close();
  }
  app.exit(0);
}).catch((err) => {
  console.error("[test-rea-e2e] FAILED:", err);
  app.exit(1);
});
