// Real Electron UI visual & interaction verification for REA Inspector.
// Run from luminara-shell with:
//   node scripts/verify-rea-ui.mjs [outDir]
//   node scripts/verify-rea-ui.mjs [outDir] --live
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
  const rawArgs = process.argv.slice(2);
  const liveFlag = rawArgs.includes("--live");
  const posArg = rawArgs.find((a) => !a.startsWith("--"));
  const outDir = path.resolve(posArg || path.join(os.tmpdir(), "luminara-rea-ui-shots"));
  fs.mkdirSync(outDir, { recursive: true });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "luminara-rea-ui-"));
  try {
    const childArgs = [__filename, temp, outDir, ...(liveFlag ? ["--live"] : [])];
    const res = spawnSync(require("electron"), childArgs, {
      cwd: rootDir, stdio: "inherit", timeout: 120_000
    });
    if (res.error) throw res.error;
    process.exit(res.status ?? 1);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

const { app, BrowserWindow, ipcMain } = require("electron");
const tmpDir = process.argv[2];
const outDir = process.argv[3];
const liveMode = process.argv.includes("--live");
app.setPath("userData", path.join(tmpDir, "profile"));

function buildUiBundle() {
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
              $defs: { fmt: { type: "string", enum: ["har", "mitmproxy", "saz", "qlog"] } },
              properties: { capture_path: { type: "string" }, format: { $ref: "#/$defs/fmt", description: "Capture format" } }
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
                  anyOf: [
                    { type: "object", required: ["kind", "evidence_id"], properties: { kind: { enum: ["retained-evidence"], type: "string" }, evidence_id: { type: "string" } } },
                    { type: "object", required: ["kind", "note"], properties: { kind: { enum: ["inline"], type: "string" }, note: { type: "string" } } }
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
          { name: "inspect_artifact", description: "Inspect a local archive or directory.", inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } } } },
          { name: "compare_artifacts", description: "Compare two retained artifact inspections.", inputSchema: { type: "object", properties: {} } },
          { name: "search_guidance", description: "Search offline REA guides.", inputSchema: { type: "object", properties: {} } },
          { name: "read_guidance_section", description: "Read an offline REA guide section.", inputSchema: { type: "object", properties: {} } },
          { name: "get_evidence_bundle", description: "List retained session evidence.", inputSchema: { type: "object", properties: {} } },
          { name: "list_unknowns", description: "List residual unknowns.", inputSchema: { type: "object", properties: {} } },
          { name: "record_unknown", description: "Record a residual unknown.", inputSchema: { type: "object", properties: {} } },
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

        const EV_WEB = "ev_" + "b".repeat(64);
        const EV_ART = "ev_" + "c".repeat(64);
        const EV_DIFF = "ev_" + "d".repeat(64);

        const SAMPLE_CAPTURE = JSON.stringify({
          evidence: {
            evidence_id: EV_WEB,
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

        const SAMPLE_DIFF = JSON.stringify({
          evidence_id: EV_DIFF,
          operation: "compare_artifacts",
          normalized_result: {
            status: "changed",
            summary: { unchanged: 1, added: 1, removed: 1, changed: 1, unknown: 0, contradiction: 1 },
            changes: [
              { classification: "added", logical_path: "new.txt" },
              { classification: "removed", logical_path: "old.txt" },
              { classification: "changed", logical_path: "mod.txt", dimensions: ["content"] }
            ]
          }
        });

        const SAMPLE_LEDGER = JSON.stringify({
          result: {
            kind: "evidence-bundle-summary",
            total_retained_records: 3,
            matching_records: 3,
            direct_links: 2,
            unknown_revisions: 1,
            records: [
              { evidence_id: EV_ART, operation: "inspect_artifact", confidence: "high", limitation_count: 1, subject: { name: "rel-v2", identity: { kind: "directory" } } },
              { evidence_id: EV_WEB, operation: "inspect_web_page", confidence: "high", limitation_count: 0, subject: { name: "Acme Billing Portal", identity: { kind: "web-page" } } }
            ],
            page: { offset: 0, limit: 100, next_offset: null }
          }
        });

        const SAMPLE_UNKNOWNS = JSON.stringify({
          result: {
            items: [
              {
                unknown_id: "unk_1", revision: 2, status: "contradicted", severity: "medium", domain: "artifact-comparison",
                question: "Why did mod.txt change between rel-v1 and rel-v2?",
                recommended_probes: [{ operation: "inspect_artifact", rationale: "Inspect rel-v2 contents" }]
              },
              {
                unknown_id: "unk_2", revision: 1, status: "open", severity: "high", domain: "auth",
                question: "Does /api/invoices enforce rate limiting?",
                recommended_probes: []
              }
            ],
            total: 2, offset: 0, next_offset: null
          }
        });

        const SAMPLE_GUIDE_SEARCH = JSON.stringify({
          matches: [{ heading: "Source Map Recovery", guide: "web-bundles", locator: "web-bundles#source-map-recovery" }]
        });

        const SAMPLE_GUIDE_READ = JSON.stringify({
          status: "section",
          locator: "web-bundles#source-map-recovery",
          content: "## Source Map Recovery\\nVerify mapping URLs before extracting retained bundle sources."
        });

        if (!window.luminaraShell) {
          let seq = 10;
          let currentState = {
            spaceId: "work",
            server: {
              installed: true, connected: true, connecting: false, installing: false,
              spaceId: "work", entryPath: "C:\\\\rea\\\\scripts\\\\rea.mjs", source: "managed",
              overridePath: "", version: "7.2.0", serverName: "rea", protocolVersion: "2025-03-26",
              catalogDigest: "a".repeat(64),
              nodeVersion: "24.23.0", nodeSource: "electron-bundled", nodeSupported: true, sqliteSupported: true,
              toolCount: 288, catalogCached: false, supportsPrompts: true, supportsResources: true,
              effectsComplete: true, activeBinaryOpen: false, binding: null,
              providers: [
                { id: "ghidra", selected: false, status: "unavailable", code: "not_configured", reason: "Set GHIDRA_INSTALL_DIR." },
                { id: "ida", selected: false, status: "unavailable", code: "not_configured", reason: "Set REA_IDA_MCP_CONFIG." }
              ],
              installHint: "npm install -g rea-agents@7.2.0"
            },
            config: {
              entryPath: "", providerEnv: { GHIDRA_INSTALL_DIR: "C:\\\\Tools\\\\ghidra" },
              ephemeral: false, retentionDays: 7, redactOutputs: true, noticeAcceptedAt: null
            },
            grant: {
              tabId: "t1", spaceId: "work", targetId: "tg_1234",
              title: "Acme Billing Portal", url: "https://billing.acme.example/invoices",
              origin: "https://billing.acme.example", allowProbes: false,
              startedAt: Date.now() - 45000, expiresAt: Date.now() + 855000
            },
            tools: TOOLS,
            prompts: [
              { name: "investigate_feature", title: "Investigate a feature", description: "Trace a feature from discovery into evidence.", arguments: [{ name: "feature", required: true, description: "Feature name" }] }
            ],
            availability: {
              inspect_web_page: { available: true, effects: ["mutatesSession"] },
              inspect_web_network_capture: { available: true, effects: ["mutatesSession"] },
              inspect_analysis_view: { available: true, effects: ["mutatesSession"] },
              open_binary: { available: true, effects: ["launchesProcess", "mutatesSession"] },
              start_frida_session: { available: false, reason: "provider_missing", remediation: "Install Frida locally to attach to processes.", effects: ["executesForeignCode", "mutatesTarget"] }
            },
            availabilityLoaded: true,
            runs: [
              {
                id: "r1", spaceId: "work", toolName: "inspect_web_page", tabTitle: "Acme Billing Portal",
                status: "ok", startedAt: Date.now() - 12000, finishedAt: Date.now() - 10200, durationMs: 1800,
                untrusted: true, redactionCount: 2,
                summary: { evidenceId: EV_WEB, limitationCount: 1, unknownCount: 1, headline: "Captured 2 requests and 1 script." },
                content: [{ type: "text", text: SAMPLE_CAPTURE }],
                argsPreview: JSON.stringify({ cdp_endpoint: "<attached:https://billing.acme.example>", include_script_sources: true }, null, 2)
              },
              {
                id: "r_diff", spaceId: "work", toolName: "compare_artifacts", tabTitle: "rel-v1 vs rel-v2",
                status: "ok", startedAt: Date.now() - 30000, finishedAt: Date.now() - 29400, durationMs: 600,
                untrusted: true, redactionCount: 0,
                summary: { evidenceId: EV_DIFF, limitationCount: 0, unknownCount: 0, headline: "Compared rel-v1 against rel-v2." },
                content: [{ type: "text", text: SAMPLE_DIFF }],
                argsPreview: "{}"
              }
            ],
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
              call: async (_s, toolName) => {
                const payload = toolName === "get_evidence_bundle" ? SAMPLE_LEDGER
                  : toolName === "list_unknowns" ? SAMPLE_UNKNOWNS
                  : toolName === "search_guidance" ? SAMPLE_GUIDE_SEARCH
                  : toolName === "read_guidance_section" ? SAMPLE_GUIDE_READ
                  : '{"ok":true}';
                const run = { id: "r" + (++seq), spaceId: "work", toolName, status: "ok", startedAt: Date.now(), finishedAt: Date.now(), durationMs: 12, untrusted: true, content: [{ type: "text", text: payload }], argsPreview: "{}" };
                currentState = { ...currentState, runs: [run, ...currentState.runs] };
                emit();
                return run;
              },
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
              importBundle: async () => ({ ok: true, path: "C:\\\\tmp\\\\bundle.json", message: "Imported 3 records, 1 unknowns (3 total)." }),
              exportScriptsFromRun: async () => ({ ok: true, path: "C:\\\\tmp\\\\scripts" }),
              readResource: async (_s, uri) => uri.includes("c".repeat(16))
                ? { ok: true, text: JSON.stringify({ evidence_id: EV_ART, marker: "LEDGER_FULL_RECORD_MARKER_720", operation: "inspect_artifact", subject: { name: "rel-v2" } }, null, 2), redactionCount: 1 }
                : { ok: true, text: SAMPLE_CAPTURE },
              getPrompt: async (_s, name, args) => ({ ok: true, description: "Guided plan", text: "Workflow " + name + " for " + (args.feature || "target") }),
              refreshProviders: async () => ({ ...currentState }),
              compareRuns: async () => currentState.runs.find((r) => r.id === "r_diff")
            },
            onReaState: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
            onReaOpen: () => () => undefined
          };
        }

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
}

async function waitFor(run, expr, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await run(expr)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function runMockChecks(html) {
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
  assert.equal(await run("document.body.innerText.includes('Authorized inspection only')"), true, "First-run notice must be visible");
  assert.equal(await run("document.querySelector('.rea-form').innerText.includes('Read-only')"), true, "Passive mutatesSession tool must show Read-only badge");
  await snap("rea-01-light-expanded.png");

  // Dismiss notice, check Network & Scripts tabs, then return to Summary
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'I understand').click()");
  await settle();
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Network (2)')).click()");
  await settle();
  assert.equal(await run("document.body.innerText.includes('token=REDACTED')"), true, "Network tab should show redacted URL");
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Scripts (1)')).click()");
  await settle();
  assert.equal(await run("document.body.innerText.includes('app.js')"), true, "Scripts tab should list app.js");
  await run("Array.from(document.querySelectorAll('.rea-results button')).find(b => b.textContent.trim() === 'Summary').click()");
  await settle();

  // Schema form checks: $ref enum, open_binary approval badge, oneOf union
  await run("Array.from(document.querySelectorAll('[role=option]')).find(b => b.textContent.includes('inspect_web_network_capture')).click()");
  await settle();
  assert.equal(await run("Boolean(document.querySelector('select option[value=saz]'))"), true, "$ref enum should render <select> with saz");
  await run("Array.from(document.querySelectorAll('[role=option]')).find(b => b.textContent.includes('open_binary')).click()");
  await settle();
  assert.equal(await run("document.querySelector('.rea-form').innerText.includes('Approval required')"), true, "open_binary must show Approval required");
  await run("Array.from(document.querySelectorAll('[role=option]')).find(b => b.textContent.includes('inspect_analysis_view')).click()");
  await settle();
  assert.equal(await run("Boolean(document.querySelector('fieldset select option[value=retained-evidence]'))"), true, "oneOf should render kind selector");
  assert.equal(await run("document.querySelector('fieldset select').value"), "", "Required union without default should start unselected");

  // Studio Drawer: Workflows (prompt + guidance search/read)
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Workflows').click()");
  await settle();
  assert.equal(await run("document.body.innerText.toLowerCase().includes('guided mcp prompts')"), true, "Workflows drawer should show MCP prompts");
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Render workflow').click()");
  await settle();
  assert.equal(await run("document.body.innerText.includes('Workflow investigate_feature')"), true, "Rendered prompt should appear");
  await run("{ const i = document.querySelector('[aria-label=\"Search REA guidance\"]'); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(i, 'source map'); i.dispatchEvent(new Event('input', { bubbles: true })); }");
  await settle();
  await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).find(b => b.textContent.trim() === 'Search').click()");
  await settle();
  await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).find(b => b.textContent.includes('Source Map Recovery')).click()");
  await settle();
  assert.equal(await run("document.querySelector('[aria-label=\"REA investigation studio\"]').innerText.includes('Verify mapping URLs')"), true, "Guidance section text should render");
  await snap("rea-06-light-workflows.png");

  // Studio Drawer: Ledger + inline Load full non-clobber check
  await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] [role=tab]')).find(b => b.textContent.includes('Evidence Ledger')).click()");
  await settle();
  await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).find(b => b.textContent.includes('Load session ledger')).click()");
  await settle();
  const ledgerText = await run("document.querySelector('[aria-label=\"REA investigation studio\"]').innerText");
  assert.ok(ledgerText.includes("3 records") && ledgerText.includes("1 unknown rev") && ledgerText.includes("rel-v2") && ledgerText.includes("high (1 lim)"), "Ledger summary fields must render");
  await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).find(b => b.textContent.trim() === 'Load full').click()");
  await settle();
  const loadedBox = await run("document.querySelector('[aria-label=\"Loaded ledger record\"]')?.innerText || ''");
  assert.ok(loadedBox.includes("LEDGER_FULL_RECORD_MARKER_720") && loadedBox.includes("1 redacted"), "Loaded ledger record must render inline");
  const resultsText = await run("document.querySelector('.rea-results').innerText");
  assert.ok(resultsText.includes("Acme Billing Portal") && !resultsText.includes("LEDGER_FULL_RECORD_MARKER_720"), "Ledger refresh and Load full must not clobber ReaResultPane");
  await snap("rea-07-light-ledger-inline.png");

  // Studio Drawer: Unknowns (domain, revision, recommended_probes button)
  await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] [role=tab]')).find(b => b.textContent.includes('Unknowns')).click()");
  await settle();
  await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).find(b => b.textContent.includes('Refresh unknowns')).click()");
  await settle();
  const unkText = await run("document.querySelector('[aria-label=\"REA investigation studio\"]').innerText");
  assert.ok(unkText.includes("contradicted r2") && unkText.includes("artifact-comparison") && unkText.includes("auth") && unkText.includes("2 total"), "Unknowns fields must render");
  assert.equal(await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).some(b => b.textContent.trim() === 'inspect_artifact')"), true, "Recommended probe button must render");
  await snap("rea-08-light-unknowns.png");

  await run("document.querySelector('[aria-label=\"Close studio panel\"]').click()");
  await settle();

  // Policy drawer
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Policy').click()");
  await settle();
  assert.equal(await run("document.body.innerText.includes('SQLite ready')"), true, "Policy drawer should show SQLite readiness");
  assert.equal(await run("document.body.innerText.toLowerCase().includes('deep analysis providers')"), true, "Policy drawer should show provider readiness");
  await run("Array.from(document.querySelectorAll('summary')).find(s => s.textContent.includes('Local Space audit log')).click()");
  await settle();
  await snap("rea-02-light-policy-and-forms.png");

  // Close Policy, inspect compare_artifacts Diff tab
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Policy').click()");
  await settle();
  await run("Array.from(document.querySelectorAll('.rea-run-chip-btn')).find(b => b.textContent.includes('compare_artifacts')).click()");
  await settle();
  await run("Array.from(document.querySelectorAll('.rea-results [role=tab]')).find(b => b.textContent.includes('Diff (3)')).click()");
  await settle();
  const diffText = await run("document.querySelector('.rea-results').innerText");
  for (const needle of ["1 unchanged", "1 added", "1 removed", "1 changed", "1 contradiction", "Added (1)", "new.txt", "Removed (1)", "old.txt", "Changed (1)", "mod.txt [content]"]) {
    assert.ok(diffText.includes(needle), `Diff tab missing: ${needle}`);
  }
  await run("document.querySelector('.rea-results').scrollIntoView()");
  await settle();
  await snap("rea-09-light-diff.png");

  // Verify get_evidence_bundle run chip does not misclassify records[] as Network
  await run("Array.from(document.querySelectorAll('.rea-run-chip-btn')).find(b => b.textContent.includes('get_evidence_bundle')).click()");
  await settle();
  assert.equal(await run("Array.from(document.querySelectorAll('.rea-results [role=tab]')).some(b => b.textContent.includes('Network ('))"), false, "get_evidence_bundle must not show Network tab");

  // Switch back to inspect_web_page Network tab
  await run("Array.from(document.querySelectorAll('.rea-run-chip-btn')).find(b => b.textContent.includes('inspect_web_page')).click()");
  await settle();
  await run("Array.from(document.querySelectorAll('.rea-results button')).find(b => b.textContent.includes('Network (2)')).click()");
  await settle();
  await run("document.querySelector('.rea-workbench').scrollIntoView()");
  await settle();
  await snap("rea-05-light-results.png");

  // Verify tab dropdown stays on user-selected tab
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Detach').click()");
  await settle();
  await run("{ const sel = document.querySelector('.rea-tab-select-wrap select'); const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; setter.call(sel, 't2'); sel.dispatchEvent(new Event('change', { bubbles: true })); }");
  await settle();
  assert.equal(await run("document.querySelector('.rea-tab-select-wrap select').value"), "t2", "Tab dropdown must stay on selected tab t2");

  // Dark docked side-by-side layout
  await run("document.documentElement.setAttribute('data-theme', 'dark'); window.__setMode('docked');");
  await settle();
  assert.equal(await run("document.documentElement.scrollWidth > document.documentElement.clientWidth"), false, "Docked layout must have zero horizontal overflow");
  await snap("rea-03-dark-docked.png");

  // Dark expanded at 320px narrow width with Policy open
  win.setMinimumSize(320, 480);
  win.setContentSize(320, 820);
  await run("window.__setMode('expanded');");
  await settle();
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Policy').click()");
  await settle();
  const overflowNarrow = await run("document.querySelector('.stage-scroll').scrollWidth > document.querySelector('.stage-scroll').clientWidth + 2");
  assert.equal(overflowNarrow, false, "320px narrow layout with Policy open must have zero horizontal overflow");
  await snap("rea-04-dark-narrow.png");

  // Also check 320px reflow with Ledger studio drawer open
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Policy').click()");
  await settle();
  await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Ledger').click()");
  await settle();
  assert.equal(await run("document.querySelector('.stage-scroll').scrollWidth > document.querySelector('.stage-scroll').clientWidth + 2"), false, "320px narrow layout with Ledger open must have zero horizontal overflow");

  assert.deepEqual(errors, [], `Console errors found: ${errors.join("; ")}`);
  win.destroy();
  console.log("ALL_REA_UI_CHECKS_PASSED");
}

async function runLiveChecks(html) {
  for (const mod of ["rea-client", "rea-discovery", "rea-governance", "rea-redact"]) {
    buildSync({
      entryPoints: [path.join(rootDir, "src/main", `${mod}.ts`)],
      outfile: path.join(tmpDir, `${mod}.cjs`),
      bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron"]
    });
  }
  const { ReaMcpClient } = require(path.join(tmpDir, "rea-client.cjs"));
  const { discoverReaBinary, resolveNodeRuntime } = require(path.join(tmpDir, "rea-discovery.cjs"));
  const { parseBinarySessionAvailability } = require(path.join(tmpDir, "rea-governance.cjs"));
  const { redactReaSecrets } = require(path.join(tmpDir, "rea-redact.cjs"));

  const disc = discoverReaBinary({ appPath: rootDir, userDataPath: app.getPath("userData") });
  assert.equal(disc.installed && Boolean(disc.entryPath), true, "Live UI check requires installed rea-agents runtime");
  const node = resolveNodeRuntime(process.platform, { reaVersion: disc.version ?? undefined });
  assert.equal(node.supported, true, node.error);

  const client = new ReaMcpClient({ entryPath: disc.entryPath, nodeCommand: { command: node.command, env: node.env } });
  let win = null;
  try {
    const info = await client.start();
    const bsTool = info.tools.find((t) => t.name === "binary_session");
    const bsArgs = bsTool?.inputSchema?.properties && "detail" in bsTool.inputSchema.properties ? { detail: "complete" } : {};
    const bsRes = await client.callTool("binary_session", bsArgs).promise;
    const parsedBs = parseBinarySessionAvailability(bsRes.content[0]?.text ?? "{}");

    const sampleDir = path.join(tmpDir, "live-sample");
    fs.mkdirSync(sampleDir, { recursive: true });
    fs.writeFileSync(path.join(sampleDir, "index.js"), "export const liveUiMarker = 42;\n");
    const seedRes = await client.callTool("inspect_artifact", { path: sampleDir, detail: "summary" }).promise;
    assert.equal(seedRes.isError, false, seedRes.content[0]?.text);
    const seedText = seedRes.content[0]?.text ?? "{}";
    const seedJson = JSON.parse(seedText);
    const seedEvId = seedJson.parameters?.parent_evidence_id ?? seedJson.normalized_result?.parent_evidence_id ?? seedJson.evidence_id;
    assert.ok(seedEvId, "Expected evidence_id from inspect_artifact");
    const unkSeed = await client.callTool("record_unknown", {
      question: "Live UI test unknown?", severity: "low", domain: "smoke", supporting_evidence_ids: [seedEvId]
    }).promise;
    assert.equal(unkSeed.isError, false, unkSeed.content[0]?.text);

    let seq = 1;
    let state = {
      spaceId: "work",
      server: {
        installed: true, connected: true, connecting: false, installing: false,
        spaceId: "work", entryPath: disc.entryPath, source: disc.source, overridePath: "",
        version: info.serverVersion ?? disc.version ?? "", serverName: info.serverName ?? "rea",
        protocolVersion: info.protocolVersion ?? "2025-03-26", catalogDigest: parsedBs.catalogDigest,
        nodeVersion: node.version, nodeSource: node.source, nodeSupported: true, sqliteSupported: true,
        toolCount: info.tools.length, catalogCached: false,
        supportsPrompts: client.supportsPrompts, supportsResources: client.supportsResources,
        effectsComplete: parsedBs.effectsComplete, activeBinaryOpen: parsedBs.activeBinaryOpen,
        binding: parsedBs.binding, providers: parsedBs.providers, installHint: "npm run install:rea"
      },
      config: { entryPath: "", providerEnv: {}, ephemeral: false, retentionDays: 7, redactOutputs: true, noticeAcceptedAt: null },
      grant: null,
      tools: info.tools,
      prompts: info.prompts ?? [],
      availability: parsedBs.availability,
      availabilityLoaded: true,
      runs: [{
        id: "seed-1", spaceId: "work", toolName: "inspect_artifact", tabTitle: "live-sample",
        status: "ok", startedAt: Date.now() - 500, finishedAt: Date.now(), durationMs: 250,
        untrusted: true, redactionCount: 0, summary: { evidenceId: seedEvId, limitationCount: 0, unknownCount: 0 },
        content: [{ type: "text", text: seedText }], argsPreview: JSON.stringify({ path: sampleDir })
      }],
      auditCount: 0
    };

    const emit = () => { if (win && !win.isDestroyed()) win.webContents.send("rea-live:state", state); };
    ipcMain.handle("rea-live:state", () => state);
    ipcMain.handle("rea-live:updateConfig", (_e, patch) => { state = { ...state, config: { ...state.config, ...patch } }; emit(); return state; });
    ipcMain.handle("rea-live:call", async (_e, toolName, args) => {
      const startedAt = Date.now();
      const res = await client.callTool(toolName, args ?? {}, 30_000).promise;
      const run = {
        id: `live-${++seq}`, spaceId: "work", toolName, status: res.isError ? "error" : "ok",
        startedAt, finishedAt: Date.now(), durationMs: Date.now() - startedAt, untrusted: true,
        content: res.content, isError: res.isError, errorMessage: res.isError ? res.content[0]?.text : undefined, argsPreview: JSON.stringify(args ?? {})
      };
      state = { ...state, runs: [run, ...state.runs] };
      emit();
      return run;
    });
    ipcMain.handle("rea-live:readResource", async (_e, uri) => {
      const rr = await client.readResource(uri);
      const red = redactReaSecrets(rr.text);
      const truncated = red.text.length > 2_000_000;
      return { ok: true, text: truncated ? red.text.slice(0, 2_000_000) : red.text, redactionCount: red.count, truncated };
    });
    ipcMain.handle("rea-live:getPrompt", async (_e, name, args) => {
      const pr = await client.getPrompt(name, args ?? {});
      return { ok: true, description: pr.description, text: pr.text };
    });

    const preloadPath = path.join(tmpDir, "preload.cjs");
    fs.writeFileSync(preloadPath, `
      const { contextBridge, ipcRenderer } = require("electron");
      contextBridge.exposeInMainWorld("luminaraShell", {
        rea: {
          state: () => ipcRenderer.invoke("rea-live:state"),
          connect: () => ipcRenderer.invoke("rea-live:state"),
          disconnect: () => ipcRenderer.invoke("rea-live:state"),
          updateConfig: (_s, patch) => ipcRenderer.invoke("rea-live:updateConfig", patch),
          installRuntime: async () => ({ ok: true }),
          uninstallRuntime: async () => ({ ok: true }),
          attach: () => ipcRenderer.invoke("rea-live:state"),
          detach: () => ipcRenderer.invoke("rea-live:state"),
          call: (_s, toolName, args) => ipcRenderer.invoke("rea-live:call", toolName, args),
          cancel: async () => undefined,
          clearHistory: () => ipcRenderer.invoke("rea-live:state"),
          deleteRun: () => ipcRenderer.invoke("rea-live:state"),
          listAudit: async () => [],
          clearAudit: async () => undefined,
          pickPath: async () => null,
          exportBundle: async () => ({ ok: false, cancelled: true }),
          importBundle: async () => ({ ok: false, cancelled: true }),
          exportScriptsFromRun: async () => ({ ok: false, cancelled: true }),
          readResource: (_s, uri) => ipcRenderer.invoke("rea-live:readResource", uri),
          getPrompt: (_s, name, args) => ipcRenderer.invoke("rea-live:getPrompt", name, args),
          refreshProviders: () => ipcRenderer.invoke("rea-live:state"),
          compareRuns: async () => { throw new Error("unused"); }
        },
        onReaState: (cb) => {
          const fn = (_e, next) => cb(next);
          ipcRenderer.on("rea-live:state", fn);
          return () => ipcRenderer.removeListener("rea-live:state", fn);
        },
        onReaOpen: () => () => undefined
      });
    `, "utf8");

    win = new BrowserWindow({
      show: false, paintWhenInitiallyHidden: true, width: 1280, height: 820, useContentSize: true,
      webPreferences: { preload: preloadPath, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false }
    });
    const errors = [];
    win.webContents.on("console-message", (ev) => { if (ev.level === "error") errors.push(ev.message); });
    await win.loadFile(html);
    const run = (code) => win.webContents.executeJavaScript(code);

    await waitFor(run, "document.body.innerText.includes('Connected') && document.body.innerText.includes('tools')", "Connected header pill");
    await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'I understand')?.click()");

    // Workflows -> Render workflow (live prompts/get)
    await run("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Workflows').click()");
    await waitFor(run, "Boolean(document.querySelector('[aria-label=\"Choose guided workflow\"]'))", "Workflows select");
    const hasInvestigate = await run(`(() => {
      const sel = document.querySelector('[aria-label="Choose guided workflow"]');
      if (!Array.from(sel.options).some(o => o.value === 'investigate_feature')) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'investigate_feature');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert.equal(hasInvestigate, true, "investigate_feature prompt must be advertised");
    await new Promise((r) => setTimeout(r, 150));
    await run(`{
      const inp = document.querySelector('[aria-label="REA investigation studio"] input.field-input:not(.rea-search-input)');
      if (inp) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(inp, 'live ui feature');
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }`);
    await new Promise((r) => setTimeout(r, 100));
    await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).find(b => b.textContent.trim() === 'Render workflow').click()");
    await waitFor(run, "(document.querySelector('[aria-label=\"REA investigation studio\"] pre.rea-pre')?.innerText || '').includes('live ui feature')", "Rendered live workflow prompt containing argument");
    console.log("[verify-rea-ui:live] Workflows prompt render OK");

    // Ledger -> Load session ledger -> Load full (inline, non-clobber)
    await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] [role=tab]')).find(b => b.textContent.includes('Evidence Ledger')).click()");
    await waitFor(run, "Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).some(b => b.textContent.includes('Load session ledger'))", "Load session ledger button");
    await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).find(b => b.textContent.includes('Load session ledger')).click()");
    await waitFor(run, "(document.querySelector('[aria-label=\"REA investigation studio\"]')?.innerText || '').includes('live-sample')", "Live ledger row for live-sample");
    // Row order is not stable; target the inspect_artifact row that was seeded for this run.
    await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] tbody tr')).find(tr => tr.querySelector('td')?.textContent.trim() === 'inspect_artifact').querySelector('button:last-child').click()");
    await waitFor(run, `(document.querySelector('[aria-label="Loaded ledger record"] pre')?.innerText || '').includes(${JSON.stringify(seedEvId)})`, "Inline loaded ledger record containing the seeded evidence id");
    const panelLabel = await run("document.querySelector('.rea-run-detail')?.getAttribute('aria-label') || ''");
    assert.equal(panelLabel, "inspect_artifact run details", `Expected ReaResultPane to remain on inspect_artifact, got: ${panelLabel}`);
    await run("document.querySelector('.stage-scroll')?.scrollTo(0, 0)");
    await run("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 250))))");
    win.webContents.invalidate();
    await win.webContents.capturePage();
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(path.join(outDir, "rea-10-live-ledger.png"), (await win.webContents.capturePage()).toPNG());
    console.log("[verify-rea-ui:live] saved rea-10-live-ledger.png");

    // Unknowns -> Refresh unknowns
    await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] [role=tab]')).find(b => b.textContent.includes('Unknowns')).click()");
    await waitFor(run, "Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).some(b => b.textContent.includes('Refresh unknowns'))", "Refresh unknowns button");
    await run("Array.from(document.querySelectorAll('[aria-label=\"REA investigation studio\"] button')).find(b => b.textContent.includes('Refresh unknowns')).click()");
    await waitFor(run, "(document.querySelector('[aria-label=\"REA investigation studio\"]')?.innerText || '').includes('Live UI test unknown?')", "Live unknown row");
    console.log("[verify-rea-ui:live] Unknowns refresh OK");

    assert.deepEqual(errors, [], `Live UI console errors found: ${errors.join("; ")}`);
    console.log(`ALL_REA_LIVE_UI_CHECKS_PASSED (rea@${info.serverVersion ?? disc.version}, ${info.tools.length} tools)`);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    client.stop();
  }
}

app.whenReady().then(async () => {
  buildUiBundle();
  const html = path.join(tmpDir, "index.html");
  fs.writeFileSync(html, '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="ui.css"><body><div id="root"></div><script src="ui.js"></script>');
  if (liveMode) await runLiveChecks(html);
  else await runMockChecks(html);
  app.exit(0);
}).catch((err) => {
  console.error("[verify-rea-ui] FAILED:", err);
  app.exit(1);
});
