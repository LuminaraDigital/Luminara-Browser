# Luminara Browser Feature Map & Verify Recipe

## Feature Map

### 1. Luminara v4 Native Desktop Shell (`luminara-shell/`)
- **Startup Loading Screen** (`src/renderer/components/SplashScreen.tsx`, `src/renderer/styles/logo.css`): Full-viewport Warm Atelier overlay (`#FAF9F6` light / `#141519` dark) with `112px` animated `LuminaraLogo`, phased readiness status, progress sweep, `Enter workspace` / `Escape` dismissal, and `prefers-reduced-motion` support. Reachable on launch (`Launch-Luminara-v4.cmd` or `electron .`) and replayable by clicking the Home hero emblem.
- **Interactive Animated Brand Logo** (`src/renderer/components/LuminaraLogo.tsx`, `src/renderer/assets/luminara-logo.png`, `luminara-icon-256.png`): Supports `mark` (`22-30px`), `hero` (`56px`), and `splash` (`112px`) variants with CSS-variable 3D pointer tilt (`--tilt-x`, `--tilt-y`), specular sheen (`--sheen-x`, `--sheen-y`), rotating SVG precision orbit ring, `620ms` click refraction ripple (`.is-pulsing`), and co-presence `--bot-tint` ring.
  - **SpaceRail Header** (`src/renderer/components/SpaceRail.tsx`): Clickable `24px` brand mark jumps to `Home` (and expands collapsed rail).
  - **Calm Home Hero** (`src/renderer/components/StageViews.tsx`): `56px` interactive emblem replays the startup loading screen on click.
  - **Setup & Preferences Modal** (`src/renderer/components/OnboardingModal.tsx`): `30px` interactive emblem in header.
  - **Native Window & Favicon** (`src/main/index.ts`, `src/renderer/index.html`): `BaseWindow` taskbar/Alt+Tab icon and HTML `<link rel="icon">` pointing to `luminara-icon-256.png`.
- **3-Zone Spatial OS** (`src/renderer/App.tsx`): Collapsible Space & Bot Rail (`Spaces`, `Tabs` with hibernate/split/close, `Team`), native Chromium `WebContentsView` stage + omnibox + Privacy Shield (`TopBar.tsx`), and Right Team Drawer (`TeamDrawer.tsx`) with `Pi`, `Remy`, `Dana`, `Research Team`, `Reva`, `Quill`, `Kit`, `Pip`.
- **Cross-Tab & Governance Views** (`src/renderer/components/StageViews.tsx`, `InboxRoutinesViews.tsx`, `CommandPalette.tsx`): `Inbox` (Mutation Firewall approval cards), `Routines & Skills` (24h schedules & Teach Recorder), `Live Lens` (cross-tab extraction table + CSV/Markdown export), and `Ctrl+K` Command Palette.

### 2. Portable Ungoogled-Chromium Host (`chromium-forge/`)
- **3D WebGL Emblem & Startup Splash** (`chromium-forge/forge/luminara_logo3d.py`): Self-contained RGBA-alpha volumetric 3D relief shader for MV3 New Tab (`luminara_pages/newtab.html`) and Desktop Splash (`#luminaraSplash`, `#splashLogoCanvas`, `#heroLogoCanvas`), plus synced `16/48/128` PNG, `512` PNG/WebP, and multi-res `luminara.ico` (`16, 24, 32, 48, 64, 128, 256`).
- **Native Win32 Supervisor & Daemon** (`desktop/`, `chromium-forge/forge/`): `LuminaraBrowser.exe`, Agent Daemon (`127.0.0.1:8796`), Forge Studio (`127.0.0.1:8795`).

### 3. Cloudflare Edge Portal (`cloudflare/`)
- **Live URL**: `https://browser.luminarasuite.com` and `https://luminara-browser.sparkling-fog-be2d.workers.dev` (`cloudflare/public/index.html`, `cloudflare/public/app.js`, `cloudflare/src/worker.js`, `cloudflare/src/oauth21.js`, `cloudflare/src/session_do.js`, `cloudflare/src/edge_search.js`, `cloudflare/src/mcp_edge.js`, `cloudflare/src/browserNodeRelay.js`, `cloudflare/src/hosted_api.js`, `cloudflare/src/hosted_do.js`, `cloudflare/src/policy.js`). The hosted `/v1` API is in the Worker source. Production still serves the previously deployed build until the owner deploys.
- **Portal Loading Screen (`#portalSplash`)**: Animated `/luminara-logo.webp` with pointer tilt, click pulse, orbital ring, `Enter workspace`, and `Replay Intro` (`#btnPortalReplaySplash`) once per session (`sessionStorage`).
- **Interactive 3D Emblem (`#portalLogoCanvas`)**: Drag-to-orbit, click-to-pulse (`#btnPortalPulse`), `360deg Spin` (`#btnPortalSpin`), `Open in Luminara Suite VM Studio` (`#btnOpenSuiteBrowserVm`), plus interactive token calculator and release CTA.
- **Discovery, OAuth 2.1, Remote MCP & Mesh Endpoints**: `GET /api/health` (v5.0.0, `browser_mesh: true`), `GET /llms.txt`, `GET /llms-full.txt`, `GET /.well-known/agent.json`, `GET /.well-known/agent.yml`, `GET /.well-known/oauth-protected-resource`, `GET /.well-known/oauth-authorization-server`, `POST /oauth/register`, `GET /oauth/authorize`, `POST /oauth/token`, `POST /mcp` (`McpSessionDO` Streamable HTTP), `GET /mcp/sse` + `POST /mcp/messages` (Legacy SSE), `/mesh/*` (`BrowserNodeRelay`), `GET /api/mcp-spec`.

### 4. Luminara Search & Protocol OS v5 (`chromium-forge/forge/`, `plugins/`)
- **Adaptive 4-Primitive MCP Gateway (`mcp_gateway.py`, `tool_discovery.py`)**: Local `luminara-forge mcp-stdio --profile adaptive` and `POST /api/agent/mcp?profile=adaptive` expose the frozen local 2-tool KV-cache-safe prefix (`discover_tools`, `web_search`) over all `34` catalog tools via Meta BoR Adaptive-K + Hybrid RRF, while Cloudflare Edge `POST /mcp` exposes (`discover_tools`, `execute_tool`) over the `11` `EDGE_CATALOG_TOOLS` (`web_search`, `web_fetch`, `deep_research`, `verify_claim`, `cognitive_memory`, `search`, `contents`, `findSimilar`, `crawl`, `extract`, `websets`) via keyword scoring (`worker.js` advertises `41` `MCP_TOOLS` in `/api/health` and `/api/mcp-spec`).
- **Zero-Key Search, RL Fetch, Cognitive Memory, WAP Replay & Swarm (`search_discovery.py`, `search_fetch.py`, `rl_router.py`, `search_rank.py`, `cognitive_memory.py`, `wap_replay.py`, `swarm_research.py`)**: Vertical zero-key connectors (arXiv, PubMed, GitHub, Wikipedia, CrossRef/OpenAlex), 6-tier escalating fetch (`T0a..T3`) with multi-TTL SQLite WAL cache + `SSRFBlockedError` (`403`), contextual bandit domain routing, pooled `LUM-SIG-V2` signed highlights, 4-stage temporal memory (`[t_valid_ms, t_invalid_ms]`), semantic CAS replay, local-SLM swarm + BRIDGE contradiction verifier.
- **WebMCP v2, `agents.json` & Drop-In Search/Agent APIs (`webmcp.py`, `agents_json.py`, `compat_api.py`, `protocol_security.py`)**: Nov 2026 `document.modelContext` + `waitForToolsUntil`, `/.well-known/agents.json` OpenAPI-to-MCP compiler, plus drop-in REST endpoints (`/v1/exa/{search,contents,findSimilar,answer,monitors}`, `/v1/tavily/{search,extract}`, `/v1/{chat/completions,responses}`, `/api/agent/verify/claim`) and mesh/suite bridges (`mesh_bridge.py`, `suite_bridge.py`).
- **Universal Schema-Validated Plugins & Eval Harness (`plugin_validator.py`, `frontier_eval.py`)**: `luminara-forge validate-plugins` validates 12 `agent-plugins.org` `1.0.0` manifests and multi-host IDE/CLI adapters (`plugins/luminara-search/`, `plugins/adapters/*`, `.claude-plugin/`, `gemini-extension.json`, `.mcp.json`, `server.json`); `luminara-forge eval-frontier --offline` verifies BoR bits, Prompt-Cache Hit Rate, BRIDGE precision, and position-swapped judge symmetry.

---

## Verify Recipe

1. **Automated Desktop Shell & Asset Hygiene**:
   - Run `cd luminara-shell && npm run lint && npm audit --audit-level=high && npm run typecheck && npm run build && npm run smoke`
   - Expect: 0 vulnerabilities, 0 TypeScript errors, PNG/logo assets emitted in `dist/renderer/assets/`, 0 `.innerHTML`, every source file `< 450` lines, and `SMOKE_OK` with `consoleErrors: []`.
2. **Real Electron Visual & Interactive Check**:
   - Launch `luminara-shell/node_modules/electron/dist/electron.exe luminara-shell --remote-debugging-port=9244 --user-data-dir=<temp>`
   - Verify `.lum-splash` renders with `/luminara-logo.png` (`naturalWidth: 512`), click `.lum-splash .lum-logo` (confirms `.is-pulsing`), click `Enter workspace` (`.lum-splash-hint`), verify `.lum-logo--hero` (`56px`) and `.rail-brand-left .lum-logo` (`24px`), dispatch `pointermove` (confirms non-zero `--tilt-x`/`--tilt-y`), click `.lum-logo--hero` (confirms `.lum-splash` replays), and verify 0 console errors.
3. **Python Forge Architecture, Plugins, Frontier Eval & Full Security Suite**:
   - Run `cd chromium-forge && python -m forge verify-arch && python -m forge validate-plugins && python -m forge eval-frontier --offline && python -W error -m unittest discover -s tests -v`
   - Expect: `verify-arch` `ok: true` (`0` violations), `validate-plugins` (`12/12` checked), `eval-frontier` `ok: true` (`temporal_cutoff_ok: true`, `position_swap_consistent: true`), and all `unittest` cases pass with `0` failures and `0` skips.
4. **Live Loopback Real-User & `mcp-stdio` Flow**:
   - Run `python -m forge mcp-stdio --profile adaptive` and verify `initialize` -> `tools/list` returns `["discover_tools", "web_search"]` -> `tools/call` `discover_tools` returns ranked tool schemas.
   - Start `create_agent_http_server` on loopback and verify `POST /v1/exa/search` (`200`), `POST /v1/tavily/search` (`200`), `POST /api/agent/verify/claim` (`200 SUPPORTED`), `GET /api/agent/mesh/status` (`200`), empty query (`400`), SSRF `http://127.0.0.1` (`403`), missing route (`404`).
5. **Cloudflare Edge Tests & Live Production Portal + OAuth 2.1 + Mesh Proof**:
   - Run `node --test cloudflare/tests/edge_gateway.test.mjs && npx wrangler@4 deploy --dry-run` (`9/9` pass; `BROWSER_NODE_RELAY` + `MCP_SESSIONS` bound).
   - Live (`https://browser.luminarasuite.com`): verify portal UI `#portalSplash` -> `#btnPortalSplashEnter` -> `#portalLogoCanvas` + `#btnOpenSuiteBrowserVm` with `0` console/network errors; `GET /api/health` -> `200` (`version: "5.0.0"`, `browser_mesh: true`); `GET /.well-known/oauth-protected-resource` -> `200`; `POST /mcp` without token -> `401`; OAuth 2.1 DCR (`POST /oauth/register`) + PKCE `S256` token -> `POST /mcp` `initialize` + `tools/list` + `tools/call` `discover_tools` -> `200`; `POST /mesh/pair/start` without secret -> `401`; `GET /api/nonexistent-proof-check` -> `404`.
