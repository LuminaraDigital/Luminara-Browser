# Changelog

## v5.0.0 - Luminara Search & Protocol OS (Unreleased)

- Add runtime brand profiles for LSI and Luminara Suite, tag-ready v5.0.0 notes, and a same-origin hosted console for non-Windows clients.
- Add a visible-plan goal runner for Pi, Remy, Dana, and the Research Team. Send and spend wait on an Approval Inbox card, login and payment pause for the person, and CAPTCHA bypass is refused. Each step has a signed ledger receipt.
- Add a hosted edge API (`/v1/search`, `/v1/contents`, `/v1/findSimilar`, `/v1/crawl`, `/v1/extract`, `/v1/websets`, plus `/v1/exa/*` aliases) with hashed per-tenant keys, quotas, signed citations, SSRF checks, robots.txt decisions, and per-host rate limits. The same tools are on the remote MCP gateway. A staging Wrangler file has no production route.
- Add Protocol Security Firewall (`forge/protocol_security.py`): tool-poisoning scanner, SHA-256 anti-rug-pull pinning, origin-namespace isolation, `ContextDesensitizer`, and `IdentityToolACL`.
- Add W3C WebMCP (`document.modelContext` + `navigator.modelContext`, `waitForToolsUntil`, `AbortSignal`) and RFC-style `agents.json` + OpenAPI-to-MCP compiler (`forge/webmcp.py`, `forge/agents_json.py`).
- Add KV-cache-safe Adaptive Tool Discovery (`forge/tool_discovery.py`) with BoR selectivity bit controller (`[discover_tools, web_search]` frozen 2-tool prefix), Hybrid RRF + collision dampening, and Prerequisite DAG resolver.
- Add 4-primitive Transport-Agnostic MCP Gateway (`forge/mcp_gateway.py`) supporting `python -m forge mcp-stdio`, Streamable HTTP (`2025-06-18`), legacy HTTP+SSE, `prompts`, `sampling`, `resources`, and session-scoped cancellation, plus `forge/plugin_validator.py` and multi-platform plugin adapters (`validate-plugins`).
- Add zero-key Search Discovery (`forge/search_discovery.py`), Tabular RL Tier/Timing Router (`forge/rl_router.py`), 6-Tier Escalating Fetcher (`forge/search_fetch.py`), and Pooled Highlights + `LUM-SIG-V2` Citation Signing (`forge/search_rank.py`).
- Add Bi-Temporal FTS5 Cognitive Memory (`forge/cognitive_memory.py`) with `[t_valid_ms, t_invalid_ms]` cutoff filtering & Ebbinghaus retention, and WAP Semantic Playbook Replay (`forge/wap_replay.py`) with CAS revision locks.
- Add Local-SLM Swarm Research (`forge/swarm_research.py`) with DAG strategies, TTS budgets, BRIDGE fact-conflict verification, Typed `decisions` (`noul`/`choice`/`score`), Local Websets, and PXP steering; plus Drop-In Exa/Tavily/OpenAI Compat REST APIs and delta-deduped Search Monitors (`forge/compat_api.py`).
- Add Cloudflare Edge Remote MCP Gateway (`cloudflare/src/{oauth21,session_do,edge_search,mcp_edge,worker}.js`) with RFC 9728/8414 OAuth 2.1 PKCE, `McpSessionDO` owner-bound SSE/rate limiting (`429`), and strict IPv4/IPv6 SSRF protection (`403`).
- Add Frontier Evaluation Harness (`python -m forge eval-frontier`) with BoR bits, `Decimal` prompt-cache USD savings, temporal-cutoff anti-hallucination, position-swapped judge symmetry, and deterministic no-em-dash CI guard.

## Unreleased (v4 Baseline)

- Add a portable Chromium shared-tab regression and a reproducible 100-page catalog benchmark with per-source results, held-out fixtures and comparison of paired runs.
- Add read-only tab sharing to the portable New Tab page and the v4 shell tab menu. Local REST and MCP clients can read the selected document until takeover, revocation, expiration or navigation.
- Publish typed requests and recovery hints for the six agent operations. Portable writers need an operator-enabled mutation guard and a visible tab to click or type.
- Validate extracted scalar fields, save declarative column mappings and replay them on fresh same-origin documents. Outside agents can delegate failed fields to Pi, cancel their own repair and inspect the linked receipts.
- Add opt-in, origin-limited site batches with durable job credentials, progress cursors, cancellation, resumption and per-source outcomes. Skip the fixed settling delay on verified passive tables.
- Publish each shared connection's own authenticated OpenAPI document. Preserve keyboard focus when Live Tabs refreshes and honor origin cooldowns on HTTP 429 and 503.

- Preserve unreadable or locked profile data across visits and failed writes, and report settings failures in the app.
- Validate each recorded replay step against the current page. Take wheel stops replay and accurate progress distinguishes completed and interrupted runs.
- Keep unsent AI drafts by Space and bot. Home chat defaults to zero live page sources, and receipts match the six-source limit.
- Reopen saved memories in their original Space and clear the previous Space's split view.
- Keep desktop toolbar controls reachable at minimum window width and require the trusted top-level shell for privileged IPC.
- Keep one desktop shell process per profile and restore working Forge help for Windows install and uninstall commands.
- Add Windows Electron regressions and CI lint and dependency-audit gates.
