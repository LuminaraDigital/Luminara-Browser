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
| Browser Mesh Node | Repair assist routing, 256 KiB audit spill, viewer takeover/bot switching | `POST /mesh/node/:id/rpc`, `viewer/ws` (`BrowserNodeRelay` DO) | `chromium-forge/forge/mesh_bridge.py`, `cloudflare/src/browserNodeRelay.js` |
| Edge Gateway Worker | Health & Agent card exposing `SUITE_MCP_ENDPOINT` and `LSI_URL` | `GET /api/health`, `GET /.well-known/agent.json` | `cloudflare/src/worker.js` |
| Electron Shell UI (Phase 2) | Stack status card + 1-click RFC 8628 Suite sign-in + origin-pinned Suite verification launcher | Settings modal -> Luminara Stack card (`getStackStatus`, `startSuiteDeviceLogin`, `pollSuiteDeviceLogin`, `openSuiteVerificationUrl`) | `luminara-shell/src/renderer/components/LuminaraStackCard.tsx`, `luminara-shell/src/main/stack-bridge.ts`, `luminara-shell/src/main/stack-ipc.ts` |
| LSI Worker (Phase 3) | Guardian-gated read-only browser page inspection | Tool `browser.inspect_page` (taints run with `tool:browser.inspect_page`) | `LSI/apps/worker/src/browser-mesh.ts` |
| Luminara Code Distill (Phase 4) | CORS/mesh allowlist + local daemon WAP runner | `ALLOWED_ORIGIN`, `build_luminara_browser_runner` | `luminara-code-distill/cloudflare/src/guard.js`, `luminara_mcp/wap_bridge.py` |
| Luminara Search Oracle (Phase 5) | Clean mesh RPC params + live screenshot & spill viewer | `/browser/rendered-audit`, `/browser/rpc`, Browser VM Console | `Luminara-Search-Oracle-Agent - Mobile/worker/browserMeshRoute.ts`, `BrowserVMView.tsx` |

## Repeatable Verify Recipe

1. Edge Worker unit checks & dry-run bundle:
   ```powershell
   node --test cloudflare/tests/edge_gateway.test.mjs
   npx --yes wrangler@4 deploy --dry-run
   ```
2. Python Forge full strict test suite (`-W error`):
   ```powershell
   cd chromium-forge
   py -3.12 -W error -m unittest discover -s tests -v
   ```
3. Electron Shell lint, typecheck, audit, build, and smoke checks:
   ```powershell
   cd luminara-shell
   npm run lint; npm run typecheck; npm audit --audit-level=high; npm run build; npm run smoke
   ```
