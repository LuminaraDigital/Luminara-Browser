/**
 * Luminara Browser v5.3.0 - Cloudflare Edge Worker, Remote MCP Gateway & Agent Discovery Router
 * Serves /mcp (Streamable HTTP), /mcp/sse + /mcp/messages (Legacy SSE), OAuth 2.1 + PKCE,
 * /api/health, /api/mcp-spec, /.well-known/agent.json, /.well-known/agent.yml, /llms.txt,
 * /llms-full.txt, /robots.txt, and static Warm Atelier Precision portal assets.
 */

import { handleOAuthRoute } from "./oauth21.js";
import { McpSessionDO } from "./session_do.js";
import { SsrfBlockedError } from "./edge_search.js";
import { MCP_PROTOCOL_VERSION, handleLegacySse, handleMcpRequest } from "./mcp_edge.js";
import { BrowserNodeRelay, handleMeshRoute } from "./browserNodeRelay.js";
import { HostedApiDO } from "./hosted_do.js";
import { handleHostedRequest } from "./hosted_api.js";
import { handlePi } from "./pi.js";

export { McpSessionDO, BrowserNodeRelay, HostedApiDO };

const MCP_TOOLS = [
  "browser_list_tabs",
  "browser_open_tab",
  "browser_close_tab",
  "browser_snapshot",
  "browser_act",
  "browser_extract_structured",
  "browser_generative_ui",
  "browser_run_goal",
  "browser_bulk_extract",
  "browser_handoff_resume",
  "browser_dialog",
  "browser_vault",
  "browser_exec_pipeline",
  "browser_playbooks",
  "browser_perception_axtree",
  "webmcp_list_tools",
  "webmcp_call_tool",
  "browser_mutation_guard",
  "browser_workspace",
  "browser_hibernate_tabs",
  "browser_outline",
  "browser_wait",
  "browser_screenshot",
  "browser_schedule",
  "browser_sequence_guard",
  "browser_vrt_isolation",
  "browser_monitors",
  "browser_search_eval",
  "discover_tools",
  "execute_tool",
  "web_search",
  "web_fetch",
  "deep_research",
  "verify_claim",
  "cognitive_memory",
  "search",
  "contents",
  "findSimilar",
  "crawl",
  "extract",
  "websets",
];

const MCP_RESOURCES = [
  "luminara://tabs/live",
  "luminara://ledger/recent",
  "luminara://ledger/verify",
  "luminara://vault/entries",
  "luminara://playbooks/list",
  "luminara://workspaces/list",
  "luminara://mutations/status",
  "luminara://security/sequences",
  "luminara://monitors/runs",
  "luminara://edge/capabilities",
  "luminara://edge/catalog",
];

const V4_TEAM_HUB_ENDPOINTS = [
  "/api/agent/llm/config",
  "/api/agent/llm/ollama",
  "/api/agent/teams",
  "/api/agent/chat",
  "/api/agent/inbox",
  "/api/agent/teach",
  "/api/agent/tabs/focus",
  "/api/agent/lens/compare",
];

const DESKTOP_LIFECYCLE_ENDPOINTS = [
  "/api/agent/desktop/status",
  "/api/agent/desktop/takeover",
  "/api/agent/shutdown",
];

const BUILTIN_BOTS = [
  { id: "pi", name: "Pi", role: "General Assistant" },
  { id: "remy", name: "Remy", role: "Web Researcher" },
  { id: "dana", name: "Dana", role: "Data & Memory Analyst" },
  { id: "team-research", name: "Research Team", role: "Multi-Bot Coordinator" },
];

const CORS_ALLOW_HEADERS =
  "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, X-Luminara-Mesh-Secret, X-Luminara-Account-Id";
const CORS_EXPOSE_HEADERS = "Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate, Retry-After";

const BASE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'";

function withSecurityHeaders(res, extra = {}) {
  const headers = new Headers(res.headers);
  headers.set("Content-Security-Policy", `${BASE_CSP}; frame-ancestors 'none'`);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set(
    "Permissions-Policy",
    "accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()"
  );
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function withCorsAndSecurity(res) {
  return withSecurityHeaders(res, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS,
  });
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  const raw = JSON.stringify(payload, null, 2);
  return withSecurityHeaders(
    new Response(raw, {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(new TextEncoder().encode(raw).byteLength),
      },
    }),
    extraHeaders
  );
}

function textResponse(body, contentType = "text/plain; charset=utf-8", status = 200, extraHeaders = {}) {
  return withSecurityHeaders(
    new Response(body, {
      status,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(new TextEncoder().encode(body).byteLength),
      },
    }),
    extraHeaders
  );
}

function buildAcpAgentYml(origin, version) {
  return [
    "name: luminara-browser",
    "display_name: Luminara Browser",
    `version: ${version}`,
    "protocol: acp-1.0",
    "license: MIT",
    "transports:",
    `  mcp_streamable_http: ${origin}/mcp?profile=adaptive`,
    `  mcp_sse: ${origin}/mcp/sse`,
    `  mcp_messages: ${origin}/mcp/messages`,
    `  agent_card: ${origin}/.well-known/agent.json`,
    `  oauth_protected_resource: ${origin}/.well-known/oauth-protected-resource`,
    `  oauth_authorization_server: ${origin}/.well-known/oauth-authorization-server`,
    "capabilities:",
    "  - web_search",
    "  - web_fetch",
    "  - discover_tools",
    "  - webmcp",
    "  - co_browsing",
    "  - signed_receipts",
    "",
  ].join("\n");
}

export default {
  async fetch(request, env = {}, ctx = {}, extraOpts = {}) {
    try {
      const res = await this._route(request, env, ctx, extraOpts);
      if (request.method === "HEAD" && res.body !== null) {
        return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
      }
      return res;
    } catch (err) {
      if (err instanceof SsrfBlockedError || err?.code === "SSRF_BLOCKED") {
        return withCorsAndSecurity(jsonResponse({ error: err.message, status: "SSRF_BLOCKED" }, 403));
      }
      return withCorsAndSecurity(jsonResponse({ error: "internal_error" }, 500));
    }
  },

  async _route(request, env, ctx, extraOpts) {
    const url = new URL(request.url);
    const path = url.pathname;
    const version = env.APP_VERSION || "5.3.0";
    const chromiumPatchTrack = env.CHROMIUM_BASE || "157.0.8103.78-1.1";
    const portableBinaryBase = env.PORTABLE_BINARY_BASE || "157.0.8103.50-1.1";
    const repo = env.GITHUB_REPO || "https://github.com/LuminaraDigital/Luminara-Browser";
    const localMcp = env.LOCAL_MCP_ENDPOINT || "http://127.0.0.1:8796/api/agent/mcp";

    if (request.method === "OPTIONS") {
      if (path === "/oauth/authorize") {
        return withSecurityHeaders(new Response(null, { status: 204 }), {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        });
      }
      return withSecurityHeaders(new Response(null, { status: 204 }), {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
        "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS,
        "Access-Control-Max-Age": "86400",
      });
    }

    if (path === "/api/windows-release" && request.method === "GET") {
      return windowsRelease(extraOpts.fetchImpl);
    }
    if (path === "/api/pi") {
      return withSecurityHeaders(await handlePi(request, env, extraOpts?.fetchImpl));
    }
    if (path.startsWith("/mesh/")) {
      return handleMeshRoute(request, env);
    }

    const oauthRes = await handleOAuthRoute(request, env, url);
    if (oauthRes) {
      return path === "/oauth/authorize" ? withSecurityHeaders(oauthRes) : withCorsAndSecurity(oauthRes);
    }

    if (path === "/mcp") {
      const mcpRes = await handleMcpRequest(request, env, ctx, extraOpts);
      return withCorsAndSecurity(mcpRes);
    }

    if (path === "/mcp/sse" || path === "/mcp/messages") {
      const sseRes = await handleLegacySse(request, env, ctx, extraOpts);
      return withCorsAndSecurity(sseRes);
    }

    if (path === "/v1" || path.startsWith("/v1/")) {
      return withCorsAndSecurity(await handleHostedRequest(request, env, ctx, extraOpts));
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET, HEAD, OPTIONS" });
    }

    if (path === "/favicon.ico") {
      if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
        const iconReq = new Request(new URL("/icon48.png", url.origin), { method: request.method });
        const iconRes = await env.ASSETS.fetch(iconReq);
        if (iconRes.ok) {
          return withSecurityHeaders(iconRes, { "Cache-Control": "public, max-age=86400" });
        }
      }
      return jsonResponse({ error: "Not found", path }, 404);
    }

    if (path === "/api/health") {
      return jsonResponse(
        {
          status: "ok",
          service: "luminara-browser-edge",
          version,
          chromium_base: chromiumPatchTrack,
          chromium_patch_track: chromiumPatchTrack,
          portable_binary_base: portableBinaryBase,
          mcp_tool_count: MCP_TOOLS.length,
          mcp_resource_count: MCP_RESOURCES.length,
          team_hub_endpoint_count: V4_TEAM_HUB_ENDPOINTS.length,
          builtin_bot_count: BUILTIN_BOTS.length,
          remote_mcp_endpoint: `${url.origin}/mcp`,
          oauth_protected_resource: `${url.origin}/.well-known/oauth-protected-resource`,
          v4_desktop_shell: "Launch-Luminara-v4.cmd",
          desktop_host: "LuminaraBrowser.exe",
          app_user_model_id: "Luminara.Browser.Desktop",
          install_modes: ["v4-desktop-shell", "portable", "per-user-hkcu"],
          browser_mesh: true,
          hosted_api: true,
          custom_domain: env.BROWSER_CUSTOM_DOMAIN || "https://browser.luminarasuite.com",
          suite_url: env.SUITE_URL || "https://luminarasuite.com",
          suite_mcp_endpoint: env.SUITE_MCP_ENDPOINT || "https://luminarasuite.com/api/mcp",
          lsi_url: env.LSI_URL || "https://luminarasi.app",
          colo: request.cf?.colo || "local",
          ts: new Date().toISOString(),
        },
        200,
        { "Access-Control-Allow-Origin": "*" }
      );
    }

    if (path === "/api/mcp-spec") {
      return jsonResponse(
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          version,
          chromium_patch_track: chromiumPatchTrack,
          portable_binary_base: portableBinaryBase,
          local_endpoint: localMcp,
          remote_endpoint: `${url.origin}/mcp`,
          remote_sse_endpoint: `${url.origin}/mcp/sse`,
          oauth_metadata: `${url.origin}/.well-known/oauth-protected-resource`,
          cdp_target: "http://127.0.0.1:9229",
          v4_desktop_shell: "Launch-Luminara-v4.cmd",
          desktop_host: "LuminaraBrowser.exe",
          app_user_model_id: "Luminara.Browser.Desktop",
          desktop_lifecycle_endpoints: DESKTOP_LIFECYCLE_ENDPOINTS,
          v4_team_hub_endpoints: V4_TEAM_HUB_ENDPOINTS,
          builtin_bots: BUILTIN_BOTS,
          hitl_handoff_state: "PAUSED_HUMAN_HANDOFF",
          untrusted_dom_fencing: "<untrusted_page_data>",
          receipt_format: "LUM-<unix_ms>-<sha256[:10]>",
          receipt_signature_scheme: "LUM-SIG-V2 (lum-hmac256)",
          tools: MCP_TOOLS,
          resources: MCP_RESOURCES,
        },
        200,
        { "Access-Control-Allow-Origin": "*" }
      );
    }

    if (path === "/.well-known/agent.json") {
      return jsonResponse(
        {
          name: "Luminara Browser",
          slug: "luminara-browser",
          version,
          chromium_base: chromiumPatchTrack,
          chromium_patch_track: chromiumPatchTrack,
          portable_binary_base: portableBinaryBase,
          repository: repo,
          v4_desktop_shell: "Launch-Luminara-v4.cmd",
          desktop_host: "LuminaraBrowser.exe",
          app_user_model_id: "Luminara.Browser.Desktop",
          install_modes: ["v4-desktop-shell", "portable", "per-user-hkcu"],
          browser_mesh: true,
          suite_url: env.SUITE_URL || "https://luminarasuite.com",
          suite_mcp_endpoint: env.SUITE_MCP_ENDPOINT || "https://luminarasuite.com/api/mcp",
          lsi_url: env.LSI_URL || "https://luminarasi.app",
          local_daemon: "http://127.0.0.1:8796",
          mcp_endpoint: localMcp,
          remote_mcp_endpoint: `${url.origin}/mcp?profile=adaptive`,
          remote_mcp_sse: `${url.origin}/mcp/sse`,
          oauth_protected_resource: `${url.origin}/.well-known/oauth-protected-resource`,
          oauth_authorization_server: `${url.origin}/.well-known/oauth-authorization-server`,
          mcp_protocol_version: MCP_PROTOCOL_VERSION,
          desktop_lifecycle_endpoints: DESKTOP_LIFECYCLE_ENDPOINTS,
          v4_team_hub_endpoints: V4_TEAM_HUB_ENDPOINTS,
          builtin_bots: BUILTIN_BOTS,
          auth_scheme: "OAuth 2.1 + PKCE S256 (Remote Edge) | Loopback Host+UI-Key (Local)",
          hitl_handoff_state: "PAUSED_HUMAN_HANDOFF",
          receipt_prefix: "LUM-",
          receipt_signature_scheme: "LUM-SIG-V2 (lum-hmac256)",
          tools: MCP_TOOLS,
          resources: MCP_RESOURCES,
        },
        200,
        { "Access-Control-Allow-Origin": "*" }
      );
    }

    if (path === "/.well-known/agent.yml") {
      return textResponse(buildAcpAgentYml(url.origin, version), "text/yaml; charset=utf-8", 200, {
        "Access-Control-Allow-Origin": "*",
      });
    }

    if (path === "/llms.txt" || path === "/llms-full.txt") {
      const baseDoc = [
        `# Luminara Browser v${version}`,
        `> Privacy-hardened Ungoogled-Chromium (patch track ${chromiumPatchTrack} · portable binary base ${portableBinaryBase}) fused with the Luminara v4 Warm Atelier Native Desktop Shell (\`Launch-Luminara-v4.cmd\`) and Cloudflare Edge Remote MCP Gateway.`,
        "",
        "## Core Capabilities",
        "- Warm Atelier Precision v4 Native Desktop Shell (`Launch-Luminara-v4.cmd` / `luminara-shell/`): 3-Zone Spatial OS with adaptive Light/Dark modes, 60/120fps `WebContentsView` tabs, working private omnibox, interactive Privacy Shield, saved HTTPS logins, sleeping-tab session restore, and isolated Spaces.",
        "- Studio v5.3 Workspaces (`luminara-shell/`): Scoped single-tab REA Inspector 7.2.0 Studio (288 tools across 19 families, guided workflows, retained-evidence diff), Lens Research Board with time-limited Streamable HTTP MCP selection sharing, Controlled Mail with loopback PKCE OAuth and quote-verified reply review, and Pi Virtual Desktop with LUKS-encrypted Space drives and loopback TLS checkpoints.",
        "- Remote Cloudflare Edge MCP Gateway (`/mcp` Streamable HTTP `2025-06-18` + `/mcp/sse` Legacy SSE): OAuth 2.1 + PKCE `S256` + RFC 7591 DCR, Durable Object session affinity & sliding-window rate limiter, adaptive 2-tool prefix (`discover_tools`, `execute_tool`), zero-key vertical search, and SSRF-hardened fetch.",
        "- PiBot Multi-Bot Teams & Team Hub (`forge/agent_team_hub.py`): Built-in `Pi`, `Remy`, `Dana`, and `Research Team` coordinator with encrypted local LLM config, Approval Inbox, Teach Recorder, and Cross-Tab Live Lens.",
        "- Zero Google Telemetry & Interactive Privacy Shield v3: `.void0` domain trap + `trk:` protocol sink + 30k DNR tracker rules + query-param stripping + eTLD+1 deterministic farbling.",
        "- Simultaneous Co-Browsing: Humans and MCP v2 AI agents share live tabs via `TabLeaseManager` + `MultiplexedCDPPool` (`<1.5ms` RTT) with 1-click Human Takeover.",
        "- Origin-Pinned DPAPI/AEAD Model-Blind Vault, AST Pipeline Sandbox, CAS Playbooks, W3C WebMCP, Sequence Guard & Hermetic VRT.",
        "",
        "## Quickstart & Endpoints",
        `- Repository & Releases: ${repo}`,
        `- Remote Edge MCP (OAuth 2.1): POST ${url.origin}/mcp?profile=adaptive`,
        `- OAuth Protected Resource (RFC 9728): ${url.origin}/.well-known/oauth-protected-resource`,
        `- Local MCP v2 JSON-RPC (${MCP_PROTOCOL_VERSION}): POST ${localMcp}`,
        "- Edge Agent Manifests: /.well-known/agent.json · /.well-known/agent.yml",
        "- Edge MCP Spec: /api/mcp-spec",
      ];
      if (path === "/llms-full.txt") {
        baseDoc.push(
          "",
          `## PiBot Built-in Multi-Bot Teams (${BUILTIN_BOTS.length})`,
          ...BUILTIN_BOTS.map((b) => `- \`${b.id}\` (${b.name}): ${b.role}`),
          "",
          `## v4 Team Hub REST Endpoints (${V4_TEAM_HUB_ENDPOINTS.length})`,
          ...V4_TEAM_HUB_ENDPOINTS.map((ep) => `- \`${ep}\``),
          "",
          `## MCP v2 Tool Inventory (${MCP_TOOLS.length} Tools)`,
          ...MCP_TOOLS.map((t) => `- \`${t}\``),
          "",
          `## MCP v2 Resource Inventory (${MCP_RESOURCES.length} Resources)`,
          ...MCP_RESOURCES.map((r) => `- \`${r}\``),
          "",
          "## CLI Commands",
          "- `Launch-Luminara-v4.cmd` (Start Luminara Native Spatial Desktop Shell)",
          "- `luminara-forge build-portable`",
          "- `luminara-forge build-desktop`",
          "- `luminara-forge install-desktop`",
          "- `luminara-forge uninstall-desktop`",
          "- `luminara-forge desktop-status`",
          "- `luminara-forge agent-daemon --port 8796 --cdp-port 9229`",
          "- `luminara-forge mcp-stdio --profile adaptive`",
          "- `luminara-forge verify-arch`",
          "- `luminara-forge validate-plugins`",
          "- `luminara-forge eval-frontier`"
        );
      }
      return textResponse(baseDoc.join("\n") + "\n", "text/markdown; charset=utf-8", 200, {
        "Access-Control-Allow-Origin": "*",
      });
    }

    if (path === "/sitemap.xml") {
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        `  <url><loc>${url.origin}/</loc></url>`,
        `  <url><loc>${url.origin}/llms.txt</loc></url>`,
        `  <url><loc>${url.origin}/llms-full.txt</loc></url>`,
        "</urlset>",
      ].join("\n");
      return textResponse(xml, "application/xml; charset=utf-8");
    }

    if (path === "/robots.txt") {
      const robots = [
        "User-agent: *",
        "Allow: /",
        "",
        "User-agent: GPTBot",
        "Allow: /",
        "",
        "User-agent: ClaudeBot",
        "Allow: /",
        "",
        "User-agent: PerplexityBot",
        "Allow: /",
        "",
        "User-agent: Bytespider",
        "Disallow: /",
        "",
        `Sitemap: ${url.origin}/sitemap.xml`,
        "",
      ].join("\n");
      return textResponse(robots);
    }

    if (path.startsWith("/api/")) {
      return jsonResponse({ error: "Not found", path }, 404);
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status === 404) {
        return jsonResponse({ error: "Not found", path }, 404);
      }
      const sameOriginFrame = path === "/console" || path === "/console.html";
      return withSecurityHeaders(
        assetRes,
        sameOriginFrame ? { "Content-Security-Policy": `${BASE_CSP}; frame-ancestors 'self'`, "X-Frame-Options": "SAMEORIGIN" } : {}
      );
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
};

// Pin the download to the exact stable tag inspected here. Never substitute the Electron shell.
async function windowsRelease(fetchImpl = fetch) {
  const base = "https://github.com/LuminaraDigital/Luminara-Browser/releases";
  const asset = "Luminara-Browser-win64-portable.zip";
  const head = url => fetchImpl(url, {
    method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(7000),
    headers: { "User-Agent": "Luminara-Browser-Downloads" },
  });
  try {
    const latest = await head(`${base}/latest/download/${asset}`);
    const url = latest.headers.get("location") || "";
    const tag = url.split("/").at(-2);
    const version = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
    if (latest.status !== 302 || !version || url !== `${base}/download/${tag}/${asset}`) throw new Error();
    const [, major, minor] = version.map(Number);
    const pi = major > 5 || (major === 5 && minor >= 3);
    const archive = await head(url);
    if (![200, 302].includes(archive.status)) throw new Error();
    return jsonResponse({ tag, pi, url }, 200, { "Cache-Control": "public, max-age=60" });
  } catch {
    return jsonResponse({ error: "Could not verify the Windows download." }, 503);
  }
}
