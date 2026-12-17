// Real Electron UI visual & interaction verification for REA Inspector.
// Run from luminara-shell with: node scripts/verify-rea-ui.mjs [outDir]
import assert from "node:assert/strict";
import fs from "node:fs";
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
  const outDir = path.resolve(process.argv[2] || path.join(os.tmpdir(), "luminara-rea-ui-shots"));
  fs.mkdirSync(outDir, { recursive: true });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-rea-ui-"));
  try {
    const res = spawnSync(require("electron"), [__filename, temp, outDir], {
      cwd: rootDir, stdio: "inherit", timeout: 90_000
    });
    if (res.error) throw res.error;
    process.exit(res.status ?? 1);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

const { app, BrowserWindow } = require("electron");
const tmpDir = process.argv[2];
const outDir = process.argv[3];
app.setPath("userData", path.join(tmpDir, "profile"));

app.whenReady().then(async () => {
  buildSync({
    stdin: {
      loader: "tsx",
      resolveDir: rootDir,
      contents: `
        import React, { useState } from "react";
        import { createRoot } from "react-dom/client";
        import { ReaView } from "./src/renderer/components/ReaView";
        import "./src/renderer/styles/tokens.css";
        import "./src/renderer/styles/layout.css";
        import "./src/renderer/styles/views.css";
        import "./src/renderer/styles/rea.css";

        const TOOLS = [
          {
            name: "inspect_web_page",
            description: "Passive snapshot of the selected browser page, network metadata, and optional script sources.",
            annotations: { readOnlyHint: false },
            inputSchema: {
              type: "object",
              required: ["cdp_endpoint", "target_id"],
              properties: {
                cdp_endpoint: { type: "string" },
                target_id: { type: "string" },
                include_script_sources: { type: "boolean", default: true, description: "Include parsed script source text." },
                observation_ms: { type: "integer", default: 1500, minimum: 0, maximum: 60000 }
              }
            }
          },
          {
            name: "inspect_web_network_capture",
            description: "Inspect retained HAR, SAZ, mitmproxy, or qlog capture files offline.",
            annotations: { readOnlyHint: false },
            inputSchema: {
              type: "object",
              required: ["capture_path", "format"],
              $defs: {
                fmt: { type: "string", enum: ["har", "mitmproxy", "saz", "qlog"] }
              },
              properties: {
                capture_path: { type: "string" },
                format: { $ref: "#/$defs/fmt", description: "Capture format" }
              }
            }
          },
          {
            name: "inspect_analysis_view",
            description: "Page retained Evidence without repeating analysis.",
            annotations: { readOnlyHint: false },
            inputSchema: {
              type: "object",
              required: ["source", "view"],
              properties: {
                source: {
                  oneOf: [
                    { type: "object", required: ["kind", "evidence_id"], properties: { kind: { const: "retained-evidence", type: "string" }, evidence_id: { type: "string" } } },
                    { type: "object", required: ["kind", "note"], properties: { kind: { const: "inline", type: "string" }, note: { type: "string" } } }
                  ]
                },
                view: {
                  oneOf: [
                    { type: "object", required: ["kind"], properties: { kind: { const: "summary", type: "string" } } },
                    { type: "object", required: ["kind", "limit"], properties: { kind: { const: "page", type: "string" }, limit: { type: "integer" } } }
                  ]
                }
              }
            }
          },
          {
            name: "open_binary",
            description: "Open a local binary or archive in the selected reverse-engineering engine.",
            annotations: { readOnlyHint: false },
            inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } } }
          },
          {
            name: "start_frida_session",
            description: "Attach Frida to a running process.",
            annotations: { readOnlyHint: false, destructiveHint: true },
            inputSchema: { type: "object", required: ["target"], properties: { target: { type: "string" } } }
          }
        ];

        const SAMPLE_CAPTURE = JSON.stringify({
          evidence: {
            evidence_id: "ev_" + "b".repeat(64),
            normalized_result: {
              page: { title: "Acme Billing Portal", url: "https://billing.acme.example/invoices" },
              requests: [
                { method: "GET", status: 200, url: "https://billing.acme.example/api/invoices?token=REDACTED", resourceType: "fetch" },
                { method: "POST", status: 200, url: "https://billing.acme.example/api/session", resourceType: "fetch" }
              ],
              scripts: [
                { url: "https://billing.acme.example/assets/app.js", length: 42180, source: "export async function loadInvoices() { return fetch('/api/invoices'); }" }
              ]
            },
            limitations: ["Auth headers and cookies were stripped by passive proxy."]
          },
          unknowns: ["Server-side invoice tax calculation runs off-client."]
        });

        let currentState = {
          spaceId: "work",
          server: {
            installed: true, connected: true, connecting: false, installing: false,
            spaceId: "work", entryPath: "C:\\\\rea\\\\scripts\\\\rea.mjs", source: "managed",
            overridePath: "", version: "6.5.0", serverName: "rea",
            nodeVersion: "24.23.0", nodeSource: "electron-bundled", nodeSupported: true, sqliteSupported: true,
            toolCount: 207, catalogCached: false, activeBinaryOpen: false, installHint: "npm install -g rea-agents@6.5.0"
          },
          config: {
            entryPath: "", providerEnv: { REA_GHIDRA_DIR: "C:\\\\Tools\\\\ghidra" },
            ephemeral: false, retentionDays: 7, redactOutputs: true, noticeAcceptedAt: null
          },
          grant: {
            tabId: "t1", spaceId: "work", targetId: "tg_1234",
            title: "Acme Billing Portal", url: "https://billing.acme.example/invoices",
            origin: "https://billing.acme.example", allowProbes: false,
            startedAt: Date.now() - 45000, expiresAt: Date.now() + 855000
          },
          tools: TOOLS,
          availability: {
            inspect_web_page: { available: true, effects: ["mutatesSession"] },
            inspect_web_network_capture: { available: true, effects: ["mutatesSession"] },
            inspect_analysis_view: { available: true, effects: ["mutatesSession"] },
            open_binary: { available: true, effects: ["launchesProcess", "mutatesSession"] },
            start_frida_session: { available: false, reason: "provider_missing", remediation: "Install Frida locally to attach to processes.", effects: ["executesForeignCode", "mutatesTarget"] }
          },
          availabilityLoaded: true,
          runs: [{
            id: "r1", spaceId: "work", toolName: "inspect_web_page", tabTitle: "Acme Billing Portal",
            status: "ok", startedAt: Date.now() - 12000, finishedAt: Date.now() - 10200, durationMs: 1800,
            untrusted: true, redactionCount: 2,
            summary: { evidenceId: "ev_" + "b".repeat(64), limitationCount: 1, unknownCount: 1, headline: "Captured 2 requests and 1 script." },
            content: [{ type: "text", text: SAMPLE_CAPTURE }],
            argsPreview: JSON.stringify({ cdp_endpoint: "<attached:https://billing.acme.example>", include_script_sources: true }, null, 2)
          }],
          auditCount: 3
        };

        const listeners = new Set();
        const emit = () => listeners.forEach((cb) => cb({ ...currentState }));
        window.luminaraShell = {
          rea: {
            state: async () => ({ ...currentState }),
            connect: async () => ({ ...currentState }),
            disconnect: async () => { currentState = { ...currentState, server: { ...currentState.server, connected: false } }; emit(); return currentState; },
            updateConfig: async (_s, patch) => { currentState = { ...currentState, config: { ...currentState.config, ...patch } }; emit(); return currentState; },
            installRuntime: async () => ({ ok: true }),
            uninstallRuntime: async () => ({ ok: true }),
            attach: async () => ({ ...currentState }),
            detach: async () => { currentState = { ...currentState, grant: null }; emit(); return currentState; },
            call: async (_s, toolName) => ({ id: "r2", spaceId: "work", toolName, status: "ok", startedAt: Date.now(), untrusted: true, content: [{ type: "text", text: '{"ok":true}' }], argsPreview: "{}" }),
            cancel: async () => undefined,
            clearHistory: async () => { currentState = { ...currentState, runs: [] }; emit(); return currentState; },
            deleteRun: async (_s, id) => { currentState = { ...currentState, runs: currentState.runs.filter((r) => r.id !== id) }; emit(); return currentState; },
            listAudit: async () => [
              { id: "a1", timestamp: Date.now() - 60000, spaceId: "work", action: "attach", target: "https://billing.acme.example", status: "ok" },
              { id: "a2", timestamp: Date.now() - 12000, spaceId: "work", action: "call", toolName: "inspect_web_page", target: "https://billing.acme.example", approval: "not-required", status: "ok" }
            ],
            clearAudit: async () => { currentState = { ...currentState, auditCount: 0 }; emit(); },
            pickPath: async () => null,
            exportBundle: async () => ({ ok: true, path: "C:\\\\tmp\\\\bundle.json" }),
            exportScriptsFromRun: async () => ({ ok: true, path: "C:\\\\tmp\\\\scripts" })
          },
          onReaState: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
          onReaOpen: () => () => undefined
        };

        function Harness() {
          const [mode, setMode] = useState("expanded");
          window.__setMode = setMode;
          const space = { id: "work", name: "Work", accent: "#117A5E", partition: "persist:work", description: "" };
          const tabs = [
            { id: "t1", spaceId: "work", url: "https://billing.acme.example/invoices", title: "Acme Billing Portal", faviconUrl: "", loading: false, canGoBack: false, canGoForward: false, hibernated: false, botId: null, botName: null, botColor: null, blockedCount: 0, webMcpTools: [], lastActiveAt: Date.now() },
            { id: "t2", spaceId: "work", url: "https://admin.acme.example/users", title: "Admin Console", faviconUrl: "", loading: false, canGoBack: false, canGoForward: false, hibernated: false, botId: null, botName: null, botColor: null, blockedCount: 0, webMcpTools: [], lastActiveAt: Date.now() - 5000 }
          ];
          if (mode === "docked") {
            return (
              <div className="shell-root">
                <main className="center-column" style={{ padding: 28, background: "var(--bg-surface)", borderRight: "1px solid var(--hairline)" }}>
                  <span className="kicker">Live Chromium Tab (Simulated)</span>
                  <h1 className="display-title" style={{ marginTop: 8 }}>Acme Billing Portal</h1>
                  <p style={{ marginTop: 10, color: "var(--ink-secondary)" }}>Signed in as alice@acme.example · Interact here while REA observes in the docked pane.</p>
                </main>
                <aside className="rea-dock-pane">
                  <ReaView space={space} tabs={tabs} preferredTabId="t1" docked onToggleDock={() => setMode("expanded")} onCloseDock={() => setMode("expanded")} onActivateTab={() => undefined} onSendToTeam={() => undefined} onToast={() => undefined} />
                </aside>
              </div>
            );
          }
          return (
            <div className="shell-root">
              <main className="center-column">
                <ReaView space={space} tabs={tabs} preferredTabId="t1" onToggleDock={() => setMode("docked")} onActivateTab={() => undefined} onSendToTeam={() => undefined} onToast={() => undefined} />
              </main>
            </div>
          );
        }
        createRoot(document.getElementById("root")).render(<Harness />);
      `
    },
    bundle: true, outfile: path.join(tmpDir, "ui.js"), loader: { ".png": "file", ".webp": "file" }
  });

  const html = path.join(tmpDir, "index.html");
  fs.writeFileSync(html, '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="ui.css"><body><div id="root"></div><script src="ui.js"></script>');
  const win = new BrowserWindow({ show: false, width: 1280, height: 820, useContentSize: true, webPreferences: { backgroundThrottling: false } });
  const errors = [];
  win.webContents.on("console-message", (ev) => { if (ev.level === "error") errors.push(ev.message); });
  await win.loadFile(html);
  const run = (code) => win.webContents.executeJavaScript(code);
  const settle = () => run("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120))))");
  const snap = async (name) => {
    await settle();
    fs.writeFileSync(path.join(outDir, name), (await win.webContents.capturePage()).toPNG());
    console.log(`[verify-rea-ui] saved ${name}`);
  };

  await settle();
  // Verify first-run banner present and realistic readOnlyHint=false passive tool shows Read-only badge (not Approval required)
  const hasNotice = await run("document.body.innerText.includes('Authorized inspection only')");
  assert.equal(hasNotice, true, "First-run authorized-inspection notice must be visible");
  assert.equal(await run("document.querySelector('.rea-form').innerText.includes('Read-only')"), true, "Passive mutatesSession tool must show Read-only badge");
  await snap("rea-01-light-expanded.png");

  // Dismiss notice, click Network tab, open Policy drawer
  await run(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'I understand').click()`);
  await settle();
  await run(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Network (2)')).click()`);
  await settle();
  assert.equal(await run("document.body.innerText.includes('token=REDACTED')"), true, "Network tab should show redacted URL");
  await run(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Scripts (1)')).click()`);
  await settle();
  assert.equal(await run("document.body.innerText.includes('app.js')"), true, "Scripts tab should list app.js");
  // Test $ref enum select on inspect_web_network_capture
  await run(`Array.from(document.querySelectorAll('[role=option]')).find(b => b.textContent.includes('inspect_web_network_capture')).click()`);
  await settle();
  assert.equal(await run("Boolean(document.querySelector('select option[value=saz]'))"), true, "$ref enum should render <select> with saz");
  // Verify open_binary shows Approval required badge
  await run(`Array.from(document.querySelectorAll('[role=option]')).find(b => b.textContent.includes('open_binary')).click()`);
  await settle();
  assert.equal(await run("document.querySelector('.rea-form').innerText.includes('Approval required')"), true, "open_binary must show Approval required");
  // Test oneOf discriminated union selector on inspect_analysis_view (explicit placeholder when unset)
  await run(`Array.from(document.querySelectorAll('[role=option]')).find(b => b.textContent.includes('inspect_analysis_view')).click()`);
  await settle();
  assert.equal(await run("Boolean(document.querySelector('fieldset select option[value=retained-evidence]'))"), true, "oneOf should render kind selector");
  assert.equal(await run("document.querySelector('fieldset select').value"), "", "Required union without default should start unselected");
  // Open Policy drawer
  await run(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Policy').click()`);
  await settle();
  assert.equal(await run("document.body.innerText.includes('SQLite ready')"), true, "Policy drawer should show SQLite readiness");
  await run(`Array.from(document.querySelectorAll('summary')).find(s => s.textContent.includes('Local Space audit log')).click()`);
  await settle();
  await snap("rea-02-light-policy-and-forms.png");

  // Close Policy drawer, switch back to Network tab, scroll to form + results
  await run(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Policy').click()`);
  await settle();
  await run(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Network (2)')).click()`);
  await settle();
  await run(`document.querySelector('.rea-workbench').scrollIntoView()`);
  await settle();
  await snap("rea-05-light-results.png");

  // Verify tab dropdown stays on user-selected tab (does not snap back to preferredTabId)
  await run(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Detach').click()`);
  await settle();
  await run(`const s = document.querySelector('.rea-tab-select-wrap select'); const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; setter.call(s, 't2'); s.dispatchEvent(new Event('change', { bubbles: true }));`);
  await settle();
  assert.equal(await run("document.querySelector('.rea-tab-select-wrap select').value"), "t2", "Tab dropdown must stay on selected tab t2");

  // Dark docked side-by-side layout
  await run("document.documentElement.setAttribute('data-theme', 'dark'); window.__setMode('docked');");
  await settle();
  const overflowDocked = await run("document.documentElement.scrollWidth > document.documentElement.clientWidth");
  assert.equal(overflowDocked, false, "Docked layout must have zero horizontal overflow");
  await snap("rea-03-dark-docked.png");

  // Dark expanded at 320px narrow width with Policy open (WCAG reflow)
  win.setMinimumSize(320, 480);
  win.setContentSize(320, 820);
  await run("window.__setMode('expanded');");
  await settle();
  await run(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Policy').click()`);
  await settle();
  const overflowNarrow = await run("document.querySelector('.stage-scroll').scrollWidth > document.querySelector('.stage-scroll').clientWidth + 2");
  assert.equal(overflowNarrow, false, "320px narrow layout with Policy open must have zero horizontal overflow");
  await snap("rea-04-dark-narrow.png");

  assert.deepEqual(errors, [], `Console errors found: ${errors.join("; ")}`);
  console.log("ALL_REA_UI_CHECKS_PASSED");
  app.exit(0);
}).catch((err) => {
  console.error("[verify-rea-ui] FAILED:", err);
  app.exit(1);
});
