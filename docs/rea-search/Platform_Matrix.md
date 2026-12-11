# Universal Multi-Agent Plugin & Protocol Compatibility Matrix

Verified transport, discovery, and manifest formats required across target AI agent platforms and Agent Plugins `1.0.0` (`https://agent-plugins.org/schemas/1.0.0/`).

## 1. Platform Support Matrix

| Platform | Verified Native Integration Mechanism | Verification Basis | Luminara Search OS v5 Integration |
| :--- | :--- | :--- | :--- |
| **Claude Code / Desktop / Web & Cowork** | `.claude-plugin/plugin.json` + `.claude-plugin/marketplace.json` + `.mcp.json` (local `stdio`), Remote Streamable HTTP `/mcp` + OAuth 2.1 RFC 9728 (`/.well-known/oauth-protected-resource/mcp`) for Claude Web/Cowork | Observed in Exa `claude-web-desktop.md` + official Claude plugin layout | Ships `.claude-plugin/`, `python -m forge mcp-stdio`, and Cloudflare Remote `/mcp` with RFC 9728 OAuth 2.1 PKCE |
| **Antigravity (AGY)** | Portable plugin directory (`plugin.json` + `mcp_config.json` / `mcp.json` + `skills/`) + `gemini-extension.json` + `npx skills add` | Observed in Luminara workspace + AGY plugin spec + `gemini-extension.json` | Ships `plugins/luminara-search/` (`plugin.json`, `mcp.json`, `skills/luminara-search/SKILL.md`), `gemini-extension.json`, and updated [SKILL.md](../../skills/luminara-browser/SKILL.md) |
| **Grok Bot & Grok Build** | Native `agent-plugins.org` `1.0.0` marketplace bundle (`plugin.json` + `mcp.json` + `skills/`) + Streamable HTTP / Legacy SSE / `stdio` + OAuth 2.1 | Observed in `https://agent-plugins.org/` + `https://agent-plugins.org/schemas/1.0.0/*.schema.json` + `grok-build.md` | Schema-validated `plugins/luminara-search/{plugin,mcp}.json` + Cloudflare `/mcp` & `/mcp/sse` + OAuth 2.1 |
| **Hermes Agent & Hermes Desktop** | `~/.hermes/config.yaml` (`web.search_backend: exa`, `web.extract_backend: exa`), `~/.hermes/config.yaml` `mcp_servers` (`stdio`/HTTP), plus `@hermes/plugin-sdk` ESM Desktop pane (`plugin.js`) | Observed in `hermes-agent.md` + Hermes docs search | Ships Exa/Tavily drop-in REST (`/v1/exa/*`, `/v1/tavily/*`), `config.snippet.yaml`, `mcp-stdio`, and optional Hermes Desktop `plugin.js` |
| **T3 Code** | Project `.mcp.json` / central `settings.json` (`stdio` or Streamable HTTP/SSE) | Observed via web search & standard MCP harness docs | Ships `.mcp.json` pointing to `python -m forge mcp-stdio --profile adaptive` + Streamable HTTP `:8796/api/agent/mcp?profile=adaptive` |
| **OpenAI Codex, ChatGPT & Dots** | ChatGPT/Codex plugins (`agent-plugins.org` 1.0.0 + `plugins/adapters/codex/.codex-plugin/plugin.json`) + remote Streamable HTTP MCP with OAuth 2.1 PKCE (`/.well-known/openai-apps-challenge` optional verification hook + RFC 9728) | Observed in `chatgpt-codex.md` + `agent-plugins.org` + web search for Dots | Ships `.codex-plugin/plugin.json` + Cloudflare Remote `/mcp` with OAuth 2.1 PKCE + OpenAI `/v1/chat/completions` & `/v1/responses` |
| **Meta Muse AI** | Muse Connector Platform (HTTPS remote Streamable HTTP MCP + OpenAPI 3.1 + OAuth 2.1 PKCE) | Observed via web search summary (Connector URL schema details marked ResidualUnknown until official public docs fetched) | Exposed via Cloudflare Remote `/mcp` + OAuth 2.1 + public OpenAPI 3.1 on Worker |
| **Cursor / Pi / Any Agent** | `.cursor-plugin/plugin.json`, Pi extension (`package.json` `"pi"` + `@mariozechner/pi-coding-agent` schema), MCP Registry `server.json` (`2025-12-11`), Google A2A `/.well-known/agent.json`, IBM/LF ACP `/.well-known/agent.yml`, W3C WebMCP `document.modelContext` | Observed in `pi-exa`, `fastcrw/crw` plugin layout, `2504.16736v3`, `2505.02279v2`, live Nov 2026 WebMCP spec | All manifests shipped and validated in CI (`python -m forge validate-plugins`) |

## 2. Prompt-Cache-Safe Tool Exposure Strategy
- **Local & Remote Adaptive Profile** (`?profile=adaptive`, `mcp-stdio`, Cloudflare `/mcp`, all shipped plugin manifests):
  Exposes a **frozen 2-tool prefix** in `tools/list` (`discover_tools`, `web_search`) so model provider KV-cache hit rates remain near 99% while `discover_tools` retrieves Meta BoR adaptive-K subsets + prerequisite DAG chains on demand.
- **Legacy Loopback Compat** (`POST http://127.0.0.1:8796/api/agent/mcp` without `?profile=`):
  Preserves full `MCP_TOOLS_SPEC` output so all existing Luminara v4 callers and regression tests stay 100% compatible.
