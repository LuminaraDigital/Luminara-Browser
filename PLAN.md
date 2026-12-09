# Browser audit repairs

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
