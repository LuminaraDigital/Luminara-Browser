# Luminara Stack Feature Map & Verify Recipe

## User-Facing Features & Locations

| App | Feature | Command / Route / UI Surface | Owner File |
| :--- | :--- | :--- | :--- |
| Luminara Browser CLI | Sign in to Luminara Suite (RFC 8628 Device Flow) | `forge suite-login` | `chromium-forge/forge/cli.py` |
| Luminara Browser CLI | Check Suite, AI, Mesh, LSI, Ollama, Distill links | `forge stack-status [--skip-ai-probe] [--distill-url URL]` | `chromium-forge/forge/cli.py` |
| Luminara Browser CLI | Call Suite MCP (`/api/mcp`) or LSI MCP (`/mcp`) | `forge suite-call`, `forge lsi-call` | `chromium-forge/forge/cli.py` |
| Forge Local Daemon | Stack health summary (`200` JSON) | `GET /api/agent/stack/status` (optional `?probe_ai=1` with `X-Luminara-UI-Key`) | `chromium-forge/forge/agent_server.py` |
| Forge Local Daemon | Device login start & poll (saves encrypted Suite key) | `POST /api/agent/suite/device-login/{start,poll}` (`X-Luminara-UI-Key`) | `chromium-forge/forge/agent_server.py` |
| Forge Local Daemon | UI-key gated Suite MCP & public LSI MCP tools | `GET/POST /api/agent/suite/{tools,call}`, `/api/agent/lsi/{tools,call}` | `chromium-forge/forge/agent_server.py` |
| Forge MCP v5 Server | Adaptive tools for Suite visibility, Suite MCP, LSI MCP | `suite_visibility_check`, `suite_mcp_invoke`, `lsi_mcp_invoke` | `chromium-forge/forge/agent_tools_v5.py` |
| Browser Mesh Node | Repair assist routing, 256 KiB audit spill, viewer takeover/bot switching | `POST /mesh/node/:id/rpc` (incl. `select_bot`, `fetch_spill`), `viewer/ws` (`BrowserNodeRelay` DO) | `chromium-forge/forge/mesh_bridge.py`, `cloudflare/src/browserNodeRelay.js` |
| Edge Gateway Worker | Health & Agent card exposing `SUITE_MCP_ENDPOINT` and `LSI_URL` | `GET /api/health`, `GET /.well-known/agent.json` | `cloudflare/src/worker.js` |
| Electron Shell UI | Stack status card + 1-click RFC 8628 Suite sign-in + origin-pinned Suite verification launcher | Settings modal -> Luminara Stack card (`getStackStatus`, `startSuiteDeviceLogin`, `pollSuiteDeviceLogin`, `openSuiteVerificationUrl`) | `luminara-shell/src/renderer/components/LuminaraStackCard.tsx`, `luminara-shell/src/main/stack-bridge.ts`, `luminara-shell/src/main/stack-ipc.ts` |
| LSI Worker | Opt-in Guardian-gated read-only browser page inspection | Tool `browser.inspect_page` (taints run with `tool:browser.inspect_page`) | `LSI/apps/worker/src/browser-mesh.ts`, `LSI/packages/shared/src/browser-inspect.ts` |
| Luminara Code Distill | CORS/mesh allowlist (`browser.luminarasuite.com`, `luminarasi.app`) + local daemon WAP runner | `ALLOWED_ORIGIN`, `build_luminara_browser_runner` | `luminara-code-distill/cloudflare/src/guard.js`, `luminara_mesh/node.py`, `luminara_mcp/wap_bridge.py` |
| Luminara Search Oracle | Clean mesh RPC params + live screenshot & `fetch_spill` viewer | `/browser/rendered-audit`, `/browser/rpc`, Browser VM Studio | `Luminara-Search-Oracle-Agent - Mobile/worker/browserMeshRoute.ts`, `services/browserAction/execute.ts`, `components/suite/BrowserVMView.tsx` |

| Luminara Browser CLI | Runtime brand profile overlays (no Chromium rebuild) | `forge brand-profile [--list|--show ID|--write-fork ID]` | `chromium-forge/forge/brand_profiles.py` |
| Forge Local Daemon | Visible-plan goal runner with live CDP tab read binding, approval & human handoff gates | `GET/POST /api/agent/goal-agents` | `chromium-forge/forge/goal_agents.py`, `chromium-forge/forge/agent_server.py` |
| Edge Gateway Worker | Hosted `/v1` & `/v1/exa/*` search/contents/crawl/extract/websets + console | `POST /v1/{search,contents,findSimilar,crawl,extract,websets}`, `GET /console.html` | `cloudflare/src/hosted_api.js`, `cloudflare/src/hosted_do.js`, `cloudflare/src/policy.js`, `cloudflare/public/console.html` |
| Electron Shell UI | Disposable & persistent Machine: sealed offline QEMU guest, Pi local desktop pilot (`qwen3.5:4b`), LUKS-encrypted drives, incremental encrypted RAM checkpoints, receipt on close | Rail -> Machine (or Ctrl+K "Machine", `/machine <task>` in Pi chat) | `luminara-shell/src/main/machine{,-engine,-drives,-copy,-ipc,-guard}.ts`, `qemu.ts`, `screen.ts`, `pi-{desktop,vision}.ts`, `desktop-snapshot.ts`, `checkpoint-{stream,worker}.ts`, `incremental-memory.ts`, `drive-{layers,reserve}.ts`, `src/renderer/components/{MachineView,PiPanel}.tsx` |
| Electron Shell UI | REA Inspector (7.x Studio): scoped single-tab CDP proxy + 288-tool `rea-agents@7.2.0` MCP bridge (19 families, 6 guided prompts, `rea://evidence/<id>` resource reads, live progress, fail-closed `binary_session` gating, Workflows/Ledger/Unknowns drawer, one-click Diff & AgentEnv setup, docked/expanded view, Approval Cards, encrypted Space history & audit log) | Rail -> Tools -> REA Inspector, Tab actions -> "Inspect with REA", right-click inside a loaded page -> "Inspect this tab with REA", or Ctrl+K "REA" | `luminara-shell/src/main/rea-{ws,cdp-proxy,cdp-policy,redact,discovery,client,target,governance,ipc,ipc-actions,ipc-session}.ts`, `src/shared/rea{,-catalog,-parsers}.ts`, `src/renderer/components/Rea{View,LazyView,TabScopeBar,ToolCatalog,ToolForm,SchemaField,ResultPane,StructuredResult,StudioDrawer,PolicyDrawer}.tsx` |
| Electron Shell UI | Research Board, Social Capture & Local MCP Selection Share | Rail -> Live Lens -> Research Board, "Find social posts, profiles and podcasts", "Share selected items with an agent" | `luminara-shell/src/main/{board,social-capture,agent-share,agent-share-ipc,routine-checkpoint}.ts`, `src/renderer/components/{ResearchBoard,SocialSearch,AgentShare}.tsx` |
| Electron Shell UI | Mail Client (sample inbox, Gmail/Outlook PKCE OAuth, IMAP/SMTP, waiting-for-reply triage, approval-gated single plain-text reply) | Rail -> Mail | `luminara-shell/src/main/mail-{auth,sync,protocols,delivery,ipc}.ts`, `src/shared/mail{,-index}.ts`, `src/renderer/components/{MailView,ImapSetup,DraftEditor,MailApproval,RecoveredDrafts}.tsx` |
| Electron Shell UI | Remy Browser/Desktop/Windows/Machine Research Controls + Offline `luminara.remy/v1` Trail Export/Import | Team Drawer -> Remy -> Browser & computer | `luminara-shell/src/main/remy{,-browser,-desktop,-windows,-win-input,-posix,-guest}.ts`, `src/shared/remy{,-actions}.ts`, `src/renderer/components/{RemyPanel,RemyScreen}.tsx` |
| Electron Shell UI | Space Isolation Lifecycle, Saved Logins & Encrypted Tab/Sign-in Session Restore | Rail -> Spaces (`+` Create / `x` Delete Space), HTTPS password field menu, Settings -> Resume sign-ins | `luminara-shell/src/main/{store,space-files,logins,login-fields,tab-sessions,space-continuity}.ts`, `src/renderer/components/SpaceRail.tsx` |

## Repeatable Verify Recipe Across All 4 Repositories

1. `Luminara-Browser` Edge Worker & dry-run bundle:
   ```powershell
   node --test cloudflare/tests/edge_gateway.test.mjs cloudflare/tests/hosted_api.test.mjs
   npx --yes wrangler@4 deploy --dry-run
   ```
2. `Luminara-Browser` Python Forge strict suite (`-W error`):
   ```powershell
   cd chromium-forge
   py -3.12 -W error -m unittest discover -s tests -v
   ```
3. `Luminara-Browser` Electron Shell + Desktop Rust:
   ```powershell
   cd luminara-shell
   npm run lint; npm run typecheck; npm audit --audit-level=high; npm run build; npm run smoke
   npm run test:markdown; npm run test:work; npm run test:connections; npm run test:social; npm run test:mail-wire; npm run test:tabs
   node scripts/test-rail.cjs; node scripts/test-logins.mjs
   cd ..\desktop
   cargo test; cargo build --release
   ```
4. `Luminara-Browser` Tool Gateway (`gateway/`):
   ```powershell
   node --disable-warning=ExperimentalWarning --test gateway/tests/*.test.mjs
   npx --yes wrangler@4 deploy --config gateway/wrangler.jsonc --dry-run
   ```
5. `LSI` Workspace:
   ```powershell
   cd C:\Users\lumin\Desktop\LSI
   pnpm typecheck; pnpm lint; pnpm test; pnpm build; npx --yes wrangler@4 deploy --dry-run
   ```
6. `luminara-code-distill` (`feat/luminara-stack-100x-integration`):
   ```powershell
   py -3.12 scripts/enterprise_check.py
   py -3.12 -W error -m unittest tests/test_luminara_mcp.py tests/test_luminara_mesh.py tests/test_security_audit_fixes.py -v
   node --test tests/test_cloudflare_*.mjs
   npx --yes wrangler@4 deploy --env production --dry-run
   ```
7. `Luminara-Search-Oracle-Agent - Mobile`:
   ```powershell
   npm run typecheck; npm run lint; npm test; npm run build; npm run secrets:check; npx --yes wrangler@4 deploy --dry-run
   ```
8. `Luminara-Browser` Disposable machine (needs QEMU 11 in `C:\Program Files\qemu`; optional for every other check):
   ```powershell
   cd luminara-shell
   node scripts/test-machine.mjs
   npm run test:machine:real -- C:\path\to\alpine-standard-3.25.1-x86_64.iso 100
   ```
   By hand: download any file, open Machine, choose "Use <file>", pick a Debian Live LXDE ISO, Start, press Enter at the boot menu, open the YOUR FILE drive in the file manager, double-click the file, then Close machine and check the receipt says "Deleted and checked" and `machine/runs` is empty. Results and numbers: `docs/vm-implementation-plan.md`.
9. `Luminara-Browser` REA Inspector (unit, schema contracts, real Electron `webContents.debugger` E2E, and UI screenshot check):
   ```powershell
   cd luminara-shell
   npm run test:rea
   npm run test:rea:e2e
   node scripts/verify-rea-ui.mjs
   node scripts/verify-rea-ui.mjs --live
   ```
   Optional packager runtime install (isolated `luminara-shell/rea-runtime`, does not modify `package-lock.json`):
   ```powershell
   cd luminara-shell
   npm run install:rea
   ```
10. Live Production & Staging Edge Verify Recipe:
    - Portal & embedded console (real browser): open `https://browser.luminarasuite.com/`, dismiss the splash overlay (`Enter workspace`) if shown, confirm `Luminara Browser v5.3.0` and `#edgeHealthBadge` reads `Edge Active · v5.3.0 · 41 MCP Tools`, drag `#pageSlider` from `12` to `25` and confirm `Raw HTML: 61,425 tokens vs Luminara Set-of-Marks: 1,975 tokens (59,450 tokens saved)`, click `Copy MCP v2 Config`, `Pulse`, and `360° Spin`, scroll to the embedded `/console` iframe and confirm `Hosted search` loads with zero console errors or HTTP `>= 400` responses, then inspect `/api/health`, `/llms.txt`, and `/console`.
    - API & fail-closed negative probes: verify `200 OK` on `GET /api/health` (`version: "5.3.0"`), `GET /api/mcp-spec` (`2025-06-18`), `GET /.well-known/agent.json`, `GET /llms.txt`, `GET /llms-full.txt`, and staging `GET https://luminara-browser-staging.sparkling-fog-be2d.workers.dev/api/health`; verify fail-closed `401` on unauthenticated `POST /mcp` (`WWW-Authenticate: Bearer resource_metadata=...`), `POST /v1/search`, `POST /mesh/pair/start`, and `GET https://luminara-gateway.sparkling-fog-be2d.workers.dev/gw/v1/health`, plus `405` on `POST /api/health`.
11. Windows Release Archive Launch & Cross-Stack Version Parity Gate:
    ```powershell
    cd luminara-shell
    npm run build
    py -3.12 scripts/package-windows.py 5.3.0
    Get-Content dist/Luminara-Desktop-win64.zip.sha256
    ..\desktop\target\release\LuminaraBrowser.exe --version
    ..\desktop\target\release\LuminaraBrowser.exe --diagnostics
    cd ..\chromium-forge
    py -3.12 -W error -m unittest tests.test_release_parity -v
    ```
    Confirm `LuminaraDesktop.exe` prints `"SMOKE_OK"`, `LuminaraBrowser.exe` reports `5.3.0` and `Luminara.Browser.Desktop`, and `test_release_parity` passes all cross-stack version and dash assertions.

### Cloudflare Edge & v5 Capabilities
- **Live Edge Portal (`cloudflare/`)**: `https://browser.luminarasuite.com` and `https://luminara-browser-staging.sparkling-fog-be2d.workers.dev` serve the Warm Atelier portal, `/console.html`, `/api/health`, `/llms.txt`, `/llms-full.txt`, `/.well-known/agent.json`, OAuth 2.1 PKCE (`/oauth/*`), Remote MCP (`/mcp`, `McpSessionDO`, adaptive 2-tool prefix over 11 edge catalog tools including `search`, `contents`, `findSimilar`, `crawl`, `extract`, `websets`), Browser Mesh (`/mesh/*`, `BrowserNodeRelay`), and Hosted Search/Crawl/Extract API (`/v1/*` + `/v1/exa/*`, `HostedApiDO`, SSRF + `robots.txt` + `llms.txt` publisher signals + `LUM-SIG-V2` signed citations).
- **Local Forge & v5 Protocol OS (`chromium-forge/forge/`, `plugins/`)**: Adaptive 4-primitive MCP gateway (`mcp-stdio`, Streamable HTTP), zero-key search discovery + RL-routed 6-tier fetch + `robots_policy.py`, temporal FTS5 cognitive memory + WAP replay, local-SLM swarm + BRIDGE verifier, visible-plan goal agents, runtime brand profiles, universal `agent-plugins.org` `1.0.0` manifests (`validate-plugins`), and frontier eval (`eval-frontier --offline`).
