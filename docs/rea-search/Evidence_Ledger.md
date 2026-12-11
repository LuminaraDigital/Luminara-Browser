# REA v6.5.0 Forensic Evidence Ledger (Luminara Search & Protocol OS v5)

Tags: **OBSERVED** = verified directly by `rea-agents@6.5.0`, live HTTP fetch, or repository inspection. **INFERRED** = deduced from observed schemas/code without server execution. **UNKNOWN** = outside clean-room boundary (`ResidualUnknown`).

## 1. Exa.ai Reverse-Engineering Evidence

| Target Artifact | SHA-256 Digest / Source | REA / Verification Basis | Observed Scope | Epistemic Status |
| :--- | :--- | :--- | :--- | :--- |
| `exa-js@2.30.0` | `root_sha256`: `df42aba3dda4de0f97393fd9dac9541b02591ce89e120276c6bf8616e6d7ad1f` | REA `analyze-javascript-application` (`ev_c543fab6c089f7fd048ff96d2c320ecfcca11e4dc3feada1ef7a766816687164`) | 4 parsed JS files, client SDK routes/types | OBSERVED |
| `exa-mcp-server@3.5.1` | `root_sha256`: `948b73ebeaf051fa0237d905e2b285cfee326a328971b4d9fc30b079c74ffd6f` | REA `analyze-javascript-application` (`ev_45ab705164cc974e9dfdc09230d8e818499f43be7ac400673342fc9ae4acf777`) | 1.79 MB bundle, 143 modules, 3-tool default MCP registry (`web_search_exa`, `web_fetch_exa`, `agent_run`), `?tools=`, `Exa-Beta: dynamic-highlights-2026-08-28` | OBSERVED |
| `exa-spec.json` (`https://exa.ai/docs/exa-spec.json`) | Live fetch (`600,479` B local capture) | Direct OpenAPI inspection | 42 OpenAPI endpoints (`/search`, `/contents`, `/findSimilar`, `/answer`, `/monitors`, `/agent/runs`, `/batches`, `/v0/websets/*`, `/v0/imports/*`, `/v0/webhooks/*`) | OBSERVED |
| Exa Live Docs (`auth.md`, `decisions.md`, `snapshot.md`, `grok-build.md`, `hermes-agent.md`, `claude-web-desktop.md`, `chatgpt-codex.md`, `llms.txt`) | Live fetch (`exa_live/`) | Direct inspection | OAuth 2.1 RFC 9728 (`/.well-known/oauth-protected-resource/mcp`), `decisions` (`noul`/`choice`/`score`), `snapshotAsOf`, platform install guides | OBSERVED |
| Exa closed backend / Next.js webapp chunks / proprietary index | N/A | Clean-room boundary `RU-EXA-BACKEND` | Proprietary ranking weights, crawler infrastructure, Next.js frontend bundle internals | UNKNOWN (`ResidualUnknown`) |

## 2. Reference Repository Evidence (WSL Ubuntu REA `import-reference-source`)

Executed `rea import-reference-source --format json --full-output` inside WSL Ubuntu against shallow reference checkouts in session scratch (`rea_audit/`):

| Repository | Upstream License | Git HEAD | `root_sha256` | Files Indexed | Notable Behavioral Takeaway (Clean-Room Spec Only) | Epistemic Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `exux23/open-scout` | MIT | `548c6606ce05e40b981d894d4e6b3f217286a9c6` | `10fde5fbb9f4fca56d13186fd80633fef0f0cbd04ba91b5b636a232dd808fb66` | 44 entries | SQLite FTS5 + vectors BLOB + RRF + extractive sentence highlights | OBSERVED (WSL REA) |
| `matthewfusco-martechia/oscilla-agent-search` | MIT | `7830af0efded9dfe0d632c461d7b919de8726f5d` | `f580a95de4823e37b7bbe1ade42b7a35660edfe878924f48303246d0b8dc39c7` | 95 entries | Escalating fetch ladder, `domain_trust` scoring, Primary Institution Registry, multi-TTL SQLite cache | OBSERVED (WSL REA) |
| `karust/openserp` | MIT | `0f9eefd2691b47e5e77a8251aa8256b36ce869b2` | `5568f5da99c83dc72a8d5f5cf3252153598fe19a7d3ced2cb075de54ce89b2e3` | 328 entries | Multi-engine browser SERP extraction architecture | OBSERVED (WSL REA) |
| `Aayan-Mishra/Maverick-Search` | MIT | `d892f0c73107755d15cdc7f82ae3065d9f933cc9` | `dcb9acd4241b9cd2dce428c0f35b2551a1b1601949980b44f09ff0e88abb8626` | 6 entries | 3-verb CLI ergonomics (`search`, `fetch`, `answer`) | OBSERVED (WSL REA) |
| `joemccann/pi-exa` | MIT | `efbfd05100547ed435f94d4bba1e77919cf9e681` | `9e90e92db229a020e8cc5f1e2b718a7d442b519bbef85fd5c87611b1da9c629e` | 14 entries | Pi extension packaging (`package.json` `"pi"` + TypeBox) | OBSERVED (WSL REA) |
| `Rakesh1002/unsearch` | Apache-2.0 | `0acdba26caa0be68e350a2a4894aa2f455329dab` | `968ecb6005eeb8263a732201095799dac2835b19e4876931fb72cabf6ffb7cf2` | 408 entries | Clean-room spec inspiration ONLY: Cloudflare DO + KV/Vectorize + `/verify/claim` + signed citation envelope | OBSERVED (WSL REA, Zero code reuse) |
| `ItzCrazyKns/Vane`, `LearningCircuit/local-deep-research`, `miurla/morphic`, `searxng/searxng`, `fastcrw/crw`, `blueewhitee/agent-web-search` | Mixed (MIT / Apache-2.0 / AGPL-3.0 / Unlicensed) | `gh api` / partial | `N/A` (not imported into REA store; AGPL/Unlicensed/skimmed boundary `RU-REPO-CLEANROOM`) | Partial API/file-tree review | Architectural concepts only (`skipSearch` budget, `FocusedIteration`, 600-char model projection, 100 KB cap, 256/512 pooled chunks, weighted reciprocal scoring); zero verbatim code copying | OBSERVED (partial) / UNKNOWN (uncloned internals) |

## 3. Live External Specifications & Literature Basis

- **W3C WebMCP (`https://webmachinelearning.github.io/webmcp/`, Nov 2026 revision `1fb314bc`)**: OBSERVED directly (`document.modelContext`, `waitForToolsUntil`, `getTools`, `executeTool`, `AbortSignal`, `ToolActivatedEvent`, `ToolCancelEvent`, `ToolAnnotations`: `readOnlyHint`, `untrustedContentHint`, `consequentialHint`, `debugging`).
- **Agent Plugins `1.0.0` (`https://agent-plugins.org/schemas/1.0.0/{plugin,mcp}.schema.json`)**: OBSERVED directly (`additionalProperties: false`, strict `name`/`cwd` patterns, banned `PLUGIN_ROOT`/`PLUGIN_DATA` env keys, `oneOf` `stdio`/`streamable-http`/`sse`, reverse-domain `extensions`).
- **13 Unique Frontier Research Papers (15 PDFs attached in session, 2 duplicates)**: RAG-MCP (`2505.03275v1`), Semantic Tool Discovery (`2603.20313v1`), Dynamic ReAct (`2509.20386v1`), Meta BoR (`2605.24660v2`), Toollery (`2609.22218v1`), Alibaba Cloud MCP Gateway (`2607.15593v2`), RL Agentic Search (`2510.16724v2`), Deep Research Survey (`2512.02038v1`), Autonomous Research Agents (`2508.12752v1`), Deep Search Agents (`2508.05668v3`), Agentic Deep Research (`2506.18959v3`), AI Agent Protocols (`2504.16736v3`), Agent Interop Security (`2505.02279v2`).
