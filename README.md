# Luminara Browser (`v5.0.0`)

**Warm Atelier Precision x Calm Spatial OS - Privacy-hardened Ungoogled-Chromium (patch track `157.0.8103.78-1.1`, portable binary base `157.0.8103.50-1.1`) fused with PiBot Multi-Bot Teams and Luminara Search & Protocol OS v5 (`$0` local cost).**

Luminara Browser v5.0.0 extends v4 with a **100% MIT-pure, zero-dependency Python stdlib AI Search & Universal MCP OS** (`chromium-forge/forge/`) and **Cloudflare Edge Remote MCP Gateway** (`cloudflare/src/`): **Adaptive 2-Tool BoR Discovery (`discover_tools`, `web_search`)** preserving prompt-cache prefix hits, **6-Tier Escalating Web Fetch + Tabular RL Router (`T0a`..`T3`)**, **Bi-Temporal FTS5 Cognitive Memory (`[t_valid_ms, t_invalid_ms]`)**, **WAP Semantic Playbook Replay**, **Local-SLM Swarm Research & BRIDGE Conflict Verifier**, **Drop-In Exa / Tavily / OpenAI Grounded REST APIs**, **Universal Plugin Adapters** (Claude, Codex, Cursor, Gemini Extension, Pi, MCP Server Registry, A2A, ACP), and **OAuth 2.1 PKCE + Durable Object (`McpSessionDO`) Edge Gateway**.

Luminara Browser combines **134 Ungoogled-Chromium C++ privacy & Windows patches + 4 Zero-Fuzz Luminara C++ Engine Patches** (`.void0` domain trap, `luminara://` WebUI, `URLLoaderThrottle` hooks, `SidePanelCoordinator`, deterministic eTLD+1 farbling, zero Google telemetry), a **Luminara Native Desktop Shell** (`luminara-shell/` - 3-Zone Spatial OS with adaptive Warm Atelier Light/Dark themes, 60/120fps `WebContentsView` tabs, working private omnibox, and interactive Privacy Shield), a **zero-dependency Python stdlib Agent Daemon** (`127.0.0.1:8796`) with **PiBot Multi-Bot Teams & Team Hub** (`Pi`, `Remy`, `Dana`, `Research Team`), **Persistent Multiplexed CDP Bus (`<1.5ms` RTT, zero `F12` lockouts)**, **Blink `AXTree` + Shadow-DOM + OOPIF Perception**, **W3C WebMCP (`document.modelContext` + `navigator.modelContext`)**, **Network Mutation Firewall (`Fetch.enable` Savepoints)**, **Numbat Behavioral Sequence Guard (`CASE-*.zip`)**, **Hermetic Declared-Origin PNG VRT**, **Fenced Web Monitors & CAS Playbooks**, **Windows DPAPI + AEAD Encrypted Vault**, **SQLite WAL+FTS5 Workspaces + Tab Hibernation**, **Interactive Privacy Shield v3**, and **Offline-First `<8ms` Warm Atelier MV3 Calm Home + `Alt+K` Palette**.

---

## Quickstart (Windows x64 Desktop Application)

1. **Launch Luminara Browser v4 Native Desktop Shell (Warm Atelier 3-Zone Spatial OS)**:
   Double-click `Launch-Luminara-v4.cmd` to install/build `luminara-shell/` on first run and boot the 3-Zone Spatial OS (collapsible Space & Bot Rail, native 60/120fps Chromium `WebContentsView` stage with working private omnibox and interactive Privacy Shield, and Right Contextual Team Drawer with PiBot Multi-Bot Teams, Approval Inbox, Teach Recorder, and Cross-Tab Live Lens).
2. **Launch Portable / Per-User Ungoogled-Chromium Host (Native Zero-Console Win32 Supervisor)**:
   Double-click `Launch-Luminara-Browser.cmd` (or `chromium-forge\dist\luminara-browser-win64\LuminaraBrowser.exe`) to launch with zero terminal flash, Win32 Job-Object daemon supervision & crash auto-restart, Windows System Tray status & handoff/firewall alerts, Warm Atelier theme + Interactive Shield popup + MV3 Copilot Side Panel, and single-instance URL/`luminara://` routing.
   *(On a fresh clone, run `cd chromium-forge && python -m forge build-portable` to unpack Chromium `157.0.8103.50-1.1` and compile `LuminaraBrowser.exe`.)*
3. **Optional Per-User Windows Installation (Zero UAC, Portable Mode Preserved)**:
   Run `Install-Luminara-Browser.cmd` inside `dist\luminara-browser-win64\` (or `python -m forge install-desktop`) to install into `%LOCALAPPDATA%\Programs\Luminara Browser` with Start Menu & Desktop `.lnk` shortcuts (`AppUserModelID: Luminara.Browser.Desktop`), Windows *Apps & Features* uninstaller, and `luminara://` protocol registration while keeping user profile data separate in `%LOCALAPPDATA%\Luminara Browser`.
4. **Launch Forge Customization Studio**:
   Double-click `Launch-Forge-Studio.cmd` (`http://127.0.0.1:8795`).
5. **Connect Any MCP v2 AI Agent (`2025-06-18`) or v4 Team Hub Client**:
   Point any MCP v2 client or autonomous agent runtime to:
   - **MCP JSON-RPC**: `POST http://127.0.0.1:8796/api/agent/mcp`
   - **Agent-Native API**: `POST http://127.0.0.1:8796/api/agent/v1/{connect,observe,act,extract,scrape,assist}`
   - **Capabilities + OpenAPI**: `GET http://127.0.0.1:8796/api/agent/capabilities` and `GET http://127.0.0.1:8796/api/agent/openapi.json`
   - **v4 Team Hub REST**: `http://127.0.0.1:8796/api/agent/{llm/config,llm/ollama,teams,chat,inbox,teach,tabs/focus,lens/compare}`
   - **Agent Discovery**: `GET http://127.0.0.1:8796/.well-known/agent.json` & `GET http://127.0.0.1:8796/llms.txt`

   Python agents can use the zero-dependency client without learning all 34 low-level MCP tools (28 browser + 6 v5 search/memory tools):

   ```python
   import os
   from forge.agent_client import LuminaraAgentClient

   browser = LuminaraAgentClient(agent_id="research-agent", token=os.getenv("LUMINARA_AGENT_TOKEN", ""))
   connection = browser.connect()["data"]["browser"]
   target_id = os.environ["LUMINARA_TARGET_ID"]  # ID of the tab selected by the operator
   if not any(tab["target_id"] == target_id for tab in connection["tabs"]):
       raise RuntimeError("The selected tab is unavailable")
   observed = browser.observe(target_id=target_id, interactive_only=True)
   data = browser.extract(target_id=target_id, schema={
       "type": "array",
       "items": {
           "type": "object",
           "properties": {"plan": {"type": "string"}, "price": {"type": "string"}},
           "required": ["plan", "price"],
       },
   })
   print(data["structured_data"])
   ```

   `observe`, deterministic `act`, and schema projection mirror Stagehand's compact ergonomics; `scrape`/`extract` provide ScrapeGraph-style multi-page jobs; `assist` delegates a bounded goal to Luminara's own agent. All calls still use per-agent tab leases, human preemption, mutation guards, redaction, and signed receipts.

---

## Verified Quality, Security & Live A/B Benchmarks

| Gate / Experiment | Result | Key Verified Metric |
| :--- | :---: | :--- |
| **REA Reconstruction Ledger (`OBL-01`..`OBL-21`)** | **21 / 21 PASS** | 108 Core + 26 Windows + 4 Luminara C++ patches, 7 Perplexity AI clean-room engines, 28-tool MCP v2, SHA-256 + HMAC chain |
| **100x Engine Suite (`BM-01`..`BM-06`)** | **6 / 6 PASS** | **`0.118 ms` Mux CDP RTT** (`9.94x`), **`-95.4%` WebMCP tokens**, DPAPI/AEAD Vault, `Fetch` Firewall, `85%` Tab Freeze |
| **A/B Production Suite (`AB-01`..`AB-08`)** | **8 / 8 PASS** | **`4.5x` parallel**, **`-96.8%` SoM tokens**, `320px` reflow, Multi-LLM failover, DPAPI Vault, AST Sandbox, Playbooks, Redactor |
| **v4 Native Shell Smoke (`luminara-shell/`)** | **5 / 5 PASS** | 0 `.innerHTML`, all TS/TSX `< 450`L, 90+ tracker Privacy Shield, Mutation Firewall redaction, encrypted `LocalStore`, `BotBrain` + real Electron `BaseWindow` boot |

### Security & Co-Browsing Guarantees
- **Loopback DNS-Rebinding & CSRF Protection**: Both `:8795` and `:8796` validate `Host`, reject cross-site & unkeyed `Origin: null` sandboxed iframes, enforce `Content-Type: application/json` on `POST`, and guard human-only routes (`llm/config`, `inbox`, `teach` start/stop, `desktop/takeover`, `shutdown`) with `X-Luminara-UI-Key`.
- **Encrypted Local AI Provider Keys**: LLM API keys (`ollama`, `openrouter`, `gemini`, `anthropic`, `openai`, `custom`) are AEAD-encrypted at rest (`outputs/llm_config.json` via `luminara_crypto` / `safeStorage` in `luminara-shell`) and automatically registered in `LuminaraRedactor` so keys never appear in logs, prompts, or UI responses.
- **Legitimate Human-in-the-Loop Co-Browsing (`PAUSED_HUMAN_HANDOFF`)**: Zero anti-bot or CAPTCHA bypass code. Whenever a login, 2FA, payment, or verification gate appears, the agent releases its `TabLease` and pauses cleanly so the human completes it directly in the shared browser tab.
- **Cryptographic Action Accountability**: Every mutation writes a hash-chained `LUM-<unix_ms>-<sha256[:10]>` receipt signed with `LUM-SIG-V2` (`lum-hmac256:...`) and verified via `GET /api/agent/ledger/verify`.

---

## Developer Verification & Cloud Deployment

### Share one tab with an outside agent

On the portable Windows host, set `LUMINARA_AGENT_TOKEN` in the launch environment and start `Launch-Luminara-Browser.cmd`. Open the bundled New Tab page, find the website under **Live Tabs**, and select **Share read-only**. Check the site shown in the dialog, select **Create connection**, then **Copy connection**. Access lasts five minutes. To stop access earlier, open the same tab's sharing dialog and select **Revoke tab access**.

In the v4 Electron shell, open a website, right-click in the page and select **Share this tab read-only and copy agent connection**. The shell copies a connection for the current document. Navigation, closing the tab and human takeover revoke access.

Pass the copied JSON privately to the intended local client. It contains the scoped `base_url`, `target_id` and bearer `token`. A Python client can consume those values with `LuminaraAgentClient(connection["base_url"], token=connection["token"]).extract(target_id=connection["target_id"])`. A REST client can discover the operations granted to it at `GET <base_url>/api/agent/openapi.json`. An MCP client uses `<base_url>/api/agent/mcp`. Send the scoped token in the Authorization bearer header for both requests. Keep the operator passport and UI key with the operator.

The portable host preserves the existing CDP endpoint for trusted programs on the same OS account. Give outside agents the scoped connection only. An operator requesting a writable grant through the management API must enable the tab's all-request mutation guard first. Granting and revoking a connection preserve that guard and its pending approvals. Input requires the person to select the tab. Escape in the top-level page revokes its grants when the page receives that key. Use the operator's New Tab dialog or desktop takeover control when focus is inside an embedded frame.

The v4 checkout launcher runs the adjacent Forge sidecar with Python 3.11 or newer. Sharing also ends after one hour, hibernation or renderer failure. For a local rollback, revoke the connection and continue using the existing browser controls. The portable operator can revoke every grant for a tab from its sharing dialog.

### Teach and reuse a read-only extraction

Supply a schema on the shared document. Teaching saves a column mapping and returns an inline recipe and a local recipe ID. Replay reads the current document. A failed projection includes the source, row and field errors. Give those errors to Pi to request a bounded, read-only repair.

Schemas support an object or an array of objects with named string, integer, number, boolean or null properties and a `required` list. Validation rejects unsupported constraints, ambiguous columns and duplicate projected rows. Only validated rows appear in `structured_data`.

```python
schema = {"type": "object", "properties": {"SKU": {"type": "string"}}, "required": ["SKU"]}
client = LuminaraAgentClient(connection["base_url"], token=connection["token"])
target = connection["target_id"]
taught = client.extract(target_id=target, schema=schema, save_recipe=True)
if taught["ok"]:
    current = client.extract(target_id=target, recipe=taught["recipe"])
    if not current["ok"] and current.get("schema_validation"):
        repair = client.repair(target_id=target, schema=schema,
                               evidence=current["schema_validation"]["errors"],
                               max_steps=2, max_tokens=1024, cancel_id="catalog-repair")
        if repair["ok"]:
            current = client.extract(target_id=target, recipe=repair["recipe"])
```

Use another client with the same scoped connection to call `cancel_repair("catalog-repair")` while that request is running. Repairs made through shared connections run locally. On the operator daemon, an explicitly configured provider can propose a mapping from column names. Pi validates the mapping against the actual rows before returning it. The result reports provider, step count, model calls and reserved token budget. The parent and child receipt IDs link the source read to Pi's work.

### Run and resume a site batch

Set `LUMINARA_AGENT_TOKEN` before launching the operator daemon to enable durable operator jobs. Without a passport the loopback operator's OpenAPI document advertises synchronous scraping. An explicitly shared connection always requires its own bearer token.

On portable, check **Also allow batch reads of public tables on this site** before creating the connection. In Electron, choose the separate site-batch sharing option from the page menu. This grant allows credential-free reads of public tables on the selected origin. Open a page and share its rendered document when it requires scripts, authentication or a human handoff. The operator daemon also supports durable browser-rendered jobs.

```python
import time

handle = client.start_batch(urls, concurrency=4, recipe=taught["recipe"])["data"]
cursor = 0
while True:
    progress = client.batch_progress(handle, cursor=cursor)["data"]
    for source in progress["items"]:
        consume(source["url"], source["status"], source["rows"])
    cursor = progress["next_cursor"]
    if cursor == progress["total"] or progress["status"] in {"CANCELLED", "PAUSED"}:
        break
    time.sleep(0.1)
```

Keep the job handle and the last consumed cursor private. `cancel_batch(handle)` stops scheduling work. `resume_batch(handle)` continues from committed source results. A client reconnects with the same grant, or the operator with its configured daemon passport. Closing the shared document ends its grant. New grants have separate identities. Use each source's cursor as an idempotency key when writing results to an external system.

The local job store allows 64 unfinished jobs, eight concurrent jobs and 100 distinct source URLs per job. A source that exceeds capture limits returns a failure with no verified rows. When the 256 MiB store reaches capacity, stop the host before archiving the entire job directory, including SQLite sidecar files. Restarting with an empty directory creates a new store. Restoring the archive while the host is stopped restores operator jobs and cursors. The original scoped grant is still required for site-shared jobs.

The portable bulk engine checks whether Chromium received a complete, passive table before skipping its normal settling delay. Scripted pages take the normal rendering path. Set `LUMINARA_BULK_FAST_PATH=0` before launch to restore the original wait. Both paths honor the shared origin throttle.

### Reproduce the shared-tab check and catalog benchmark

The release report gives the measured correct rows per minute, paired trial ranges and the cost of teaching a recipe for each desktop launcher. [Agent browser throughput](docs/agent-throughput-results.md)

From `chromium-forge` on Windows, use the installed portable Chromium build and Python 3.12. The live test starts its own browser profile and daemon, reads a known SKU through the public Python client, then checks that a client-queued click is refused after takeover. Check the unittest output for an executed test when qualifying a release.

```powershell
py -3.12 -m unittest discover -s tests -p test_shared_tab_live.py -v
py -3.12 -m forge benchmark-catalog --out outputs/catalog-baseline-run1 --label baseline --pairs 10 --pages 100 --held-out
```

Use a fresh output directory for each run. Measure the candidate with the same harness, browser, hardware, seed, concurrency and fixture settings, then run `py -3.12 -m forge compare-catalog outputs/catalog-baseline-run1 outputs/catalog-candidate-run1`. Each trial records returned rows and elapsed time so the comparison can count correct, unique records. The standalone Electron shell and the portable host are separate browser experiences. This fixture exercises the portable engine.

Use Node.js 22 and the npm lockfile for the Electron shell. The native host uses Rust on Windows, and the Forge verification suite uses Python 3.12. Optional Forge environment variables are listed in [.env.example](.env.example). Enter Electron AI credentials through AI & Settings.

Run the following from `luminara-shell` to verify and open the Windows shell.

```powershell
npm.cmd ci
npm.cmd run lint
npm.cmd run typecheck
npm.cmd audit --audit-level=high
npm.cmd run build
npm.cmd run smoke
npm.cmd start
```

The Windows smoke gate opens Electron with a temporary profile and exercises settings failure, replay takeover, the source picker and palette. Its provider and websites are local fixtures.

Validate the portal and remote OAuth 2.1 MCP gateway without publishing from the repository root with `node --test cloudflare/tests/edge_gateway.test.mjs` and `npx wrangler@4 deploy --dry-run`. Deploy from an approved revision with `npx wrangler@4 deploy` after provisioning `LUMINARA_OAUTH_SECRET` via `wrangler secret put LUMINARA_OAUTH_SECRET` (fail-closed if unset in production). This command publishes the Worker, `McpSessionDO` Durable Object, and portal assets. The Electron desktop build is separate.

For rollback, keep the last verified desktop build and record the Worker version before publishing. Close the shell and back up the full profile before switching versions. Rebuild the previous Git revision with its lockfile, then launch it against an isolated copy of the profile first. For the portal, an operator can select the prior Worker version in Cloudflare's deployment history. Check that both the portal and its discovery endpoints respond after rollback.

```powershell
# 1. Run strict unit, security, PowerShell AST, upstream C++ patch, REA, plugin, 100x & frontier eval suite (zero warnings)
cd chromium-forge
python -m forge build-portable   # unpacks cached Chromium 157.0.8103.50-1.1 portable runtime on a fresh clone
python -m forge verify-arch
python -m forge validate-plugins
python -W error -m unittest discover -s tests -v
python -m forge verify-upstream-patches
python -m forge verify-rea       # use --static-only on Linux/CI without chrome.exe
python -m forge benchmark
python -m forge benchmark-100x
python -m forge eval-frontier --offline

# 2. Run local zero-config MCP stdio gateway (frozen 2-tool adaptive profile)
python -m forge mcp-stdio --profile adaptive

# 3. Verify Luminara Native Desktop Shell (TypeScript strict check, build & Electron smoke)
cd ..\luminara-shell
npm ci
npm run lint
npm run typecheck
npm audit --audit-level=high
npm run build
npm run smoke

# 4. Verify & Deploy Cloudflare Edge Remote MCP Gateway (OAuth 2.1 PKCE + McpSessionDO)
cd ..
node --test cloudflare/tests/edge_gateway.test.mjs
npx --yes wrangler@4 deploy --dry-run
# Production deploy (set secret first):
# npx wrangler@4 secret put LUMINARA_OAUTH_SECRET
# npx wrangler@4 deploy
```

### Universal Agent Plugin & Compat API Surface (v5.0.0)
- **Adaptive Stdio & Streamable HTTP MCP**: `python -m forge mcp-stdio --profile adaptive` or `POST /api/agent/mcp?profile=adaptive` freezes `[discover_tools, web_search]` at the prompt prefix for high KV-cache hit rates across multi-turn sessions while supporting `prompts/*`, `resources/*`, `sampling/createMessage`, and `notifications/cancelled`.
- **Drop-In Compat Endpoints**: `/v1/exa/{search,contents,findSimilar,answer,monitors}`, `/v1/tavily/{search,extract}`, `/v1/{chat/completions,responses}`, and `/api/agent/verify/claim` (BRIDGE verifier) with SSRF/DNS rebind enforcement and secret redaction.
- **Multi-Platform Manifests**: Validated by `python -m forge validate-plugins` across `plugins/luminara-search/`, `.claude-plugin/`, `.mcp.json`, `gemini-extension.json`, `server.json`, and `plugins/adapters/` (Codex, Cursor, Desktop Sidecar, Pi, T3/A2A/ACP).

### 4-App Ecosystem Stack Integration (`feat/luminara-stack-100x-integration`)
- **Luminara Suite (`/api/mcp` & RFC 8628 Device Login)**: Run `python -m forge suite-login` (or click **Sign in with Suite** in `luminara-shell` Settings) to mint and encrypt an `lm_live_*` key via `POST /api/oauth/device/{code,token}`. Check all links (Suite, hosted AI, Browser Mesh, LSI, local Ollama, optional Distill gateway) with `python -m forge stack-status [--skip-ai-probe] [--distill-url URL]` or `GET /api/agent/stack/status`.
- **LSI (`/mcp` & `browser.inspect_page`)**: `forge lsi-call` and `lsi_mcp_invoke` invoke LSI without ever sending Suite Bearer credentials. Inside `LSI`, opt-in read-only `browser.inspect_page` routes through `LUMINARA_BROWSER` / `BROWSER_MESH_ORIGIN` with strict HTTPS SSRF checks and `tool:browser.inspect_page` tainting.
- **Code Distill & Ollama Priority**: `forge/llm_client.py` and `luminara-shell` prioritize local `luminara-code*` / `luminara-mini*` / `luminara-pro*` tags in Ollama, raise typed `ToolFirewallBlockedError` on HTTP `422 TOOL_FIREWALL_BLOCKED`, and pass `X-Luminara-Confirm-Token`. `luminara-code-distill` allows `https://browser.luminarasuite.com` and `https://luminarasi.app` CORS origins and exposes `build_luminara_browser_runner` for WAP replay.
- **Browser Mesh & Mobile Oracle**: `mesh_bridge.py`, `cloudflare/src/browserNodeRelay.js`, and `Luminara-Search-Oracle-Agent - Mobile` (`execute.ts`, `browserMeshRoute.ts`, `BrowserVMView.tsx`) align on `/api/agent/v1/assist` (`mode: "repair"`), clean RPC parameter stripping (`projectId`/`repair`), `256 KiB` `rendered_audit` payloads with `fetch_spill` recovery and `include_screenshot`, plus viewer `takeover`, `resume_from_takeover`, `approve_mutation`, and `select_bot` controls. See [docs/feature-map.md](docs/feature-map.md) and [PLAN.md](PLAN.md).

See [docs/architecture-100x.md](docs/architecture-100x.md), [docs/benchmark-100x-results.md](docs/benchmark-100x-results.md), [docs/launch-checklist.md](docs/launch-checklist.md), [docs/design.md](docs/design.md), [docs/product-roadmap.md](docs/product-roadmap.md), and [docs/ab-benchmark-results.md](docs/ab-benchmark-results.md) for production operations.
