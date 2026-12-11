# Clean-Room Boundary & License Compliance Policy (Luminara Search & Protocol OS v5)

Luminara Browser is licensed under **MIT** (`LICENSE`, `pyproject.toml`). Every runtime module shipped inside `chromium-forge/`, `luminara-shell/`, `cloudflare/`, `desktop/`, and `plugins/` MUST remain 100% MIT-pure clean-room code with `dependencies = []` in `pyproject.toml`.

## Repository Classification & Boundary Rules

| Reference / Target | Upstream License (Observed) | Policy in Luminara v5 | Allowed Use | Prohibited Use |
| :--- | :--- | :--- | :--- | :--- |
| `luminara-browser` (`this repo`) | MIT | Core runtime | Direct implementation in pure Python stdlib, TS/JS, Rust | Non-stdlib imports in `forge/*.py` (`arch_ratchet.py`) |
| `exux23/open-scout` | MIT | Clean-room inspiration | SQLite FTS5 + vector BLOB hybrid index concepts, extractive sentence highlights | Verbatim copy without attribution |
| `matthewfusco-martechia/oscilla-agent-search` | MIT | Clean-room inspiration | Escalating fetch ladder, `domain_trust`, Primary Institution Registry, multi-TTL SQLite cache | `adapters/cloudflare_bypass.py` (anti-bot/CAPTCHA bypass strictly forbidden) |
| `karust/openserp` | MIT | Clean-room inspiration | CDP real-browser SERP extraction architecture over Luminara CDP | Bundling Go/Rod runtime |
| `ItzCrazyKns/Vane` | MIT | Clean-room inspiration | Upfront query classifier (`skipSearch` + verticals), speed/balanced/quality budgets | Heavy Next.js shell / mandatory SearXNG |
| `LearningCircuit/local-deep-research` | MIT | Clean-room inspiration | Progressive entity exploration loop, zero-key arXiv/PubMed/GitHub/Wiki connectors | LangChain/FAISS heavy deps in core |
| `Aayan-Mishra/Maverick-Search` | MIT | Clean-room inspiration | 3-verb CLI ergonomics (`search`, `fetch`, `answer`) | Hardcoded paid Exa API dependency |
| `joemccann/pi-exa` | MIT | Clean-room inspiration | `@mariozechner/pi-coding-agent` TypeBox extension packaging | Hardcoded paid Exa API dependency |
| `Rakesh1002/unsearch` | Apache-2.0 | Clean-room spec only | Cloudflare Worker + Durable Object + KV/Vectorize + `/verify/claim` + signed citation envelope concepts | Copying any Apache-2.0 source lines |
| `miurla/morphic` | Apache-2.0 | Clean-room spec only | Model-facing 600-char projection vs UI-facing rich payload split | Copying any Apache-2.0 source lines |
| `fastcrw/crw` | AGPL-3.0 | Clean-room spec ONLY | Fast-HTTP + SPA heuristic before CDP, streaming HTML cleaning | Zero code copying or linking |
| `searxng/searxng` | AGPL-3.0 | Clean-room spec / optional external HTTP sidecar | Reciprocal engine-weighted scoring & circuit-breaker concepts; optional `LUMINARA_SEARXNG_URL` HTTP call | Zero code copying or bundling |
| `blueewhitee/agent-web-search` | **UNLICENSED in git** (MIT badge in README, missing `LICENSE` file) | Clean-room spec ONLY | Dual per-URL/batch deadlines, 100 KB HTML cap, 256/512 pooled chunks | Zero code copying until upstream adds `LICENSE` |
| `https://exa.ai/` (`exa-js@2.30.0`, `exa-mcp-server@3.5.1`) | Proprietary / MIT SDK | Clean-room public contract parity | Wire-compatible REST routes (`/v1/exa/*`), consolidated MCP profile, `decisions`, `snapshotAsOf`, dynamic highlights concept | Zero proprietary SaaS scraping/cloning beyond public API shape |

## Security & Safety Non-Negotiables
1. **Zero CAPTCHA or Anti-Bot Bypass**: Any verification wall, login wall, MFA, or payment gate MUST return `PAUSED_HUMAN_HANDOFF` cleanly.
2. **Untrusted Content Fencing**: All fetched web content, untrusted WebMCP tool outputs (`untrustedContentHint: true`), and search snippets pass through single-pass injection scrubbing and `<untrusted_page_data>` / `<<LUMINARA_UNTRUSTED_PAGE>>` fencing.
3. **SSRF & Secret Guardrails**: Every outbound HTTP/webhook/OpenAPI/`agents.json` fetch uses canonical SSRF IP/port validation and `LuminaraRedactor` egress scrubbing.
