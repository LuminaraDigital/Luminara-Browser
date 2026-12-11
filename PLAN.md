# Luminara Search & Protocol OS v5: 8-Phase Implementation Plan (Phases 0 to 7)

## Goal Restatement
Turn Luminara Browser v4.0.0 into a 100% MIT-pure, zero-dependency universal AI agent search & browser execution OS (`$0` local cost) that connects natively to Claude, Antigravity, Grok Bot/Build, Hermes Agent/Desktop, T3 Code, OpenAI Dots/Codex, Meta Muse AI, Cursor, and Pi, while outperforming Exa.ai on prompt-cache efficiency, adaptive tool discovery, live JS/WebMCP/`agents.json` execution, RL routing, cognitive temporal memory, local-SLM swarm research, and cryptographic safety.

## Testable Definition of Done (DoD)
- [x] **Phase 0**: Feature branch `feat/luminara-search-protocol-os-v5` active; pre-existing dirty files preserved; `.env.example` updated; clean-room REA ledger (`docs/rea-search/*`) grounded with zero fabricated IDs; baseline tests (`174/174`) & `verify-arch` green.
- [x] **Phase 1**: `protocol_security.py` (tool poisoning scanner, SHA-256 anti-rug-pull pinning, namespace isolation, PII ContextDesensitizer, IdentityToolACL), `webmcp.py` (Nov 2026 `document.modelContext` + legacy `navigator.modelContext` + `waitForToolsUntil` + `AbortSignal` + `consequentialHint`/`untrustedContentHint` gates), and `agents_json.py` (`/.well-known/agents.json` + deterministic 1:1 OpenAPI-to-MCP compiler + SSRF guard) implemented & tested (`ponytail-review` passed).
- [x] **Phase 2**: `tool_discovery.py` (Unified Registry + Offline Intent Manuals w/ 8 random negatives + RE-Agent ID normalization + Hybrid RRF w/ collision guard + Meta BoR Adaptive-K selector + Prerequisite DAG Knowledge Cache + 64-entry LRU), `mcp_gateway.py` (stdio + Streamable HTTP + legacy HTTP+SSE, all 4 MCP primitives incl. `prompts` & `sampling`, `notifications/cancelled`, frozen 2-tool KV-cache-safe `?profile=adaptive` prefix), `plugin_validator.py` + official `agent-plugins.org` `1.0.0` manifests + platform adapters (Claude, Antigravity, Grok, Hermes, T3 Code, Codex, Cursor, Pi, `server.json`, A2A, ACP) implemented & tested (`ponytail-review` passed).
- [x] **Phase 3**: `search_discovery.py` (zero-key vertical APIs: arXiv, PubMed, GitHub, Wiki, CrossRef/OpenAlex + local open tabs/workspace + CDP SERP w/ circuit breakers), `search_fetch.py` (6-tier escalating ladder `T0a`..`T3`, multi-TTL SQLite cache + `snapshotAsOf`/`maxAgeHours`, 100 KB HTML cap, zero CAPTCHA bypass), `rl_router.py` (Contextual Bandit / Tabular RL per-domain tier + timing router w/ SimpleTIR void-turn filter & StarPO-S entropy guard), `search_rank.py` (injection scrub, `domain_trust`, cross-result pooled 256/512 highlights, Morphic 600-char model projection, `LUM-SIG-V2` signed citation envelopes) implemented & tested (`ponytail-review` passed).
- [x] **Phase 4**: `cognitive_memory.py` (4-stage Consolidation, FTS5 + vector BLOB + `[t_valid_ms, t_invalid_ms]` indexing, conflict `ADD`/`UPDATE`/`MERGE`, Ebbinghaus forgetting + `store_snippet`/`clean_memory`/`summarize_trace`) and `wap_replay.py` (Teach Mode -> WAP semantic fallback CAS playbooks) implemented & tested (`ponytail-review` passed).
- [x] **Phase 5**: `swarm_research.py` (Parallel/Sequential/Backtracking DAG planner, Dual-Axis TTS budget, Local-SLM worker swarm + Pooled Judge, BRIDGE fact-conflict verifier, Typed `decisions` [`noul`/`choice`/`score`], Local Websets, PXP steering), `compat_api.py` (drop-in `/v1/exa/{search,contents,findSimilar,answer,monitors}`, `/v1/tavily/{search,extract}`, `/v1/{chat/completions,responses}`, `/api/agent/verify/claim` + delta-deduped search monitors), and `agent_tools_v5.py` wired cleanly & tested (`ponytail-review` passed).
- [x] **Phase 6**: Cloudflare Edge Remote MCP Gateway (`cloudflare/src/{oauth21,session_do,edge_search,mcp_edge,worker}.js`, `wrangler.toml`) implementing RFC 9728 OAuth 2.1 PKCE, Durable Object session affinity + SSE Pub/Sub + rate limiting (`429`), SSRF blocklist (`403`), frozen 2-tool adaptive MCP over Streamable HTTP + SSE, tested via `node --test cloudflare/tests/edge_gateway.test.mjs` and `wrangler deploy --dry-run` (`ponytail-review` passed).
- [ ] **Phase 7 & Final Release Gate**: `frontier_eval.py` (BoR bits, Hit@K/MRR/FC@10, natural-replay Prompt-Cache Hit Rate + Decimal USD, Visit/Search ratio, Search Redundancy, Evidence Utilization, KPR/KPC, Logical Coherence, Position-Swapped De-Biased Judge, deterministic no-em-dash check), updated docs (`README.md`, `CHANGELOG.md`, `docs/architecture-100x.md`, `docs/feature-map.md`, `skills/luminara-browser/SKILL.md`), live real-user end-to-end proof, `thermo-nuclear-code-quality-review`, `pstack` audit, full CI parity build/test/security/shell gate, and written rollback plan.
- [ ] **One-Way Door Hold**: Local feature branch `feat/luminara-search-protocol-os-v5` ready for review; explicitly awaiting user approval before push, merge to `main`, or live `wrangler deploy`.

## Risks, Assumptions & Approval Boundaries
- **Assumptions**:
  1. Core `chromium-forge/forge/*.py` remains 100% pure Python `>=3.11` stdlib (`dependencies = []`, `arch_ratchet.py`); dense neural vectors leverage local Ollama `/api/embeddings` via stdlib HTTP with deterministic stdlib TF-IDF/BM25 fallback offline.
  2. Bare `POST /api/agent/mcp` preserves full `MCP_TOOLS_SPEC` for v4 backward compatibility; `?profile=adaptive`, `mcp-stdio`, plugin manifests, and Cloudflare `/mcp` serve the frozen 2-tool KV-cache-safe prefix.
  3. Live Meta Muse / OpenAI Dots internal cloud schemas not publicly published remain marked `ResidualUnknown` while covered by standard OAuth 2.1 + Streamable HTTP MCP + OpenAPI 3.1.
  4. Note on skills: `skills/luminara-browser/*` remains byte-locked to host mirrors per `test_luminara_core_pillars.py`; v5 skill docs live in `plugins/luminara-search/skills/luminara-search/SKILL.md`.
- **Risks & Mitigations**: Zero-key SERP rate limits -> vertical APIs + local cache + circuit breakers (zero CAPTCHA bypass); line-count ceiling (1,000L) -> all new modules `< 650`L; Cloudflare edge abuse -> OAuth 2.1 + DO rate limiter + SSRF blocklist.
- **One-Way Doors (Blocked Pending Approval)**: Push to GitHub remote, merge to `main`, live `wrangler deploy`, package publish, destructive file deletion.
- **Two-Way Doors (Auto-Executed with Gates)**: Feature branch commits, new stdlib Forge modules/tests, `plugin.json`/`mcp.json` manifests, `wrangler deploy --dry-run`, wheel install test.

## Phase Gate Evidence Log (v5)
| Phase | Status | Gate Checks & Counts | Reviewer Verdict | Commit |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 0** | Done | `verify-arch` (77 modules, 0 violations), `unittest` (174/174 OK, 224.2s), WSL REA (6 repos imported) | APPROVE (Phase 0 Ponytail Reviewer) | `8073ecb` |
| **Phase 1** | Done | `verify-arch` (79 modules, 0 violations), `verify-rea --static-only` (21/21), `verify-upstream-patches` (4/4), `unittest` (194/194 OK, 200.6s, 0 skips) | APPROVE after 7 security/edge fixes (Phase 1 Ponytail Reviewer) | `a41ec04` |
| **Phase 2** | Done | `verify-arch` (83 modules, 0 violations), `validate-plugins` (12/12 OK), `verify-rea --static-only` (21/21), `verify-upstream-patches` (4/4), `benchmark-100x` (OK), `unittest` (217/217 OK, 197.1s, 0 skips) | APPROVE after 7 fixes + optional hardening (Phase 2 Ponytail Reviewer) | `e2ad3e7` |
| **Phase 3** | Done | `verify-arch` (87 modules, 0 violations), `validate-plugins` (12/12 OK), `verify-rea --static-only` (21/21), `verify-upstream-patches` (4/4), `unittest` (224/224 OK, 257.8s, 0 skips) | APPROVE after 6 fixes + model_view fence fix (Phase 3 Ponytail Reviewer) | `05a8943` |
| **Phase 4** | Done | `verify-arch` (89 modules, 0 violations), `validate-plugins` (12/12 OK), `verify-rea --static-only` (14/14), `verify-upstream-patches` (4/4), `unittest` (243/243 OK, 256.4s, 0 skips) | APPROVE after secret/PII scrubbing, close() guard, CAS & MCP compat fixes (Phase 4 Ponytail Reviewer) | `2fad915` |
| **Phase 5** | Done | `verify-arch` (91 modules, 0 violations), `validate-plugins` (12/12 OK), `verify-rea --static-only` (14/14), `verify-upstream-patches` (4/4), `unittest -W error` (256/256 OK, 222.1s, 0 skips) | APPROVE after 5 required + 6 optional hardening fixes (Phase 5 Ponytail Reviewer) | `c3db056` |
| **Phase 6** | Done | `node --test cloudflare/tests/edge_gateway.test.mjs` (8/8 pass, 146.8ms), `wrangler@4 deploy --dry-run` (79.37 KiB / gzip 20.60 KiB w/ `McpSessionDO`), `verify-arch` (99 files, 0 violations), `test_luminara_core_pillars` + `test_mcp_gateway` (15/15 OK) | APPROVE after 10 required + 5 optional OAuth/DO/SSRF fixes (Phase 6 Ponytail Reviewer) | `2d8e999` |
| **Phase 7** | Done | `verify-arch` (92 modules, 100 files, 0 violations), `validate-plugins` (12/12 OK), `eval-frontier --offline` (`hit_at_1=1.0`, `mrr=1.0`, `avg_bor_bits=2.6025`, `0` future leakage, swap symmetry OK), live `mcp-stdio` & HTTP (`200`/`400`/`403`/`404` & `SUPPORTED`), `unittest -W error` (260/260 OK, 217.5s, 0 skips) | APPROVE after 3 required + 5 optional fixes (Phase 7 Ponytail Reviewer) | Pending -> next commit |
| **Final Release Gate** | Pending | | Pending | Pending |

---

# Historical Release Plan: Shared-tab and repeat scraping implementation

Branch `codex/shared-tab-throughput` started at `47583f1` with the prior agent API and task plan in the working tree. Preserve that exact facade as the baseline. The older audit evidence below belongs to a separate release.

An external agent should read the tab the person shared and stop acting when the person takes over.
Pi should repair a failed read-only extraction within a specified budget and return a verified recipe.
A repeated batch should return current records after interruptions and expose per-source outcomes.
Compare correct unique rows per minute with today's bulk implementation on the same fixtures.

## Testable definition of done

- [x] Python client and MCP exercise a visible marker on both launch paths with isolated profiles.
- [x] Two sessions have distinct grants. Revocation stops queued actions. Closed or replaced targets invalidate grants.
- [x] Six operations have typed contracts, explicit outcomes and negative tests.
- [x] Scalar validation and recipe replay return fresh data. Bounded Pi repair passes a second page.
- [x] A 100-page batch resumes without missing or duplicating records.
- [x] Ten paired cold/warm trials report median and range, p95 duration, exact precision and recall, failed URLs, memory and model use. Precision and recall each reached 100% and matched baseline. No unintended mutations.
- [x] Every phase has reproducible install, lint, typecheck, unit/integration, production build and independent review evidence.
- [x] Final review, pstack, CI, security, accessibility, performance, docs, changelog and rollback gates have current evidence.

## Build loop phases

1. Run the live portable-client test, six existing API tests and strict suite. Freeze a seeded baseline with the existing bulk engine. Review and commit the harness.
2. Type the API and bind sessions to grants across REST and MCP. Add the opt-in shell adapter and demonstrate both launch paths.
3. Add precise validation, fresh read-only recipe replay and bounded Pi repair. Compare cold and repeat behavior.
4. Implement bounded, resumable batches, profile both paths and retain changes with measured benefit.
5. Run held-out paired trials and both clients, fresh full review, pstack and final release checklist. Use local builds and Cloudflare dry run for deployment preparation.

Detailed dependencies and acceptance tests are in [the implementation plan](tasks/plan.md). The runtime spans the Python stdlib Forge daemon, Rust Win32 supervisor and Electron/React/TypeScript shell using npm, Vite and esbuild. CI runs on Windows and Ubuntu. Wrangler serves the Worker and static portal. Provider keys and optional agent authentication are configured through the existing environment template or desktop settings.

Risks and assumptions: the primary metric is warm repeated extraction under equal origin limits; the recorded ratio may fall below 100×. Any release claim requires measured results. Use disposable fixture profiles and fresh install directories. Human takeover can stop pending actions, while a dispatched action may already have reached the page. Feature-branch commits stay local during preparation. Hosted CI evidence requires a remote run of this revision. Never reuse the historical evidence below for these gates.

## Current run evidence

- Phase 0 inventory completed. `py -0p` outside the sandbox lists Python 3.12 and 3.11. The isolated test can use the existing portable Chromium binary. A separate Codex runtime also has Python 3.12.
- Frozen baseline commit: `34e88c148c632a376d67e76063940d7518452313`. The benchmark records its module hashes and seed alongside the rows. Keep later candidate trials on the same seed sequence.
- `py -3.12 -W error -m unittest discover -s tests -p test_agent_native_api.py -v` from `chromium-forge`: 6/6 passed. `py -3.12 -m unittest discover -s tests -p test_shared_tab_live.py -v`: one live test passed in 3.545 seconds, zero skips. The click was queued at the external client. This test does not exercise an in-flight server action or the v4 launcher.
- Independent Phase 0 reviewer used the installed Ponytail skill because a standalone ponytail-review command was unavailable. Findings covered reproducible revision, gate ledger and final evidence. A fresh reviewer will apply thermo-nuclear-code-quality-review to the full diff. Pstack will check observable behavior, boundary validation, atomic state changes and unnecessary abstraction.
- Gate commands: shell `npm ci`, `npm run lint`, `npm run typecheck`, `npm audit --audit-level=high`, `npm run build`, `npm run smoke`; Forge `py -3.12 -W error -m unittest discover -s tests -v` and wheel checks from CI; desktop `cargo test` and `cargo build --release`; Worker `wrangler deploy --dry-run`. Record each executed result below. Stop after three consecutive failures of one check.
- Approval boundaries: ask before pushing to main, merging, deploying to production, running database migrations or deleting user files.
- Clean archive gate at `34e88c1`: npm installed 83 packages, audited 84 and found zero vulnerabilities. Lint and typecheck passed. Build passed on approved retry after sandbox access denied. Vite produced 301.39 kB JS (89.48 kB gzip) and 21.56 kB CSS (4.85 kB gzip). All five smoke stages passed. Rust passed 14 tests and a locked release build. Wrangler dry run packaged six assets and a 5.17 KiB gzip Worker.
- First strict suite: 100 tests, five failures. Four shared the architecture reachability check during harness integration. The fifth found external skill drift. Added benchmark CLI entry points and ran standalone wheel checks against 65 reachable modules. With explicit permission, verified the three installed skill documents against the prior Git blob, backed each up as `SKILL.md.pre-34e88c1.bak`, synced the current repo copy and verified SHA-256.
- Phase 1 added a regression for allowed external interaction verbs. All seven facade tests passed. Independent reviewer ran the shared-tab test with a fixture bearer token and confirmed takeover rejection.
- First 100-page calibration pair: cold 400/400 correct in 14.640 s, warm 400/400 in 14.021 s, with zero retries and mutations. Same-origin throttling has a 50 ms minimum request interval. The final comparison requires held-out, instrumented runs.
- Strict suite after corrections: 104 tests passed in 95.374 s, zero skips. The independent Ponytail re-review cleared the oracle, comparison, sampled process memory and native action allowlist after fixes. Its focused rerun passed 3 oracle/comparison tests and 7 API tests. The fixture counts offline model calls and measures sampled RSS across the daemon and browser processes. Raw per-page calibration records are in `chromium-forge/outputs/catalog-baseline-100`.
- Exact phase commit `3feafa6`: clean npm install, lint, typecheck, audit, production build and five real shell smoke stages passed on first attempts. Rust 14/14 and release passed. Wheel, source and standalone checks passed, 66/66 Forge modules reachable. Worker dry run passed (6 assets). Exact-archive strict suite ran 104 tests in 116.854 s, one launcher test skipped because only the browser's App directory had been copied. Copied the portable PowerShell launcher and ran the skipped AST test separately: 1/1 passed. The worktree strict suite had already exercised it. Local historical secret scan and exact archive scan each flagged five synthetic fixtures and one empty build setting; no actionable credential was identified in that scope.
- Frozen held-out baseline: 10 pairs × 100 pages × 4 rows, seed 4912, 4-worker limit, Chrome 157.0.8103.50, Python 3.12.16. All 8,000 records correct, no duplicates, failed sources, retries, source mutations, model calls or tokens. Cold median 1,629.00 correct rows/minute, p95 16.248 s; warm median 1,695.78, p95 16.233 s. Maximum sampled aggregate RSS 664.37 MiB. Raw rows, module hashes and sample counts are in `chromium-forge/outputs/catalog-baseline-frozen`. Some baseline samples overlapped isolated gates on the same machine. Repeat paired runs under controlled load for a release claim.

| Release item | Status for this revision | Required evidence |
|---|---|---|
| Clean build and tests | Pending | Clean install, typecheck, lint, production build, full test logs |
| Security | Pending | Redacted history scan, dependency audit, grants, input and origin tests |
| UI/error handling | Pending | Loading, empty, partial, failure and takeover in isolated app |
| Performance | Pending | Bundle and query counts, memory, measured cache/replay benefit |
| Accessibility | Pending | Keyboard-only flow, accessible names and minimum-width layout |
| Config and CI | Pending | Environment docs, Worker dry run, hosted CI on exact revision |
| Docs and rollback | Pending | README, changelog and demonstrated fallback |

### Phase 2 live checks

- The portable host retains its trusted local CDP integration for existing clients. Outside agents receive a separate loopback URL, document-bound token and opaque tab ID. Processes allowed to access raw CDP remain trusted. The v4 shell uses a private stdio child and shares only the selected WebContentsView.
- `py -3.12 -W error -m unittest discover -s tests -p test_portable_session.py -v` initially found a click reported as completed on a hidden tab even though no input reached the fixture. After adding a visibility check, 4/4 passed in 20.770 s. Independent page-state checks verified the foreground click, cross-tab isolation and a real queued request denied after revocation.
- The Electron smoke initially failed twice while reading the fixture. Replaced the missing DOM table collection with the supported table lookup. The third `npm run smoke` passed 5/5 with zero console errors. Python REST and MCP read the same visible marker, a second tab at the same URL stayed private, and takeover and navigation revoked access. The lint gate also passed after two corrections. Verified launch layout is the v4 checkout launcher with Python 3 and the adjacent Forge tree.
- Scoped sidecar subprocess tests passed 2/2. The typed agent API and live HTTP contract passed 11/11. Independent review and the complete phase gate are pending.
- The isolated portable supervisor launched the bundled MV3 New Tab page. Its share, copy and revoke controls produced the expected catalog row through a separate client, rejected writes and returned HTTP 401 after revocation. The fixture intercepted clipboard writes.
- Independent review found guard lifetime, in-page takeover, cross-session diagnostics and scoped tool schema defects. Writable portable grants now require an operator-enabled mutation guard. Scope tests verify that a grant leaves the operator's guard intact. Structured MCP extraction retains the projection and validation results. The hardware Escape test and blocked-response confidentiality check passed in the six-test live suite (30.265 s). The browser harness now tolerates Windows briefly locking its new DevToolsActivePort file.
- The wheel's first standalone architecture check found the Electron sidecar unreachable. The new `python -m forge shell-bridge` command is the actual Electron entry point. Installed-wheel checks passed 11/11, covering all 70 modules. Rust passed 14/14 plus a locked release build and executable diagnostics. The Worker dry run included six assets and a 5.17 KiB compressed Worker. The clean shell archive passed install, lint, typecheck, audit, build and its first live smoke. Later changes to the MCP tool error response and sidecar invocation require another smoke run.
- Strict suite after the first review corrections passed 119/119 in 149.200 s. The Windows startup retry changed the harness file hash outside the timed region. The comparison utility requires identical harness hashes. Use the corrected harness for both arms of any new paired comparison and preserve the original baseline evidence.
- The independent reviewer cleared all findings after inspecting the dedicated CDP isolation world, the guard acknowledgement flag and the corrected MCP smoke assertion. Readiness regressions passed 2/2. Presence and portable scope tests passed 4/4 and 7/7. The clean shell gate repeated all six commands successfully with zero reported vulnerabilities and a 301.39 kB renderer (89.48 kB gzip). See `.research/phase2-shell-3feafa6-03/phase2-shell-evidence.md` and `.research/phase2-infra-3feafa6-02/phase2-infra-evidence.md`.
- The full strict gate after final production fixes passed 122 tests in 202.042 s with zero skips. A focused follow-up verified native closed-target invalidation in 9.838 s. The reviewer inspected both hosts' close regressions.
- Final Phase 2 close assertions passed both launch paths. Shell gate logs are in `.research/phase2-shell-close-01`. Commit `02d1f5c` contains the reviewed feature.

### Phase 3 extraction checks

- A real external Python client taught SKU and integer quantity on a shared tab, replayed its saved recipe after a quantity changed from 12 to 31, detected a renamed column, invoked Pi and verified the repaired recipe against different records in a second document. The live workflow and both scoped contract tests passed 3/3 in 6.416 s. Parent and child receipts were checked against the ledger.
- The v4 clean shell gate passed all six commands, including a real Electron fixture using ordinary Python and MCP clients. The local repair path made zero model calls. Provider tests use controlled responses; their token figures describe conservative reservations.
- First Phase 3 strict suite passed 145/145 in 166.821 s. The clean wheel passed all 11 installed checks (74 modules), Rust passed 14 tests and its locked release build, and Wrangler packaged six assets in its dry run. Independent review found side effects in the legacy capture, absent and truncated cells being presented as complete, a missing OpenAPI repair precondition and native operator takeover failing to cancel a pending repair. Corrections are being verified on both hosts. The live cancellation checks passed 2/2 in 7.905 s.
- Independent re-review cleared the pure portable capture, typed constraints, malformed provider responses, isolated takeover, shell and portable truncation checks and multi-source evidence. A live 61-row fixture exceeded the parser cap. Typed extraction diagnosed that source and preserved the second site's validated row (1/1 in 6.931 s). Electron independently verified cell-width, row-shape and row-limit failures. Failed captures yield no verified recipe. The caller can fall back to the original raw extraction by omitting the schema and recipe.
- Final phase commit `314ffd5`: strict Python 153/153 in 199.965 s. The six shell checks passed with real Electron. The clean wheel passed 11 installed checks. The exact snapshot manifest and evidence are in `.research/phase3-final-exact-01`.

### Phase 4 batch checks

- The real portable SDK started 100 distinct pages with one duplicate URL, rejected a second grant's attempt to read the job, cancelled partway, reconnected and resumed. All 400 expected records arrived exactly once from 100 source outcomes, without mutation (1/1 in 11.021 s). The first attempt hit a limit applied before deduplication. The corrected limit admits 100 distinct sources and bounds input to 1,000 entries. Crash recovery in a separate process retained the first 13 committed results out of 100. A permanently failing source remained visible and the other 99 records were unique.
- On a 24-page calibration, removing the fixed wait on verified passive content returned every expected row with zero model calls, retries or unintended mutations. The first warm pair measured 2.26×; subsequent calibration had substantially different baseline timing. The ten-pair held-out comparison determines the release number. Per-source timings are in `chromium-forge/outputs/static-profile-{off,on}-v2`.
- First full strict Phase 4 gate passed 165 tests in 194.498 s. Reviewer findings led to enforcing the sequence guard on queued source reads, interrupting slowly streaming responses, retaining completed jobs under a byte quota, committing final job state with the last source and recording incomplete captures as failures. Independent regressions passed 11/11 batch and 4/4 static-path cases. Actual launcher calibrations both produced 400/400 correct per mode, zero retries and zero mutations. Independent phase review cleared the corrected implementation.

The exact Phase 4 archive at `ed9b0ba` passed 170 strict Python tests in 246.648 seconds with zero skips. A separate clean installation of the wheel exercised all 11 CI commands and 77 reachable modules. Rust passed 14 tests, Clippy with warnings denied, a locked optimized build and packaged executable diagnostics. The clean shell passed install, lint, typecheck, dependency audit, production build and both real Electron smoke sessions. The Worker dry run packaged six assets at 5.17 KiB gzip. Commands, hashes and output are in `.research/release-ed9b0ba/strict.log`, `.research/phase4-infra/evidence.md` and `.research/phase4-shell-release/evidence.md`.

### Phase 5 release verification

The fresh thermo-nuclear-code-quality-review and independent pstack pass identified three issues during the release gate. The portable tab list could lose keyboard focus on refresh. A 503 response could bypass a site's requested retry delay. Discovery accepted some invalid batch requests and scoped REST clients lacked a grant-specific description. Regression checks and the final rerun must include these cases.

- `829aeb6` restores focus after refresh and modal dismissal, propagates 429 and 503 cooldowns through both readers, and exposes an authenticated, grant-filtered OpenAPI document. The fresh reviewer independently passed four contract and cooldown regressions. The 90-second origin cooldown fixture recorded one request. Pstack traced the keyboard workflow, grant boundary, cursor queries, build configuration and rollback.
- The Phase 5 Ponytail reviewer caught a compatibility issue for the loopback operator without a passport. `8223bfe` advertises synchronous scraping in that configuration and durable batches when the operator configures a passport. Scoped endpoints always require a bearer. The reviewer independently ran the two-configuration HTTP regression and the three scoped-contract tests, then signed off. Pstack independently cleared both of its original findings on the corrected revision.
- The first held-out comparison used byte-verified source from `3feafa6` and `ed9b0ba`. The ten paired ratios had medians of 1.818× cold and 2.055× warm. Each arm returned 8,000/8,000 correct rows with no duplicates, failed sources, retries, unintended mutations or model calls. An earlier initialization-only Windows fix was applied to the reference harness so both arms had identical timing and scoring code. See the throughput report for arm order, dispersion and launcher trials.
- With user approval, the current remote main at `37ff103` was integrated locally on `codex/shared-tab-release`. Merge `0a75cc9` preserves the upstream splash, Windows file-URL normalization and trusted sender checks alongside replay, takeover and shared tabs. The fresh reviewer inspected the entire delta against that main revision. The first 360-pixel keyboard fixture omitted the Enter character. A real Chromium event trace confirmed that sending the character produced the native keypress and click. Test revision `a964c67` passed that fixture in 10.688 seconds, including restoration after the shared tab disappeared.
- On the integrated revision, full-redaction Gitleaks scans of the tracked tree and 23 reachable commits found the six previously triaged matches. Five are synthetic test fixtures and one is an empty build setting. The tracked-file safety check passed all 503 files. The archived Worker passed 19 local integration requests covering real assets, discovery, error routes, security headers and read-only CORS. Evidence is in `.research/release-readiness-a964c67`.
- The combined Electron smoke initially reached the first replay action before its Take wheel check found the control. The settings-error fixture had also left its modal open. The corrected fixture closes the modal, waits for both renderers, hit-tests the visible control, checks the active tab, clicks and confirms that replay stopped before its last action. The byte-matched candidate passed both real Electron processes within their original 25-second limits. The clean gate at `c4ecac9` passed on its first attempt. An earlier explicit npm audit had a registry error and passed on its next attempt.

### Final production checks

| Check | Result | Evidence |
| --- | --- | --- |
| Clean install, lint, typecheck and build | Pass | `npm ci`, `npm run lint`, `npm run typecheck`, `npm audit --audit-level=moderate`, `npm run build` and `npm run smoke` passed in an isolated Node 22 checkout. Lint covered 49 source files. npm reported zero vulnerabilities. Renderer JS was 301.72 kB (89.56 kB gzip) and CSS was 21.56 kB (4.85 kB gzip). |
| Unit and integration | Pass | `py -3.12 -W error -m unittest discover -s tests -v` passed 174/174 with zero skips at `a964c67` in 326.882 seconds. A new clean archive of `c4ecac9` passed 174/174 with zero skips in 240.738 seconds after the last fix. Coverage includes the keyboard regression, both tab permissions, repair, queue interruptions, long 503 cooldowns and source outcomes. |
| Packaged artifacts | Pass | Fresh wheel installation and all 11 installed CLI checks passed. Rust passed 14 tests, Clippy with warnings denied, a locked optimized build and native executable diagnostics. The final 206-entry Windows ZIP passed CRC, compared all 77 Forge modules and the native host to their build inputs, and contained eight empty UI-key placeholders and zero prohibited state files. Its unsigned local manifest verified the 206,508,967-byte ZIP. SHA-256 is `e5c05d5c039a7e1ab1abbce98382e5ba995c1746b5aaa2bb66e1292fd8b884f4`. |
| Error handling and accessibility | Pass for exercised flows | Real Electron confirmed the settings failure, completed and cancelled replay, active-tab ownership and a visible, unobstructed takeover button. Both smoke sessions passed with no console errors in the final summary. Portable Chromium confirmed keyboard operation at 360 px, focus through refresh and fallback after tab closure. |
| Security, configuration and storage | Pass for tested scope | Trusted-frame IPC, scoped HTTP/MCP bearer checks, sequence blocking, denied actions after takeover, per-origin retry delay and SQLite resume were exercised. npm reported zero known vulnerabilities. Python and Rust declare zero third-party runtime dependencies. The six redacted Gitleaks matches were triaged. Nineteen local Worker requests validated headers, CORS and the archived assets. Wrangler packaged six assets and a 5.17 KiB gzip Worker during `deploy --dry-run`. |
| Performance and scaling | See measured trials | Cursor polling uses a bounded indexed result query. Each batch caps distinct sources at 100, and reads obey a shared origin cooldown. The report publishes the held-out results, memory, accuracy and model use. [Measured throughput](docs/agent-throughput-results.md) |
| Docs and rollback | Pass | README covers installation, grant creation, SDK/MCP use, tests, deployment and rollback. CHANGELOG records the new flows. Revoke grants to stop shared work, disable `LUMINARA_BULK_FAST_PATH` to restore the prior settle, archive job storage offline and switch to the prior verified desktop release. The latest published desktop tag before this change was `v4.0.0`. Record the current Worker deployment immediately before any approved production change. |

The exact clean build commands, per-command exit codes, lockfile and artifact digests are in `.research/final-production-gate-04/evidence.md`. The frozen source ZIP verification, isolated profiles and Worker dry run used local fixtures. Publishing the desktop release, tagging, merging into main and deploying the Worker require the operator's approval.

Ten final paired cold/warm trials exercised `c4ecac9` against the frozen, instrumentation-matched reference. Median paired speedup was 2.210× cold and 2.273× warm. The release client delivered 3,458.90 and 3,678.91 correct unique rows per minute respectively. Each of the 20 jobs returned 400/400 correct, with zero duplicates, failures, retries, mutations or model calls. All ten pairs improved in each mode. The 100× stretch target was unmet.

The separately timed operator-issued site grants each delivered 8,000/8,000 correct rows across 20 jobs. The portable launcher's median throughput was 3,799.38 cold and 3,805.21 warm. Electron delivered 3,255.09 cold and 3,371.12 warm. The versioned [CSV](docs/agent-throughput-trials.csv) links each of the 80 final samples to its raw evidence by SHA-256.

### Hosted CI and final sign-off

Both hosted jobs passed on `48c9b5e` after the local verification and independent review of every trial record. The Windows job ran the native build and real Electron smoke. Ubuntu ran the Linux shell checks and Worker dry run. Each runner discovered 174 Python tests. The stock Windows image skipped 24 environment-dependent cases and Ubuntu skipped 26. The pinned Windows release environment ran all 174 with zero skips. GitHub issued an advisory for existing third-party Actions that declare Node 20. [Hosted run 48234193484](https://github.com/LuminaraDigital/Luminara-Browser/actions/runs/48234193484) · [Draft release PR](https://github.com/LuminaraDigital/Luminara-Browser/pull/2)

The final report and CSV include all 80 raw-file hashes and 32,000 correct records. The independent reviewer recalculated every rate and pair ratio. A new history and tracked-tree scan at `48c9b5e` confirmed the same six known matches across 25 reachable commits and 505 tracked files. Rebuilding the non-editable wheel at that commit incorporated the updated README and passed all 11 CLI checks. Its SHA-256 is `30373db0c660c5d012f04a528f076b90e29e6064a2267e637070c511ebc056ac`. Security and wheel evidence are in `.research/release-readiness-48c9b5e` and `.research/final-doc-wheel-48c9b5e`.

---

# Browser audit repairs (historical)

Fix the defects identified in the latest v4 Electron shell audit.
Preserve existing profile data and keep user control reliable during replay.
Verify the real Windows app and its failure paths before preparing a release.

## Definition of Done

- [x] A locked memory vault survives new visits and unrelated saves. Settings and clear operations report disk failures accurately.
- [x] Skill replay stops after takeover, verifies the destination before each step, and reports partial and failed runs accurately.
- [x] Home chat shares no hidden tab, receipts match the submitted sources, and drafts survive tab changes.
- [x] Palette memories reopen in their original Space.
- [x] Each repair phase passes install, lint, typecheck, build, regression and product checks, plus an independent simplicity review.
- [x] Final independent review, pstack pass, release checklist, documentation, changelog and rollback instructions have local evidence below.
- [x] A hosted GitHub Actions run passes on the feature branch.

## Phases

1. Repair storage and settings failure handling. Cover unavailable encryption, failed decryption, save failure, restart and explicit clear.
2. Repair skill replay and takeover. Exercise success, wrong destination, missing step, navigation and cancellation in a local Electron fixture.
3. Repair chat source and draft behavior, then Space-aware palette navigation. Exercise the actual renderer with test data and no live accounts.
4. Run the final build loop, security and deployment dry runs, and collect release evidence.

## Baseline and assumptions

- The app under repair is the Electron/React/TypeScript shell in `luminara-shell`, built by esbuild and Vite with the npm lockfile. Rust and Python implement a separate Windows host and Chromium forge. Cloudflare Workers serves the portal and static assets using `wrangler.toml`.
- GitHub Actions defines a Windows and Ubuntu CI matrix with Python verification, a Windows Rust build, shell smoke tests and a Cloudflare dry run. The shell currently has no explicit lint script.
- The feature branch carries existing uncommitted work. Audit repairs will be staged separately from unrelated edits.
- Preserve the persisted profile format. Never replace an unreadable vault without explicit clear. Treat legacy cleartext memory as sensitive migration input.
- Shell test switches include `LUMINARA_SMOKE_TEST` and `LUMINARA_SMOKE_UNIT_ONLY`. Existing provider credentials come from user configuration. No new secret or dependency is planned.
- Only local verification and deployment preparation are in scope. Publishing, production changes and deletion require approval.

## Gate evidence

Phase 0 inspected the working tree, shell manifest and scripts, CI, the Windows and Python surfaces, the README, and the Cloudflare configuration. Created branch `codex/browser-audit-fixes`.

Phase 1 passed on Windows. `npm.cmd ci` installed 83 packages and reported zero known vulnerabilities. The registry retried four tarballs before succeeding. `npm.cmd run typecheck`, `npm.cmd run lint`, `npm.cmd run build`, and `npm.cmd run smoke` all exited zero. Lint runs script syntax and the existing source hygiene rules. The Windows smoke run reported `settingsFailureVisible: true` through the actual settings form in an isolated profile with a write blocked. It also covered successful app boot and existing tab checks. Store regressions covered unavailable and unreadable encryption, byte preservation, malformed and wrong-type profile JSON, rejected state and configuration writes, and clear after reopening.

The independent ponytail reviewer found that unreadable outer profile data could be overwritten, failed shared mutations stayed visible in memory, renderer save calls needed catches, and invalid persisted field types still bypassed the fallback. These were fixed, the reviewer rechecked the diff, and the gate was rerun.

Phase 2 passed on Windows. `npm.cmd ci` installed 83 packages with zero known vulnerabilities. The first lint run caught a 451-line tab manager. Removing the redundant wrapper kept the existing limit intact. The final `npm.cmd run lint`, `npm.cmd run typecheck`, `npm.cmd run build`, and `npm.cmd run smoke` all exited zero. The real Electron gate reported `replayVerified: true`. A loopback fixture verified wrong-site and ambiguous-target rejection, missing-step failure, partial stop from the rendered Take wheel button, successful navigation and run counts, one submit for a legacy click/submit pair, delayed popup containment, and recording/replay exclusion.

The independent ponytail reviewer identified duplicate form submission, ambiguous or disabled targets, an unbounded navigation, popup handling outside the source guard and overlapping teaching. The repairs were independently rechecked. Replay supports one guarded tab and keeps popup creation blocked for that view's lifetime. It cannot undo actions already dispatched before takeover.

Phase 3 passed on Windows. `npm.cmd ci` installed 83 packages with zero known vulnerabilities. The first runtime run exposed a test passing a DOM node across Electron IPC. After correcting the test and applying the independent review, lint, typecheck, build and all five smoke stages exited zero. The same Electron app and loopback model fixture verified draft retention across tab switches, no page context in a Home question, payload and receipt agreement for six sources, the disabled seventh checkbox, and a memory opening in its original Space with the previous Space's split cleared. The reviewer also verified the bounded source picker and validation of the destination Space.

## Final review and release evidence

The fresh thermo-nuclear reviewer independently rechecked the completed replay result when run-count persistence fails, replay-only takeover, nested persisted state validation, the profile instance lock, compact toolbar, trusted main-frame IPC and sanitized provider URL context. Re-review confirmed that smoke mode checks its isolated profile before creating the store or writing fixtures.

The local pstack skill pass checked verifiable phase boundaries, strict input and persistence boundaries, the smallest maintainable control flow, and observable behavior. The final implementation removes the redundant replay approval wrapper, validates persisted data before publishing state to the renderer, uses one replay controller and one source cap, and tests the resulting behavior through the actual app. There is no separate `pstack` executable in this setup.

| Release gate | Local result | Evidence |
| --- | --- | --- |
| Clean build, lint and tests | Pass | Windows Node 22.23.5. `npm ci`, `npm run lint`, `npm run typecheck`, `npm audit --audit-level=high`, `npm run build` and all five `npm run smoke` stages exited zero after the final fixes. Rust 14/14 tests, Clippy with warnings denied and clean release build passed. Forge Python 3.12.10 ran 93/93 strict tests with zero skips on an isolated portable Chromium copy. All eleven Forge wheel CI commands passed. |
| Security | Pass for inspected scope | npm reported zero known dependency vulnerabilities. Gitleaks 8.30.1 scanned all reachable local refs and the worktree delta with redaction. Six history hits traced to synthetic fixtures or an empty build setting. The worktree hit traced to an empty template assignment. Main shell IPC checks the trusted top-level document. Seven local Worker requests verified security headers and read-only public CORS. |
| Error handling and UI states | Pass for changed flows | Real Electron exercised initial load, an empty source selection, in-progress chat, successful response, blocked profile write, stopped replay and finished replay with a failed run-count write. |
| Performance | Pass for changed flows | Vite produced 301.39 kB renderer JS and 21.56 kB CSS, or 89.48 kB and 4.85 kB gzip. The shell caps extraction at six selected live tabs and gathers those snapshots concurrently. The Cloudflare Worker dry-run bundle was 15.15 KiB. |
| Accessibility and reflow | Pass for exercised controls | At the supported 960 px desktop min width with both panels open, every toolbar button, input and select stayed in bounds. Icon-only actions have accessible names. Enter submitted chat in the real renderer. This was a targeted check, not a full accessibility certification. |
| Configuration and deploy | Pass | Official actionlint 1.7.12 passed the workflows, Wrangler 4.172.1 dry run built six assets, and optional Forge settings are documented in `.env.example`. Both hosted jobs passed on [draft PR #1](https://github.com/LuminaraDigital/Luminara-Browser/pull/1). |
| Docs and rollback | Pass | README covers setup, lint, security, test and deploy commands, plus desktop and Cloudflare rollback. CHANGELOG records the release changes. |

No production deploy or migration occurred. The portable Chromium app was tested as an existing runtime, and the upstream Chromium source tree was not rebuilt. The local agent profile and provider were isolated test fixtures.

Post-commit verification of `9794e95` passed from a source-only Windows archive on Node 22.23.5, including the real Electron workflow. A separate Ubuntu 24.04 container used the same commit, Python 3.12.3, and checksum-verified Node 22.23.5. It executed the runnable Ubuntu commands directly from `.github/workflows/ci.yml`. The 461-file guard, wheel installation, all eleven Forge checks, strict Python suite (86 passed and seven environment-dependent skips), npm lint/typecheck/audit/build, Linux unit-only smoke, and Wrangler dry run all passed.

Hosted GitHub Actions [run 48214873963](https://github.com/LuminaraDigital/Luminara-Browser/actions/runs/48214873963) completed successfully on commit `bb1d768`. Both `verify (windows-latest)` and `verify (ubuntu-latest)` passed, including the Windows native build and real Electron smoke and the Ubuntu Cloudflare dry run. GitHub emitted a non-blocking runtime deprecation annotation for third-party Actions that declare Node.js 20.
