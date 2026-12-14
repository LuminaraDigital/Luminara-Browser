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

## Repeatable Verify Recipe Across All 4 Repositories

1. `Luminara-Browser` Edge Worker & dry-run bundle:
   ```powershell
   node --test cloudflare/tests/edge_gateway.test.mjs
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
   cd ..\desktop
   cargo test; cargo build --release
   ```
4. `LSI` Workspace:
   ```powershell
   cd C:\Users\lumin\Desktop\LSI
   pnpm typecheck; pnpm lint; pnpm test; pnpm build; npx --yes wrangler@4 deploy --dry-run
   ```
5. `luminara-code-distill` (`feat/luminara-stack-100x-integration`):
   ```powershell
   py -3.12 scripts/enterprise_check.py
   py -3.12 -W error -m unittest tests/test_luminara_mcp.py tests/test_luminara_mesh.py tests/test_security_audit_fixes.py -v
   node --test tests/test_cloudflare_*.mjs
   npx --yes wrangler@4 deploy --env production --dry-run
   ```
6. `Luminara-Search-Oracle-Agent - Mobile`:
   ```powershell
   npm run typecheck; npm run lint; npm test; npm run build; npm run secrets:check; npx --yes wrangler@4 deploy --dry-run
   ```
